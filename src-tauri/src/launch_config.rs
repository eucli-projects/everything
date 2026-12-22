//! 启动配置：支持命令行参数、环境变量与程序本体旁可选的 `launch.local.json`。
//!
//! 优先级严格为：`CLI > Env > launch.local.json > 默认值`。
//! 所有显式传入的非法值一律当场报错拒绝启动，不静默回落默认值。

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use serde::Deserialize;

pub(crate) const LAUNCH_CONFIG_FILE: &str = "launch.local.json";
pub(crate) const WEBVIEW2_USER_DATA_FOLDER_ENV: &str = "WEBVIEW2_USER_DATA_FOLDER";
pub(crate) const ENV_INSTANCE: &str = "EVERYTHING_INSTANCE";
pub(crate) const ENV_DATA_DIR: &str = "EVERYTHING_DATA_DIR";
pub(crate) const ENV_BACKEND_PORT: &str = "EVERYTHING_BACKEND_PORT";
pub(crate) const ENV_CDP_PORT: &str = "EVERYTHING_CDP_PORT";
pub(crate) const MIN_USABLE_PORT: u16 = 1024;

/// 清理继承自父进程或系统环境的 `WEBVIEW2_USER_DATA_FOLDER`，
/// 防止其劫持本进程 WebView2 或继续传染给后续拉起的外部进程。
pub(crate) fn sanitize_webview_env() {
    std::env::remove_var(WEBVIEW2_USER_DATA_FOLDER_ENV);
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LaunchConfigFile {
    instance: Option<String>,
    data_dir: Option<String>,
    /// 只在开发期给前端开发服务器用；程序本身只校验它。
    dev_server_port: Option<u16>,
    /// 可选：固定 Go 侧车监听端口（0 为动态分配，或 1024-65535）。
    backend_port: Option<u16>,
    /// 可选：主窗口 WebView2 远程调试端口（1024-65535，通过 Host API 直接注入，兼容提权环境）。
    cdp_port: Option<u16>,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct LaunchConfig {
    instance: Option<String>,
    data_dir: Option<PathBuf>,
    backend_port: Option<u16>,
    cdp_port: Option<u16>,
}

#[derive(Debug, Default)]
struct CliOverrides {
    instance: Option<String>,
    data_dir: Option<PathBuf>,
    backend_port: Option<u16>,
    cdp_port: Option<u16>,
}

static CURRENT: OnceLock<LaunchConfig> = OnceLock::new();

/// 解析启动配置（CLI > Env > launch.local.json > 默认值），整个进程只初始化一次。
pub(crate) fn init() -> Result<&'static LaunchConfig, String> {
    let exe_dir = crate::app_layout::current_exe_dir()?;
    let file_cfg = load_from_dir(&exe_dir)?;
    let args: Vec<String> = std::env::args().skip(1).collect();
    let config = resolve_from(file_cfg, |key| std::env::var(key).ok(), &args)?;
    Ok(CURRENT.get_or_init(|| config))
}

/// 返回启动时解析到的配置；单元测试或未初始化场景返回空默认值。
pub(crate) fn current() -> &'static LaunchConfig {
    static EMPTY: LaunchConfig = LaunchConfig {
        instance: None,
        data_dir: None,
        backend_port: None,
        cdp_port: None,
    };
    CURRENT.get().unwrap_or(&EMPTY)
}

/// 读取可选的启动实例名；配置尚未初始化时按未指定处理。
pub(crate) fn optional_instance() -> Option<&'static str> {
    CURRENT.get().and_then(LaunchConfig::instance)
}

impl LaunchConfig {
    /// 可选的启动实例名，用于派生隔离的 Everything 实例标识。
    pub(crate) fn instance(&self) -> Option<&str> {
        self.instance.as_deref()
    }

    /// 有实例名时在基础标识后追加实例名，单实例锁因此按实例区分。
    pub(crate) fn desktop_identifier(&self, base: &str) -> String {
        match &self.instance {
            Some(instance) => format!("{base}.{instance}"),
            None => base.to_string(),
        }
    }

    pub(crate) fn data_dir_override(&self) -> Option<&Path> {
        self.data_dir.as_deref()
    }

    pub(crate) fn backend_port(&self) -> Option<u16> {
        self.backend_port
    }

    pub(crate) fn cdp_port(&self) -> Option<u16> {
        self.cdp_port
    }

    /// 实例根目录：指定了数据目录就用它，否则以程序本体为锚。
    pub(crate) fn instance_root(&self) -> Result<PathBuf, String> {
        match self.data_dir_override() {
            Some(dir) => Ok(dir.to_path_buf()),
            None => crate::app_layout::default_instance_root(),
        }
    }

    /// 内嵌浏览器内核的数据始终放在实例根目录下，不落到系统盘；
    /// 仅创建并返回目录路径供主窗口显式传入 `data_directory`，不写入全局环境变量。
    pub(crate) fn prepare_webview_data_dir(&self) -> Result<PathBuf, String> {
        let webview_dir = self.instance_root()?.join("webview2");
        fs::create_dir_all(&webview_dir)
            .map_err(|e| format!("创建浏览器内核数据目录 {} 失败: {e}", webview_dir.display()))?;
        Ok(webview_dir)
    }
}

fn load_from_dir(dir: &Path) -> Result<LaunchConfig, String> {
    let path = dir.join(LAUNCH_CONFIG_FILE);
    let text = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(LaunchConfig::default()),
        Err(error) => return Err(format!("读取启动配置 {} 失败: {error}", path.display())),
    };
    parse(&text).map_err(|error| format!("启动配置 {} 不合法: {error}", path.display()))
}

fn resolve_from<F>(
    file_cfg: LaunchConfig,
    env_lookup: F,
    cli_args: &[String],
) -> Result<LaunchConfig, String>
where
    F: Fn(&str) -> Option<String>,
{
    let env_instance = match env_lookup(ENV_INSTANCE) {
        Some(raw) if !raw.trim().is_empty() => Some(validate_instance(&raw, ENV_INSTANCE)?),
        _ => None,
    };
    let env_data_dir = match env_lookup(ENV_DATA_DIR) {
        Some(raw) if !raw.trim().is_empty() => Some(validate_data_dir(&raw, ENV_DATA_DIR)?),
        _ => None,
    };
    let env_backend_port = match env_lookup(ENV_BACKEND_PORT) {
        Some(raw) if !raw.trim().is_empty() => {
            Some(parse_backend_port_str(&raw, ENV_BACKEND_PORT)?)
        }
        _ => None,
    };
    let env_cdp_port = match env_lookup(ENV_CDP_PORT) {
        Some(raw) if !raw.trim().is_empty() => Some(parse_cdp_port_str(&raw, ENV_CDP_PORT)?),
        _ => None,
    };

    let cli = parse_cli_overrides(cli_args)?;

    Ok(LaunchConfig {
        instance: cli.instance.or(env_instance).or(file_cfg.instance),
        data_dir: cli.data_dir.or(env_data_dir).or(file_cfg.data_dir),
        backend_port: cli
            .backend_port
            .or(env_backend_port)
            .or(file_cfg.backend_port),
        cdp_port: cli.cdp_port.or(env_cdp_port).or(file_cfg.cdp_port),
    })
}

fn parse_cli_overrides(args: &[String]) -> Result<CliOverrides, String> {
    let mut out = CliOverrides::default();
    let mut i = 0;
    while i < args.len() {
        let token = args[i].as_str();
        if let Some(raw) = token.strip_prefix("--instance=") {
            out.instance = Some(validate_instance(raw, "--instance")?);
        } else if token == "--instance" {
            let raw = next_cli_value(args, &mut i, "--instance")?;
            out.instance = Some(validate_instance(raw, "--instance")?);
        } else if let Some(raw) = token.strip_prefix("--data-dir=") {
            out.data_dir = Some(validate_data_dir(raw, "--data-dir")?);
        } else if token == "--data-dir" {
            let raw = next_cli_value(args, &mut i, "--data-dir")?;
            out.data_dir = Some(validate_data_dir(raw, "--data-dir")?);
        } else if let Some(raw) = token.strip_prefix("--backend-port=") {
            out.backend_port = Some(parse_backend_port_str(raw, "--backend-port")?);
        } else if token == "--backend-port" {
            let raw = next_cli_value(args, &mut i, "--backend-port")?;
            out.backend_port = Some(parse_backend_port_str(raw, "--backend-port")?);
        } else if let Some(raw) = token.strip_prefix("--cdp-port=") {
            out.cdp_port = Some(parse_cdp_port_str(raw, "--cdp-port")?);
        } else if token == "--cdp-port" {
            let raw = next_cli_value(args, &mut i, "--cdp-port")?;
            out.cdp_port = Some(parse_cdp_port_str(raw, "--cdp-port")?);
        }
        i += 1;
    }
    Ok(out)
}

fn next_cli_value<'a>(args: &'a [String], index: &mut usize, flag: &str) -> Result<&'a str, String> {
    let next = *index + 1;
    if next >= args.len() {
        return Err(format!("参数 {flag} 缺少取值"));
    }
    *index = next;
    Ok(args[next].as_str())
}

fn parse(text: &str) -> Result<LaunchConfig, String> {
    let clean = text.strip_prefix('\u{feff}').unwrap_or(text);
    let file: LaunchConfigFile = serde_json::from_str(clean).map_err(|error| error.to_string())?;
    if file.dev_server_port == Some(0) {
        return Err("devServerPort 不能为 0".to_string());
    }
    let instance = match file.instance {
        None => None,
        Some(raw) => Some(validate_instance(&raw, "instance")?),
    };
    let data_dir = match file.data_dir {
        None => None,
        Some(raw) => Some(validate_data_dir(&raw, "dataDir")?),
    };
    let backend_port = match file.backend_port {
        None => None,
        Some(port) => Some(validate_backend_port(port, "backendPort")?),
    };
    let cdp_port = match file.cdp_port {
        None => None,
        Some(port) => Some(validate_cdp_port(port, "cdpPort")?),
    };
    Ok(LaunchConfig {
        instance,
        data_dir,
        backend_port,
        cdp_port,
    })
}

fn validate_instance(raw: &str, label: &str) -> Result<String, String> {
    let value = raw.trim();
    if !is_valid_instance(value) {
        return Err(format!(
            "{label} {raw:?} 不合法：只能以字母或数字开头，且只含字母、数字、点、下划线、连字符"
        ));
    }
    Ok(value.to_string())
}

fn validate_data_dir(raw: &str, label: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    let path = PathBuf::from(trimmed);
    if trimmed.is_empty() || !path.is_absolute() {
        return Err(format!("{label} {raw:?} 必须是绝对路径"));
    }
    Ok(path)
}

fn validate_backend_port(port: u16, label: &str) -> Result<u16, String> {
    if port != 0 && port < MIN_USABLE_PORT {
        return Err(format!(
            "{label} {port} 不合法：必须为 0 或 {MIN_USABLE_PORT}-65535"
        ));
    }
    Ok(port)
}

fn parse_backend_port_str(raw: &str, label: &str) -> Result<u16, String> {
    let trimmed = raw.trim();
    let port = trimmed
        .parse::<u16>()
        .map_err(|_| format!("{label} {raw:?} 不是合法端口（0 或 {MIN_USABLE_PORT}-65535）"))?;
    validate_backend_port(port, label)
}

fn validate_cdp_port(port: u16, label: &str) -> Result<u16, String> {
    if port < MIN_USABLE_PORT {
        return Err(format!(
            "{label} {port} 不合法：必须位于 {MIN_USABLE_PORT}-65535"
        ));
    }
    Ok(port)
}

fn parse_cdp_port_str(raw: &str, label: &str) -> Result<u16, String> {
    let trimmed = raw.trim();
    let port = trimmed
        .parse::<u16>()
        .map_err(|_| format!("{label} {raw:?} 不是合法端口（{MIN_USABLE_PORT}-65535）"))?;
    validate_cdp_port(port, label)
}

fn is_valid_instance(value: &str) -> bool {
    let mut chars = value.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    first.is_ascii_alphanumeric()
        && chars.all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-'))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsString;
    use std::sync::Mutex;
    use std::time::{SystemTime, UNIX_EPOCH};

    const BASE: &str = "com.fastwindow.everything";
    static ENV_LOCK: Mutex<()> = Mutex::new(());

    fn sample_abs_path(leaf: &str) -> String {
        if cfg!(windows) {
            format!(r"C:\dev-data\{leaf}")
        } else {
            format!("/dev-data/{leaf}")
        }
    }

    struct EnvVarGuard {
        key: &'static str,
        previous: Option<OsString>,
    }

    impl EnvVarGuard {
        fn capture(key: &'static str) -> Self {
            Self {
                key,
                previous: std::env::var_os(key),
            }
        }
    }

    impl Drop for EnvVarGuard {
        fn drop(&mut self) {
            match &self.previous {
                Some(value) => std::env::set_var(self.key, value),
                None => std::env::remove_var(self.key),
            }
        }
    }

    struct TempDirGuard(PathBuf);

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn collect_rs_files(dir: &Path, out: &mut Vec<PathBuf>) {
        let entries = fs::read_dir(dir).expect("read Rust source directory");
        for entry in entries {
            let path = entry.expect("read dir entry").path();
            if path.is_dir() {
                collect_rs_files(&path, out);
            } else if path.extension().and_then(|ext| ext.to_str()) == Some("rs") {
                out.push(path);
            }
        }
    }

    #[test]
    fn missing_file_means_default_launch() {
        let dir = std::env::temp_dir().join("launch-config-missing-probe-everything");
        let config = load_from_dir(&dir).unwrap();
        assert_eq!(config, LaunchConfig::default());
        assert_eq!(config.desktop_identifier(BASE), BASE);
        assert_eq!(config.data_dir_override(), None);
        assert_eq!(config.backend_port(), None);
        assert_eq!(config.cdp_port(), None);
    }

    #[test]
    fn instance_extends_identifier() {
        let config = parse(r#"{ "instance": "012-fix", "devServerPort": 20001 }"#).unwrap();
        assert_eq!(
            config.desktop_identifier(BASE),
            "com.fastwindow.everything.012-fix"
        );
        assert_eq!(config.instance(), Some("012-fix"));
    }

    #[test]
    fn missing_instance_exposes_none() {
        let config = parse(r#"{ "devServerPort": 20001 }"#).unwrap();
        assert_eq!(config.instance(), None);
    }

    #[test]
    fn absolute_data_dir_is_used() {
        let dir = sample_abs_path("012-fix");
        let text = serde_json::json!({ "dataDir": dir }).to_string();
        let config = parse(&text).unwrap();
        assert_eq!(config.data_dir_override(), Some(Path::new(&dir)));
    }

    #[test]
    fn rejects_invalid_values() {
        assert!(parse(r#"{ "instance": "" }"#).is_err());
        assert!(parse(r#"{ "instance": "../prod" }"#).is_err());
        assert!(parse(r#"{ "dataDir": "relative/path" }"#).is_err());
        assert!(parse(r#"{ "devServerPort": 0 }"#).is_err());
        assert!(parse(r#"{ "backendPort": 80 }"#).is_err());
        assert!(parse(r#"{ "cdpPort": 0 }"#).is_err());
        assert!(parse(r#"{ "cdpPort": 80 }"#).is_err());
        assert!(parse(r#"{ "unknown": 1 }"#).is_err());
        assert!(parse("not json").is_err());
    }

    #[test]
    fn precedence_is_cli_over_env_over_launch_file() {
        let file_dir = sample_abs_path("from-file");
        let env_dir = sample_abs_path("from-env");
        let cli_dir = sample_abs_path("from-cli");

        let file_cfg = parse(
            &serde_json::json!({
                "instance": "file-inst",
                "dataDir": file_dir,
                "backendPort": 20010,
                "cdpPort": 20110,
            })
            .to_string(),
        )
        .unwrap();

        let env_map = |key: &str| match key {
            ENV_INSTANCE => Some("env-inst".to_string()),
            ENV_DATA_DIR => Some(env_dir.clone()),
            ENV_BACKEND_PORT => Some("20011".to_string()),
            ENV_CDP_PORT => Some("20111".to_string()),
            _ => None,
        };

        let env_wins = resolve_from(
            LaunchConfig {
                instance: file_cfg.instance.clone(),
                data_dir: file_cfg.data_dir.clone(),
                backend_port: file_cfg.backend_port,
                cdp_port: file_cfg.cdp_port,
            },
            env_map,
            &[],
        )
        .unwrap();
        assert_eq!(env_wins.instance(), Some("env-inst"));
        assert_eq!(env_wins.data_dir_override(), Some(Path::new(&env_dir)));
        assert_eq!(env_wins.backend_port(), Some(20011));
        assert_eq!(env_wins.cdp_port(), Some(20111));

        let cli_wins = resolve_from(
            file_cfg,
            env_map,
            &[
                "--fw-launched".to_string(),
                "--fw-action".to_string(),
                "hide".to_string(),
                "--instance".to_string(),
                "cli-inst".to_string(),
                format!("--data-dir={cli_dir}"),
                "--backend-port=20012".to_string(),
                "--cdp-port".to_string(),
                "20112".to_string(),
            ],
        )
        .unwrap();
        assert_eq!(cli_wins.instance(), Some("cli-inst"));
        assert_eq!(cli_wins.data_dir_override(), Some(Path::new(&cli_dir)));
        assert_eq!(cli_wins.backend_port(), Some(20012));
        assert_eq!(cli_wins.cdp_port(), Some(20112));
    }

    #[test]
    fn rejects_invalid_cli_and_env_overrides() {
        assert!(resolve_from(
            LaunchConfig::default(),
            |_| None,
            &["--instance".to_string()],
        )
        .is_err());
        assert!(resolve_from(
            LaunchConfig::default(),
            |_| None,
            &["--data-dir=relative/path".to_string()],
        )
        .is_err());
        assert!(resolve_from(
            LaunchConfig::default(),
            |_| None,
            &["--backend-port".to_string(), "80".to_string()],
        )
        .is_err());
        assert!(resolve_from(
            LaunchConfig::default(),
            |_| None,
            &["--cdp-port".to_string(), "0".to_string()],
        )
        .is_err());
        assert!(resolve_from(
            LaunchConfig::default(),
            |k| (k == ENV_BACKEND_PORT).then(|| "abc".to_string()),
            &[],
        )
        .is_err());
        assert!(resolve_from(
            LaunchConfig::default(),
            |k| (k == ENV_CDP_PORT).then(|| "80".to_string()),
            &[],
        )
        .is_err());
    }

    #[test]
    fn prepare_webview_data_dir_does_not_set_global_env_and_sanitize_clears_inherited_env() {
        let _lock = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _env_guard = EnvVarGuard::capture(WEBVIEW2_USER_DATA_FOLDER_ENV);

        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock")
            .as_nanos();
        let temp_root = std::env::temp_dir().join(format!(
            "everything-launch-config-webview2-{}-{stamp}",
            std::process::id()
        ));
        let _dir_guard = TempDirGuard(temp_root.clone());

        let poison_dir = temp_root.join("poison-webview2");
        std::env::set_var(WEBVIEW2_USER_DATA_FOLDER_ENV, &poison_dir);
        assert_eq!(
            std::env::var_os(WEBVIEW2_USER_DATA_FOLDER_ENV),
            Some(poison_dir.into_os_string())
        );

        sanitize_webview_env();
        assert_eq!(std::env::var_os(WEBVIEW2_USER_DATA_FOLDER_ENV), None);

        let data_root = temp_root.join("instance-root");
        let config = LaunchConfig {
            instance: Some("test".to_string()),
            data_dir: Some(data_root.clone()),
            backend_port: None,
            cdp_port: None,
        };
        let webview_dir = config
            .prepare_webview_data_dir()
            .expect("prepare webview data dir");

        assert_eq!(webview_dir, data_root.join("webview2"));
        assert!(webview_dir.is_dir());
        assert_eq!(std::env::var_os(WEBVIEW2_USER_DATA_FOLDER_ENV), None);
    }

    #[test]
    fn production_rust_sources_never_set_webview2_user_data_folder_env() {
        let src_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut rs_files = Vec::new();
        collect_rs_files(&src_dir, &mut rs_files);
        assert!(
            !rs_files.is_empty(),
            "expected Rust source files under {}",
            src_dir.display()
        );

        for path in rs_files {
            let content = fs::read_to_string(&path).expect("read Rust source file");
            let production = content.split("#[cfg(test)]").next().unwrap_or(&content);
            let mut stripped_lines = Vec::new();
            for (index, line) in production.lines().enumerate() {
                let code = line.split("//").next().unwrap_or("");
                let sets_webview_env = code.contains("set_var")
                    && (code.contains("WEBVIEW2_USER_DATA_FOLDER")
                        || code.contains("WEBVIEW2_USER_DATA_FOLDER_ENV"));
                assert!(
                    !sets_webview_env,
                    "{}:{} 禁止在生产代码中设置 WEBVIEW2_USER_DATA_FOLDER 环境变量",
                    path.display(),
                    index + 1
                );
                stripped_lines.push(code);
            }

            let joined = stripped_lines.join(" ");
            for statement in joined.split(';') {
                let sets_webview_env = statement.contains("set_var")
                    && (statement.contains("WEBVIEW2_USER_DATA_FOLDER")
                        || statement.contains("WEBVIEW2_USER_DATA_FOLDER_ENV"));
                assert!(
                    !sets_webview_env,
                    "{} 禁止在生产代码中跨行设置 WEBVIEW2_USER_DATA_FOLDER 环境变量",
                    path.display()
                );
            }
        }
    }
}
