# Everything

集成官方 voidtools Everything 搜索能力的 Fast Window v5 桌面应用（Tauri v2 壳 + React/Vite 前端 + Go sidecar 架构），全面对齐 `eucli-repo-base` 与 `eucli-test-base` 纯 Go 开发治理底座（模板版本以 `eucli-templates.json` 为唯一事实源）。

**职责边界**
- 负责：随包托管并校验 `Everything.exe` / `es.exe`，以应用自有全局索引实例提供本地文件极速检索与宿主快捷命令入口；开发态（`fast-window-everything-dev`）与正式态（`fast-window-everything-release`）实例严格隔离、互不冲突。
- 不负责：侵入用户自行安装的系统 Everything 实例，也不负责人工维护远程发布凭据（商店化封装、校验、GitHub Release 发布与商店目录更新由本仓 GitHub Actions 云端发布流程 `.github/workflows/release.yml` 依托 `eucli-projects/fast-window-release-workflows` 完成，零外部私有 CLI 依赖）。

## 场景速查（先用现成工具，不另起炉灶）

- **本地看桌面效果 / 联调**：用 [dev-preview](.dev-tools/dev-preview/README.md) 一键拉起隔离桌面实例（默认 `fresh-empty` 预设，可选 `access-ready` / `stress-keys`，绝不干扰系统 Everything），不散装起进程。
- **造客户端测试数据**：优先用 [eucli-testdata](.dev-tools/eucli-testdata/README.md) 产出外部访问配置、压力密钥与冻结异常样本，缺场景往生成器里补，不手拼假配置。
- **日常快验与改动验收**：日常改完先跑 `pnpm run test:daily`（见 [verify-daily](.dev-tools/general-verification-tools/verify-daily/README.md)）；全套门禁统一经 [run-actions](.dev-tools/cmd/run-actions/README.md) 驱动 `eucli-run.json` 动作（轻检跑本机 `verify-static` / `verify-unit` / `verify-fast`，重型真机 `verify-instances` / `verify-all` 默认经 [ci-route](.dev-tools/cmd/ci-route/README.md) 走云端 CI 并在结束后自动归档日志，可随时用 `ci-logs-sync` 补拉最近 100 次云端日志）。

## 完整总目录

### 一、开发、配置与服务协议（[文档总索引](docs/README.md)）

| 章节 | 干嘛的 | 什么时候翻阅 |
| --- | --- | --- |
| [开发、构建与测试](docs/development.md) | 本地启动、vendor 校验、原生 Query2W 分页与索引内存机制、全量验证与云端 CI 协作流 | 初次接手、本地开发、校验 vendor 或提 PR 时 |
| [划词动作服务提供说明](docs/text-selection-service.md) | `text-selection.actions@1.0.0` 静态声明、宿主控制通道、隔离直连与 `search-files` 契约 | 接入或核对 Everything 划词服务提供方行为时 |
| [开发配置 (`dev/`)](dev/README.md) | 本机编译产物与发版包输出目录覆盖规则 | 需要把构建/打包输出改到自定义目录时 |
| [启动配置 (`launch/`)](launch/README.md) | 同机多实例隔离标识、数据目录与开发服务器端口配置 | 本机多分支或同时运行多份实例时 |
| [第三方组件声明 (`vendor/`)](vendor/everything/windows-x64/THIRD_PARTY_NOTICES.md) | 随包内嵌 voidtools `Everything.exe` / `es.exe` 便携运行时版本与许可声明 | 核查随包第三方二进制版本与合规信息时 |

### 二、纯 Go 治理底座、应用造数与本地预览工具（[开发工具总索引](.dev-tools/README.md)）

| 工具 / 模块 | 干嘛的 | 什么时候翻阅 |
| --- | --- | --- |
| [共享支撑底座 (`common/`)](.dev-tools/common/README.md) | 纯标准库 Go 公共底座（`toolutil`/`localinst`/`testdatagen`/`ciroute`/`cilogs`/`actionrunner`/`preview`）与原生 CDP 支撑（`node-cdp/`） | 维护或新增验证原子、造数主题与原生 CDP 脚本时 |
| [跨平台动作执行器 (`run-actions`)](.dev-tools/cmd/run-actions/README.md) | 读取 `eucli-run.json` 顺序或有界并行编排薄封装动作，防循环调用并透传退出码 | 本地或云端 CI 触发组合验证动作时 |
| [云端 CI 路由器 (`ci-route`)](.dev-tools/cmd/ci-route/README.md) | 重型验证默认云端 CI 路由器（自动接管/触发云端，跑完自动归档日志，保留 `*-local` 本机兜底） | 理解或排查 `verify-all` / `verify-instances` 路由行为时 |
| [云端日志滚动档案 (`ci-logs`)](.dev-tools/cmd/ci-logs/README.md) | 增量拉取最近 100 次云端测试与发版完整日志、作业耗时与汇总索引，自适应单仓/多分支空间落点并自带局部忽略 | 定期复盘云端耗时瓶颈、偶发抖动与历史失败根因时 |
| [底座造数命令行 (`cmd/eucli-testdata`)](.dev-tools/cmd/eucli-testdata/README.md) | `eucli-test-base` 纯标准库 Go 通用造数命令行入口（供底座契约验收） | 扩展通用 Go 造数底座或排查底座契约时 |
| [应用测试数据生成器 (`eucli-testdata`)](.dev-tools/eucli-testdata/README.md) | `everything` 专属测试数据生成器：空目录、外部访问就绪态、密钥压力态、定向注入与冻结异常样本 | 为本地预览或真实侧车铺设可复现 Everything 配置与密钥数据时 |
| [本地隔离预览启动器 (`dev-preview`)](.dev-tools/dev-preview/README.md) | 本地隔离桌面预览启动器：按需构建、按预设灌数、分配 CDP 端口、支持静默启动并在退出时自动回收 | 一键拉起本地隔离桌面预览或联调时 |

### 三、基础底座验证原子（`eucli-test-base` 纯标准库 Go）

| 验证原子 | 干嘛的 | 覆盖边界 |
| --- | --- | --- |
| [verify-static-lint](.dev-tools/cmd/verify-static-lint/README.md) | Go 静态门禁原子 | `.dev-tools` 与 `backend-go` 的 `gofmt`、`go build`、`go vet`、`golangci-lint`（14 项 v2 基线 + `depguard` + `forbidigo`） |
| [verify-secret-scan](.dev-tools/cmd/verify-secret-scan/README.md) | 静态密钥扫描原子 | 工作区、暂存区与全量历史 `gitleaks` 脱敏扫描及运行时陷阱负向反证 |
| [verify-doc-check](.dev-tools/cmd/verify-doc-check/README.md) | 静态文档体检原子 | `edm` 严格模式死链、野文档、根 `README.md` 一跳硬门禁与双项负向反证 |
| [verify-ssot](.dev-tools/cmd/verify-ssot/README.md) | 单一事实源通用基线与定制引导原子 | 自动校验根清单版本一致性（`package.json`、`tauri.conf*.json`、`Cargo.toml`）并输出按仓核查方向 |
| [verify-lint-baseline](.dev-tools/cmd/verify-lint-baseline/README.md) | 多栈严格 Lint 配置基线与定制引导原子 | 递归校验全仓 Rust（`src-tauri/Cargo.toml`）与 TypeScript（`tsconfig.json`/`eslint.config.mjs`）严格 Lint 基线（`LINT-09/10`） |
| [verify-timeout-baseline](.dev-tools/cmd/verify-timeout-baseline/README.md) | 防硬编码超时反模式基线与定制引导原子 | 全仓扫描非测试 Go 与 JS/TS 裸写硬编码超时字面量（`AP-01`） |
| [verify-test-system](.dev-tools/cmd/verify-test-system/README.md) | 测试体系合规元自检原子 | 全量技术栈无关硬规范（导入与同级隔离 `ISO-01/02/03`、单文件行数上限 `SIZE-01`、模板印记 `TPL-01`、工作流 `CI-01/02`、密钥/Git/文档树约束） |
| [verify-isolation](.dev-tools/cmd/verify-isolation/README.md) | 底座自隔离与进程树自检原子 | 并发隔离、目录锁与端口冲突拒绝、参数优先级、孙进程树清零与工作区零污染 |
| [verify-testdata](.dev-tools/cmd/verify-testdata/README.md) | 底座造数基线与契约自检原子 | 通用基线 + 模板提示：`--static` 快速目录核验与模板提示接入 `verify-static-readonly`，全套确定性字节指纹、`--append` 防重保旧、受保护路径守卫与 `clean` 安全回收接入 `verify-instances-local` |
| [verify-repro-build](.dev-tools/cmd/verify-repro-build/README.md) | 可复现构建验收原子 | 双独立缓存编译 `backend-go` 侧车逐字节 SHA-256 一致性与 `--help` 探针校验 |
| [verify-benchmark](.dev-tools/cmd/verify-benchmark/README.md) | 性能基准与基线回归原子 | 预热 + 多轮采样中位数/P95 绝对耗时阈值与基线 JSON 回归退化双重门禁 |

### 四、按仓裁剪后的可运行占位入口（`verify-placeholders`）

下列 5 个与 `everything` 真实相关且尚未独立自动化落位的占位入口接入 `verify-instances-local`（已由既有测试/门禁覆盖的 `verify-functional`、`verify-service-auth`、`verify-frontend-governance` 及不适用的 `verify-extension-install`、`verify-security-policy` 已裁剪移除）：

| 占位入口 | 对应主题 | 什么时候翻阅 |
| --- | --- | --- |
| [verify-data-migration](.dev-tools/cmd/verify-data-migration/README.md) | 数据迁移与故障恢复安全 | 补齐多步持久化演进与备份回滚自动验收时 |
| [verify-subprocess-safety](.dev-tools/cmd/verify-subprocess-safety/README.md) | 子进程限流与进程树安全终止 | 为 `Everything.exe` / `es.exe` / 侧车补齐输出限流与进程树压测时 |
| [verify-build-cache](.dev-tools/cmd/verify-build-cache/README.md) | 云端构建缓存配置与同仓互通 | 自动化核对 `ci.yml` 与 `release.yml` 跨栈构建缓存复用与隔离时 |
| [verify-path-centralization](.dev-tools/cmd/verify-path-centralization/README.md) | 路径与文件名函数化归口（去硬拼接） | 收敛配置、数据、访问与运行时路径构造并补齐静态门禁时 |
| [verify-visual-tokens](.dev-tools/cmd/verify-visual-tokens/README.md) | 视觉色号与间距设计令牌化（去硬编码） | 收敛样式色号与间距令牌并补齐静态门禁时 |

### 五、应用栈与原生 CDP 桌面实机插件原子（[应用验证插件](.dev-tools/general-verification-tools/README.md)）

| 验证原子 | 干嘛的 | 覆盖边界 |
| --- | --- | --- |
| [verify-app-lint](.dev-tools/general-verification-tools/verify-app-lint/README.md) | 前端与 Rust 静态检查插槽 | `tsc`、类型感知 ESLint（禁空 `catch`/异步 Promise/三条治理门禁）、Rust `clippy` 与 `--rust-test` |
| [verify-daily](.dev-tools/general-verification-tools/verify-daily/README.md) | 日常静默验收与真实搜索联调 | `pnpm run test:daily` 与 `atom-search-integration`（小样本便携引擎 + 侧车 + 无头浏览器） |
| [verify-app-isolation](.dev-tools/general-verification-tools/verify-app-isolation/README.md) | 真实侧车与桌面双开隔离自检（真机） | 同机双实例并发、目录锁冲突、端口冲突、参数优先级与哨兵零越界 |
| [verify-app-testdata](.dev-tools/general-verification-tools/verify-app-testdata/README.md) | 真实侧车造数端到端验收（真机） | 真实 Go 侧车 IPC 核验访问密钥/服务名、冻结异常样本反证与安全回收 |
| [verify-ui-light](.dev-tools/general-verification-tools/verify-ui-light/README.md) | 轻量快检档界面自动化验收（真机） | 隔离 Go 侧车 + Vite + 无头浏览器原生 CDP 校验控制面持久化与主界面就绪 |
| [verify-ui-property](.dev-tools/general-verification-tools/verify-ui-property/README.md) | 界面级随机属性探索（真机） | 固定种子 Mulberry32 无头浏览器多步随机交互与异常归零校验 |
| [verify-desktop-silent](.dev-tools/general-verification-tools/verify-desktop-silent/README.md) | 完整静默实机档验收（真机） | 真实桌面应用副本 + WebView2 CDP + Win32 隐藏窗口、端口释放与进程树清零 |

## 发布（Release）

- **默认方式（云端发布）**：手动触发 `.github/workflows/release.yml`（依托 `eucli-projects/fast-window-release-workflows`，零外部私有 CLI 依赖）。预演执行 `gh workflow run release.yml -f dry_run=true`，正式发布执行 `gh workflow run release.yml`；成品会发布到本仓 GitHub Releases，并自动更新 `eucli-projects/fast-window-plugins-download` 的 `catalog.json`（组织公开仓自动继承 `INDEX_REPO_TOKEN`）。
- **可选方式（本地发布）**：仅在明确要求本地执行时，先运行 `pnpm run build:app:package` 产出原始成品包，再使用同一套零依赖 Layer-2 `eucli-projects/fast-window-release-workflows` 引擎执行 `node <fast-window-release-workflows>/bin/fw-release.mjs app --core <release-workflows> --repo . --app-dir . --raw-zip <zip> --dry-run`（移除 `--dry-run` 为正式执行），不使用已退役的旧版外部发布 CLI。

<!-- edm-dep: eucli-run.json @ 1b3344f81ed1 -->
