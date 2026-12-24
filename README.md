# Everything

集成官方 voidtools Everything 搜索能力的 Fast Window v5 桌面应用（Tauri v2 壳 + Go sidecar 架构）。

**职责边界**
- 负责：随包托管并校验 `Everything.exe` / `es.exe`，以应用自有全局索引实例提供本地文件极速检索与宿主快捷命令入口；开发态（`fast-window-everything-dev`）与正式态（`fast-window-everything-release`）实例严格隔离、互不冲突。
- 不负责：侵入用户自行安装的系统 Everything 实例，也不负责人工维护远程发布凭据（商店化封装、校验、GitHub Release 发布与商店目录更新由本仓 GitHub Actions 云端发布流程 `.github/workflows/release.yml` 依托 `eucli-projects/fast-window-release-workflows` 完成，零外部私有 CLI 依赖）。

## 场景速查（先用现成工具，不另起炉灶）

- **本地看桌面效果 / 联调**：用 [dev-preview](.dev-tools/dev-preview/README.md) 一键拉起隔离桌面实例（默认 `fresh-empty` 预设，可选 `access-ready` / `stress-keys`，绝不干扰系统 Everything），不散装起进程。
- **造客户端测试数据**：优先用 [eucli-testdata](.dev-tools/eucli-testdata/README.md) 产出外部访问配置、压力密钥与冻结异常样本，缺场景往生成器里补，不手拼假配置。
- **日常快验与改动验收**：日常改完先跑 `pnpm run test:daily`（见 [verify-daily](.dev-tools/general-verification-tools/verify-daily/README.md)）；全套门禁统一走 `eucli-run.json` 动作（轻检跑本机 `verify-static` / `verify-unit` / `verify-fast`，重型真机 `verify-instances` / `verify-all` 默认经 [ci-route](.dev-tools/ci-route/README.md) 走云端 CI）。

## 完整总目录

### 一、开发、配置与服务协议（[文档总索引](docs/README.md)）

| 章节 | 干嘛的 | 什么时候翻阅 |
| --- | --- | --- |
| [开发、构建与测试](docs/development.md) | 本地启动、vendor 校验、原生 Query2W 分页与索引内存机制、全量验证与云端 CI 协作流 | 初次接手、本地开发、校验 vendor 或提 PR 时 |
| [划词动作服务提供说明](docs/text-selection-service.md) | `text-selection.actions@1.0.0` 静态声明、宿主控制通道、隔离直连与 `search-files` 契约 | 接入或核对 Everything 划词服务提供方行为时 |
| [开发配置 (`dev/`)](dev/README.md) | 本机编译产物与发版包输出目录覆盖规则 | 需要把构建/打包输出改到自定义目录时 |
| [启动配置 (`launch/`)](launch/README.md) | 同机多实例隔离标识、数据目录与开发服务器端口配置 | 本机多分支或同时运行多份实例时 |
| [第三方组件声明 (`vendor/`)](vendor/everything/windows-x64/THIRD_PARTY_NOTICES.md) | 随包内嵌 voidtools `Everything.exe` / `es.exe` 便携运行时版本与许可声明 | 核查随包第三方二进制版本与合规信息时 |

### 二、本地预览、造数与共享底座（[开发工具区](.dev-tools/README.md)）

| 工具 | 干嘛的 | 什么时候翻阅 |
| --- | --- | --- |
| [dev-preview](.dev-tools/dev-preview/README.md) | 本地隔离桌面预览启动器：按需构建、按预设灌数、分配 CDP 端口、支持静默启动并在退出时自动回收 | 一键拉起本地隔离桌面预览或联调时 |
| [eucli-testdata](.dev-tools/eucli-testdata/README.md) | 客户端测试数据生成器：空目录、外部访问就绪态、密钥压力态、定向注入与冻结异常样本 | 需要铺设可复现 Everything 配置与密钥测试数据时 |
| [common (`localinst`)](.dev-tools/common/README.md) | 零依赖仓内自隔离与原生 CDP 共享底座（端口预占、哨兵主目录、工作区守卫与进程树回收） | 维护或新增隔离验证与界面自动化原子时 |
| [ci-route](.dev-tools/ci-route/README.md) | 重型验证默认云端 CI 路由器（自动接管/触发云端，保留 `*-local` 本机兜底） | 理解或排查 `verify-all` / `verify-instances` 路由行为时 |

### 三、自动化验证工具（[长期验证原子](.dev-tools/general-verification-tools/README.md)）

| 验证原子 | 干嘛的 | 覆盖边界 |
| --- | --- | --- |
| [verify-daily](.dev-tools/general-verification-tools/verify-daily/README.md) | 日常静默验收与真实搜索联调 | `pnpm run test:daily` 与 `atom-search-integration`（小样本便携引擎 + 侧车 + 无头浏览器） |
| [verify-static-lint](.dev-tools/general-verification-tools/verify-static-lint/README.md) | 三语言统一静态检查 | `tsc` / ESLint、Go `golangci-lint`、Rust `clippy` 与 `--rust-test` |
| [verify-secret-scan](.dev-tools/general-verification-tools/verify-secret-scan/README.md) | 静态密钥扫描 | 工作区、暂存区与全量历史 `gitleaks` 扫描 |
| [verify-doc-check](.dev-tools/general-verification-tools/verify-doc-check/README.md) | 静态文档体检 | 死链、野文档、根目录一跳直达硬门禁与锚点 `edm` 体检 |
| [verify-isolation](.dev-tools/general-verification-tools/verify-isolation/README.md) | 完整自隔离自检器（真机） | 同机双实例并发、目录锁冲突、端口冲突、参数优先级与哨兵零越界 |
| [verify-testdata](.dev-tools/general-verification-tools/verify-testdata/README.md) | 测试数据真机端到端验收（真机） | 真实 Go 侧车 IPC 核验访问密钥/服务名、冻结异常样本反证与安全回收 |
| [verify-ui-light](.dev-tools/general-verification-tools/verify-ui-light/README.md) | 轻量快检档界面自动化验收（真机） | 隔离 Go 侧车 + Vite + 无头浏览器原生 CDP 校验控制面持久化与主界面就绪 |
| [verify-ui-property](.dev-tools/general-verification-tools/verify-ui-property/README.md) | 界面级随机属性探索（真机） | 固定种子 Mulberry32 无头浏览器多步随机交互与异常归零校验 |
| [verify-desktop-silent](.dev-tools/general-verification-tools/verify-desktop-silent/README.md) | 完整静默实机档验收（真机） | 真实桌面应用副本 + WebView2 CDP + Win32 隐藏窗口、端口释放与进程树清零 |

## 发布（Release）

- **默认方式（云端发布）**：手动触发 `.github/workflows/release.yml`（依托 `eucli-projects/fast-window-release-workflows`，零外部私有 CLI 依赖）。预演执行 `gh workflow run release.yml -f dry_run=true`，正式发布执行 `gh workflow run release.yml`；成品会发布到本仓 GitHub Releases，并自动更新 `eucli-projects/fast-window-plugins-download` 的 `catalog.json`（组织公开仓自动继承 `INDEX_REPO_TOKEN`）。
- **可选方式（本地发布）**：仅在明确要求本地执行时，先运行 `pnpm run build:app:package` 产出原始成品包，再使用同一套零依赖 Layer-2 `eucli-projects/fast-window-release-workflows` 引擎执行 `node <fast-window-release-workflows>/bin/fw-release.mjs app --core <release-workflows> --repo . --app-dir . --raw-zip <zip> --dry-run`（移除 `--dry-run` 为正式执行），不使用已退役的旧版外部发布 CLI。

<!-- edm-dep: eucli-run.json @ 9a92f80329c8 -->
