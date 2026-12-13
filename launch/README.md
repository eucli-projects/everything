> 归属：[仓库总入口](../README.md)

# launch：启动配置

让同一个 App 在一台机器上同时跑多份、互不干扰。

## 文件

- `launch.example.json`：示例，进 git。花括号里的是占位，开分支时由 eucli-cf 替换成这个分支的值。
- `launch.local.json`：真正生效的那份，不进 git。开分支时自动生成；手工使用时把示例复制过来，把占位换成实际的值。

## 配置项

| 项 | 作用 | 不写时 |
|---|---|---|
| `instance` | 实例名，追加到程序标识后，单实例锁按它区分 | 用默认标识 |
| `dataDir` | 实例根目录（绝对路径），其下放 `data`（应用数据）与 `webview2`（内嵌浏览器内核数据） | 程序本体旁边 |
| `devServerPort` | 开发时前端开发服务器的端口 | 1437 |

三项都可省略；整个文件不存在时，App 按默认方式启动。

## 生效路径

- `pnpm run build:resources`（开发启动与开发构建都会执行）把 `launch.local.json` 复制到开发程序本体旁边；本地没有这份文件时，同时清掉本体旁边残留的旧副本。
- App 启动时只读本体旁边的这一份，与从哪里启动无关。
- `pnpm run dev`（vite 配置）与 `pnpm run tauri:dev` 都按 `devServerPort` 对齐前端开发服务器端口。
- 正式发版包从不包含这份文件。

## eucli-inst 隔离托管

以下清单把本 App 交给 `eucli-inst` 托管，端口、目录与实例名由租约动态分配，不触碰宿主机默认实例：

| 清单 | 用途 | 拉起内容 |
|---|---|---|
| `eucli-inst-daily.toml` | 日常静默搜索回归 | [verify-daily](../.dev-tools/general-verification-tools/verify-daily/README.md) 在租约内构建当前侧车，通过 Vite、无头浏览器和具名小样本索引联调 |
| `eucli-inst.toml` | 轻量快检档 | `scripts/dev-web-harness.mjs`：Go 侧车 + Vite 开发服务器，供 [`verify-ui-light`](../.dev-tools/general-verification-tools/verify-ui-light/README.md) 无头浏览器验收 |
| `eucli-inst-desktop.toml` | 完整静默实机档 | `scripts/launch-desktop-silent.mjs`：租约内复制一份桌面应用，静默拉起真机 WebView2 与 CDP，供 [`verify-desktop-silent`](../.dev-tools/general-verification-tools/verify-desktop-silent/README.md) 硬验收 |

清单模板变量：

- `{{port.web}}` / `{{port.cdp}}`：租约分配的命名端口；
- `{{dir.data}}` / `{{dir.temp}}` / `{{dir.logs}}` / `{{dir.user_data}}` / `{{dir.evidence}}`：租约隔离目录；
- `{{instance}}`：租约唯一实例名，用于派生隔离的 Everything 实例标识；
- `{{var.backend_exe}}` / `{{var.app_dir}}`：由验收脚本通过 `--var` 注入的侧车与应用包路径。

清单保护 `data` 和 Git 工作区；日常档额外保护 `launch` 和 `dist-app`。日常入口通过 `{{var.modules}}` 传入已核实的开发依赖目录。离线校验：

```text
eucli-inst validate --manifest launch/eucli-inst.toml
eucli-inst validate --manifest launch/eucli-inst-daily.toml
eucli-inst validate --manifest launch/eucli-inst-desktop.toml
```

<!-- edm-dep: launch/launch.example.json @ 3d15a985702b -->
