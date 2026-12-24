# Everything

集成官方 voidtools Everything 搜索能力的 Fast Window v5 桌面应用（Tauri v2 壳 + Go sidecar 架构）。

**职责边界**
- 负责：随包托管并校验 `Everything.exe` / `es.exe`，以应用自有全局索引实例提供本地文件极速检索与宿主快捷命令入口；开发态（`fast-window-everything-dev`）与正式态（`fast-window-everything-release`）实例严格隔离、互不冲突。
- 不负责：侵入用户自行安装的系统 Everything 实例，也不负责人工维护远程发布凭据（商店化封装、校验、GitHub Release 发布与商店目录更新由本仓 GitHub Actions 云端发布流程 `.github/workflows/release.yml` 依托 `eucli-projects/fast-window-release-workflows` 完成，零外部私有 CLI 依赖）。

## 发布（Release）

- **默认方式（云端发布）**：手动触发 `.github/workflows/release.yml`（依托 `eucli-projects/fast-window-release-workflows`，零外部私有 CLI 依赖）。预演执行 `gh workflow run release.yml -f dry_run=true`，正式发布执行 `gh workflow run release.yml`；成品会发布到本仓 GitHub Releases，并自动更新 `eucli-projects/fast-window-plugins-download` 的 `catalog.json`（组织公开仓自动继承 `INDEX_REPO_TOKEN`）。
- **可选方式（本地发布）**：仅在明确要求本地执行时，先运行 `pnpm run build:app:package` 产出原始成品包，再使用同一套零依赖 Layer-2 `eucli-projects/fast-window-release-workflows` 引擎执行 `node <fast-window-release-workflows>/bin/fw-release.mjs app --core <release-workflows> --repo . --app-dir . --raw-zip <zip> --dry-run`（移除 `--dry-run` 为正式执行），不使用已退役的旧版外部发布 CLI。

## 导航

| 文档 | 干嘛的 | 什么时候必读 |
| --- | --- | --- |
| [文档总索引](docs/README.md) | 专题文档入口（本地开发、Vendor 校验、构建与测试） | 准备本地启动、校验 vendor、构建或跑测试时 |
| [开发配置 (`dev/`)](dev/README.md) | 本机编译产物与发版包输出目录覆盖规则 | 需要把构建/打包输出改到自定义目录时 |
| [启动配置 (`launch/`)](launch/README.md) | 多实例隔离标识、数据目录与开发服务器端口配置 | 本机多分支或同时运行多份实例时 |
| [开发工具 (`.dev-tools/`)](.dev-tools/README.md) | 仓内分支适配器配置说明 | 调整开分支自动生成规则时 |
