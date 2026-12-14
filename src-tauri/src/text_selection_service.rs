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
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpStream;
    use std::sync::Mutex;
    use std::thread;
    use std::time::Duration;

    struct RawHttpResponse {
        status: u16,
        content_type: String,
        body: String,
    }

    fn parse_base_url_addr_and_prefix(base_url: &str) -> (String, String) {
        let stripped = base_url
            .strip_prefix("http://")
            .expect("baseUrl must start with http://");
        let (addr, path) = stripped
            .split_once('/')
            .expect("baseUrl must contain path prefix");
        (addr.to_string(), format!("/{path}"))
    }

    fn send_raw_http(addr: &str, raw_request: &str) -> RawHttpResponse {
        let mut stream = TcpStream::connect(addr).expect("connect loopback service");
        stream
            .set_write_timeout(Some(Duration::from_secs(3)))
            .expect("set write timeout");
        stream
            .set_read_timeout(Some(Duration::from_secs(3)))
            .expect("set read timeout");
        stream
            .write_all(raw_request.as_bytes())
            .expect("write raw http request");
        stream.flush().expect("flush raw http request");

        let mut buf = Vec::new();
        stream
            .read_to_end(&mut buf)
            .expect("read raw http response");
        let text = String::from_utf8(buf).expect("response must be valid utf-8");
        let (head, body) = text
            .split_once("\r\n\r\n")
            .expect("response must have header/body separator");
        let mut lines = head.split("\r\n");
        let status_line = lines.next().expect("status line");
        let status = status_line
            .split_whitespace()
            .nth(1)
            .expect("status code")
            .parse::<u16>()
            .expect("numeric status code");
        let mut content_type = String::new();
        let mut content_length = None;
        for line in lines {
            if let Some((k, v)) = line.split_once(':') {
                if k.trim().eq_ignore_ascii_case("content-type") {
                    content_type = v.trim().to_string();
                } else if k.trim().eq_ignore_ascii_case("content-length") {
                    content_length = v.trim().parse::<usize>().ok();
                }
            }
        }
        if let Some(expected_len) = content_length {
            assert_eq!(
                body.len(),
                expected_len,
                "Content-Length 必须与响应字节数精确一致"
            );
        }
        RawHttpResponse {
            status,
            content_type,
            body: body.to_string(),
        }
    }

    fn send_service_json(
        addr: &str,
        method: &str,
        path: &str,
        auth_header: Option<&str>,
        extra_headers: &[(&str, &str)],
        body: Option<&str>,
    ) -> (u16, serde_json::Value) {
        let payload = body.unwrap_or("");
        let mut req = format!(
            "{method} {path} HTTP/1.1\r\nHost: {addr}\r\nAccept: application/json\r\nConnection: close\r\n"
        );
        if let Some(auth) = auth_header {
            req.push_str(&format!("Authorization: {auth}\r\n"));
        }
        for (k, v) in extra_headers {
            req.push_str(&format!("{k}: {v}\r\n"));
        }
        if body.is_some() {
            req.push_str("Content-Type: application/json; charset=utf-8\r\n");
            req.push_str(&format!("Content-Length: {}\r\n", payload.len()));
        }
        req.push_str("\r\n");
        req.push_str(payload);

        let resp = send_raw_http(addr, &req);
        assert!(
            resp.content_type.starts_with("application/json"),
            "响应 Content-Type 必须是 application/json，实际: {}",
            resp.content_type
        );
        let json: serde_json::Value =
            serde_json::from_str(&resp.body).expect("service response must be valid JSON");
        (resp.status, json)
    }

    fn assert_valid_business_error(body: &serde_json::Value, expected_code: &str) {
        let err = body
            .get("error")
            .and_then(|v| v.as_object())
            .expect("错误响应必须包含 error 对象");
        let code = err
            .get("code")
            .and_then(|v| v.as_str())
            .expect("error.code 必须是字符串");
        assert_eq!(code, expected_code);
        assert!(
            !code.starts_with("FW_HOST_") && !code.starts_with("FW_APP_"),
            "业务错误码不得使用平台前缀: {code}"
        );
        assert!(
            code.len() >= 2
                && code.len() <= 64
                && code
                    .bytes()
                    .next()
                    .is_some_and(|b| b.is_ascii_uppercase())
                && code
                    .bytes()
                    .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_'),
            "业务错误码必须符合 ^[A-Z][A-Z0-9_]{{1,63}}$: {code}"
        );
        let msg = err
            .get("message")
            .and_then(|v| v.as_str())
            .expect("error.message 必须是字符串");
        assert!(!msg.trim().is_empty(), "error.message 不得为空");
    }

    fn start_test_service_with_outcome(
        outcome: SearchExecutionOutcome,
    ) -> (TextSelectionServiceState, Arc<Mutex<Vec<String>>>, String, String) {
        let recorded = Arc::new(Mutex::new(Vec::<String>::new()));
        let sink = Arc::clone(&recorded);
        let state = TextSelectionServiceState::default();
        state
            .start(Arc::new(move |query| {
                sink.lock().expect("lock recorded").push(query.to_string());
                Ok(outcome)
            }))
            .expect("start text selection service");
        let conn = state
            .connection_json()
            .expect("running service must provide connection json");
        let base_url = conn["baseUrl"].as_str().expect("baseUrl").to_string();
        let token = conn["auth"]["token"].as_str().expect("token").to_string();
        (state, recorded, base_url, token)
    }

    fn start_test_service() -> (TextSelectionServiceState, Arc<Mutex<Vec<String>>>, String, String) {
        start_test_service_with_outcome(SearchExecutionOutcome {
            window_shown: true,
            window_focused: true,
            index_configured: true,
        })
    }

    #[test]
    fn constant_time_eq_handles_equal_different_and_length_mismatch() {
        assert!(constant_time_eq("", ""));
        assert!(constant_time_eq("abc-123", "abc-123"));
        assert!(!constant_time_eq("abc-123", "abc-124"));
        assert!(!constant_time_eq("abc-123", "abc-1234"));
        assert!(!constant_time_eq("abc", ""));
    }

    #[test]
    fn actions_manifest_declares_single_zero_extra_param_search_action_with_valid_schema() {
        let manifest = actions_manifest_json();
        assert_eq!(manifest["protocol"], TEXT_SELECTION_PROTOCOL);
        assert_eq!(manifest["version"], TEXT_SELECTION_VERSION);
        let actions = manifest["actions"]
            .as_array()
            .expect("actions must be array");
        assert_eq!(actions.len(), 1, "Everything 划词服务提供单一搜索动作");

        let action = &actions[0];
        assert_eq!(action["id"], ACTION_SEARCH_FILES);
        assert_eq!(action["name"], "搜索文件");
        assert!(
            !action["description"]
                .as_str()
                .unwrap_or_default()
                .trim()
                .is_empty()
        );
        assert_eq!(action["selectionParam"], "query");

        let params = action["parameters"]
            .as_array()
            .expect("parameters must be array");
        assert_eq!(
            params.len(),
            1,
            "Everything 动作只声明 selectionParam，不含额外配置参数"
        );
        assert_eq!(params[0]["name"], "query");
        assert_eq!(params[0]["type"], "string");
        assert_eq!(params[0]["semantic"], "text");
        assert_eq!(params[0]["required"], true);
        assert_eq!(params[0]["valueSource"]["kind"], "free");

        let output = action["output"].as_object().expect("output object");
        assert_eq!(output["hasData"], true);
        assert_eq!(output["textOptional"], true);
        let schema = output["schema"].as_object().expect("output.schema object");
        assert_eq!(schema["type"], "object");
        assert_eq!(schema["additionalProperties"], false);
        let required: Vec<&str> = schema["required"]
            .as_array()
            .expect("required array")
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        assert_eq!(
            required,
            vec!["query", "windowShown", "windowFocused", "indexConfigured"]
        );
        let props = schema["properties"]
            .as_object()
            .expect("schema.properties object");
        assert_eq!(props["query"]["type"], "string");
        assert_eq!(props["windowShown"]["type"], "boolean");
        assert_eq!(props["windowFocused"]["type"], "boolean");
        assert_eq!(props["indexConfigured"]["type"], "boolean");
    }

    #[test]
    fn connection_object_format_token_rotation_debug_redaction_and_stop_cleanup() {
        let (state1, _, base_url1, token1) = start_test_service();
        let (state2, _, base_url2, token2) = start_test_service();

        let conn1 = state1.connection_json().expect("conn1");
        assert_eq!(conn1["transport"], "http");
        assert_eq!(conn1["auth"]["type"], "bearer");
        assert!(
            base_url1.starts_with("http://127.0.0.1:")
                && base_url1.ends_with(TEXT_SELECTION_BASE_PATH),
            "unexpected baseUrl: {base_url1}"
        );
        assert!(
            token1.starts_with("everything-tsa-") && token1.len() >= "everything-tsa-".len() + 64,
            "令牌必须含至少 256-bit 熵值"
        );
        assert_ne!(base_url1, base_url2, "两次启动必须绑定独立随机端口");
        assert_ne!(token1, token2, "两次启动必须轮换随机令牌");

        let debug_repr = format!("{state1:?}");
        assert!(
            !debug_repr.contains(&token1),
            "Debug 输出严禁泄露业务服务令牌"
        );

        let (addr1, _) = parse_base_url_addr_and_prefix(&base_url1);
        state1.stop();
        assert!(state1.connection_json().is_none());
        assert!(
            TcpStream::connect(&addr1).is_err(),
            "stop() 后监听端口必须关闭"
        );

        state2.stop();
    }

    #[test]
    fn enforces_bearer_auth_methods_paths_and_protocol_headers() {
        let (state, _, base_url, token) = start_test_service();
        let (addr, prefix) = parse_base_url_addr_and_prefix(&base_url);
        let actions_path = format!("{prefix}/actions");
        let bearer = format!("Bearer {token}");

        // 缺少令牌 -> 401 UNAUTHORIZED
        let (status, body) = send_service_json(&addr, "GET", &actions_path, None, &[], None);
        assert_eq!(status, 401);
        assert_valid_business_error(&body, "UNAUTHORIZED");
        assert!(!body.to_string().contains(&token));

        // 非 Bearer 方案 -> 401 UNAUTHORIZED
        let (status, body) =
            send_service_json(&addr, "GET", &actions_path, Some(&format!("Basic {token}")), &[], None);
        assert_eq!(status, 401);
        assert_valid_business_error(&body, "UNAUTHORIZED");

        // 错误令牌 -> 401 UNAUTHORIZED
        let (status, body) = send_service_json(
            &addr,
            "GET",
            &actions_path,
            Some("Bearer wrong-token"),
            &[],
            None,
        );
        assert_eq!(status, 401);
        assert_valid_business_error(&body, "UNAUTHORIZED");

        // 小写 bearer 方案 + 合法协议头 -> 200
        let (status, body) = send_service_json(
            &addr,
            "GET",
            &actions_path,
            Some(&format!("bearer   {token}  ")),
            &[
                ("X-FW-Protocol", TEXT_SELECTION_PROTOCOL),
                ("X-FW-Protocol-Version", TEXT_SELECTION_VERSION),
            ],
            None,
        );
        assert_eq!(status, 200);
        assert_eq!(body["protocol"], TEXT_SELECTION_PROTOCOL);
        assert_eq!(body["version"], TEXT_SELECTION_VERSION);

        // 错误协议头 -> 400 INVALID_REQUEST
        let (status, body) = send_service_json(
            &addr,
            "GET",
            &actions_path,
            Some(&bearer),
            &[("X-FW-Protocol", "other.protocol")],
            None,
        );
        assert_eq!(status, 400);
        assert_valid_business_error(&body, "INVALID_REQUEST");

        let (status, body) = send_service_json(
            &addr,
            "GET",
            &actions_path,
            Some(&bearer),
            &[("X-FW-Protocol-Version", "2.0.0")],
            None,
        );
        assert_eq!(status, 400);
        assert_valid_business_error(&body, "INVALID_REQUEST");

        // 未知路径 -> 404 INVALID_REQUEST
        let (status, body) = send_service_json(
            &addr,
            "GET",
            &format!("{prefix}/unknown"),
            Some(&bearer),
            &[],
            None,
        );
        assert_eq!(status, 404);
        assert_valid_business_error(&body, "INVALID_REQUEST");

        // 错误方法 -> 405 INVALID_REQUEST
        let (status, body) =
            send_service_json(&addr, "POST", &actions_path, Some(&bearer), &[], Some("{}"));
        assert_eq!(status, 405);
        assert_valid_business_error(&body, "INVALID_REQUEST");

        let (status, body) = send_service_json(
            &addr,
            "GET",
            &format!("{prefix}/options"),
            Some(&bearer),
            &[],
            None,
        );
        assert_eq!(status, 405);
        assert_valid_business_error(&body, "INVALID_REQUEST");

        let (status, body) = send_service_json(
            &addr,
            "GET",
            &format!("{prefix}/execute"),
            Some(&bearer),
            &[],
            None,
        );
        assert_eq!(status, 405);
        assert_valid_business_error(&body, "INVALID_REQUEST");

        state.stop();
    }

    #[test]
    fn options_endpoint_rejects_unknown_action_static_or_free_param_and_unknown_param() {
        let (state, _, base_url, token) = start_test_service();
        let (addr, prefix) = parse_base_url_addr_and_prefix(&base_url);
        let options_path = format!("{prefix}/options");
        let bearer = format!("Bearer {token}");

        // 损坏 JSON
        let (status, body) = send_service_json(
            &addr,
            "POST",
            &options_path,
            Some(&bearer),
            &[],
            Some("{bad"),
        );
        assert_eq!(status, 400);
        assert_valid_business_error(&body, "INVALID_REQUEST");

        // 缺少必填字段
        let (status, body) =
            send_service_json(&addr, "POST", &options_path, Some(&bearer), &[], Some("{}"));
        assert_eq!(status, 400);
        assert_valid_business_error(&body, "INVALID_REQUEST");

        // 未知动作
        let (status, body) = send_service_json(
            &addr,
            "POST",
            &options_path,
            Some(&bearer),
            &[],
            Some(r#"{"actionId":"unknown-action","parameter":"query","arguments":{}}"#),
        );
        assert_eq!(status, 404);
        assert_valid_business_error(&body, "ACTION_NOT_FOUND");

        // 自由值参数不支持动态选项查询
        let (status, body) = send_service_json(
            &addr,
            "POST",
            &options_path,
            Some(&bearer),
            &[],
            Some(r#"{"actionId":"search-files","parameter":"query","arguments":{}}"#),
        );
        assert_eq!(status, 400);
        assert_valid_business_error(&body, "OPTIONS_NOT_DYNAMIC");
        assert!(body["error"]["fields"]["query"].is_string());

        // 未知参数
        let (status, body) = send_service_json(
            &addr,
            "POST",
            &options_path,
            Some(&bearer),
            &[],
            Some(r#"{"actionId":"search-files","parameter":"groupId","arguments":{}}"#),
        );
        assert_eq!(status, 404);
        assert_valid_business_error(&body, "PARAMETER_NOT_FOUND");

        state.stop();
    }

    #[test]
    fn execute_endpoint_validates_arguments_executes_search_and_conforms_to_output_schema() {
        let (state, recorded, base_url, token) = start_test_service();
        let (addr, prefix) = parse_base_url_addr_and_prefix(&base_url);
        let execute_path = format!("{prefix}/execute");
        let bearer = format!("Bearer {token}");

        // 1. 正常执行（含外围空白归一化、requestId 与 timeoutMs）
        let (status, body) = send_service_json(
            &addr,
            "POST",
            &execute_path,
            Some(&bearer),
            &[
                ("X-FW-Protocol", TEXT_SELECTION_PROTOCOL),
                ("X-FW-Protocol-Version", TEXT_SELECTION_VERSION),
            ],
            Some(
                r#"{"actionId":"search-files","arguments":{"query":"  ext:rs 合同 2026  "},"requestId":"req-1","timeoutMs":30000}"#,
            ),
        );
        assert_eq!(status, 200);
        assert_eq!(body["status"], "completed");
        let text = body["text"].as_str().expect("text must be string");
        assert_eq!(text, "已唤起 Everything 搜索窗口并提交关键词：ext:rs 合同 2026");
        assert!(
            !text.contains("已在 Everything 中搜索"),
            "不得将仅提交关键词描述为已完成搜索: {text}"
        );
        let data = body["data"].as_object().expect("data must be object");
        assert_eq!(data.len(), 4, "data 严格遵守 additionalProperties=false");
        assert_eq!(data["query"], "ext:rs 合同 2026");
        assert_eq!(data["windowShown"], true);
        assert_eq!(data["windowFocused"], true);
        assert_eq!(data["indexConfigured"], true);
        assert_eq!(
            recorded.lock().expect("lock").as_slice(),
            &["ext:rs 合同 2026".to_string()]
        );

        // 2. Chunked 传输编码请求体
        let chunk_payload =
            r#"{"actionId":"search-files","arguments":{"query":"chunked-hit.txt"}}"#;
        let chunk_req = format!(
            "POST {execute_path} HTTP/1.1\r\nHost: {addr}\r\nAuthorization: {bearer}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n{:x}\r\n{}\r\n0\r\n\r\n",
            chunk_payload.len(),
            chunk_payload
        );
        let chunk_resp = send_raw_http(&addr, &chunk_req);
        assert_eq!(chunk_resp.status, 200);
        let chunk_json: serde_json::Value =
            serde_json::from_str(&chunk_resp.body).expect("chunked json");
        assert_eq!(chunk_json["status"], "completed");
        assert_eq!(chunk_json["data"]["query"], "chunked-hit.txt");

        // 3. 未知动作（包含旧能力名 publish-search）
        let (status, body) = send_service_json(
            &addr,
            "POST",
            &execute_path,
            Some(&bearer),
            &[],
            Some(r#"{"actionId":"publish-search","arguments":{"query":"abc"}}"#),
        );
        assert_eq!(status, 404);
        assert_valid_business_error(&body, "ACTION_NOT_FOUND");

        // 4. 缺失、空白、类型错误、未声明参数、非法 timeoutMs 均拒绝且不触发执行器
        let prev_count = recorded.lock().expect("lock").len();
        let bad_cases = [
            (r#"{"actionId":"search-files"}"#, "INVALID_ARGUMENT", Some("query")),
            (
                r#"{"actionId":"search-files","arguments":{}}"#,
                "INVALID_ARGUMENT",
                Some("query"),
            ),
            (
                r#"{"actionId":"search-files","arguments":{"query":null}}"#,
                "INVALID_ARGUMENT",
                Some("query"),
            ),
            (
                r#"{"actionId":"search-files","arguments":{"query":"   \t\n "}}"#,
                "INVALID_ARGUMENT",
                Some("query"),
            ),
            (
                r#"{"actionId":"search-files","arguments":{"query":123}}"#,
                "INVALID_ARGUMENT",
                Some("query"),
            ),
            (
                r#"{"actionId":"search-files","arguments":{"query":"abc","extra":"unexpected"}}"#,
                "INVALID_ARGUMENT",
                Some("extra"),
            ),
            (
                r#"{"actionId":"search-files","arguments":{"query":"abc"},"timeoutMs":0}"#,
                "INVALID_ARGUMENT",
                Some("timeoutMs"),
            ),
            (
                r#"{"actionId":"search-files","arguments":{"query":"abc"},"timeoutMs":-10}"#,
                "INVALID_ARGUMENT",
                Some("timeoutMs"),
            ),
            (
                r#"{"actionId":"search-files","arguments":{"query":"abc"},"timeoutMs":"1000"}"#,
                "INVALID_ARGUMENT",
                Some("timeoutMs"),
            ),
        ];
        for (payload, expected_code, expected_field) in bad_cases {
            let (status, body) = send_service_json(
                &addr,
                "POST",
                &execute_path,
                Some(&bearer),
                &[],
                Some(payload),
            );
            assert_eq!(status, 400, "case={payload} body={body}");
            assert_valid_business_error(&body, expected_code);
            if let Some(field) = expected_field {
                assert!(
                    body["error"]["fields"][field].is_string(),
                    "case={payload} 应包含字段级错误 fields.{field}，实际: {body}"
                );
            }
        }
        assert_eq!(
            recorded.lock().expect("lock").len(),
            prev_count,
            "任何非法参数请求都不得触发搜索执行器"
        );

        // 5. 超大请求体拒收
        let huge = "a".repeat((1 << 20) + 128);
        let huge_payload = format!(r#"{{"actionId":"search-files","arguments":{{"query":"{huge}"}}}}"#);
        let (status, body) = send_service_json(
            &addr,
            "POST",
            &execute_path,
            Some(&bearer),
            &[],
            Some(&huge_payload),
        );
        assert_eq!(status, 400);
        assert_valid_business_error(&body, "INVALID_REQUEST");

        state.stop();
    }

    #[test]
    fn execute_endpoint_maps_executor_failure_to_500_internal_error_and_handles_concurrency() {
        let failing_state = TextSelectionServiceState::default();
        failing_state
            .start(Arc::new(|_| Err("主窗口不存在".to_string())))
            .expect("start failing service");
        let conn = failing_state.connection_json().expect("conn");
        let (addr, prefix) =
            parse_base_url_addr_and_prefix(conn["baseUrl"].as_str().expect("baseUrl"));
        let bearer = format!("Bearer {}", conn["auth"]["token"].as_str().expect("token"));

        let (status, body) = send_service_json(
            &addr,
            "POST",
            &format!("{prefix}/execute"),
            Some(&bearer),
            &[],
            Some(r#"{"actionId":"search-files","arguments":{"query":"readme"}}"#),
        );
        assert_eq!(status, 500);
        assert_valid_business_error(&body, "INTERNAL_ERROR");
        failing_state.stop();

        // 并发请求验证
        let (concurrent_state, recorded, base_url, token) = start_test_service();
        let (addr, prefix) = parse_base_url_addr_and_prefix(&base_url);
        let execute_path = format!("{prefix}/execute");
        let bearer = format!("Bearer {token}");

        let mut handles = Vec::new();
        for idx in 0..8 {
            let addr = addr.clone();
            let execute_path = execute_path.clone();
            let bearer = bearer.clone();
            handles.push(thread::spawn(move || {
                let payload = format!(
                    r#"{{"actionId":"search-files","arguments":{{"query":"concurrent-{idx}"}}}}"#
                );
                let (status, body) = send_service_json(
                    &addr,
                    "POST",
                    &execute_path,
                    Some(&bearer),
                    &[],
                    Some(&payload),
                );
                assert_eq!(status, 200);
                assert_eq!(body["status"], "completed");
                assert_eq!(body["data"]["query"], format!("concurrent-{idx}"));
            }));
        }
        for handle in handles {
            handle.join().expect("concurrent worker must succeed");
        }
        assert_eq!(recorded.lock().expect("lock").len(), 8);
        concurrent_state.stop();
    }

    #[test]
    fn execute_endpoint_reports_truthful_receipt_for_unconfigured_index_and_window_states() {
        // 1. 尚未完成首次索引授权（窗口已显示且获焦）：如实提示暂未执行检索
        let (unconfigured_state, _, base_url, token) =
            start_test_service_with_outcome(SearchExecutionOutcome {
                window_shown: true,
                window_focused: true,
                index_configured: false,
            });
        let (addr, prefix) = parse_base_url_addr_and_prefix(&base_url);
        let bearer = format!("Bearer {token}");
        let (status, body) = send_service_json(
            &addr,
            "POST",
            &format!("{prefix}/execute"),
            Some(&bearer),
            &[],
            Some(r#"{"actionId":"search-files","arguments":{"query":"alpha-unconfigured"}}"#),
        );
        assert_eq!(status, 200);
        assert_eq!(body["status"], "completed");
        let text = body["text"].as_str().expect("text");
        assert!(text.contains("alpha-unconfigured"));
        assert!(text.contains("尚未完成首次索引授权"));
        assert!(text.contains("暂未执行检索"));
        assert!(!text.contains("已在 Everything 中搜索"));
        assert_eq!(body["data"]["windowShown"], true);
        assert_eq!(body["data"]["windowFocused"], true);
        assert_eq!(body["data"]["indexConfigured"], false);
        unconfigured_state.stop();

        // 2. 窗口已显示但聚焦失败（已配置索引）：windowShown=true, windowFocused=false
        let (unfocused_state, _, base_url, token) =
            start_test_service_with_outcome(SearchExecutionOutcome {
                window_shown: true,
                window_focused: false,
                index_configured: true,
            });
        let (addr, prefix) = parse_base_url_addr_and_prefix(&base_url);
        let bearer = format!("Bearer {token}");
        let (status, body) = send_service_json(
            &addr,
            "POST",
            &format!("{prefix}/execute"),
            Some(&bearer),
            &[],
            Some(r#"{"actionId":"search-files","arguments":{"query":"beta-unfocused"}}"#),
        );
        assert_eq!(status, 200);
        let text = body["text"].as_str().expect("text");
        assert!(text.contains("未获得焦点"));
        assert!(!text.contains("已在 Everything 中搜索"));
        assert_eq!(body["data"]["windowShown"], true);
        assert_eq!(body["data"]["windowFocused"], false);
        assert_eq!(body["data"]["indexConfigured"], true);
        unfocused_state.stop();

        // 3. 窗口未显示：绝不得无条件返回 windowShown: true
        let (hidden_state, _, base_url, token) =
            start_test_service_with_outcome(SearchExecutionOutcome {
                window_shown: false,
                window_focused: false,
                index_configured: false,
            });
        let (addr, prefix) = parse_base_url_addr_and_prefix(&base_url);
        let bearer = format!("Bearer {token}");
        let (status, body) = send_service_json(
            &addr,
            "POST",
            &format!("{prefix}/execute"),
            Some(&bearer),
            &[],
            Some(r#"{"actionId":"search-files","arguments":{"query":"gamma-hidden"}}"#),
        );
        assert_eq!(status, 200);
        let text = body["text"].as_str().expect("text");
        assert!(text.contains("未能确认主窗口已显示"));
        assert!(text.contains("尚未完成首次索引授权"));
        assert!(!text.contains("已在 Everything 中搜索"));
        assert_eq!(body["data"]["windowShown"], false);
        assert_eq!(body["data"]["windowFocused"], false);
        assert_eq!(body["data"]["indexConfigured"], false);
        hidden_state.stop();
    }

    #[test]
    fn execute_endpoint_cold_start_consecutive_requests_keep_latest_query_priority() {
        let delivery = Arc::new(Mutex::new(crate::fw_window::CommandDeliveryState::default()));
        let live_dispatched = Arc::new(Mutex::new(Vec::<String>::new()));

        let delivery_for_exec = Arc::clone(&delivery);
        let live_for_exec = Arc::clone(&live_dispatched);
        let state = TextSelectionServiceState::default();
        state
            .start(Arc::new(move |query| {
                let immediate = delivery_for_exec
                    .lock()
                    .expect("lock delivery")
                    .enqueue_or_dispatch(query);
                if let Some(live_query) = immediate {
                    live_for_exec.lock().expect("lock live").push(live_query);
                }
                Ok(SearchExecutionOutcome {
                    window_shown: true,
                    window_focused: true,
                    index_configured: true,
                })
            }))
            .expect("start cold-start service");

        let conn = state.connection_json().expect("conn");
        let (addr, prefix) =
            parse_base_url_addr_and_prefix(conn["baseUrl"].as_str().expect("baseUrl"));
        let execute_path = format!("{prefix}/execute");
        let bearer = format!("Bearer {}", conn["auth"]["token"].as_str().expect("token"));

        for query in ["cold-first", "cold-second", "cold-latest"] {
            let payload = format!(r#"{{"actionId":"search-files","arguments":{{"query":"{query}"}}}}"#);
            let (status, body) = send_service_json(
                &addr,
                "POST",
                &execute_path,
                Some(&bearer),
                &[],
                Some(&payload),
            );
            assert_eq!(status, 200);
            assert_eq!(body["status"], "completed");
            assert_eq!(body["data"]["query"], query);
        }

        assert!(
            live_dispatched.lock().expect("lock live").is_empty(),
            "冷启动监听就绪前不得丢弃或提前派发给未就绪前端"
        );
        assert_eq!(
            delivery
                .lock()
                .expect("lock delivery")
                .mark_listener_ready()
                .as_deref(),
            Some("cold-latest"),
            "冷启动连续请求必须按最新关键词优先语义收敛"
        );
        assert_eq!(
            delivery
                .lock()
                .expect("lock delivery")
                .mark_listener_ready(),
            None
        );

        let (status, _) = send_service_json(
            &addr,
            "POST",
            &execute_path,
            Some(&bearer),
            &[],
            Some(r#"{"actionId":"search-files","arguments":{"query":"warm-after-ready"}}"#),
        );
        assert_eq!(status, 200);
        assert_eq!(
            live_dispatched.lock().expect("lock live").as_slice(),
            &["warm-after-ready".to_string()]
        );

        state.stop();
    }
}
