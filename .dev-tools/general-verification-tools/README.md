> 归属：[开发工具](../README.md)

# general-verification-tools：长期验证原子

本目录存放 `everything` 的长期验证工具，一个工具一个子目录。全部工具可独立直调，并由仓根 `eucli-run.json` 的薄封装按动作名自由叠层：底层原子只做一件事，上层封装只做串行编排，支持任意多层嵌套。

## 原子清单

日常改动后，在当前工作树运行 `pnpm run test:daily`。它复用下表的真实搜索联调，另跑 Go 和前端逻辑检查，不依赖桌面构建。环境、失败证据和安全边界见[日常静默验收](verify-daily/README.md)。

| 原子 | 入口 | 职责 |
| --- | --- | --- |
| [真实搜索联调](verify-daily/README.md) | `node .dev-tools/general-verification-tools/verify-daily/run.mjs --integration-only` | `atom-search-integration`：仅小样本原版引擎、侧车和无头浏览器，不重复运行单元测试 |
| [`verify-static-lint`](verify-static-lint/README.md) | `node .dev-tools/general-verification-tools/verify-static-lint/run.mjs` | 三语言统一静态检查：`tsc --noEmit`、`eslint .`、Go `golangci-lint`、Rust `cargo clippy -- -D warnings`；`--rust-test` 复用同一零污染保护执行 Rust 单测 |
| [`verify-secret-scan`](verify-secret-scan/README.md) | `node .dev-tools/general-verification-tools/verify-secret-scan/run.mjs` | 静态密钥扫描：以仓根 `.gitleaks.toml`（继承上游默认规则集）扫描工作树、暂存区与全量历史，命中内容强制脱敏 |
| [`verify-ui-light`](verify-ui-light/README.md) | `node .dev-tools/general-verification-tools/verify-ui-light/run.mjs` | 轻量快检档界面自动化验收：`eucli-inst` 托管 Go 侧车 + Vite，无头 `playwright-cli` 校验开发桥接、控制面持久化回环与 reload 后主界面就绪 |
| [`verify-ui-property`](verify-ui-property/README.md) | `node .dev-tools/general-verification-tools/verify-ui-property/run.mjs` | 界面级随机属性探索：固定种子 Mulberry32 驱动无头 `playwright-cli` 连续多步安全交互，逐步校验异常归零、主界面稳定挂载与 reload 恢复，失败留存种子、轨迹、截图与复现命令 |
| [`verify-desktop-silent`](verify-desktop-silent/README.md) | `node .dev-tools/general-verification-tools/verify-desktop-silent/run.mjs` | 完整静默实机档验收：租约内复制桌面应用并静默拉起真机 WebView2 CDP，硬核验 Win32 隐藏窗口、进程树清零、端口关闭与 Tauri 运行时 |
| [`verify-testdata`](verify-testdata/README.md) | `node .dev-tools/general-verification-tools/verify-testdata/run.mjs` | 测试数据生成器端到端验收：真实 `eucli-inst` 租约与真实侧车 IPC 核验隔离实例、访问密钥与 setup 服务名，并用冻结异常样本反证错误路径与安全回收 |

## `eucli-run` 封装入口

底层原子统一由仓根 `eucli-run.json` 的 `atom-*` 动作声明，下列封装均通过仓库内置零依赖执行器 `node scripts/run-eucli-actions.mjs <动作名>` 直接驱动（与 GitHub Actions Windows 云端 CI 共享同一入口），也可通过 `eucli-run` 调用：

| 封装 | 串行动作 | 用途 |
| --- | --- | --- |
| `verify-static` | `atom-static-lint` → `atom-secret-scan` → `atom-version-check` → `atom-vendor-check` | 三语言静态检查、密钥扫描、版本一致性与 vendor 校验 |
| `verify-unit` | `atom-test-build` → `atom-test-unit` → `atom-test-go` → `atom-test-rust` → `atom-test-property` → `atom-test-secret-scan` → `atom-test-testdata` | 构建脚本单测、界面单测、Go 单测、Rust 单测、属性测试、密钥扫描单测与测试数据单测 |
| `verify-ui-fast` | `atom-ui-light` → `atom-ui-property` | 轻量界面验收与界面级随机属性探索 |
| `verify-fast` | `verify-static` → `atom-test-property` → `atom-ui-light` | 静态防线、属性测试与轻量界面验收的快速组合 |
| `verify-all` | `verify-static` → `verify-unit` → `verify-ui-fast` → `atom-search-integration` → `atom-inst-testdata` → `atom-desktop-silent` | 按需执行的全量验证，含首启、搜索联调和静默桌面验收 |

属性测试相关动作：

- `atom-test-property`：以固定种子与固定运行次数执行 `vitest --config vitest.property.config.ts`，可用 `PROPERTY_SEED` 覆盖种子复现；
- `atom-ui-property`：以固定种子驱动无头浏览器连续随机交互，逐步校验界面硬不变量。

密钥扫描相关动作：

- `atom-secret-scan`：以仓根 `.gitleaks.toml` 依次执行 `dir`、`staged`、`git` 三种范围的静态密钥扫描（默认 `all`）；
- `atom-test-secret-scan`：密钥扫描原子的参数解析、三级定位与真实 `gitleaks` 负向反证单测。

测试数据相关动作：

- `testdata-list`：列出测试数据生成器的预设与主题；
- `atom-test-testdata`：测试数据生成器与端到端验收原子的 `node:test` 单测；
- `atom-inst-testdata`：真实 `eucli-inst` 租约与真实侧车的端到端验收。

在仓库根直接运行或通过 `eucli-run` 运行封装：

```text
node scripts/run-eucli-actions.mjs --list
node scripts/run-eucli-actions.mjs verify-static
eucli-run run everything verify-static
```

封装由纯 Node ESM 零依赖脚本 `scripts/run-eucli-actions.mjs` 驱动：按动作名读取 `eucli-run.json` 串行执行，失败立即透传退出码，并以环境变量调用栈防止循环引用与超深嵌套。GitHub Actions Windows 云端 CI（`.github/workflows/ci.yml`）复用同一执行器运行 `verify-static`、`verify-unit` 与 `package`；依赖 `eucli-inst` 租约与本地真实引擎/桌面的动作（`verify-ui-fast`、`atom-search-integration`、`atom-inst-testdata`、`atom-desktop-silent`）暂留本地执行。

<!-- edm-dep: eucli-run.json @ 5d33213c5bea -->
