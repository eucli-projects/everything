use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::Manager;

use crate::backend_sidecar::BackendState;
use crate::fw_window::{apply_control_action, FwWindowState};
use crate::text_selection_service::{
    constant_time_eq, TextSelectionServiceState, TEXT_SELECTION_PROTOCOL, TEXT_SELECTION_VERSION,
};

pub(crate) const EVERYTHING_APP_ID: &str = "everything";
const FW_CONTROL_SERVER_ID: &str = "fw-control";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AppCommandDescriptor {
    pub(crate) id: &'static str,
    pub(crate) title: &'static str,
}

#[derive(Clone, Serialize)]
pub(crate) struct ControlEndpoint {
    pub(crate) url: String,
    pub(crate) token: String,
}

pub(crate) struct ControlServerConfig {
    pub(crate) name: &'static str,
    pub(crate) app_id: &'static str,
    pub(crate) server_id: &'static str,
    pub(crate) bind_addr: &'static str,
    pub(crate) token: String,
    pub(crate) announce_to_stdout: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ControlClientResponse {
    ok: bool,
    app_id: Option<String>,
    server_id: Option<String>,
    protocol_version: Option<u32>,
}

struct ControlRequest {
    method: String,
    path: String,
    token: String,
    body: Vec<u8>,
}

pub(crate) fn available_commands() -> Vec<AppCommandDescriptor> {
    vec![
        AppCommandDescriptor {
            id: "open-search",
            title: "打开 Everything 搜索",
        },
        AppCommandDescriptor {
            id: "focus-query",
            title: "聚焦搜索框",
        },
        AppCommandDescriptor {
            id: "show-setup",
            title: "打开 Everything 设置",
        },
    ]
}

pub(crate) fn random_token(prefix: &str) -> String {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).expect("failed to generate Everything app token");
    format!("{prefix}-{}", hex_token(&bytes))
}

fn hex_token(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

pub(crate) fn start_control_server(
    app: tauri::AppHandle,
    window_state: Arc<FwWindowState>,
    config: ControlServerConfig,
) -> Result<ControlEndpoint, String> {
    let listener =
        TcpListener::bind(config.bind_addr).map_err(|e| format!("启动{}失败: {e}", config.name))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("读取{}端口失败: {e}", config.name))?
        .port();

    let endpoint = ControlEndpoint {
        url: format!("http://127.0.0.1:{port}"),
        token: config.token,
    };

    if config.announce_to_stdout {
        write_stdout_json_line(serde_json::json!({
            "type": "fw-app-control-ready",
            "control": {
                "mode": "http",
                "url": endpoint.url,
                "token": endpoint.token,
                "appId": config.app_id,
                "serverId": config.server_id,
                "protocolVersion": 1
            }
        }));
    }

    let expected_token = endpoint.token.clone();
    let server_name = config.name;
    let app_id = config.app_id;
    let server_id = config.server_id;
    thread::Builder::new()
        .name(server_name.to_string())
        .spawn(move || {
            for stream in listener.incoming() {
                match stream {
                    Ok(stream) => handle_control_connection(
                        stream,
                        &app,
                        &window_state,
                        &expected_token,
                        app_id,
                        server_id,
                    ),
                    Err(error) => {
                        eprintln!("[everything] {} connection failed: {error}", server_name);
                        break;
                    }
                }
            }
        })
        .map_err(|e| format!("启动{}线程失败: {e}", config.name))?;

    Ok(endpoint)
}

pub(crate) fn post_control_request(
    addr: &str,
    token: &str,
    action: &str,
    command: Option<&str>,
    expected_app_id: &str,
    expected_server_id: &str,
) -> bool {
    let mut body = serde_json::json!({ "action": action });
    if let Some(command) = command.map(str::trim).filter(|value| !value.is_empty()) {
        body["command"] = serde_json::Value::String(command.to_string());
    }

    let body = body.to_string();
    let request = format!(
        "POST /control HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nX-FW-Control-Token: {token}\r\nConnection: close\r\n\r\n{}",
        body.len(),
        body,
    );

    let Ok(mut stream) = TcpStream::connect(addr) else {
        return false;
    };
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }

    let mut response = Vec::new();
    if stream.read_to_end(&mut response).is_err() {
        return false;
    }
    let response = String::from_utf8_lossy(&response);
    if !response.starts_with("HTTP/1.1 200") {
        return false;
    }
    let Some((_, body)) = response.split_once("\r\n\r\n") else {
        return false;
    };
    control_response_matches(body, expected_app_id, expected_server_id)
}

fn handle_control_connection(
    mut stream: TcpStream,
    app: &tauri::AppHandle,
    window_state: &FwWindowState,
    expected_token: &str,
    app_id: &str,
    server_id: &str,
) {
    let request = match read_control_request(&mut stream) {
        Ok(request) => request,
        Err(error) => {
            write_control_response(
                &mut stream,
                400,
                serde_json::json!({ "ok": false, "error": error }),
            );
            return;
        }
    };

    let (status, body) = dispatch_control_request(
        &request,
        expected_token,
        app_id,
        server_id,
        |protocol, version| lookup_app_service_connection(app, protocol, version),
        |action, command| apply_control_action(app, window_state, action, command),
    );
    write_control_response(&mut stream, status, body);
}

fn lookup_app_service_connection(
    app: &tauri::AppHandle,
    protocol: &str,
    version: &str,
) -> Option<serde_json::Value> {
    if protocol != TEXT_SELECTION_PROTOCOL || version != TEXT_SELECTION_VERSION {
        return None;
    }
    let backend_state = app.state::<Arc<BackendState>>();
    if !backend_state.inner().is_ready() {
        return None;
    }
    let text_selection_state = app.state::<Arc<TextSelectionServiceState>>();
    text_selection_state.inner().connection_json()
}

fn dispatch_control_request(
    request: &ControlRequest,
    expected_token: &str,
    app_id: &str,
    server_id: &str,
    lookup_service: impl FnOnce(&str, &str) -> Option<serde_json::Value>,
    apply_window: impl FnOnce(&str, Option<&str>) -> Result<(), String>,
) -> (u16, serde_json::Value) {
    if request.path != "/control" {
        return (
            404,
            serde_json::json!({ "ok": false, "error": "控制入口不存在" }),
        );
    }
    if request.method != "POST" {
        return (
            405,
            serde_json::json!({ "ok": false, "error": "控制入口只接受 POST" }),
        );
    }
    if !constant_time_eq(&request.token, expected_token) {
        return (
            401,
            serde_json::json!({ "ok": false, "error": "控制令牌无效" }),
        );
    }

    let Ok(value) = serde_json::from_slice::<serde_json::Value>(&request.body) else {
        return (
            400,
            serde_json::json!({ "ok": false, "error": "控制请求格式错误" }),
        );
    };
    let Some(obj) = value.as_object() else {
        return (
            400,
            serde_json::json!({ "ok": false, "error": "控制请求格式错误" }),
        );
    };
    let action = obj
        .get("action")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .unwrap_or("show");
    let command = obj.get("command").and_then(|v| v.as_str());

    if action == "describeHostShortcuts" {
        return (
            200,
            serde_json::json!({
                "ok": true,
                "appId": app_id,
                "serverId": server_id,
                "protocolVersion": 1,
                "hostShortcuts": available_commands()
            }),
        );
    }

    if action == "getServiceConnection" {
        return resolve_service_connection_reply(server_id, &value, lookup_service);
    }

    match apply_window(action, command) {
        Ok(()) => (
            200,
            serde_json::json!({
                "ok": true,
                "appId": app_id,
                "serverId": server_id,
                "protocolVersion": 1
            }),
        ),
        Err(error) => (400, serde_json::json!({ "ok": false, "error": error })),
    }
}

fn resolve_service_connection_reply(
    server_id: &str,
    payload: &serde_json::Value,
    lookup: impl FnOnce(&str, &str) -> Option<serde_json::Value>,
) -> (u16, serde_json::Value) {
    if server_id != FW_CONTROL_SERVER_ID {
        return (
            403,
            serde_json::json!({
                "error": {
                    "code": "FW_APP_SERVICE_UNAVAILABLE",
                    "message": "仅宿主控制通道允许获取业务服务连接信息"
                }
            }),
        );
    }

    let protocol = payload
        .get("protocol")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|v| !v.is_empty());
    let version = payload
        .get("version")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|v| !v.is_empty());
    let (Some(protocol), Some(version)) = (protocol, version) else {
        return (
            502,
            serde_json::json!({
                "error": {
                    "code": "FW_APP_CONNECTION_INFO_FAILED",
                    "message": "getServiceConnection 缺少有效的 protocol 或 version 字段"
                }
            }),
        );
    };

    if protocol != TEXT_SELECTION_PROTOCOL || version != TEXT_SELECTION_VERSION {
        return (
            503,
            serde_json::json!({
                "error": {
                    "code": "FW_APP_SERVICE_UNAVAILABLE",
                    "message": format!("Everything 未提供服务 {protocol}@{version}")
                }
            }),
        );
    }

    match lookup(protocol, version) {
        Some(connection) if connection.is_object() => {
            (200, serde_json::json!({ "connection": connection }))
        }
        _ => (
            503,
            serde_json::json!({
                "error": {
                    "code": "FW_APP_SERVICE_NOT_READY",
                    "message": "Everything 业务服务尚未就绪"
                }
            }),
        ),
    }
}

fn control_response_matches(body: &str, expected_app_id: &str, expected_server_id: &str) -> bool {
    let Ok(value) = serde_json::from_str::<ControlClientResponse>(body) else {
        return false;
    };
    value.ok
        && value.protocol_version == Some(1)
        && value.app_id.as_deref() == Some(expected_app_id)
        && value.server_id.as_deref() == Some(expected_server_id)
}

fn read_control_request(stream: &mut TcpStream) -> Result<ControlRequest, String> {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));

    let mut buffer = Vec::new();
    let mut chunk = [0u8; 1024];
    let header_end = loop {
        let n = stream
            .read(&mut chunk)
            .map_err(|e| format!("读取控制请求失败: {e}"))?;
        if n == 0 {
            return Err("控制请求为空".to_string());
        }
        buffer.extend_from_slice(&chunk[..n]);
        if let Some(end) = find_header_end(&buffer) {
            break end;
        }
        if buffer.len() > 64 * 1024 {
            return Err("控制请求头过大".to_string());
        }
    };

    let header = String::from_utf8_lossy(&buffer[..header_end]);
    let mut lines = header.split("\r\n");
    let request_line = lines.next().unwrap_or_default();
    let mut request_parts = request_line.split_whitespace();
    let method = request_parts.next().unwrap_or_default().to_string();
    let path = request_parts.next().unwrap_or_default().to_string();

    let mut content_length = 0usize;
    let mut token = String::new();
    for line in lines {
        let Some((key, value)) = line.split_once(':') else {
            continue;
        };
        let key = key.trim();
        let value = value.trim();
        if key.eq_ignore_ascii_case("content-length") {
            content_length = value.parse::<usize>().unwrap_or(0);
        }
        if key.eq_ignore_ascii_case("x-fw-control-token") {
            token = value.to_string();
        }
    }

    let mut body = buffer[header_end..].to_vec();
    while body.len() < content_length {
        let n = stream
            .read(&mut chunk)
            .map_err(|e| format!("读取控制请求体失败: {e}"))?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..n]);
    }
    body.truncate(content_length);

    Ok(ControlRequest {
        method,
        path,
        token,
        body,
    })
}

fn find_header_end(buffer: &[u8]) -> Option<usize> {
    buffer
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .map(|i| i + 4)
}

fn write_control_response(stream: &mut TcpStream, status: u16, body: serde_json::Value) {
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        _ => "Internal Server Error",
    };
    let payload = body.to_string();
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        payload.len(),
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(payload.as_bytes());
    let _ = stream.flush();
}

fn write_stdout_json_line(value: serde_json::Value) {
    let mut out = std::io::stdout();
    let _ = writeln!(out, "{}", value);
    let _ = out.flush();
}

#[cfg(test)]
mod tests {
    use super::*;

    fn control_req(method: &str, path: &str, token: &str, body: &str) -> ControlRequest {
        ControlRequest {
            method: method.to_string(),
            path: path.to_string(),
            token: token.to_string(),
            body: body.as_bytes().to_vec(),
        }
    }

    #[test]
    fn available_commands_contains_only_host_shortcuts() {
        let commands = available_commands();
        let ids: Vec<&str> = commands.iter().map(|c| c.id).collect();
        assert_eq!(ids, vec!["open-search", "focus-query", "show-setup"]);
        let serialized = serde_json::to_value(&commands).expect("serialize commands");
        let list = serialized.as_array().expect("commands array");
        for item in list {
            assert!(item.get("kind").is_none(), "宿主快捷命令不含旧 kind 字段");
            assert!(
                item.get("configFields").is_none(),
                "宿主快捷命令不含旧 configFields 字段"
            );
        }
    }

    #[test]
    fn get_service_connection_returns_connection_when_ready() {
        let expected = serde_json::json!({
            "transport": "http",
            "baseUrl": "http://127.0.0.1:41234/fw-services/text-selection.actions/1.0.0",
            "auth": { "type": "bearer", "token": "everything-tsa-test" }
        });
        let (status, body) = resolve_service_connection_reply(
            FW_CONTROL_SERVER_ID,
            &serde_json::json!({
                "action": "getServiceConnection",
                "protocol": "text-selection.actions",
                "version": "1.0.0"
            }),
            |protocol, version| {
                assert_eq!(protocol, "text-selection.actions");
                assert_eq!(version, "1.0.0");
                Some(expected.clone())
            },
        );
        assert_eq!(status, 200);
        assert_eq!(body["connection"], expected);
        assert!(body.get("error").is_none());
    }

    #[test]
    fn get_service_connection_returns_not_ready_without_connection_key() {
        let (status, body) = resolve_service_connection_reply(
            FW_CONTROL_SERVER_ID,
            &serde_json::json!({
                "action": "getServiceConnection",
                "protocol": "text-selection.actions",
                "version": "1.0.0"
            }),
            |_, _| None,
        );
        assert_eq!(status, 503);
        assert_eq!(body["error"]["code"], "FW_APP_SERVICE_NOT_READY");
        assert!(body.get("connection").is_none());
    }

    #[test]
    fn get_service_connection_rejects_unsupported_protocol_or_version() {
        for (protocol, version) in [
            ("text-selection.actions", "2.0.0"),
            ("filesystem.search", "1.0.0"),
        ] {
            let (status, body) = resolve_service_connection_reply(
                FW_CONTROL_SERVER_ID,
                &serde_json::json!({
                    "action": "getServiceConnection",
                    "protocol": protocol,
                    "version": version
                }),
                |_, _| panic!("不支持的协议版本不应触发后台查询"),
            );
            assert_eq!(status, 503);
            assert_eq!(body["error"]["code"], "FW_APP_SERVICE_UNAVAILABLE");
            assert!(body.get("connection").is_none());
        }
    }

    #[test]
    fn get_service_connection_rejects_single_instance_channel() {
        let (status, body) = resolve_service_connection_reply(
            "single-instance",
            &serde_json::json!({
                "action": "getServiceConnection",
                "protocol": "text-selection.actions",
                "version": "1.0.0"
            }),
            |_, _| panic!("single-instance 通道不得返回业务服务连接"),
        );
        assert_eq!(status, 403);
        assert_eq!(body["error"]["code"], "FW_APP_SERVICE_UNAVAILABLE");
        assert!(body.get("connection").is_none());
    }

    #[test]
    fn get_service_connection_rejects_missing_protocol_fields() {
        for payload in [
            serde_json::json!({ "action": "getServiceConnection" }),
            serde_json::json!({ "action": "getServiceConnection", "protocol": "text-selection.actions" }),
            serde_json::json!({ "action": "getServiceConnection", "protocol": " ", "version": "1.0.0" }),
        ] {
            let (status, body) = resolve_service_connection_reply(
                FW_CONTROL_SERVER_ID,
                &payload,
                |_, _| panic!("缺少字段不应触发查询"),
            );
            assert_eq!(status, 502);
            assert_eq!(body["error"]["code"], "FW_APP_CONNECTION_INFO_FAILED");
        }
    }

    #[test]
    fn control_dispatch_preserves_host_shortcuts_and_window_actions_and_retires_legacy_actions() {
        // 鉴权与路由校验
        let (status, _) = dispatch_control_request(
            &control_req("POST", "/control", "wrong", r#"{"action":"show"}"#),
            "expected",
            EVERYTHING_APP_ID,
            FW_CONTROL_SERVER_ID,
            |_, _| None,
            |_, _| Ok(()),
        );
        assert_eq!(status, 401);

        let (status, _) = dispatch_control_request(
            &control_req("GET", "/control", "expected", "{}"),
            "expected",
            EVERYTHING_APP_ID,
            FW_CONTROL_SERVER_ID,
            |_, _| None,
            |_, _| Ok(()),
        );
        assert_eq!(status, 405);

        let (status, _) = dispatch_control_request(
            &control_req("POST", "/unknown", "expected", "{}"),
            "expected",
            EVERYTHING_APP_ID,
            FW_CONTROL_SERVER_ID,
            |_, _| None,
            |_, _| Ok(()),
        );
        assert_eq!(status, 404);

        let (status, _) = dispatch_control_request(
            &control_req("POST", "/control", "expected", "not-json"),
            "expected",
            EVERYTHING_APP_ID,
            FW_CONTROL_SERVER_ID,
            |_, _| None,
            |_, _| Ok(()),
        );
        assert_eq!(status, 400);

        // describeHostShortcuts 保留
        let (status, body) = dispatch_control_request(
            &control_req(
                "POST",
                "/control",
                "expected",
                r#"{"action":"describeHostShortcuts"}"#,
            ),
            "expected",
            EVERYTHING_APP_ID,
            FW_CONTROL_SERVER_ID,
            |_, _| None,
            |_, _| panic!("describeHostShortcuts 不应触发窗口动作"),
        );
        assert_eq!(status, 200);
        assert_eq!(body["ok"], true);
        let shortcuts = body["hostShortcuts"]
            .as_array()
            .expect("hostShortcuts array");
        assert_eq!(shortcuts.len(), 3);

        // 旧能力动作与旧 publish 控制动作彻底退役（均不得被受理）
        for retired_payload in [
            r#"{"action":"describeCapabilities"}"#,
            r#"{"action":"invokeCapability","capabilityId":"publish-search","input":"abc"}"#,
            r#"{"action":"queryCapabilityOptions","capabilityId":"publish-search"}"#,
            r#"{"action":"publish","searchQuery":"abc"}"#,
        ] {
            let (status, body) = dispatch_control_request(
                &control_req("POST", "/control", "expected", retired_payload),
                "expected",
                EVERYTHING_APP_ID,
                FW_CONTROL_SERVER_ID,
                |_, _| None,
                |action, _| Err(format!("未知窗口指令: {action}")),
            );
            assert_eq!(status, 400, "旧动作 {retired_payload} 必须返回 400");
            assert_eq!(body["ok"], false);
        }

        // 常规窗口动作保留
        let (status, body) = dispatch_control_request(
            &control_req(
                "POST",
                "/control",
                "expected",
                r#"{"action":"show","command":"focus-query"}"#,
            ),
            "expected",
            EVERYTHING_APP_ID,
            FW_CONTROL_SERVER_ID,
            |_, _| None,
            |action, command| {
                assert_eq!(action, "show");
                assert_eq!(command, Some("focus-query"));
                Ok(())
            },
        );
        assert_eq!(status, 200);
        assert_eq!(body["ok"], true);
    }
}
