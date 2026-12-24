> 归属：[开发工具](../README.md)

# general-verification-tools：长期验证原子

本目录存放 `everything` 的长期验证工具，一个工具一个子目录。全部工具通过仓内 [`.dev-tools/common/localinst`](../common/README.md) 自隔离会话与零依赖原生 CDP 独立运行（无需任何外部租约服务或第三方浏览器测试 CLI），并由仓根 `eucli-run.json` 的薄封装按动作名自由叠层。

## 原子清单

日常改动后，在当前工作树运行 `pnpm run test:daily`。它复用下表的真实搜索联调，另跑 Go 和前端逻辑检查，不依赖桌面构建。环境、失败证据和安全边界见[日常静默验收](verify-daily/README.md)。

| 原子 | 入口 | 职责 |
| --- | --- | --- |
| [`verify-isolation`](verify-isolation/README.md) | `node .dev-tools/general-verification-tools/verify-isolation/run.mjs` | 完整自隔离自检：同机双实例并发、目录锁冲突（`EVERYTHING_DATA_DIR_IN_USE`）、端口冲突、参数优先级（`CLI > Env > launch.local.json`）、哨兵零越界与停机清零 |
| [真实搜索联调](verify-daily/README.md) | `node .dev-tools/general-verification-tools/verify-daily/run.mjs --integration-only` | `atom-search-integration`：仅小样本原版引擎、侧车和原生 CDP 无头浏览器，不重复运行单元测试 |
| [`verify-static-lint`](verify-static-lint/README.md) | `node .dev-tools/general-verification-tools/verify-static-lint/run.mjs` | 三语言统一静态检查：`tsc --noEmit`、`eslint .`、Go `golangci-lint`、Rust `cargo clippy -- -D warnings`；`--rust-test` 复用同一零污染保护执行 Rust 单测 |
| [`verify-secret-scan`](verify-secret-scan/README.md) | `node .dev-tools/general-verification-tools/verify-secret-scan/run.mjs` | 静态密钥扫描：以仓根 `.gitleaks.toml`（继承上游默认规则集）扫描工作树、暂存区与全量历史，命中内容强制脱敏 |
| [`verify-doc-check`](verify-doc-check/README.md) | `node .dev-tools/general-verification-tools/verify-doc-check/run.mjs` | 静态文档体检：基于 `edm` 校验死链、野文档、根 `README.md` 一跳直达硬门禁（`depth-exceeded`）与全部 Git 依赖锚点 |
| [`verify-ui-light`](verify-ui-light/README.md) | `node .dev-tools/general-verification-tools/verify-ui-light/run.mjs` | 轻量快检档界面自动化验收：`localinst` 托管 Go 侧车 + Vite，原生 CDP 无头浏览器校验开发桥接、控制面持久化回环与 reload 后主界面就绪 |
| [`verify-ui-property`](verify-ui-property/README.md) | `node .dev-tools/general-verification-tools/verify-ui-property/run.mjs` | 界面级随机属性探索：固定种子 Mulberry32 驱动原生 CDP 无头浏览器连续多步安全交互，逐步校验异常归零、主界面稳定挂载与 reload 恢复，失败留存种子、轨迹、截图与复现命令 |
| [`verify-desktop-silent`](verify-desktop-silent/README.md) | `node .dev-tools/general-verification-tools/verify-desktop-silent/run.mjs` | 完整静默实机档验收：隔离临时目录复制桌面应用并以 `--cdp-port` 静默拉起真机 WebView2，硬核验 Win32 隐藏窗口、进程树清零、端口关闭与 Tauri 运行时 |
| [`verify-testdata`](verify-testdata/README.md) | `node .dev-tools/general-verification-tools/verify-testdata/run.mjs` | 测试数据生成器端到端验收：`localinst` 自隔离会话与真实侧车 IPC 核验隔离实例、访问密钥与 setup 服务名，并用冻结异常样本反证错误路径与安全回收 |

## `eucli-run` 封装入口

底层原子统一由仓根 `eucli-run.json` 的 `atom-*` 动作声明，下列封装均通过仓库内置零依赖执行器 `node scripts/run-eucli-actions.mjs <动作名>` 直接驱动（与 GitHub Actions Windows 云端 CI 共享同一入口），也可通过 `eucli-run` 调用：

| 封装 | 串行动作 | 用途 |
| --- | --- | --- |
| `verify-static` | `atom-static-lint` → `atom-secret-scan` → `atom-doc-check` → `atom-version-check` → `atom-vendor-check` | 三语言静态检查、密钥扫描、文档一跳门禁、版本一致性与 vendor 校验 |
| `verify-unit` | `atom-test-build` → `atom-test-unit` → `atom-test-go` → `atom-test-rust` → `atom-test-property` → `atom-test-secret-scan` → `atom-test-doc-check` → `atom-test-testdata` → `atom-test-localinst` → `atom-test-ci-route` → `atom-test-dev-preview` | 构建脚本单测、界面单测、Go 单测、Rust 单测、属性测试、密钥扫描单测、文档体检单测、测试数据单测、自隔离基建单测、云端 CI 路由与 `dev-preview` 离线自测 |
| `verify-ui-fast` | `atom-ui-light` → `atom-ui-property` | 轻量界面验收与界面级随机属性探索 |
| `verify-instances` | `ci-route`（默认路由至云端 CI） | 默认接管/触发云端 CI 执行 Windows 自隔离实机验收 |
| `verify-instances-local` | `atom-verify-isolation` → `atom-inst-testdata` → `verify-ui-fast` → `atom-desktop-silent` | 本机兜底与 Windows 云端 CI 实际执行的真实多实例隔离、测试数据真机、界面快检与静默桌面实机组合 |
| `verify-fast` | `verify-static` → `atom-test-property` → `atom-ui-light` | 静态防线、属性测试与轻量界面验收的快速组合 |
| `verify-all` | `ci-route`（默认路由至云端 CI） | 默认接管/触发云端 CI 执行整仓全量验收 |
| `verify-all-local` | `verify-static` → `verify-unit` → `verify-instances-local` → `atom-search-integration` | 本机兜底的整仓全量验证，含首启、自隔离实机与搜索联调 |

在仓库根直接运行或通过 `eucli-run` 运行封装：

```text
node scripts/run-eucli-actions.mjs --list
node scripts/run-eucli-actions.mjs verify-static
node scripts/run-eucli-actions.mjs verify-instances
node scripts/run-eucli-actions.mjs verify-instances-local
eucli-run run everything verify-static
```

封装由纯 Node ESM 零依赖脚本 `scripts/run-eucli-actions.mjs` 驱动：按动作名读取 `eucli-run.json` 串行执行，失败立即透传退出码，并以环境变量调用栈防止循环引用与超深嵌套。GitHub Actions Windows 云端 CI（`.github/workflows/ci.yml`）复用同一执行器依次运行 `verify-static`、`verify-unit`、`package` 与 `verify-instances-local`。

<!-- edm-dep: eucli-run.json @ 9a92f80329c8 -->
