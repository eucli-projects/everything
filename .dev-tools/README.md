> 归属：[仓库总入口](../README.md)

# .dev-tools：开发工具与分支适配器

本目录存放仓库级长期开发工具与分支适配器配置，与产品源码分离。

## 现有内容

- `adapter.toml`（契约 4）：供 `eucli-cf` 在开分支时读取，按模板 `launch/launch.example.json` 渲染生成当前分支专用的 `launch/launch.local.json`（不进 Git）。配置项语义见 [launch/README.md](../launch/README.md)。
- [ci-route/](ci-route/README.md)：重型验证默认云端 CI 路由器，把 `verify-all`、`verify-instances` 默认路由到 GitHub Actions 云端 CI 并保留 `*-local` 本机兜底。
- [common/localinst/](common/README.md)：零第三方依赖的仓内自隔离与原生 CDP 共享底座（端口预占、临时隔离会话、哨兵主目录、工作区污染守卫与 Win32 进程树回收）。
- [dev-preview/](dev-preview/README.md)：本地隔离预览启动器（按需构建或复用开发包、按预设灌入测试数据、自动分配 CDP 端口、支持静默模式并在退出时自动回收）。
- [eucli-testdata/](eucli-testdata/README.md)：everything 测试数据生成器（纯 Node ESM、零第三方依赖），产出具名外部访问配置、密钥压力态、定向注入与冻结异常样本。
- [general-verification-tools/](general-verification-tools/README.md)：长期验证原子（三语言静态检查、静态密钥扫描、日常静默验收、界面验收与测试数据端到端验收）及 `eucli-run` 自由叠层封装。

<!-- edm-dep: .dev-tools/adapter.toml @ 3d15a985702b -->
