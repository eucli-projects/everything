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

## 索引与内存

在「设置 → 索引」管理本实例。默认保留文件名、路径、大小和修改时间，关闭大小、修改时间、路径的额外快速排序。已有的全局授权沿用；旧实例仍在运行时可点「应用并重启」，或等下次引擎启动。仅改变排序不强制重建。

同名目录规则（`node_modules`、`.git`、`target`）均默认不选；添加具体路径只影响该目录。排除或取消排除会重建当前实例的索引，应用和外部搜索共用这一范围，原文件不受影响。设置按通道和实例保存。若应用失败，修复原因后在同一页面重试，挂起的重建不会因修改排序而被跳过。

## 自动化验证

```powershell
go -C backend-go test ./...
# Windows 可选实机验证：独立临时命名实例，仅索引临时样本，不装服务。
go -C backend-go test -tags everything_integration -run TestPortableIndexLifecycle -count=1 -v .
cargo test --manifest-path src-tauri/Cargo.toml
pnpm exec tsc --noEmit
pnpm test
pnpm run smoke:runtime:dev
```

长期验证原子、全量闭环 `verify-all` 与测试数据生成器的说明见 [.dev-tools/README.md](../.dev-tools/README.md)；生成器用法与安全守则见 [.dev-tools/eucli-testdata/README.md](../.dev-tools/eucli-testdata/README.md)。

<!-- edm-dep: package.json @ 7da8e3efe560 -->
<!-- edm-dep: fw-app.json @ 92634ecd6e99 -->
