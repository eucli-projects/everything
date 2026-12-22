> 归属：[仓库总入口](../README.md)

# .dev-tools：开发工具与分支适配器

本目录存放仓库级长期开发工具与分支适配器配置，与产品源码分离。

## 现有内容

- `adapter.toml`（契约 4）：供 `eucli-cf` 在开分支时读取，按模板 `launch/launch.example.json` 渲染生成当前分支专用的 `launch/launch.local.json`（不进 Git）。配置项语义见 [launch/README.md](../launch/README.md)。
- `eucli-testdata/`：everything 测试数据生成器（纯 Node ESM、零第三方依赖），产出具名外部访问配置、密钥压力态、定向注入与冻结异常样本；用法与安全守则见 [eucli-testdata/README.md](eucli-testdata/README.md)。
- `ci-route/`：重型验证默认云端 CI 路由器，把 `verify-all`、`verify-instances` 默认路由到 GitHub Actions 云端 CI 并保留 `*-local` 本机兜底；详见 [ci-route/README.md](ci-route/README.md)。
- `general-verification-tools/`：长期验证原子（三语言静态检查、静态密钥扫描、界面验收与测试数据端到端验收）；原子清单、零污染保护策略与 `eucli-run` 自由叠层封装见 [general-verification-tools/README.md](general-verification-tools/README.md)。

<!-- edm-dep: .dev-tools/adapter.toml @ 3d15a985702b -->
