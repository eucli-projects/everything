use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpStream};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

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

    pub(crate) fn is_ready(&self) -> bool {
        self.process.current_endpoint().is_some()
    }

    pub(crate) fn query_index_configured(&self) -> Result<bool, String> {
        let endpoint = self
            .process
            .current_endpoint()
            .ok_or_else(|| "Everything 后台未就绪".to_string())?;
        query_setup_configured_from_endpoint(&endpoint.url, &endpoint.token)
    }
}

const SETUP_STATUS_IO_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_SETUP_STATUS_RESPONSE_BYTES: usize = 64 * 1024;

pub(crate) fn query_setup_configured_from_endpoint(
    ws_url: &str,
    session_token: &str,
) -> Result<bool, String> {
    let port = parse_loopback_ws_port(ws_url)?;
    let addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port);
    let mut stream = TcpStream::connect_timeout(&addr, SETUP_STATUS_IO_TIMEOUT)
        .map_err(|e| format!("连接 Everything 后台查询索引配置状态失败: {e}"))?;
    let _ = stream.set_read_timeout(Some(SETUP_STATUS_IO_TIMEOUT));
    let _ = stream.set_write_timeout(Some(SETUP_STATUS_IO_TIMEOUT));

    let request = format!(
        "GET /internal/setup-status HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-FW-Session-Token: {session_token}\r\nConnection: close\r\n\r\n"
    );
    stream
        .write_all(request.as_bytes())
        .map_err(|e| format!("发送索引配置状态请求失败: {e}"))?;
    stream
        .flush()
        .map_err(|e| format!("刷新索引配置状态请求失败: {e}"))?;

    let mut response = Vec::new();
    let mut buf = [0u8; 2048];
    loop {
        let n = stream
            .read(&mut buf)
            .map_err(|e| format!("读取索引配置状态响应失败: {e}"))?;
        if n == 0 {
            break;
        }
        if response.len().saturating_add(n) > MAX_SETUP_STATUS_RESPONSE_BYTES {
            return Err("索引配置状态响应超过大小限制".to_string());
        }
        response.extend_from_slice(&buf[..n]);
    }

    let text = String::from_utf8(response)
        .map_err(|_| "索引配置状态响应不是合法 UTF-8".to_string())?;
    let (head, body) = text
        .split_once("\r\n\r\n")
        .ok_or_else(|| "索引配置状态响应格式非法".to_string())?;
    let status_code = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or_else(|| "索引配置状态响应缺少状态码".to_string())?;
    if status_code != 200 {
        return Err(format!("查询 Everything 索引配置状态失败: HTTP {status_code}"));
    }

    let parsed: serde_json::Value = serde_json::from_str(body.trim())
        .map_err(|_| "解析索引配置状态 JSON 失败".to_string())?;
    parsed
        .get("configured")
        .and_then(serde_json::Value::as_bool)
        .ok_or_else(|| "索引配置状态响应缺少 configured 布尔字段".to_string())
}

fn parse_loopback_ws_port(ws_url: &str) -> Result<u16, String> {
    let rest = ws_url
        .strip_prefix("ws://127.0.0.1:")
        .ok_or_else(|| "Everything 后台地址不是本机回环 WebSocket 端点".to_string())?;
    let port_str = rest.split('/').next().unwrap_or_default();
    port_str
        .parse::<u16>()
        .map_err(|_| "Everything 后台地址端口无效".to_string())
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
    if let Some(port) = launch_config::current().backend_port() {
        cmd.arg("-port").arg(port.to_string());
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

    struct MockSetupServer {
        ws_url: String,
        addr: std::net::SocketAddr,
        stopped: std::sync::Arc<std::sync::atomic::AtomicBool>,
        handle: Option<std::thread::JoinHandle<()>>,
    }

    impl Drop for MockSetupServer {
        fn drop(&mut self) {
            self.stopped
                .store(true, std::sync::atomic::Ordering::Release);
            let _ = std::net::TcpStream::connect_timeout(
                &self.addr,
                std::time::Duration::from_millis(200),
            );
            if let Some(handle) = self.handle.take() {
                let _ = handle.join();
            }
        }
    }

    fn spawn_mock_setup_status_server(
        expected_token: &'static str,
        status_line: &'static str,
        body: &'static str,
    ) -> MockSetupServer {
        use std::io::{Read, Write};
        use std::net::TcpListener;
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock setup server");
        let addr = listener.local_addr().expect("local addr");
        let stopped = Arc::new(AtomicBool::new(false));
        let stopped_for_thread = Arc::clone(&stopped);
        let handle = std::thread::spawn(move || {
            let Ok((mut stream, _)) = listener.accept() else {
                return;
            };
            if stopped_for_thread.load(Ordering::Acquire) {
                return;
            }
            let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(2)));
            let _ = stream.set_write_timeout(Some(std::time::Duration::from_secs(2)));
            let mut req_buf = [0u8; 4096];
            let Ok(n) = stream.read(&mut req_buf) else {
                return;
            };
            let req = String::from_utf8_lossy(&req_buf[..n]);
            assert!(
                req.starts_with("GET /internal/setup-status HTTP/1.1\r\n"),
                "unexpected request line: {req}"
            );
            let expected_header = format!("x-fw-session-token: {expected_token}");
            let has_token = req
                .lines()
                .any(|line| line.trim().eq_ignore_ascii_case(&expected_header));
            let (actual_status, actual_body) = if has_token {
                (status_line, body)
            } else {
                ("401 Unauthorized", r#"{"error":"unauthorized"}"#)
            };
            let response = format!(
                "HTTP/1.1 {actual_status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{actual_body}",
                actual_body.len()
            );
            stream
                .write_all(response.as_bytes())
                .expect("write mock response");
            let _ = stream.flush();
        });
        MockSetupServer {
            ws_url: format!("ws://127.0.0.1:{}", addr.port()),
            addr,
            stopped,
            handle: Some(handle),
        }
    }

    #[test]
    fn queries_internal_setup_status_for_unconfigured_and_configured_states() {
        let server_false = spawn_mock_setup_status_server(
            "secret-session-token",
            "200 OK",
            r#"{"configured":false}"#,
        );
        let configured = super::query_setup_configured_from_endpoint(
            &server_false.ws_url,
            "secret-session-token",
        )
        .expect("query unconfigured status");
        assert!(!configured);

        let server_true = spawn_mock_setup_status_server(
            "secret-session-token",
            "200 OK",
            r#"{"configured":true}"#,
        );
        let configured = super::query_setup_configured_from_endpoint(
            &server_true.ws_url,
            "secret-session-token",
        )
        .expect("query configured status");
        assert!(configured);
    }

    #[test]
    fn rejects_unauthorized_or_malformed_setup_status_without_leaking_token() {
        let secret = "super-secret-session-token-12345";
        let server_unauth = spawn_mock_setup_status_server(
            "expected-other-token",
            "200 OK",
            r#"{"configured":true}"#,
        );
        let err = super::query_setup_configured_from_endpoint(&server_unauth.ws_url, secret)
            .expect_err("unauthorized status must fail");
        assert!(!err.contains(secret), "错误信息不得泄露会话令牌: {err}");

        let server_bad_json =
            spawn_mock_setup_status_server(secret, "200 OK", r#"{"other":true}"#);
        let err = super::query_setup_configured_from_endpoint(&server_bad_json.ws_url, secret)
            .expect_err("missing configured boolean must fail");
        assert!(!err.contains(secret), "错误信息不得泄露会话令牌: {err}");

        let err = super::query_setup_configured_from_endpoint("http://example.com:80", secret)
            .expect_err("non-loopback ws url must fail");
        assert!(!err.contains(secret), "错误信息不得泄露会话令牌: {err}");
    }
}
