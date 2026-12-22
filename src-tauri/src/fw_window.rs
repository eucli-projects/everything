use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use tauri::{
    Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewWindow, WebviewWindowBuilder,
    WindowEvent,
};

const FOCUS_HIDE_DELAY_MS: u64 = 120;
const BOUNDS_REPORT_DELAY_MS: u64 = 350;
const HIDDEN_POSITION_THRESHOLD: i32 = -9000;
const MIN_WINDOW_WIDTH: u32 = 320;
const MIN_WINDOW_HEIGHT: u32 = 220;
const RUNTIME_COMMAND_EVENT: &str = "fw-app-command";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeCommandPayload {
    command: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    search_query: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FwLaunchInfo {
    pub(crate) launched: bool,
    pub(crate) standalone: bool,
    pub(crate) mode: String,
}

#[derive(Clone)]
pub(crate) struct FwArgs {
    pub(crate) launched: bool,
    pub(crate) action: String,
    pub(crate) command: Option<String>,
    pub(crate) mode: String,
    pub(crate) x: Option<i32>,
    pub(crate) y: Option<i32>,
    pub(crate) width: Option<u32>,
    pub(crate) height: Option<u32>,
}

#[derive(Default)]
pub(crate) struct CommandDeliveryState {
    listener_ready: bool,
    pending_search_query: Option<String>,
}

impl CommandDeliveryState {
    pub(crate) fn enqueue_or_dispatch(&mut self, query: &str) -> Option<String> {
        if self.listener_ready {
            Some(query.to_string())
        } else {
            self.pending_search_query = Some(query.to_string());
            None
        }
    }

    pub(crate) fn mark_listener_ready(&mut self) -> Option<String> {
        self.listener_ready = true;
        self.pending_search_query.take()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct WindowPresentOutcome {
    pub(crate) window_shown: bool,
    pub(crate) window_focused: bool,
}

pub(crate) fn evaluate_window_presentation(
    show_result: Result<(), String>,
    visible_result: Result<bool, String>,
    focus_result: Result<(), String>,
    focused_result: Result<bool, String>,
) -> Result<WindowPresentOutcome, String> {
    show_result.map_err(|e| format!("显示 Everything 主窗口失败: {e}"))?;
    let is_visible =
        visible_result.map_err(|e| format!("核验 Everything 主窗口可见性失败: {e}"))?;
    if !is_visible {
        return Err("Everything 主窗口未能显示".to_string());
    }
    let window_focused = focus_result.is_ok() && matches!(focused_result, Ok(true));
    Ok(WindowPresentOutcome {
        window_shown: true,
        window_focused,
    })
}

pub(crate) fn is_supported_control_action(action: &str) -> bool {
    matches!(action, "show" | "hide" | "toggle" | "close")
}

#[derive(Default)]
pub(crate) struct FwWindowState {
    last_window_bounds: Mutex<Option<WindowBounds>>,
    initial_action: Mutex<Option<String>>,
    initial_command: Mutex<Option<String>>,
    launch_info: Mutex<Option<FwLaunchInfo>>,
    command_delivery: Mutex<CommandDeliveryState>,
    show_epoch: AtomicU64,
    bounds_report_seq: AtomicU64,
    requested_shutdown: Mutex<bool>,
}

#[derive(Clone, Copy)]
struct WindowBounds {
    position: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
}

pub(crate) fn create_main_window(
    app: &tauri::AppHandle,
    data_directory: Option<&Path>,
    cdp_port: Option<u16>,
) -> Result<WebviewWindow, String> {
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == "main")
        .ok_or_else(|| "应用配置缺少 main 窗口定义".to_string())?;
    let mut builder = WebviewWindowBuilder::from_config(app, config)
        .map_err(|e| format!("初始化主窗口配置失败: {e}"))?;
    if let Some(dir) = data_directory {
        builder = builder.data_directory(dir.to_path_buf());
    }
    #[cfg(windows)]
    if let Some(port) = cdp_port {
        builder = builder.additional_browser_args(&format!("--remote-debugging-port={port}"));
    }
    #[cfg(not(windows))]
    let _ = cdp_port;
    builder
        .build()
        .map_err(|e| format!("创建主窗口失败: {e}"))
}

pub(crate) fn parse_fw_args() -> FwArgs {
    let args: Vec<String> = std::env::args().collect();
    let mut fw = FwArgs {
        launched: false,
        action: "toggle".into(),
        command: None,
        mode: "default".into(),
        x: None,
        y: None,
        width: None,
        height: None,
    };

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--fw-launched" => fw.launched = true,
            "--fw-action" => {
                if i + 1 < args.len()
                    && matches!(args[i + 1].as_str(), "toggle" | "show" | "hide" | "close")
                {
                    fw.action = args[i + 1].clone();
                    i += 1;
                }
            }
            "--fw-mode" => {
                if i + 1 < args.len()
                    && matches!(args[i + 1].as_str(), "default" | "window" | "top")
                {
                    fw.mode = args[i + 1].clone();
                    i += 1;
                }
            }
            "--fw-command" if i + 1 < args.len() => {
                let command = args[i + 1].trim();
                if !command.is_empty() && !command.starts_with("--") {
                    fw.command = Some(command.to_string());
                }
                i += 1;
            }
            "--fw-x" if i + 1 < args.len() => {
                if let Ok(v) = args[i + 1].parse::<i32>() {
                    fw.x = Some(v);
                }
                i += 1;
            }
            "--fw-y" if i + 1 < args.len() => {
                if let Ok(v) = args[i + 1].parse::<i32>() {
                    fw.y = Some(v);
                }
                i += 1;
            }
            "--fw-width" if i + 1 < args.len() => {
                if let Ok(v) = args[i + 1].parse::<u32>() {
                    if v > 0 {
                        fw.width = Some(v);
                    }
                }
                i += 1;
            }
            "--fw-height" if i + 1 < args.len() => {
                if let Ok(v) = args[i + 1].parse::<u32>() {
                    if v > 0 {
                        fw.height = Some(v);
                    }
                }
                i += 1;
            }
            _ => {}
        }
        i += 1;
    }

    fw
}

pub(crate) fn apply_fw_args(window: &WebviewWindow, args: &FwArgs, state: &FwWindowState) {
    if args.launched {
        let _ = window.set_skip_taskbar(true);
        if args.mode == "default" || args.mode == "top" {
            let _ = window.set_always_on_top(true);
        }
    } else {
        let _ = window.set_skip_taskbar(false);
        let _ = window.set_always_on_top(false);
    }
    if let (Some(x), Some(y)) = (args.x, args.y) {
        let _ = window.set_position(PhysicalPosition::new(x, y));
        remember_window_bounds_from_window(window, state);
    }
    if let (Some(w), Some(h)) = (args.width, args.height) {
        let _ = window.set_size(PhysicalSize::new(w, h));
        remember_window_bounds_from_window(window, state);
    }
    if let Ok(mut initial_action) = state.initial_action.lock() {
        *initial_action = Some(args.action.clone());
    }
    if let Ok(mut initial_command) = state.initial_command.lock() {
        *initial_command = args.command.clone();
    }
    if let Ok(mut launch_info) = state.launch_info.lock() {
        *launch_info = Some(FwLaunchInfo {
            launched: args.launched,
            standalone: !args.launched,
            mode: if args.launched {
                args.mode.clone()
            } else {
                "standalone".to_string()
            },
        });
    }

    match args.action.as_str() {
        "hide" => hide_without_animation(window, state),
        "close" => request_shutdown(window, state),
        _ => stage_initial_show(window, state),
    }
}

pub(crate) fn install_window_policy(
    window: &WebviewWindow,
    args: &FwArgs,
    state: Arc<FwWindowState>,
) {
    let auto_hide_on_blur = args.launched && args.mode == "default";
    let report_bounds = args.launched;
    let window_for_event = window.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::Focused(false) => {
            if auto_hide_on_blur && !crate::native_dialog::has_native_dialog() {
                schedule_hide_if_unfocused(window_for_event.clone(), state.clone());
            }
        }
        WindowEvent::Moved(_) => {
            remember_window_bounds_from_window(&window_for_event, &state);
            if report_bounds {
                schedule_window_bounds_report(window_for_event.clone(), state.clone());
            }
        }
        WindowEvent::Resized(_) => {
            remember_window_bounds_from_window(&window_for_event, &state);
            if report_bounds {
                schedule_window_bounds_report(window_for_event.clone(), state.clone());
            }
        }
        WindowEvent::CloseRequested { .. } => {
            remember_window_bounds_from_window(&window_for_event, &state);
            report_remembered_window_bounds(&state);
        }
        _ => {}
    });
}

pub(crate) fn apply_control_action(
    app: &tauri::AppHandle,
    state: &FwWindowState,
    action: &str,
    command: Option<&str>,
) -> Result<(), String> {
    if !is_supported_control_action(action) {
        return Err(format!("未知窗口指令: {action}"));
    }
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "主窗口不存在".to_string())?;

    match action {
        "show" => {
            show_and_focus(&window, state);
            emit_runtime_command(&window, command, None)?;
            Ok(())
        }
        "hide" => {
            hide_without_animation(&window, state);
            Ok(())
        }
        "toggle" => {
            if window.is_visible().unwrap_or(false) {
                hide_without_animation(&window, state);
            } else {
                show_and_focus(&window, state);
                emit_runtime_command(&window, command, None)?;
            }
            Ok(())
        }
        "close" => {
            request_shutdown(&window, state);
            Ok(())
        }
        _ => Err(format!("未知窗口指令: {action}")),
    }
}

pub(crate) fn publish_search(
    app: &tauri::AppHandle,
    state: &FwWindowState,
    search_query: &str,
) -> Result<WindowPresentOutcome, String> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "主窗口不存在".to_string())?;
    let present = present_window_for_action(&window, state)?;
    let immediate = state
        .command_delivery
        .lock()
        .map_err(|_| "窗口命令投递状态锁定失败".to_string())?
        .enqueue_or_dispatch(search_query);
    if let Some(query) = immediate {
        emit_runtime_command(&window, Some("publish"), Some(&query))?;
    }
    Ok(present)
}

#[tauri::command]
pub(crate) fn fw_command_listener_ready(
    state: tauri::State<'_, Arc<FwWindowState>>,
) -> Result<Option<String>, String> {
    Ok(state
        .command_delivery
        .lock()
        .map_err(|_| "窗口命令投递状态锁定失败".to_string())?
        .mark_listener_ready())
}

pub(crate) fn report_available_commands(commands: serde_json::Value) {
    write_stdout_json_line(serde_json::json!({
        "type": "fw-app-commands",
        "commands": commands
    }));
}

#[tauri::command]
pub(crate) fn app_ready(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<FwWindowState>>,
) -> Result<(), String> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "主窗口不存在".to_string())?;
    let action = state
        .initial_action
        .lock()
        .ok()
        .and_then(|value| value.clone())
        .unwrap_or_else(|| "show".to_string());

    match action.as_str() {
        "hide" => Ok(()),
        "close" => {
            request_shutdown(&window, &state);
            Ok(())
        }
        _ => {
            show_and_focus(&window, &state);
            Ok(())
        }
    }
}

#[tauri::command]
pub(crate) fn fw_initial_command(
    state: tauri::State<'_, Arc<FwWindowState>>,
) -> Result<Option<String>, String> {
    Ok(state
        .initial_command
        .lock()
        .ok()
        .and_then(|value| value.clone()))
}

#[tauri::command]
pub(crate) fn fw_launch_info(
    state: tauri::State<'_, Arc<FwWindowState>>,
) -> Result<FwLaunchInfo, String> {
    state
        .launch_info
        .lock()
        .ok()
        .and_then(|value| value.clone())
        .ok_or_else(|| "启动信息尚未就绪".to_string())
}

pub(crate) fn hide_to_tray(window: &WebviewWindow, state: &FwWindowState) -> tauri::Result<()> {
    remember_window_bounds_from_window(window, state);
    let _ = window.set_position(PhysicalPosition::new(-10000, -10000));
    window.hide()
}

pub(crate) fn show_and_focus(window: &WebviewWindow, state: &FwWindowState) {
    let _ = present_window_for_action(window, state);
}

fn present_window_for_action(
    window: &WebviewWindow,
    state: &FwWindowState,
) -> Result<WindowPresentOutcome, String> {
    state.show_epoch.fetch_add(1, Ordering::AcqRel);
    restore_window_bounds(window, state);
    let _ = window.unminimize();
    let show_result = window.show().map_err(|e| e.to_string());
    let visible_result = if show_result.is_ok() {
        window.is_visible().map_err(|e| e.to_string())
    } else {
        Ok(false)
    };
    let (focus_result, focused_result) = if matches!(visible_result, Ok(true)) {
        (
            window.set_focus().map_err(|e| e.to_string()),
            window.is_focused().map_err(|e| e.to_string()),
        )
    } else {
        (Ok(()), Ok(false))
    };
    evaluate_window_presentation(show_result, visible_result, focus_result, focused_result)
}

pub(crate) fn request_shutdown(window: &WebviewWindow, state: &FwWindowState) {
    remember_window_bounds_from_window(window, state);
    report_remembered_window_bounds(state);
    if let Ok(mut requested) = state.requested_shutdown.lock() {
        *requested = true;
    }
    let _ = window.close();
}

pub(crate) fn take_shutdown_requested(state: &FwWindowState) -> bool {
    state
        .requested_shutdown
        .lock()
        .map(|mut requested| {
            let value = *requested;
            *requested = false;
            value
        })
        .unwrap_or(false)
}

pub(crate) fn report_current_window_bounds(window: &WebviewWindow, state: &FwWindowState) {
    remember_window_bounds_from_window(window, state);
    report_remembered_window_bounds(state);
}

fn emit_runtime_command(
    window: &WebviewWindow,
    command: Option<&str>,
    search_query: Option<&str>,
) -> Result<(), String> {
    let Some(payload) = build_runtime_payload(command, search_query) else {
        return Ok(());
    };
    window
        .emit(RUNTIME_COMMAND_EVENT, payload)
        .map_err(|e| format!("投递运行中命令失败: {e}"))
}

fn build_runtime_payload(
    command: Option<&str>,
    search_query: Option<&str>,
) -> Option<RuntimeCommandPayload> {
    let command = command.map(str::trim).unwrap_or_default();
    if command.is_empty() && search_query.is_none() {
        return None;
    }
    Some(RuntimeCommandPayload {
        command: command.to_string(),
        search_query: search_query.map(str::to_string),
    })
}

fn should_hide_for_blur_epoch(current_epoch: u64, scheduled_epoch: u64) -> bool {
    current_epoch == scheduled_epoch
}

fn schedule_hide_if_unfocused(window: WebviewWindow, state: Arc<FwWindowState>) {
    let scheduled_epoch = state.show_epoch.load(Ordering::Acquire);
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(FOCUS_HIDE_DELAY_MS)).await;
        if !should_hide_for_blur_epoch(state.show_epoch.load(Ordering::Acquire), scheduled_epoch)
            || !window.is_visible().unwrap_or(false)
            || crate::native_dialog::has_native_dialog()
            || window.is_focused().unwrap_or(false)
        {
            return;
        }
        hide_without_animation(&window, &state);
    });
}

fn remember_window_bounds_from_window(window: &WebviewWindow, state: &FwWindowState) {
    let Ok(position) = window.outer_position() else {
        return;
    };
    let Ok(size) = window.inner_size() else {
        return;
    };
    remember_window_bounds(state, WindowBounds { position, size });
}

fn remember_window_bounds(state: &FwWindowState, bounds: WindowBounds) {
    if !is_valid_window_bounds(bounds) {
        return;
    }
    if let Ok(mut last) = state.last_window_bounds.lock() {
        *last = Some(bounds);
    }
}

fn restore_window_bounds(window: &WebviewWindow, state: &FwWindowState) {
    let bounds = state.last_window_bounds.lock().ok().and_then(|last| *last);
    if let Some(bounds) = bounds {
        let _ = window.set_size(bounds.size);
        let _ = window.set_position(bounds.position);
    }
}

fn hide_without_animation(window: &WebviewWindow, state: &FwWindowState) {
    remember_window_bounds_from_window(window, state);
    report_remembered_window_bounds(state);
    let _ = window.set_position(PhysicalPosition::new(-10000, -10000));
    let _ = window.hide();
}

fn stage_initial_show(window: &WebviewWindow, state: &FwWindowState) {
    if state
        .last_window_bounds
        .lock()
        .ok()
        .and_then(|last| *last)
        .is_none()
    {
        remember_window_bounds_from_window(window, state);
    }
    let _ = window.set_position(PhysicalPosition::new(-10000, -10000));
    let _ = window.hide();
}

fn schedule_window_bounds_report(window: WebviewWindow, state: Arc<FwWindowState>) {
    let seq = state
        .bounds_report_seq
        .fetch_add(1, Ordering::Relaxed)
        .saturating_add(1);
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(BOUNDS_REPORT_DELAY_MS)).await;
        if state.bounds_report_seq.load(Ordering::Relaxed) != seq {
            return;
        }
        remember_window_bounds_from_window(&window, &state);
        report_remembered_window_bounds(&state);
    });
}

fn report_remembered_window_bounds(state: &FwWindowState) {
    let bounds = state.last_window_bounds.lock().ok().and_then(|last| *last);
    let Some(bounds) = bounds else {
        return;
    };
    if !is_valid_window_bounds(bounds) {
        return;
    }
    write_stdout_json_line(serde_json::json!({
        "type": "fw-app-window-bounds",
        "windowBounds": {
            "x": bounds.position.x,
            "y": bounds.position.y,
            "width": bounds.size.width,
            "height": bounds.size.height,
        }
    }));
}

fn is_valid_window_bounds(bounds: WindowBounds) -> bool {
    if bounds.position.x <= HIDDEN_POSITION_THRESHOLD
        || bounds.position.y <= HIDDEN_POSITION_THRESHOLD
    {
        return false;
    }
    bounds.size.width >= MIN_WINDOW_WIDTH && bounds.size.height >= MIN_WINDOW_HEIGHT
}

fn write_stdout_json_line(value: serde_json::Value) {
    let mut out = std::io::stdout();
    let _ = writeln!(out, "{}", value);
    let _ = out.flush();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skips_runtime_payload_without_command_or_query() {
        assert!(build_runtime_payload(None, None).is_none());
    }

    #[test]
    fn builds_runtime_payload_for_existing_command() {
        let payload = build_runtime_payload(Some(" open-search "), None)
            .expect("command payload should be built");

        assert_eq!(payload.command, "open-search");
        assert!(payload.search_query.is_none());
    }

    #[test]
    fn builds_publish_runtime_payload_with_search_query() {
        let payload = build_runtime_payload(Some("publish"), Some("abc"))
            .expect("publish payload should be built");

        assert_eq!(payload.command, "publish");
        assert_eq!(payload.search_query.as_deref(), Some("abc"));
    }

    #[test]
    fn builds_publish_runtime_payload_with_empty_query() {
        let payload = build_runtime_payload(Some("publish"), Some(""))
            .expect("publish payload should be built with empty query");

        assert_eq!(payload.command, "publish");
        assert_eq!(payload.search_query.as_deref(), Some(""));
    }

    #[test]
    fn command_delivery_queues_before_listener_ready_and_dispatches_after() {
        let mut delivery = CommandDeliveryState::default();
        assert_eq!(delivery.enqueue_or_dispatch("first"), None);
        assert_eq!(delivery.enqueue_or_dispatch("second"), None);
        assert_eq!(delivery.mark_listener_ready().as_deref(), Some("second"));
        assert_eq!(delivery.mark_listener_ready(), None);
        assert_eq!(
            delivery.enqueue_or_dispatch("live-query").as_deref(),
            Some("live-query")
        );
        assert_eq!(delivery.mark_listener_ready(), None);
    }

    #[test]
    fn supported_control_actions_exclude_retired_publish_and_capability_actions() {
        for allowed in ["show", "hide", "toggle", "close"] {
            assert!(
                is_supported_control_action(allowed),
                "常规窗口指令 {allowed} 必须保留"
            );
        }
        for retired in [
            "publish",
            "describeCapabilities",
            "invokeCapability",
            "queryCapabilityOptions",
        ] {
            assert!(
                !is_supported_control_action(retired),
                "旧控制动作 {retired} 必须拒绝"
            );
        }
    }

    #[test]
    fn stale_blur_hide_is_cancelled_when_show_epoch_advances() {
        assert!(should_hide_for_blur_epoch(3, 3));
        assert!(!should_hide_for_blur_epoch(4, 3));
    }

    #[test]
    fn window_presentation_evaluates_show_visibility_and_focus_truthfully() {
        let shown_and_focused =
            evaluate_window_presentation(Ok(()), Ok(true), Ok(()), Ok(true))
                .expect("visible and focused should succeed");
        assert_eq!(
            shown_and_focused,
            WindowPresentOutcome {
                window_shown: true,
                window_focused: true,
            }
        );

        // 显示成功但聚焦调用失败或未获焦：windowShown=true, windowFocused=false
        let focus_err = evaluate_window_presentation(
            Ok(()),
            Ok(true),
            Err("focus denied".to_string()),
            Ok(false),
        )
        .expect("visible window with failed focus should report windowFocused=false");
        assert_eq!(
            focus_err,
            WindowPresentOutcome {
                window_shown: true,
                window_focused: false,
            }
        );

        let unfocused = evaluate_window_presentation(Ok(()), Ok(true), Ok(()), Ok(false))
            .expect("visible unfocused window should report windowFocused=false");
        assert_eq!(
            unfocused,
            WindowPresentOutcome {
                window_shown: true,
                window_focused: false,
            }
        );

        // 显示调用失败或窗口仍不可见：不得返回 windowShown=true，应显式返回错误
        let show_err = evaluate_window_presentation(
            Err("window closed".to_string()),
            Ok(false),
            Ok(()),
            Ok(false),
        )
        .expect_err("show failure must fail instead of returning windowShown=true");
        assert!(show_err.contains("window closed"));

        let not_visible = evaluate_window_presentation(Ok(()), Ok(false), Ok(()), Ok(false))
            .expect_err("invisible window must fail instead of returning windowShown=true");
        assert!(not_visible.contains("未能"));

        let vis_err = evaluate_window_presentation(
            Ok(()),
            Err("probe failed".to_string()),
            Ok(()),
            Ok(false),
        )
        .expect_err("visibility probe failure must not assume windowShown=true");
        assert!(vis_err.contains("probe failed"));
    }
}
