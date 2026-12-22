> 归属：[长期验证原子](../README.md)

# verify-ui-property：界面级随机属性探索

以固定种子的 Mulberry32 伪随机序列驱动无头 Chromium/Edge 原生 CDP，在仓内 `.dev-tools/common/localinst` 自隔离会话内对真实页面连续执行多步安全交互，并在每步之后校验硬不变量。同一颗种子与同样的步数必然产生同样的动作轨迹，失败可以精确复现。

## 用法

```text
# 默认种子 20261210、24 步；现场编译最新 Go 侧车到临时隔离目录，结束后清理
node .dev-tools/general-verification-tools/verify-ui-property/run.mjs

# 指定种子与步数（seed 为安全整数，steps 为 1..500）
node .dev-tools/general-verification-tools/verify-ui-property/run.mjs --seed 20261211 --steps 40

# 复用已有侧车
node .dev-tools/general-verification-tools/verify-ui-property/run.mjs --backend-exe <path>
```

非法参数（未知选项、非整数种子、越界步数）立即以非 0 退出。

## 动作空间

| 动作 | 权重 | 行为 |
| --- | --- | --- |
| `focus_consent_button` | 5 | 仅聚焦授权按钮，绝不点击触发 `everything.setup.enableGlobal` |
| `press_tab_or_escape` | 4 | 按下 `Tab` 或 `Escape`（由同一伪随机序列决定） |
| `resize_viewport` | 3 | 在几组安全视口尺寸之间切换 |
| `check_ws_health_or_access_roundtrip` | 2 | 读取开发桥接端点并完成一次真实 WebSocket `everything.health` 往返 |
| `reload_page` | 1 | 重载页面；最低权重，重载后验证异常归零 |

全部动作不写入应用持久状态，不触发全局索引授权，也不触碰宿主机生产 Everything 服务。

## 逐步骤硬不变量与故障复现

每一步交互后立即校验：

1. 页面未捕获异常与 `console error` 均为 0；
2. `.everything-app`、TopBar（`.everything-topbar`）与 `SetupConsentDialog`（`[role=dialog]`）保持挂载，授权按钮可用，且不存在 `.everything-error-card` 报错态；
3. `reload_page` 后页面恢复同一就绪态且异常为 0。

任一步违背不变量时，留存 `ui-property-failure.png` 与 `verify-ui-property.report.json`（含 `seed`、`failedStep`、完整 `trace` 与 `reproduceCommand`），并打印可直接复现的命令。全部通过后核验端口关闭、哨兵主目录全空与源码工作区零污染。
