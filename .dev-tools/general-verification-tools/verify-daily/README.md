> 归属：[长期验证原子](../README.md)

# 日常静默验收

在要验证的 Everything 工作树根目录运行：

```powershell
pnpm run test:daily
```

也可以直接执行 `node .dev-tools/general-verification-tools/verify-daily/run.mjs`。直接用 Node 不触发包管理器补齐依赖。`eucli-run run everything verify-daily` 只会验证已注册的仓库；切换工作树前用 `eucli-run path everything` 核对。`verify-all` 仅调用 `atom-search-integration`，其余单测由原有流程负责。

## 运行条件

需要 Windows x64、Node.js 22 或更新版本、Go、Git、运行中的 `eucli-inst`、已安装的项目开发依赖、Edge 和 Playwright（本地 SDK 或 Windows 的全局 `playwright-cli` 所附 SDK）。工具不会自行安装浏览器或启动平台服务。独立工作树缺少 `node_modules` 时，直接运行 Node 入口可复用锁文件、依赖声明与包管理器版本一致的主工作树依赖；业务源码来自当前工作树。

## 验收与边界

- 包含 Go 测试、前端单测和属性测试。Windows 真实引擎只索引本次合成的小样本，验证目录排除及恢复、元数据、原生 IPC、并发与分页。无头浏览器通过实际侧车验证输入、翻页、组合输入事件、资源估算和刷新后页大小。
- 使用独立开发实例和临时数据。只在测试配置中预置已授权状态，不安装服务、不点授权或应用设置、不对真实卷建库。普通首启另见 [verify-ui-light](../verify-ui-light/README.md)。
- 预热目标约 30 秒，冷缓存或机器负载可能增加耗时。不要用小样本时间推算全盘性能。桌面编译、真实界面呈现延迟、全盘索引、批量写入、长稳和内存对照另做专项。
- 成功输出 `PASS` 和本轮证据位置；异常或回收失败返回非零。进入测试阶段后，证据目录中有 `daily.json`、分项日志与工作区保护报告。浏览器场景失败时另存 `browser.json` 和可用时的 `failure.png`。先看失败项，再从同一工作树复跑。证据保留周期由平台管理。
