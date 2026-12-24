> 归属：[开发工具](../README.md)

# dev-preview：本地隔离预览启动器

为 `everything`（Windows）一键拉起零污染的本地隔离桌面预览实例：按需运行 `pnpm run build:app:dev`（受 `schema-guard.mjs` 保护 `src-tauri/gen/schemas` 零污染）或复用已有开发包、复制到临时隔离目录并经 `eucli-testdata`（`--channel dev`）按预设灌入隔离数据目录、自动分配空闲 WebView2 CDP 端口并探活页面与 Go 侧车 `backend_endpoint` 就绪，stdout 输出单行 JSON 就绪信息（构建日志全部走 stderr），退出时回收进程树、等待 CDP 端口释放并清理临时目录。

## 运行方式

```powershell
# 一键启动独立预览（默认 fresh-empty 预设）
node .dev-tools/dev-preview/run.mjs

# 跳过编译复用已有开发包，并注入外部访问就绪预设
node .dev-tools/dev-preview/run.mjs --no-build --preset access-ready

# 或通过仓根动作清单直接触发
node scripts/run-eucli-actions.mjs dev-preview
```

## 常用参数

| 参数 | 说明 | 默认值 |
| --- | --- | --- |
| `--preset <name>` | 测试数据预设：`fresh-empty`、`access-ready`、`stress-keys`、`none` | `fresh-empty` |
| `--instance <id>` | 显式实例 ID | 自动生成 |
| `--data-dir <absPath>` | 显式隔离实例根目录（退出时不会删除；测试数据灌入 `<data-dir>/data`） | 自动创建临时目录 |
| `--keep-data` | 退出时保留自动创建的临时实例目录 | `false` |
| `--no-build` | 跳过 `pnpm run build:app:dev`，复用 `dist-app/v5-windows-dev/package/` 已有开发包 | `false` |
| `--exe <absPath>` | 显式指定 `everything.exe` 路径（同目录须含 `everything-backend.exe` 与 `vendor/everything`） | 空 |
| `--headless` | 静默隐藏窗口启动（附加 `--fw-launched --fw-action hide`） | `false` |
| `--cdp-port <0\|1024-65535>` | WebView2 CDP 端口（`0` 表示自动分配空闲回环端口） | `0` |
| `--ready-file <absPath>` | 原子写入 JSON 就绪信息到指定路径 | 空 |
| `--stop-on-stdin-eof` | 监听 stdin EOF 或 `stop` 行触发优雅退出 | `false` |

## 离线自测

```powershell
node scripts/run-eucli-actions.mjs atom-test-dev-preview
```

<!-- edm-dep: .dev-tools/dev-preview/args.mjs @ 9a92f80329c8 -->
<!-- edm-dep: .dev-tools/dev-preview/run.mjs @ 9a92f80329c8 -->
