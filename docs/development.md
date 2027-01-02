> 归属：[文档总索引](README.md)

# 开发、构建与测试

本应用采用 Tauri v2（Rust）+ React/Vite（pnpm）+ Go sidecar 架构，并随包内嵌经 `vendor-manifest.json` SHA-256 校验的官方 `Everything.exe` 与 `es.exe`。完整脚本清单以 `package.json` 为准，应用声明以 `fw-app.json` 为准。

如需自定义输出目录或多实例并行调试，先看 [dev/README.md](../dev/README.md) 与 [launch/README.md](../launch/README.md)。

## 常用开发与构建入口

```powershell
pnpm run vendor:check        # 校验随包 Everything 二进制 SHA-256
pnpm run tauri:dev           # 开发启动（前端端口按 launch/launch.local.json 对齐）
pnpm run build:backend       # 编译 Go sidecar
pnpm run build:ui            # backend + vite + resources
pnpm run build:app:dev       # 装配开发态程序目录
pnpm run build:app           # 装配正式态程序目录
pnpm run apps:version:check  # 校验版本号一致性
```

## 原生搜索与分页

Windows x64 侧车通过 Everything 1.4 的 Query2W 原生 IPC 查询当前通道的具名实例，不再为每次搜索启动 `es.exe` 或解析 CSV。CLI 仍用于版本探测、退出等生命周期操作。内部 WebSocket 与外部 HTTP 共用 `everything.search`；HTTP 只开放这一方法。

请求示例：`{"query":"ext:txt","scopePath":"","offset":0,"limit":120}`。`offset` 从 0 开始，`limit` 默认 120、最大 500；返回 `total`、`offset` 和当前页 `results`。空搜索返回空页；指定目录时整个查询（含 OR 分支）都受目录范围约束。界面支持上一页、下一页和 Alt + Page Up / Page Down。改变关键词、范围或页大小后从首页重新查询；分页读取实时索引，不是固定快照。

## 索引与内存

在「设置 → 索引」管理本实例。默认索引文件大小和修改时间，始终保留最近变更索引；大小、修改时间、路径的额外快速排序默认关闭。关闭一项元数据索引会同时关闭对应快速排序，不缩小搜索范围，但按该字段筛选或排序可能变慢。仅修改元数据或排序时只重启专属引擎，**只有排除范围变化才强制重建**，包括撤销最后一项排除。

默认不排除目录。`node_modules`、`.git`、`target` 匹配所有盘的完整目录名；指定路径只覆盖该目录及其内容。应用内和外部搜索共用排除范围，不删除文件。设置按通道和实例保存，沿用旧授权；旧四字段索引配置保留排除和排序，大小与修改时间索引默认为开。应用失败时可在原页面重试，未完成的重建不会降级为普通重启。

「统计资源」仅在点击时调用内部 `everything.index.stats`（`{excludedFolders: string[]}`），不保存草稿。通过零行 Query2W 统计总条数、本机固定盘分布和各勾选项，再由引擎对重叠范围取并集；不遍历文件或轮询。内存是专属窗口所属进程的**私有工作集**，不可读时显示原因，不以提交量代替。每条均值为私有工作集除以总条数；按去重条数占比推算的节省包含固定开销，并非实测。已排除条目无法从当前索引恢复计数，撤销排除或同时改动元数据、排序时不估算净节省。

## 自动化验证

日常改动后，运行 `pnpm run test:daily`。详见[日常静默验收](../.dev-tools/general-verification-tools/verify-daily/README.md)。下面是分项检查和专项命令，桌面编译、已授权服务的运行时冒烟及全盘性能对照不属于日常入口。

```powershell
go -C backend-go test ./...
# Windows 可选实机验证：独立临时命名实例，仅索引临时样本，不装服务。
go -C backend-go test -tags everything_integration -run '^TestPortableIndex(Lifecycle|Stats)$' -count=1 -v .
cargo test --manifest-path src-tauri/Cargo.toml
pnpm exec tsc --noEmit
pnpm test
pnpm run smoke:runtime:dev
```

本地与云端共享同一套基于仓根 `eucli-run.json` 的动作清单，既可以通过 `eucli-run` 调用，也可以直接通过仓内纯 Go 动作执行器运行：

| 命令 | 用途 |
| --- | --- |
| `go -C .dev-tools run ./cmd/run-actions --root .. --list` | 查看全部可用动作名 |
| `go -C .dev-tools run ./cmd/run-actions --root .. verify-static` | 静态门禁：先并行跑只读门禁 `verify-static-readonly`（Go 静态检查 + 密钥扫描 + 文档一跳门禁 + SSOT/Lint/超时基线 + `verify-testdata --static` + 测试体系元自检 + 版本与 vendor 校验），再串行跑 `atom-app-lint`（TS/ESLint/Clippy） |
| `go -C .dev-tools run ./cmd/run-actions --root .. verify-unit` | 全量单测与属性测试（`.dev-tools` Go、Go 侧车、Rust、构建脚本、前端单测/属性测试与全部 Node 验证插件自测） |
| `go -C .dev-tools run ./cmd/run-actions --root .. verify-fast` | 本地快速闭环：`verify-static` + `verify-unit` |
| `go -C .dev-tools run ./cmd/run-actions --root .. dev-preview` | 一键拉起零污染本地隔离桌面预览实例（详情见 [.dev-tools/dev-preview/README.md](../.dev-tools/dev-preview/README.md)） |
| `go -C .dev-tools run ./cmd/run-actions --root .. package` | 正式编译并装配 Windows 商店基础成品包（zip） |
| `go -C .dev-tools run ./cmd/run-actions --root .. verify-instances` | 默认路由到云端 CI 执行 Windows 自隔离实机验收（未提交/未推送时拦截并提示） |
| `go -C .dev-tools run ./cmd/run-actions --root .. verify-instances-local` | 本机兜底：Go 底座自检 + 占位检查 + Windows 自隔离真机验收（双实例、测试数据、界面快检与静默桌面实机） |
| `go -C .dev-tools run ./cmd/run-actions --root .. ci-status` | 查看近期云端 CI 运行列表（`gh run list --limit 5`） |
| `go -C .dev-tools run ./cmd/run-actions --root .. ci-watch` | 30 秒间隔监控云端 CI 并透传结果码（`gh run watch --interval 30 --exit-status`） |
| `go -C .dev-tools run ./cmd/run-actions --root .. ci-logs-sync` | 增量同步最近 100 次云端测试与发版运行日志及耗时索引（自适应落点，详见 [`.dev-tools/cmd/ci-logs/README.md`](../.dev-tools/cmd/ci-logs/README.md)） |
| `eucli-run run everything verify-all` | 默认路由到云端 CI 执行整仓全量验收（复用已有结果或按 30 秒间隔接管） |
| `eucli-run run everything verify-all-local` | 本机兜底：整仓全量验收（静态 + 全部单测 + `verify-instances-local` + 搜索联调） |
| `eucli-run run everything testdata-list` | 查看测试数据生成器预设与主题清单 |

底层 `atom-*` 原子与上层 `verify-*` 自由叠层封装的真实契约以 `eucli-run.json` 为准；长期验证原子与测试数据生成器的完整用法见：

- [开发工具入口](../.dev-tools/README.md)
- [本地隔离预览启动器](../.dev-tools/dev-preview/README.md)
- [自隔离与原生 CDP 共享底座](../.dev-tools/common/README.md)
- [默认云端 CI 路由器](../.dev-tools/cmd/ci-route/README.md)
- [云端日志滚动档案](../.dev-tools/cmd/ci-logs/README.md)
- [应用验证插件](../.dev-tools/general-verification-tools/README.md)
- [应用测试数据生成器](../.dev-tools/eucli-testdata/README.md)

## Windows 云端 CI 与分支协作流

仓库通过 [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) 在 GitHub Actions `windows-latest` 上运行薄外壳云端验证（直接调用 `go -C .dev-tools run ./cmd/run-actions --root ..`）：

- **云端自动执行**：`verify-static`（Go/TS/Rust 静态检查、密钥扫描、文档一跳门禁、SSOT/Lint/超时基线、测试体系元自检、版本与 vendor 校验）→ `verify-unit`（`.dev-tools`、Go 侧车、Rust、脚本、前端单测/属性测试与全部应用插件自测）→ `package`（Windows 正式编译、元数据核验与成品 zip 打包）→ `verify-instances-local`（`runner.os == 'Windows'`，执行 Go 底座自检、占位检查与 Windows 自隔离实机组合：`verify-app-isolation` + `verify-app-testdata` + `verify-ui-light` + `verify-ui-property` + `verify-desktop-silent`，避免触发 `ci-route` 防递归守卫）→ 上传 14 天构建产物 `everything-windows`。同时由独立轻量工作流 [`.github/workflows/doc-check.yml`](../.github/workflows/doc-check.yml) 调用 `eucli-doc-manager` 共享可复用工作流在十余秒内完成严格文档体检（纯 `**/*.md` 文档变更自动跳过重型 `ci.yml`）。
- **按需专项**：依赖原生便携 Everything 引擎小样本索引的 `atom-search-integration` / `pnpm run test:daily` 通过仓内 `node-cdp` 随时可本地独立运行。

推荐日常协作流程：

```powershell
# 1. 从最新 main 开独立开发分支（main 保持干净，不直接提交）
git switch main
git pull --ff-only
git switch -c feat/your-feature

# 2. 本地改完后推分支并提 PR，由云端 Windows CI 执行全检与打包
git push -u origin feat/your-feature
go -C .dev-tools run ./cmd/run-actions --root .. ci-status
gh run watch --interval 30 --exit-status

# 3. 确认云端全绿后经确认合入 main 并删除分支
gh pr create --base main --head feat/your-feature
```

<!-- edm-dep: package.json @ 273c70432d7d -->
<!-- edm-dep: fw-app.json @ 92634ecd6e99 -->
<!-- edm-dep: eucli-run.json @ 1b3344f81ed1 -->
