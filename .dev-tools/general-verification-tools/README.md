> 归属：[开发工具总索引](../README.md)

# general-verification-tools：应用栈与原生 CDP 验证插件

本目录存放 `everything` 专属的插件式验证原子（与 `.dev-tools/cmd/` 中的纯 Go `eucli-test-base` 通用底座互补，模板版本见 `eucli-templates.json`）。全部插件通过仓内 [`.dev-tools/common/node-cdp`](../common/README.md) 自隔离会话与零依赖原生 CDP 独立运行，每颗原子自带离线单测，并统一通过仓根 `eucli-run.json` 编排。

## 插件原子清单

| 原子 | 入口 | 职责 |
| --- | --- | --- |
| [`verify-app-lint`](verify-app-lint/README.md) | `node .dev-tools/general-verification-tools/verify-app-lint/run.mjs` | 前端与 Rust 静态检查插槽：`tsc`、类型感知 ESLint、Rust `cargo clippy --all-targets -- -D warnings`；`--rust-test` 复用零污染保护跑 Rust 单测 |
| [`verify-daily`](verify-daily/README.md) | `node .dev-tools/general-verification-tools/verify-daily/run.mjs` | 日常静默验收与真实搜索联调（小样本便携 Everything 引擎 + 侧车 + 无头浏览器原生 CDP） |
| [`verify-app-isolation`](verify-app-isolation/README.md) | `node .dev-tools/general-verification-tools/verify-app-isolation/run.mjs` | 真实 Go 侧车与真实 Windows Tauri 桌面双开并发隔离、目录锁/端口冲突拒绝、参数优先级与零污染校验 |
| [`verify-app-testdata`](verify-app-testdata/README.md) | `node .dev-tools/general-verification-tools/verify-app-testdata/run.mjs` | `everything` 测试数据生成器与真实 Go 侧车端到端 WebSocket IPC 核验、冻结异常样本反证与 `clean` 安全回收 |
| [`verify-ui-light`](verify-ui-light/README.md) | `node .dev-tools/general-verification-tools/verify-ui-light/run.mjs` | 轻量快检档界面验收：隔离会话 + 原生零依赖 CDP 验证开发桥接、控制面持久化回环与 reload 后主界面就绪 |
| [`verify-ui-property`](verify-ui-property/README.md) | `node .dev-tools/general-verification-tools/verify-ui-property/run.mjs` | 界面级随机属性探索：Mulberry32 确定性多步交互并逐步校验硬不变量，失败留证轨迹与复现命令 |
| [`verify-desktop-silent`](verify-desktop-silent/README.md) | `node .dev-tools/general-verification-tools/verify-desktop-silent/run.mjs` | 完整静默实机档：隐藏窗口拉起真实桌面副本与原生 WebView2 CDP，核验隔离、真机就绪与进程树清零 |

## 自测

```powershell
go -C .dev-tools run ./cmd/run-actions --root .. atom-test-app-plugins
```
