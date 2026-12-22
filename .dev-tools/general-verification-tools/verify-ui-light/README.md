> 归属：[长期验证原子](../README.md)

# verify-ui-light：轻量快检档界面自动化验收

通过仓内 `.dev-tools/common/localinst` 自隔离会话托管 Go 侧车与 Vite 开发服务器，用无头 Chromium/Edge 原生 CDP 驱动真实页面完成核心交互与持久化回环。所有运行数据只落在临时隔离目录，零桌面弹窗、零哨兵越界、零源码工作区污染。

## 用法

```text
# 现场把最新 Go 侧车编译到临时隔离目录，运行后自动清理
node .dev-tools/general-verification-tools/verify-ui-light/run.mjs

# 复用已有侧车
node .dev-tools/general-verification-tools/verify-ui-light/run.mjs --backend-exe <path>
```

## 验收项

1. 开发桥接端点 `GET /__everything_dev_endpoint`：200、`Cache-Control: no-store`、`ws://127.0.0.1:`、token 非空、`dataDir` 与隔离会话目录同址；
2. 真实本机 WebSocket 控制面回环：`everything.health`、`everything.setup.get`（`configured=false` 且实例名包含隔离实例后缀）、`access.createKey` → `load` → `deleteKey` 且校验落盘于隔离 data 目录；
3. 原生 CDP 无头浏览器打开页面（1280×800），等待 `.everything-app`、TopBar 与 `SetupConsentDialog` 就绪；
4. `reload` 后断言仍为同一健康就绪态；
5. `console error` 与页面未捕获异常均为 0，保存 `ui-light-verified.png`（> 1KB）与 `verify-ui-light.report.json`；
6. 停机后确认全部追踪端口关闭、哨兵主目录全空、源码工作区零污染。
