> 归属：[应用验证插件](../README.md)

# verify-app-isolation：真实侧车与桌面完整自隔离自检器

无需外部租约服务，通过仓内 `.dev-tools/common/node-cdp` 自动校验 `everything` Go 侧车与 Windows 桌面壳的 5 项硬隔离事实：

1. **同机双实例并发隔离**：双 Go 侧车（及 Windows 双桌面实例）并发启动，端口、数据目录、Everything 具名实例标识（`fast-window-everything-<channel>-<instance>`）、运行目录（`Everything.ini` / `Everything.db`）、会话令牌与外部访问配置互不串扰；
2. **数据目录锁冲突显式拒绝**：向运行中侧车的数据目录再启第二份实例，断言非零退出、输出 `EVERYTHING_DATA_DIR_IN_USE` 且不输出 `ready` 帧，原实例不受破坏；
3. **端口冲突显式拒绝**：向已占用端口启动侧车，断言非零退出且不输出 `ready` 帧；
4. **参数覆盖优先级**：实测 `CLI > Env > launch.local.json > 默认值`（含侧车 `-data-dir`/`-package-dir`/`-token`/`-port`/`-channel`/`-instance` 与桌面壳 `--instance`/`--data-dir`/`--cdp-port`）；
5. **零越界与停机清零**：停机后追踪端口全部关闭、残留进程为 0、哨兵用户主目录全空、源码工作区零改动。

## 用法

```powershell
# 完整自检（Go 侧车 + Windows 真机双桌面实例）
node .dev-tools/general-verification-tools/verify-app-isolation/run.mjs

# 仅检 Go 侧车隔离（不启动桌面壳）
node .dev-tools/general-verification-tools/verify-app-isolation/run.mjs --sidecar-only

# 复用已构建的侧车或桌面应用包
node .dev-tools/general-verification-tools/verify-app-isolation/run.mjs --backend-exe <path> --app-dir <dir>
```

失败时保留临时会话日志目录并打印路径，成功时自动彻底清理临时目录。
