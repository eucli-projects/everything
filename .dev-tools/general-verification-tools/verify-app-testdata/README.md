> 归属：[应用验证插件](../README.md)

# verify-app-testdata：测试数据生成器真机端到端验收

通过仓内 `.dev-tools/common/node-cdp` 在临时隔离会话内灌入 `eucli-testdata` 生成的数据，拉起真实编译的 `backend-go` 本地侧车与 `dev-web-harness` 开发桥接，经真实 WebSocket IPC 逐项核验隔离实例名、外部访问密钥与 setup 服务名；再用冻结异常样本对真实侧车做反证，最后验证 `clean` 的安全回收、非生成器目录拒绝与源码零污染。

## 前置条件

- Node 22+（使用原生全局 `WebSocket`）；
- Go 工具链可执行 `go -C backend-go build`；
- 仓库依赖已安装（`dev-web-harness` 需要 `node_modules/vite`）。

## 运行方式

在仓库根执行：

```text
node .dev-tools/general-verification-tools/verify-app-testdata/run.mjs
```

全部检查通过时退出码为 `0`，逐项打印 `PASS` 与最终汇总；任一失败以 `1` 退出并打印失败原因。

## 场景 A：自隔离会话 + 真实本地侧车 IPC

1. 现场编译最新 `backend-go` 侧车到系统临时目录（`os.tmpdir()` 下独立目录，结束时彻底清理）。
2. 创建 `localinst` 隔离会话，向 `session.dataDir` 写入两批测试数据：
   - `--channel dev --instance <instance> --preset access-ready`；
   - `--append --channel dev --instance <instance> --topics custom-inject --custom-json '{"keys":[{"name":"td-injected-e2e","key":"td-ev-key-injected-e2e"}]}'`。
3. 通过 `scripts/dev-web-harness.mjs` 拉起真实 Go 侧车与 Vite 开发桥接，读取 `http://127.0.0.1:<webPort>/__everything_dev_endpoint` 取得侧车 WebSocket 地址、会话令牌与 `dataDir`。
4. 按 `backend-go/protocol.go` 的真实帧协议逐项断言：
   - `everything.health`：`channel === "dev"`，`setup.instanceName` 精确等于 `fast-window-everything-dev-<instance>`，且绝非 `fast-window-everything-release` 或 `fast-window-everything-dev`；
   - `everything.access.load`：完整读出 `access-ready` 与 `custom-inject` 生成的全部密钥，`port === 0`、`listening === false`、`listeningPort === 0`；
   - `everything.setup.get`（严格只读）：`state.instanceName` 与 `state.serviceName` 均为本次隔离派生值，`configured === false`。
5. 停机后断言追踪端口全部关闭、哨兵主目录全空、源码工作区零改动。

## 场景 B：冻结异常样本反证与 `clean` 回收

1. 在系统临时目录运行 `eucli-testdata generate --topics corrupt-and-legacy --channel dev --instance td-corrupt-<pid> --json`，断言 3 个变体目录与 6 个文件全部生成。
2. 以 `-data-dir <tmp>/corrupt-access -package-dir <仓库根> -channel dev -instance <隔离名>` 启动真实侧车，断言 `everything.access.load` 显式返回「读取外部访问配置失败」，且原损坏字节未被静默覆盖。
3. 以同一套隔离参数启动 `invalid-port` 样本，断言 `everything.access.load` 的 `port` 归一化为 `0`、`listening === false`、`keys` 为空。
4. 静态核验 `corrupt-meta` 的 `_meta.json` 保持截断非法 JSON。
5. 执行 `eucli-testdata clean --out <tmp> --json`，断言 `ok: true`、`removed: true` 且目录彻底消失；再对普通目录执行同一命令，断言以退出码 `1` 拒绝且文件保持原样。

## 收尾与零污染

- 临时侧车、临时会话与临时样本目录全部落在 `os.tmpdir()`，`finally` 中递归清理；
- 验收全程只调用 `everything.setup.get`：绝不调用 `everything.setup.enableGlobal` 或 `everything.runtime.restart`，绝不启动、停止或卸载宿主机任何 Everything Windows 服务。
