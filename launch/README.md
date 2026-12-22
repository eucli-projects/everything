> 归属：[仓库总入口](../README.md)

# launch：启动配置

让同一个 App 在一台机器上同时跑多份、互不干扰。

## 参数优先级

程序与侧车严格遵循 **`CLI > Env > launch.local.json > 默认值`**，所有显式传入的非法值一律当场报错拒绝启动：

| 配置项 | 命令行参数 | 环境变量 | `launch.local.json` 字段 | 不写时 |
| --- | --- | --- | --- | --- |
| 实例名 | `--instance` | `EVERYTHING_INSTANCE` | `instance` | 默认标识 |
| 数据根目录 | `--data-dir` | `EVERYTHING_DATA_DIR` | `dataDir` | 程序本体旁边 |
| 侧车端口 | `--backend-port` | `EVERYTHING_BACKEND_PORT` | `backendPort` | `0`（系统动态端口） |
| 远程调试端口 | `--cdp-port` | `EVERYTHING_CDP_PORT` | `cdpPort` | 不开启 CDP |
| 前端开发端口 | Vite `--port` | — | `devServerPort` | `1437` |

隔离实例（显式指定 `dataDir`）把 `data/`、`webview2/` 与 `single-instance.json` 全部收口在实例根目录内，同时按实例后缀派生独立的 Everything 具名实例（`fast-window-everything-<channel>-<instance>`），绝不触碰宿主机默认实例或用户主目录。

Go 侧车同样支持 `-data-dir` / `-package-dir` / `-token` / `-port` / `-channel` / `-instance`（优先级 `CLI > Env > 默认值`），启动即对 `<dataDir>/.everything.lock` 加独占进程锁（冲突报错 `EVERYTHING_DATA_DIR_IN_USE`），端口冲突直接快速失败。

## 文件

- `launch.example.json`：示例，进 git。花括号里的是占位，开分支时由 eucli-cf 替换成这个分支的值。
- `launch.local.json`：真正生效的那份，不进 git。开分支时自动生成；手工使用时把示例复制过来，把占位换成实际的值。

## 生效路径

- `pnpm run build:resources`（开发启动与开发构建都会执行）把 `launch.local.json` 复制到开发程序本体旁边；本地没有这份文件时，同时清掉本体旁边残留的旧副本。
- App 启动时只读本体旁边的这一份，与从哪里启动无关。
- `pnpm run dev`（vite 配置）与 `pnpm run tauri:dev` 都按 `devServerPort` 对齐前端开发服务器端口。
- 正式发版包从不包含这份文件。

## 自隔离验收

所有自动化实机与界面验收通过仓内 `.dev-tools/common/localinst` 临时会话驱动，零外部租约服务依赖：

- `scripts/dev-web-harness.mjs`：拉起隔离 Go 侧车 + Vite 开发桥接，供 `verify-ui-light`、`verify-ui-property`、`verify-testdata`、`verify-daily` 使用；
- `scripts/launch-desktop-silent.mjs`：在临时目录复制应用并以 `--instance` / `--data-dir` / `--cdp-port` 静默拉起桌面副本；
- `node .dev-tools/general-verification-tools/verify-isolation/run.mjs`：一键校验同机双实例并发、目录锁冲突、端口冲突、参数优先级、哨兵零越界与停机清零。

<!-- edm-dep: launch/launch.example.json @ 3d15a985702b -->
