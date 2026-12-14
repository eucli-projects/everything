use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use tauri::Manager;

use crate::backend_sidecar::{stop_everything_runtime, BackendState};
use crate::fw_window::{report_current_window_bounds, FwWindowState};
use crate::single_instance;
use crate::text_selection_service::TextSelectionServiceState;

#[derive(Clone)]
pub(crate) struct ShutdownState {
    backend: Arc<BackendState>,
    window: Arc<FwWindowState>,
    text_selection: Arc<TextSelectionServiceState>,
    desktop_identifier: Arc<String>,
    shutting_down: Arc<AtomicBool>,
}

impl ShutdownState {
    pub(crate) fn new(
        backend: Arc<BackendState>,
        window: Arc<FwWindowState>,
        text_selection: Arc<TextSelectionServiceState>,
        desktop_identifier: String,
    ) -> Self {
        Self {
            backend,
            window,
            text_selection,
            desktop_identifier: Arc::new(desktop_identifier),
            shutting_down: Arc::new(AtomicBool::new(false)),
        }
    }

    pub(crate) fn is_shutting_down(&self) -> bool {
        self.shutting_down.load(Ordering::Acquire)
    }

    pub(crate) fn shutdown(&self, app: tauri::AppHandle) {
        if self.shutting_down.swap(true, Ordering::AcqRel) {
            return;
        }
        self.text_selection.stop();
        if let Some(window) = app.get_webview_window("main") {
            report_current_window_bounds(&window, &self.window);
        }
        stop_everything_runtime(&app);
        self.backend.stop_sync();
        single_instance::remove_current_instance_state(&self.desktop_identifier);
        app.exit(0);
    }
}
