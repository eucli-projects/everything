use std::collections::HashMap;
use std::fmt;
use std::io::{Read, Write};
use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use crate::control_server::random_token;

pub(crate) const TEXT_SELECTION_PROTOCOL: &str = "text-selection.actions";
pub(crate) const TEXT_SELECTION_VERSION: &str = "1.0.0";
pub(crate) const TEXT_SELECTION_BASE_PATH: &str = "/fw-services/text-selection.actions/1.0.0";
pub(crate) const ACTION_SEARCH_FILES: &str = "search-files";

const ACTION_PARAM_QUERY: &str = "query";
const MAX_HEADER_BYTES: usize = 64 * 1024;
const MAX_SERVICE_REQUEST_BODY_BYTES: usize = 1 << 20;
const REQUEST_IO_TIMEOUT: Duration = Duration::from_secs(10);
const SHUTDOWN_WAKE_TIMEOUT: Duration = Duration::from_millis(200);
const RESPONSE_DRAIN_TIMEOUT: Duration = Duration::from_millis(100);
const RESPONSE_DRAIN_LIMIT_BYTES: usize = 2 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct SearchExecutionOutcome {
    pub(crate) window_shown: bool,
    pub(crate) window_focused: bool,
    pub(crate) index_configured: bool,
}

pub(crate) type SearchExecutor =
    Arc<dyn Fn(&str) -> Result<SearchExecutionOutcome, String> + Send + Sync>;

#[derive(Clone)]
struct ServiceConnectionInfo {
    base_url: String,
    token: String,
}

impl fmt::Debug for ServiceConnectionInfo {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ServiceConnectionInfo")
            .field("base_url", &self.base_url)
            .field("token", &"<redacted>")
            .finish()
    }
}

impl ServiceConnectionInfo {
    fn to_json(&self) -> serde_json::Value {
        serde_json::json!({
            "transport": "http",
            "baseUrl": self.base_url,
            "auth": {
                "type": "bearer",
                "token": self.token,
            }
        })
    }
}

struct RunningService {
    addr: SocketAddr,
    connection: ServiceConnectionInfo,
    stopped: Arc<AtomicBool>,
    accept_thread: Option<thread::JoinHandle<()>>,
}

#[derive(Default)]
pub(crate) struct TextSelectionServiceState {
    running: Mutex<Option<RunningService>>,
}

impl fmt::Debug for TextSelectionServiceState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let running = self
            .running
            .lock()
            .ok()
            .and_then(|guard| guard.as_ref().map(|svc| svc.connection.clone()));
        f.debug_struct("TextSelectionServiceState")
            .field("running", &running)
            .finish()
    }
}

impl Drop for TextSelectionServiceState {
    fn drop(&mut self) {
        self.stop();
    }
}

impl TextSelectionServiceState {
    pub(crate) fn start(&self, executor: SearchExecutor) -> Result<(), String> {
        self.stop();

        let listener = TcpListener::bind("127.0.0.1:0")
            .map_err(|e| format!("启动划词动作直连服务失败: {e}"))?;
        let addr = listener
            .local_addr()
            .map_err(|e| format!("读取划词动作服务监听地址失败: {e}"))?;
        let token = random_token("everything-tsa");
        let connection = ServiceConnectionInfo {
            base_url: format!("http://127.0.0.1:{}{}", addr.port(), TEXT_SELECTION_BASE_PATH),
            token: token.clone(),
        };
        let stopped = Arc::new(AtomicBool::new(false));
        let stopped_for_loop = Arc::clone(&stopped);

        let accept_thread = thread::Builder::new()
            .name("fw-everything-tsa".to_string())
            .spawn(move || accept_loop(listener, token, executor, stopped_for_loop))
            .map_err(|e| format!("启动划词动作服务线程失败: {e}"))?;

        let mut guard = self
            .running
            .lock()
            .map_err(|_| "划词动作服务状态锁定失败".to_string())?;
        *guard = Some(RunningService {
            addr,
            connection,
            stopped,
            accept_thread: Some(accept_thread),
        });
        Ok(())
    }

    pub(crate) fn stop(&self) {
        let taken = self.running.lock().ok().and_then(|mut guard| guard.take());
        if let Some(mut svc) = taken {
            svc.stopped.store(true, Ordering::Release);
            let _ = TcpStream::connect_timeout(&svc.addr, SHUTDOWN_WAKE_TIMEOUT);
            if let Some(handle) = svc.accept_thread.take() {
                let _ = handle.join();
            }
        }
    }

    pub(crate) fn connection_json(&self) -> Option<serde_json::Value> {
        let guard = self.running.lock().ok()?;
        let svc = guard.as_ref()?;
        if svc.stopped.load(Ordering::Acquire) {
            return None;
        }
        Some(svc.connection.to_json())
    }
}

pub(crate) fn constant_time_eq(a: &str, b: &str) -> bool {
    let left = a.as_bytes();
    let right = b.as_bytes();
    let max_len = left.len().max(right.len());
    let mut diff = (left.len() ^ right.len()) as u8;
    if left.len() != right.len() {
        diff |= 1;
    }
    for idx in 0..max_len {
        let lb = left.get(idx).copied().unwrap_or(0);
        let rb = right.get(idx).copied().unwrap_or(0);
        diff |= lb ^ rb;
    }
    diff == 0
}

pub(crate) fn actions_manifest_json() -> serde_json::Value {
    serde_json::json!({
        "protocol": TEXT_SELECTION_PROTOCOL,
        "version": TEXT_SELECTION_VERSION,
        "actions": [
            {
                "id": ACTION_SEARCH_FILES,
                "name": "搜索文件",
                "description": "唤起 Everything 搜索窗口并提交选中文本作为搜索关键词；无需等待检索结果，若尚未完成首次索引授权则会保留原有授权引导并如实反馈状态。",
                "selectionParam": ACTION_PARAM_QUERY,
                "parameters": [
                    {
                        "name": ACTION_PARAM_QUERY,
                        "label": "搜索关键词",
                        "description": "传递给 Everything 搜索框的关键词文本。",
                        "type": "string",
                        "semantic": "text",
                        "required": true,
                        "valueSource": { "kind": "free" }
                    }
                ],
                "output": {
                    "hasData": true,
                    "textOptional": true,
                    "description": "返回已提交到 Everything 搜索窗口的关键词、窗口展示与聚焦状态，以及索引是否已完成首次配置。",
                    "schema": {
                        "type": "object",
                        "required": ["query", "windowShown", "windowFocused", "indexConfigured"],
                        "additionalProperties": false,
                        "properties": {
                            "query": {
                                "type": "string",
                                "description": "已提交到 Everything 搜索框的关键词"
                            },
                            "windowShown": {
                                "type": "boolean",
                                "description": "是否已实际显示 Everything 主窗口"
                            },
                            "windowFocused": {
                                "type": "boolean",
                                "description": "Everything 主窗口是否已实际获得焦点"
                            },
                            "indexConfigured": {
                                "type": "boolean",
                                "description": "Everything 是否已完成首次索引授权配置；为 false 时仅填入关键词并保持原有授权流程，暂未执行后台检索"
                            }
                        }
                    }
                }
            }
        ]
    })
}

struct ServiceHttpRequest {
    method: String,
    path: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

struct ServiceHttpError {
    status: u16,
    code: &'static str,
    message: String,
    fields: Option<serde_json::Map<String, serde_json::Value>>,
}

impl ServiceHttpError {
    fn new(status: u16, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            code,
            message: message.into(),
            fields: None,
        }
    }

    fn with_field(
        status: u16,
        code: &'static str,
        message: impl Into<String>,
        field: &str,
        reason: impl Into<String>,
    ) -> Self {
        let mut fields = serde_json::Map::new();
        fields.insert(field.to_string(), serde_json::Value::String(reason.into()));
        Self {
            status,
            code,
            message: message.into(),
            fields: Some(fields),
        }
    }

    fn to_response(&self) -> (u16, serde_json::Value) {
        let mut error = serde_json::Map::new();
        error.insert(
            "code".to_string(),
            serde_json::Value::String(self.code.to_string()),
        );
        error.insert(
            "message".to_string(),
            serde_json::Value::String(self.message.clone()),
        );
        if let Some(fields) = &self.fields {
            error.insert(
                "fields".to_string(),
                serde_json::Value::Object(fields.clone()),
            );
        }
        (self.status, serde_json::json!({ "error": error }))
    }
}

fn accept_loop(
    listener: TcpListener,
    token: String,
    executor: SearchExecutor,
    stopped: Arc<AtomicBool>,
) {
    for incoming in listener.incoming() {
        if stopped.load(Ordering::Acquire) {
            break;
        }
        let Ok(stream) = incoming else {
            break;
        };
        if stopped.load(Ordering::Acquire) {
            break;
        }
        let expected_token = token.clone();
        let exec = Arc::clone(&executor);
        let _ = thread::Builder::new()
            .name("fw-everything-tsa-req".to_string())
            .spawn(move || handle_connection(stream, &expected_token, &exec));
    }
}

fn handle_connection(mut stream: TcpStream, expected_token: &str, executor: &SearchExecutor) {
    let _ = stream.set_read_timeout(Some(REQUEST_IO_TIMEOUT));
    let _ = stream.set_write_timeout(Some(REQUEST_IO_TIMEOUT));
    let (status, body) = match read_http_request(&mut stream) {
        Ok(request) => route_request(&request, expected_token, executor)
            .unwrap_or_else(|err| err.to_response()),
        Err(err) => err.to_response(),
    };
    write_json_response(&mut stream, status, &body);
}

fn route_request(
    request: &ServiceHttpRequest,
    expected_token: &str,
    executor: &SearchExecutor,
) -> Result<(u16, serde_json::Value), ServiceHttpError> {
    verify_bearer_auth(request, expected_token)?;
    verify_protocol_headers(request)?;

    let Some(leaf) = request.path.strip_prefix(TEXT_SELECTION_BASE_PATH) else {
        return Err(ServiceHttpError::new(
            404,
            "INVALID_REQUEST",
            "服务端点不存在",
        ));
    };

    match leaf {
        "/actions" => handle_list_actions(request),
        "/options" => handle_query_options(request),
        "/execute" => handle_execute(request, executor),
        _ => Err(ServiceHttpError::new(
            404,
            "INVALID_REQUEST",
            "服务端点不存在",
        )),
    }
}

fn verify_bearer_auth(
    request: &ServiceHttpRequest,
    expected_token: &str,
) -> Result<(), ServiceHttpError> {
    let raw = request
        .headers
        .get("authorization")
        .map(String::as_str)
        .unwrap_or_default()
        .trim();
    let Some((scheme, rest)) = raw.split_once(char::is_whitespace) else {
        return Err(ServiceHttpError::new(
            401,
            "UNAUTHORIZED",
            "缺少有效的 Bearer 业务访问令牌",
        ));
    };
    if !scheme.eq_ignore_ascii_case("bearer") {
        return Err(ServiceHttpError::new(
            401,
            "UNAUTHORIZED",
            "缺少有效的 Bearer 业务访问令牌",
        ));
    }
    let provided = rest.trim();
    if !constant_time_eq(provided, expected_token) {
        return Err(ServiceHttpError::new(
            401,
            "UNAUTHORIZED",
            "业务访问令牌无效",
        ));
    }
    Ok(())
}

fn verify_protocol_headers(request: &ServiceHttpRequest) -> Result<(), ServiceHttpError> {
    if let Some(protocol) = request.headers.get("x-fw-protocol") {
        if !protocol.trim().is_empty() && protocol.trim() != TEXT_SELECTION_PROTOCOL {
            return Err(ServiceHttpError::new(
                400,
                "INVALID_REQUEST",
                "X-FW-Protocol 请求头与当前服务协议不匹配",
            ));
        }
    }
    if let Some(version) = request.headers.get("x-fw-protocol-version") {
        if !version.trim().is_empty() && version.trim() != TEXT_SELECTION_VERSION {
            return Err(ServiceHttpError::new(
                400,
                "INVALID_REQUEST",
                "X-FW-Protocol-Version 请求头与当前服务版本不匹配",
            ));
        }
    }
    Ok(())
}

fn handle_list_actions(
    request: &ServiceHttpRequest,
) -> Result<(u16, serde_json::Value), ServiceHttpError> {
    if request.method != "GET" {
        return Err(ServiceHttpError::new(
            405,
            "INVALID_REQUEST",
            "仅支持 GET 查询动作清单",
        ));
    }
    Ok((200, actions_manifest_json()))
}

fn handle_query_options(
    request: &ServiceHttpRequest,
) -> Result<(u16, serde_json::Value), ServiceHttpError> {
    if request.method != "POST" {
        return Err(ServiceHttpError::new(
            405,
            "INVALID_REQUEST",
            "仅支持 POST 查询动态选项",
        ));
    }
    let body = parse_json_object(&request.body)?;
    let action_id = required_non_empty_field(&body, "actionId")?;
    let parameter = required_non_empty_field(&body, "parameter")?;

    if action_id != ACTION_SEARCH_FILES {
        return Err(ServiceHttpError::new(
            404,
            "ACTION_NOT_FOUND",
            format!("未知划词动作: {action_id}"),
        ));
    }
    if parameter == ACTION_PARAM_QUERY {
        return Err(ServiceHttpError::with_field(
            400,
            "OPTIONS_NOT_DYNAMIC",
            "参数 query 不支持动态选项查询",
            ACTION_PARAM_QUERY,
            "该参数不是动态选项",
        ));
    }
    Err(ServiceHttpError::new(
        404,
        "PARAMETER_NOT_FOUND",
        format!("未知动作参数: {parameter}"),
    ))
}

fn handle_execute(
    request: &ServiceHttpRequest,
    executor: &SearchExecutor,
) -> Result<(u16, serde_json::Value), ServiceHttpError> {
    if request.method != "POST" {
        return Err(ServiceHttpError::new(
            405,
            "INVALID_REQUEST",
            "仅支持 POST 执行动作",
        ));
    }
    let body = parse_json_object(&request.body)?;
    let action_id = required_non_empty_field(&body, "actionId")?;
    if action_id != ACTION_SEARCH_FILES {
        return Err(ServiceHttpError::new(
            404,
            "ACTION_NOT_FOUND",
            format!("未知划词动作: {action_id}"),
        ));
    }

    validate_optional_timeout_ms(&body)?;
    let query = parse_search_query_arguments(&body)?;
    let outcome = executor(&query).map_err(|err| {
        ServiceHttpError::new(
            500,
            "INTERNAL_ERROR",
            format!("唤起 Everything 搜索窗口并提交关键词失败: {err}"),
        )
    })?;

    Ok((
        200,
        serde_json::json!({
            "status": "completed",
            "text": format_execute_summary(&query, outcome),
            "data": {
                "query": query,
                "windowShown": outcome.window_shown,
                "windowFocused": outcome.window_focused,
                "indexConfigured": outcome.index_configured
            }
        }),
    ))
}

fn format_execute_summary(query: &str, outcome: SearchExecutionOutcome) -> String {
    match (
        outcome.window_shown,
        outcome.window_focused,
        outcome.index_configured,
    ) {
        (true, true, true) => format!("已唤起 Everything 搜索窗口并提交关键词：{query}"),
        (true, false, true) => {
            format!("已唤起 Everything 搜索窗口（未获得焦点）并提交关键词：{query}")
        }
        (true, true, false) => format!(
            "已唤起 Everything 搜索窗口并填入关键词：{query}；尚未完成首次索引授权，暂未执行检索"
        ),
        (true, false, false) => format!(
            "已唤起 Everything 搜索窗口（未获得焦点）并填入关键词：{query}；尚未完成首次索引授权，暂未执行检索"
        ),
        (false, _, true) => {
            format!("已向 Everything 提交关键词：{query}，但未能确认主窗口已显示")
        }
        (false, _, false) => format!(
            "已向 Everything 填入关键词：{query}，但未能确认主窗口已显示；尚未完成首次索引授权，暂未执行检索"
        ),
    }
}

fn parse_json_object(
    body: &[u8],
) -> Result<serde_json::Map<String, serde_json::Value>, ServiceHttpError> {
    let value: serde_json::Value = serde_json::from_slice(body)
        .map_err(|_| ServiceHttpError::new(400, "INVALID_REQUEST", "请求 JSON 格式不合法"))?;
    value
        .as_object()
        .cloned()
        .ok_or_else(|| ServiceHttpError::new(400, "INVALID_REQUEST", "请求体必须是 JSON 对象"))
}

fn required_non_empty_field<'a>(
    obj: &'a serde_json::Map<String, serde_json::Value>,
    field: &str,
) -> Result<&'a str, ServiceHttpError> {
    obj.get(field)
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .ok_or_else(|| {
            ServiceHttpError::new(400, "INVALID_REQUEST", format!("缺少必填字段 {field}"))
        })
}

fn validate_optional_timeout_ms(
    body: &serde_json::Map<String, serde_json::Value>,
) -> Result<(), ServiceHttpError> {
    let Some(raw) = body.get("timeoutMs") else {
        return Ok(());
    };
    if raw.is_null() {
        return Ok(());
    }
    if raw.as_u64().is_some_and(|ms| ms > 0) {
        return Ok(());
    }
    Err(ServiceHttpError::with_field(
        400,
        "INVALID_ARGUMENT",
        "timeoutMs 必须是正整数毫秒",
        "timeoutMs",
        "timeoutMs 必须是正整数毫秒",
    ))
}

fn parse_search_query_arguments(
    body: &serde_json::Map<String, serde_json::Value>,
) -> Result<String, ServiceHttpError> {
    let Some(args) = body.get("arguments").and_then(|v| v.as_object()) else {
        return Err(ServiceHttpError::with_field(
            400,
            "INVALID_ARGUMENT",
            "缺少 arguments 参数对象",
            ACTION_PARAM_QUERY,
            "搜索关键词不能为空",
        ));
    };

    for key in args.keys() {
        if key != ACTION_PARAM_QUERY {
            return Err(ServiceHttpError::with_field(
                400,
                "INVALID_ARGUMENT",
                format!("动作 search-files 不接受未声明的参数: {key}"),
                key,
                "未声明的参数",
            ));
        }
    }

    let Some(raw_query) = args.get(ACTION_PARAM_QUERY) else {
        return Err(ServiceHttpError::with_field(
            400,
            "INVALID_ARGUMENT",
            "搜索关键词不能为空",
            ACTION_PARAM_QUERY,
            "搜索关键词不能为空",
        ));
    };
    if raw_query.is_null() {
        return Err(ServiceHttpError::with_field(
            400,
            "INVALID_ARGUMENT",
            "搜索关键词不能为空",
            ACTION_PARAM_QUERY,
            "搜索关键词不能为空",
        ));
    }
    let Some(query_str) = raw_query.as_str() else {
        return Err(ServiceHttpError::with_field(
            400,
            "INVALID_ARGUMENT",
            "query 必须是字符串",
            ACTION_PARAM_QUERY,
            "query 必须是字符串",
        ));
    };
    let trimmed = query_str.trim();
    if trimmed.is_empty() {
        return Err(ServiceHttpError::with_field(
            400,
            "INVALID_ARGUMENT",
            "搜索关键词不能为空",
            ACTION_PARAM_QUERY,
            "搜索关键词不能为空",
        ));
    }
    Ok(trimmed.to_string())
}

fn read_http_request(stream: &mut TcpStream) -> Result<ServiceHttpRequest, ServiceHttpError> {
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 2048];
    let header_end = loop {
        let n = stream
            .read(&mut chunk)
            .map_err(|_| ServiceHttpError::new(400, "INVALID_REQUEST", "读取请求失败"))?;
        if n == 0 {
            return Err(ServiceHttpError::new(400, "INVALID_REQUEST", "请求为空"));
        }
        buffer.extend_from_slice(&chunk[..n]);
        if let Some(end) = find_header_end(&buffer) {
            break end;
        }
        if buffer.len() > MAX_HEADER_BYTES {
            return Err(ServiceHttpError::new(
                400,
                "INVALID_REQUEST",
                "请求头超过大小限制",
            ));
        }
    };

    let (method, path, headers) = parse_request_head(&buffer[..header_end])?;
    let initial_body = buffer[header_end..].to_vec();
    let body = read_request_body(stream, &headers, initial_body)?;

    Ok(ServiceHttpRequest {
        method,
        path,
        headers,
        body,
    })
}

fn parse_request_head(
    head_bytes: &[u8],
) -> Result<(String, String, HashMap<String, String>), ServiceHttpError> {
    let header_text = String::from_utf8_lossy(head_bytes);
    let mut lines = header_text.split("\r\n");
    let request_line = lines.next().unwrap_or_default();
    let mut parts = request_line.split_whitespace();
    let method = parts
        .next()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ServiceHttpError::new(400, "INVALID_REQUEST", "请求行缺少方法"))?
        .to_string();
    let target = parts
        .next()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ServiceHttpError::new(400, "INVALID_REQUEST", "请求行缺少路径"))?;
    let path = target
        .split_once('?')
        .map_or(target, |(p, _)| p)
        .to_string();

    let mut headers = HashMap::new();
    for line in lines {
        let Some((key, value)) = line.split_once(':') else {
            continue;
        };
        headers.insert(key.trim().to_ascii_lowercase(), value.trim().to_string());
    }
    Ok((method, path, headers))
}

fn read_request_body(
    stream: &mut TcpStream,
    headers: &HashMap<String, String>,
    initial: Vec<u8>,
) -> Result<Vec<u8>, ServiceHttpError> {
    let is_chunked = headers
        .get("transfer-encoding")
        .is_some_and(|v| v.to_ascii_lowercase().contains("chunked"));
    if is_chunked {
        return read_chunked_body(stream, initial);
    }

    let content_length = match headers.get("content-length") {
        None => 0usize,
        Some(raw) => raw.parse::<usize>().map_err(|_| {
            ServiceHttpError::new(400, "INVALID_REQUEST", "Content-Length 格式不合法")
        })?,
    };
    if content_length > MAX_SERVICE_REQUEST_BODY_BYTES {
        return Err(ServiceHttpError::new(
            400,
            "INVALID_REQUEST",
            "请求体超过 1 MiB 大小限制",
        ));
    }

    let mut body = initial;
    let mut buf = [0u8; 4096];
    while body.len() < content_length {
        let n = stream
            .read(&mut buf)
            .map_err(|_| ServiceHttpError::new(400, "INVALID_REQUEST", "读取请求体失败"))?;
        if n == 0 {
            return Err(ServiceHttpError::new(
                400,
                "INVALID_REQUEST",
                "请求体在到达 Content-Length 前提前结束",
            ));
        }
        body.extend_from_slice(&buf[..n]);
    }
    body.truncate(content_length);
    Ok(body)
}

fn read_chunked_body(stream: &mut TcpStream, mut raw: Vec<u8>) -> Result<Vec<u8>, ServiceHttpError> {
    let mut decoded = Vec::new();
    let mut cursor = 0usize;
    loop {
        let line_end = read_until_crlf(stream, &mut raw, cursor)?;
        let size_line = std::str::from_utf8(&raw[cursor..line_end])
            .map_err(|_| ServiceHttpError::new(400, "INVALID_REQUEST", "分块编码头非法"))?;
        let size_hex = size_line.split(';').next().unwrap_or_default().trim();
        let chunk_len = usize::from_str_radix(size_hex, 16)
            .map_err(|_| ServiceHttpError::new(400, "INVALID_REQUEST", "分块大小格式不合法"))?;
        cursor = line_end + 2;

        if chunk_len == 0 {
            return Ok(decoded);
        }
        if decoded.len().saturating_add(chunk_len) > MAX_SERVICE_REQUEST_BODY_BYTES {
            return Err(ServiceHttpError::new(
                400,
                "INVALID_REQUEST",
                "分块请求体超过 1 MiB 大小限制",
            ));
        }
        let needed = cursor.saturating_add(chunk_len).saturating_add(2);
        read_at_least(stream, &mut raw, needed)?;
        decoded.extend_from_slice(&raw[cursor..cursor + chunk_len]);
        if &raw[cursor + chunk_len..cursor + chunk_len + 2] != b"\r\n" {
            return Err(ServiceHttpError::new(
                400,
                "INVALID_REQUEST",
                "分块编码结尾缺少 CRLF",
            ));
        }
        cursor += chunk_len + 2;
    }
}

fn read_until_crlf(
    stream: &mut TcpStream,
    raw: &mut Vec<u8>,
    start: usize,
) -> Result<usize, ServiceHttpError> {
    let mut buf = [0u8; 2048];
    loop {
        if let Some(pos) = raw[start..].windows(2).position(|w| w == b"\r\n") {
            return Ok(start + pos);
        }
        if raw.len().saturating_sub(start) > MAX_HEADER_BYTES {
            return Err(ServiceHttpError::new(
                400,
                "INVALID_REQUEST",
                "分块编码行过长",
            ));
        }
        let n = stream
            .read(&mut buf)
            .map_err(|_| ServiceHttpError::new(400, "INVALID_REQUEST", "读取分块数据失败"))?;
        if n == 0 {
            return Err(ServiceHttpError::new(
                400,
                "INVALID_REQUEST",
                "分块请求体不完整",
            ));
        }
        raw.extend_from_slice(&buf[..n]);
    }
}

fn read_at_least(
    stream: &mut TcpStream,
    raw: &mut Vec<u8>,
    target_len: usize,
) -> Result<(), ServiceHttpError> {
    let mut buf = [0u8; 4096];
    while raw.len() < target_len {
        let n = stream
            .read(&mut buf)
            .map_err(|_| ServiceHttpError::new(400, "INVALID_REQUEST", "读取分块数据失败"))?;
        if n == 0 {
            return Err(ServiceHttpError::new(
                400,
                "INVALID_REQUEST",
                "分块请求体提前结束",
            ));
        }
        raw.extend_from_slice(&buf[..n]);
    }
    Ok(())
}

fn find_header_end(buffer: &[u8]) -> Option<usize> {
    buffer
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .map(|i| i + 4)
}

fn write_json_response(stream: &mut TcpStream, status: u16, body: &serde_json::Value) {
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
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
    // 半关闭写端并短暂排空客户端尚未发送完的请求体，避免提前返回 4xx 时触发 TCP RST 丢失响应。
    let _ = stream.shutdown(Shutdown::Write);
    let _ = stream.set_read_timeout(Some(RESPONSE_DRAIN_TIMEOUT));
    let mut drain_buf = [0u8; 8192];
    let mut drained = 0usize;
    while drained < RESPONSE_DRAIN_LIMIT_BYTES {
        match stream.read(&mut drain_buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => drained = drained.saturating_add(n),
        }
    }
}

#[cfg(test)]
#[path = "text_selection_service_test.rs"]
mod text_selection_service_test;
