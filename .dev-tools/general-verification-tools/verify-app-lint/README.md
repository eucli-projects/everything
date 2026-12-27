> 归属：[应用验证插件](../README.md)

# verify-app-lint：前端与 Rust 静态检查插槽

`verify-app-lint` 承担 `everything` 的前端 TypeScript / React 与 Rust 桌面壳静态检查（Go 静态门禁由 `.dev-tools/cmd/verify-static-lint` 统一覆盖 `.dev-tools` 与 `backend-go`）。默认模式执行 3 项检查；`--rust-test` 模式复用同一套零污染保护执行 Rust 单测。任一检查失败立即以非 0 退出。

## 运行

在仓库根直接执行：

```text
node .dev-tools/general-verification-tools/verify-app-lint/run.mjs
node .dev-tools/general-verification-tools/verify-app-lint/run.mjs --rust-test
```

## 3 项静态检查（默认模式）

| 序号 | 检查 | 实际命令 |
| --- | --- | --- |
| 1 | TypeScript 类型检查 | `pnpm run typecheck`（`tsc --noEmit -p tsconfig.json`） |
| 2 | TypeScript / React 广义 Lint | `pnpm run lint`（ESLint v9 `eslint .`，含类型感知、禁空 `catch`、悬空/误用 Promise 与三条前端治理门禁） |
| 3 | Rust 桌面外壳广义 Lint | `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings` |

## 零污染保护策略

Rust 阶段会触发 `tauri-build` 重新生成受控 schema，并在空仓缺少构建产物时报错。本原子在 Rust 命令外围做三层保护：

1. **受控 schema 精确还原**：运行前记录 `src-tauri/gen/schemas/*.json` 的原始字节；若 `tauri-build` 在编译期间重写，结束后逐字节恢复，并删除本次运行新增的 schema 文件。
2. **缺失产物最小占位**：仅当 `.gitignore` 忽略的 `dist/index.html` 或 `src-tauri/binaries/everything-backend-<宿主目标三元组>.exe` 缺失时，创建本次运行所需的最小占位；结束后删除自建占位与空目录。
3. **MAX_PATH 规避**：未显式设置 `CARGO_TARGET_DIR` 且 `src-tauri/target` 绝对路径超过 100 字符时，本次运行把 `CARGO_TARGET_DIR` 指向系统临时目录（`<tmp>/everything-cargo-target`）。

## 自测

```powershell
node --test ".dev-tools/general-verification-tools/verify-app-lint/verify-app-lint.test.mjs"
```
