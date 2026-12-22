> 归属：[长期验证原子](../README.md)

# 日常静默验收

在要验证的 Everything 工作树根目录运行：

```powershell
pnpm run test:daily
```

也可以直接执行 `node .dev-tools/general-verification-tools/verify-daily/run.mjs`。直接用 Node 不触发包管理器补齐依赖。`eucli-run run everything verify-daily` 只会验证已注册的仓库；切换工作树前用 `eucli-run path everything` 核对。`verify-all-local` 仅调用 `atom-search-integration`，其余单测由原有流程负责。

## 运行条件

需要 Windows x64、Node.js 22 或更新版本、Go、Git、已安装的项目开发依赖和本地 Chromium/Edge（通过仓内 `.dev-tools/common/localinst` 原生 CDP 驱动，无需任何外部平台服务或浏览器测试 SDK）。独立工作树缺少 `node_modules` 时，直接运行 Node 入口可复用锁文件、依赖声明与包管理器版本一致的主工作树依赖；业务源码来自当前工作树。

## 验收与边界

- 包含 Go 测试、前端单测和属性测试。Windows 真实引擎只索引本次合成的小样本，验证目录排除及恢复、元数据、原生 IPC、并发与分页。无头浏览器经原生 CDP 通过实际侧车验证输入、翻页、组合输入事件、资源估算和刷新后页大小。
- 使用仓内 `localinst` 自隔离会话的独立开发实例和临时数据。只在测试配置中预置已授权状态，不安装服务、不点授权或应用设置、不对真实卷建库。普通首启另见 [verify-ui-light](../verify-ui-light/README.md)。
- 预热目标约 30 秒，冷缓存或机器负载可能增加耗时。不要用小样本时间推算全盘性能。桌面编译、真实界面呈现延迟、全盘索引、批量写入、长稳和内存对照另做专项。
- 成功输出 `PASS` 并自动清理临时隔离目录；异常或回收失败返回非零并保留证据目录（含 `daily.json`、分项日志、失败时的 `browser.json` 与 `failure.png`），便于从同一工作树复跑排查。
