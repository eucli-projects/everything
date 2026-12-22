> 归属：[长期验证原子](../README.md)

# verify-desktop-silent：完整静默实机档验收

通过仓内 `.dev-tools/common/localinst` 在临时隔离目录复制一份独立桌面应用，以 CLI 参数（`--instance` / `--data-dir` / `--cdp-port` / `--fw-launched --fw-action hide`）静默启动真实 Tauri 客户端与 WebView2 远程调试端口，使用零外部依赖原生 CDP 完成 Win32 静默隐藏窗口、进程级 WebView2 隔离、运行时断言与退出后回收的硬验收。

## 用法

```text
# 探测 dist-app/v5-windows/package 与 dist-app/v5-windows-dev/package
node .dev-tools/general-verification-tools/verify-desktop-silent/run.mjs

# 缺包时构建开发包
node .dev-tools/general-verification-tools/verify-desktop-silent/run.mjs --build-if-missing

# 指定应用包目录
node .dev-tools/general-verification-tools/verify-desktop-silent/run.mjs --app-dir <dir>
```

应用包必须同时包含 `everything.exe`、`everything-backend.exe` 与 `vendor/everything`。

## 验收项

1. `http://127.0.0.1:<cdpPort>/json/version` 与 `/json/list` 出现 `http://tauri.localhost` 或 `http://127.0.0.1` 应用页面目标；
2. Win32 隐藏窗口硬验收：PowerShell + `user32.dll` `EnumWindows` / `IsWindowVisible` / `GetClassName` 确认临时副本 `app/everything.exe` 可见应用窗口为 0（排除 `Tao Thread Event Target`、`IME`、`MSCTFIME UI`），`Tauri Window` 不可见，`MainWindowHandle` 为 0 或仅指向基础设施窗口；
3. WebView2 进程级隔离：`msedgewebview2.exe` 的 `--user-data-dir` 严格位于 `<dataDir>/webview2`，且故意毒化的 `WEBVIEW2_USER_DATA_FOLDER` 未被命中或创建；
4. 原生 CDP 接入：`typeof window.__TAURI_INTERNALS__ === 'object'`，`.everything-app` 与 `SetupConsentDialog` 就绪且无 `.everything-error-card`；通过 Tauri IPC `backend_endpoint` 核验侧车实例名带隔离后缀且 `dataDir` 位于本次会话目录内；
5. `single-instance.json` 收口于 `<dataDir>/single-instance.json`，`console error` 与未捕获异常均为 0；
6. 停机后确认残留进程为 0、CDP 端口关闭、哨兵主目录全空、源码工作区零污染。
