use std::path::PathBuf;
use std::sync::Arc;

use serde::Serialize;
use tauri::Manager;
use tokio::process::{Child, ChildStdin, ChildStdout, Command};

use crate::backend_lifecycle::BackendProcessState;
use crate::control_server::random_token;
use crate::data_dir;
use crate::launch_config;

const EVERYTHING_INSTANCE_PREFIX: &str = "fast-window-everything";

#[cfg(all(target_os = "windows", not(debug_assertions)))]
const CREATE_NO_WINDOW: u32 = 0x08000000;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BackendEndpoint {
    pub(crate) mode: &'static str,
    pub(crate) transport: &'static str,
    pub(crate) url: String,
    pub(crate) token: String,
    pub(crate) protocol_version: u32,
}

#[derive(Default)]
pub(crate) struct BackendState {
    process: BackendProcessState<BackendEndpoint>,
}

struct EverythingIdentity {
    channel: &'static str,
    /// 清洗后的可选隔离实例后缀；为空表示使用默认实例。
    instance: Option<String>,
    instance_name: String,
}

impl BackendState {
    pub(crate) fn stop_sync(&self) {
        self.process.stop_sync();
    }

    pub(crate) fn runtime_error(&self) -> Option<String> {
        self.process.runtime_error()
    }

    pub(crate) fn set_runtime_error(&self, value: String) {
        self.process.set_runtime_error(value);
    }

    pub(crate) async fn endpoint(&self) -> Result<BackendEndpoint, String> {
        self.process.endpoint("Everything 后台未就绪").await
    }
}

pub(crate) async fn start_backend(
    app: tauri::AppHandle,
    state: Arc<BackendState>,
) -> Result<(), String> {
    let session_token = random_token("everything-backend");
    let spawn_token = session_token.clone();
    state
        .process
        .start(
            move || spawn_backend_child(&app, &spawn_token),
            move |value| backend_endpoint_from_ready(value, &session_token),
        )
        .await
}

fn spawn_backend_child(
    app: &tauri::AppHandle,
    session_token: &str,
) -> Result<(Child, ChildStdout, ChildStdin), String> {
    let data_dir = data_dir::resolve_data_dir(app)?;
    data_dir::ensure_writable_dir(&data_dir)?;

    let mut cmd = Command::new(resolve_backend_sidecar(app)?);
    cmd.env_remove(crate::launch_config::WEBVIEW2_USER_DATA_FOLDER_ENV);
    cmd.env("FW_APP_SESSION_TOKEN", session_token);
    cmd.env("FW_APP_DATA_DIR", &data_dir);
    cmd.env("FW_APP_PACKAGE_DIR", resolve_package_dir(app)?);
    let identity = everything_identity();
    cmd.env("FW_EVERYTHING_CHANNEL", identity.channel);
    if let Some(instance) = identity.instance.as_deref() {
        cmd.env("FW_EVERYTHING_INSTANCE", instance);
    }
    cmd.env("FW_APP_WATCH_STDIN_EOF", "1");
    cmd.stdin(std::process::Stdio::piped());
    cmd.stdout(std::process::Stdio::piped());
    cmd.stderr(std::process::Stdio::inherit());
    cmd.kill_on_drop(true);
    hide_backend_console(&mut cmd);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动 Everything 后台失败: {e}"))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Everything 后台 stdout 不可用".to_string())?;
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| "Everything 后台 stdin 不可用".to_string())?;
    Ok((child, stdout, stdin))
}

fn backend_endpoint_from_ready(
    value: serde_json::Value,
    session_token: &str,
) -> Option<BackendEndpoint> {
    if value.get("type").and_then(|v| v.as_str()) != Some("ready") {
        return None;
    }
    let ipc = value.get("ipc")?;
    let url = ipc
        .get("url")
        .and_then(|v| v.as_str())
        .filter(|url| url.starts_with("ws://127.0.0.1:"))?
        .to_string();
    Some(BackendEndpoint {
        mode: "direct",
        transport: "local-websocket",
        url,
        token: session_token.to_string(),
        protocol_version: 1,
    })
}

fn hide_backend_console(cmd: &mut Command) {
    #[cfg(all(target_os = "windows", not(debug_assertions)))]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    #[cfg(not(all(target_os = "windows", not(debug_assertions))))]
    {
        let _ = cmd;
    }
}

fn resolve_backend_sidecar(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let exe_name = if cfg!(target_os = "windows") {
        "everything-backend.exe"
    } else {
        "everything-backend"
    };
    let candidates = [
        std::env::current_exe()
            .ok()
            .and_then(|path| path.parent().map(|dir| dir.join(exe_name))),
        app.path().resource_dir().ok().map(|dir| dir.join(exe_name)),
    ];

    for candidate in candidates.into_iter().flatten() {
        if candidate.is_file() {
            return Ok(candidate);
        }
    }

    Err(format!("Everything 后台 sidecar 不存在: {exe_name}"))
}

fn everything_identity() -> EverythingIdentity {
    everything_identity_for(launch_config::optional_instance())
}

/// 派生 Everything 实例标识：未指定实例时保持既有命名；指定时只保留
/// [a-zA-Z0-9_-] 并追加后缀，确保与 Go 侧 FW_EVERYTHING_INSTANCE 清洗规则一致。
fn everything_identity_for(instance: Option<&str>) -> EverythingIdentity {
    let channel = if cfg!(debug_assertions) {
        "dev"
    } else {
        "release"
    };
    let instance = instance.and_then(sanitize_instance);
    let mut instance_name = format!("{EVERYTHING_INSTANCE_PREFIX}-{channel}");
    if let Some(suffix) = instance.as_deref() {
        instance_name.push('-');
        instance_name.push_str(suffix);
    }
    EverythingIdentity {
        channel,
        instance,
        instance_name,
    }
}

fn sanitize_instance(value: &str) -> Option<String> {
    let sanitized: String = value
        .trim()
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-'))
        .collect();
    (!sanitized.is_empty()).then_some(sanitized)
}

fn resolve_package_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let candidates = [
        std::env::current_exe()
            .ok()
            .and_then(|path| path.parent().map(|dir| dir.to_path_buf())),
        app.path().resource_dir().ok(),
    ];

    for candidate in candidates.into_iter().flatten() {
        if candidate.join("vendor").join("everything").is_dir() {
            return Ok(candidate);
        }
    }

    std::env::current_exe()
        .ok()
        .and_then(|path| path.parent().map(|dir| dir.to_path_buf()))
        .ok_or_else(|| "无法定位 Everything package 目录".to_string())
}

pub(crate) fn stop_everything_runtime(app: &tauri::AppHandle) {
    let Ok(package_dir) = resolve_package_dir(app) else {
        return;
    };
    let exe = package_dir
        .join("vendor")
        .join("everything")
        .join("windows-x64")
        .join("Everything.exe");
    if !exe.is_file() {
        return;
    }
    let identity = everything_identity();
    let _ = std::process::Command::new(exe)
        .env_remove(crate::launch_config::WEBVIEW2_USER_DATA_FOLDER_ENV)
        .args(["-instance", identity.instance_name.as_str(), "-exit"])
        .status();
}

#[cfg(test)]
mod tests {
    fn expected_channel() -> &'static str {
        if cfg!(debug_assertions) {
            "dev"
        } else {
            "release"
        }
    }

    #[test]
    fn identity_matches_build_profile_without_instance() {
        let identity = super::everything_identity_for(None);
        assert_eq!(identity.channel, expected_channel());
        assert_eq!(
            identity.instance_name,
            format!("fast-window-everything-{}", expected_channel())
        );
        assert_eq!(identity.instance, None);
    }

    #[test]
    fn identity_appends_sanitized_instance() {
        let identity = super::everything_identity_for(Some(" lease 01/ab:cd "));
        assert_eq!(identity.channel, expected_channel());
        assert_eq!(identity.instance.as_deref(), Some("lease01abcd"));
        assert_eq!(
            identity.instance_name,
            format!("fast-window-everything-{}-lease01abcd", expected_channel())
        );
    }

    #[test]
    fn blank_instance_keeps_default_identity() {
        let identity = super::everything_identity_for(Some("   "));
        assert_eq!(identity.instance, None);
        assert_eq!(
            identity.instance_name,
            format!("fast-window-everything-{}", expected_channel())
        );
    }
}
