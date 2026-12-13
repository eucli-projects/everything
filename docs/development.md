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

长期验证原子、全量闭环 `verify-all` 与测试数据生成器的说明见 [.dev-tools/README.md](../.dev-tools/README.md)；生成器用法与安全守则见 [.dev-tools/eucli-testdata/README.md](../.dev-tools/eucli-testdata/README.md)。

<!-- edm-dep: package.json @ c61add25c961 -->
<!-- edm-dep: fw-app.json @ 92634ecd6e99 -->
