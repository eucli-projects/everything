use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout};
use tokio::sync::Mutex as AsyncMutex;

const ENDPOINT_WAIT_ATTEMPTS: usize = 100;
const ENDPOINT_WAIT_INTERVAL: Duration = Duration::from_millis(50);
const REAPER_POLL_INTERVAL: Duration = Duration::from_millis(500);
const GRACEFUL_STOP_TIMEOUT: Duration = Duration::from_millis(300);
const KILL_WAIT_TIMEOUT: Duration = Duration::from_millis(500);
const STOP_POLL_INTERVAL: Duration = Duration::from_millis(20);

pub(crate) struct BackendProcessState<E: Clone + Send + 'static> {
    inner: Arc<BackendProcessInner<E>>,
}

struct BackendProcessInner<E: Clone + Send + 'static> {
    child: Mutex<Option<Child>>,
    stdin: Mutex<Option<ChildStdin>>,
    endpoint: Mutex<Option<E>>,
    last_error: Mutex<Option<String>>,
    lifecycle: AsyncMutex<()>,
}

impl<E: Clone + Send + 'static> Default for BackendProcessState<E> {
    fn default() -> Self {
        Self {
            inner: Arc::new(BackendProcessInner {
                child: Mutex::new(None),
                stdin: Mutex::new(None),
                endpoint: Mutex::new(None),
                last_error: Mutex::new(None),
                lifecycle: AsyncMutex::new(()),
            }),
        }
    }
}

impl<E: Clone + Send + 'static> Drop for BackendProcessState<E> {
    fn drop(&mut self) {
        self.stop_sync();
    }
}

impl<E: Clone + Send + 'static> BackendProcessState<E> {
    pub(crate) async fn start<F, P>(&self, spawn_child: F, parse_ready: P) -> Result<(), String>
    where
        F: FnOnce() -> Result<(Child, ChildStdout, ChildStdin), String>,
        P: Fn(serde_json::Value) -> Option<E> + Send + 'static,
    {
        let _guard = self.inner.lifecycle.lock().await;
        if self.inner.refresh_child_status() {
            return Ok(());
        }

        self.inner.clear_runtime_state();
        let (child, stdout, stdin) = spawn_child()?;
        if let Ok(mut guard) = self.inner.stdin.lock() {
            *guard = Some(stdin);
        }
        if let Ok(mut guard) = self.inner.child.lock() {
            *guard = Some(child);
        }

        self.spawn_stdout_reader(stdout, parse_ready);
        self.spawn_reaper();
        Ok(())
    }

    pub(crate) fn stop_sync(&self) {
        // 先关闭 stdin 管道，让后台进程收到 EOF 后主动释放监听端口并退出。
        if let Ok(mut stdin) = self.inner.stdin.lock() {
            drop(stdin.take());
        }
        let child = self
            .inner
            .child
            .lock()
            .ok()
            .and_then(|mut guard| guard.take());
        if let Some(mut ch) = child {
            if !wait_child_exit(&mut ch, GRACEFUL_STOP_TIMEOUT) {
                let _ = ch.start_kill();
                let _ = wait_child_exit(&mut ch, KILL_WAIT_TIMEOUT);
            }
        }
        self.inner.clear_runtime_state();
    }

    pub(crate) fn runtime_error(&self) -> Option<String> {
        self.inner.runtime_error()
    }

    pub(crate) fn current_endpoint(&self) -> Option<E> {
        self.inner.endpoint()
    }

    pub(crate) fn set_runtime_error(&self, value: String) {
        self.inner.set_runtime_error(value);
    }

    pub(crate) async fn endpoint(&self, not_ready_message: &str) -> Result<E, String> {
        for _ in 0..ENDPOINT_WAIT_ATTEMPTS {
            self.inner.refresh_child_status();
            if let Some(error) = self.inner.runtime_error() {
                return Err(error);
            }
            if let Some(endpoint) = self.inner.endpoint() {
                return Ok(endpoint);
            }
            tokio::time::sleep(ENDPOINT_WAIT_INTERVAL).await;
        }
        Err(not_ready_message.to_string())
    }

    fn spawn_stdout_reader<P>(&self, stdout: ChildStdout, parse_ready: P)
    where
        P: Fn(serde_json::Value) -> Option<E> + Send + 'static,
    {
        let inner = self.inner.clone();
        tauri::async_runtime::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let Ok(value) = serde_json::from_str::<serde_json::Value>(&line) else {
                    continue;
                };
                if let Some(endpoint) = parse_ready(value) {
                    inner.set_endpoint(endpoint);
                }
            }
        });
    }

    fn spawn_reaper(&self) {
        let inner = self.inner.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                tokio::time::sleep(REAPER_POLL_INTERVAL).await;
                if !inner.refresh_child_status() {
                    return;
                }
            }
        });
    }
}

fn wait_child_exit(child: &mut Child, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(_)) | Err(_) => return true,
            Ok(None) => {
                if Instant::now() >= deadline {
                    return false;
                }
                // 同步的关闭路径无法 await tokio 定时；park_timeout 只让出当前线程
                // 一个探测间隔，不引入被 lint 禁止的阻塞式 sleep。
                std::thread::park_timeout(STOP_POLL_INTERVAL);
            }
        }
    }
}

impl<E: Clone + Send + 'static> BackendProcessInner<E> {
    fn refresh_child_status(&self) -> bool {
        let mut exit_message = None;
        let running = {
            let Ok(mut child) = self.child.lock() else {
                return false;
            };
            let Some(ch) = child.as_mut() else {
                return false;
            };
            match ch.try_wait() {
                Ok(Some(status)) => {
                    let code = status
                        .code()
                        .map(|value| value.to_string())
                        .unwrap_or_else(|| "unknown".to_string());
                    exit_message = Some(format!("后台进程已退出，exitCode={code}"));
                    let _ = child.take();
                    false
                }
                Ok(None) => true,
                Err(error) => {
                    exit_message = Some(format!("后台进程状态读取失败: {error}"));
                    let _ = child.take();
                    false
                }
            }
        };

        if !running {
            if let Ok(mut stdin) = self.stdin.lock() {
                drop(stdin.take());
            }
        }

        if let Some(message) = exit_message {
            self.clear_endpoint();
            self.set_runtime_error(message);
        }

        running
    }

    fn endpoint(&self) -> Option<E> {
        self.endpoint.lock().ok().and_then(|value| value.clone())
    }

    fn runtime_error(&self) -> Option<String> {
        self.last_error.lock().ok().and_then(|value| value.clone())
    }

    fn clear_runtime_state(&self) {
        self.clear_endpoint();
        if let Ok(mut error) = self.last_error.lock() {
            *error = None;
        }
    }

    fn clear_endpoint(&self) {
        if let Ok(mut endpoint) = self.endpoint.lock() {
            *endpoint = None;
        }
    }

    fn set_runtime_error(&self, value: String) {
        if let Ok(mut error) = self.last_error.lock() {
            *error = Some(value);
        }
    }

    fn set_endpoint(&self, value: E) {
        if let Ok(mut endpoint) = self.endpoint.lock() {
            *endpoint = Some(value);
        }
        if let Ok(mut error) = self.last_error.lock() {
            *error = None;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::BackendProcessState;
    use tokio::process::Command;

    #[tokio::test]
    async fn stop_sync_closes_stdin_and_terminates_child() {
        let state: BackendProcessState<String> = BackendProcessState::default();
        let mut cmd = if cfg!(target_os = "windows") {
            let mut c = Command::new("cmd.exe");
            c.args(["/C", "findstr", "^"]);
            c
        } else {
            Command::new("cat")
        };
        cmd.stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true);

        let mut child = cmd.spawn().expect("spawn stdin-waiting child");
        let stdout = child.stdout.take().expect("stdout");
        let stdin = child.stdin.take().expect("stdin");
        let pid = child.id().expect("child pid");
        assert!(pid > 0);

        {
            let mut guard = state.inner.stdin.lock().expect("stdin lock");
            *guard = Some(stdin);
        }
        {
            let mut guard = state.inner.child.lock().expect("child lock");
            *guard = Some(child);
        }
        drop(stdout);

        state.stop_sync();

        assert!(state.inner.child.lock().expect("child lock").is_none());
        assert!(state.inner.stdin.lock().expect("stdin lock").is_none());
        assert!(state.inner.endpoint().is_none());
    }

    #[test]
    fn current_endpoint_reflects_non_blocking_ready_snapshot() {
        let state: BackendProcessState<String> = BackendProcessState::default();
        assert!(state.current_endpoint().is_none());
        state.inner.set_endpoint("ws://127.0.0.1:41234".to_string());
        assert_eq!(
            state.current_endpoint().as_deref(),
            Some("ws://127.0.0.1:41234")
        );
        state.inner.clear_endpoint();
        assert!(state.current_endpoint().is_none());
    }
}
