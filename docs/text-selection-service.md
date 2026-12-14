> 归属：[文档总索引](README.md)

# 划词动作服务提供说明（`text-selection.actions@1.0.0`）

`everything` 作为 FastWindow 业务服务提供方，实现了 `text-selection.actions` 协议 `1.0.0` 版本，供任何遵循该协议的消费方经宿主发现后直连调用。

## 静态声明与连接隔离

- 应用包在 `fw-app.json` 同级发布静态声明 `fw-capabilities.json`（`schemaVersion: "1.0.0"`，声明 `text-selection.actions@1.0.0`）。
- 仅宿主专用控制通道（`fw-control`）的 `POST /control` 响应 `getServiceConnection` 请求，单实例唤醒通道拒绝该指令。
- 业务后台尚未就绪或应用处于退出阶段时立即返回 `FW_APP_SERVICE_NOT_READY`；不支持的协议或版本返回 `FW_APP_SERVICE_UNAVAILABLE`。
- 业务直连服务独立监听本机回环随机端口，每次启动生成独立的 256-bit 随机 Bearer 令牌，与宿主控制通道、后台 WebSocket 会话令牌及外部 HTTP 访问密钥彻底隔离，且绝不通过 WebView IPC 或普通日志泄露。

## 已实现动作：`search-files`

该动作仅包含划词文本参数，无额外配置参数：

| 参数 | 类型 | 必填 | 取值来源与约束 |
| --- | --- | --- | --- |
| `query` | `string` | 是 | `selectionParam`，自由文本；接收选中文本，拒绝空串、空白或非字符串输入 |

### 执行语义与结构化回执

该动作的成功语义为**唤起 Everything 搜索窗口并提交关键词**，无须等待后台检索结果返回，且严格按运行态真实结果返回回执，不将未实际执行的检索描述为已完成：

- **索引已完成配置（`indexConfigured: true`）**：唤起窗口、切回搜索视图并提交关键词由界面触发本地检索；返回 `status: "completed"`，文本回执说明已唤起搜索窗口并提交关键词。
- **尚未完成首次索引授权（`indexConfigured: false`）**：保留原有首次索引授权引导流程，绝不自动授权或私自启动全局索引服务；窗口仍会唤起并填入关键词，回执如实返回 `indexConfigured: false` 并在文本中明确说明尚未完成首次索引授权、暂未执行检索。
- **窗口显示与聚焦核验**：执行时真实核验窗口显示结果与焦点状态。若窗口显示失败或核验仍不可见，直接返回错误（绝不无条件返回 `windowShown: true`）；若窗口已显示但未获得焦点，如实返回 `windowShown: true` 与 `windowFocused: false`。
- **冷启动连续请求收敛**：在前端命令监听尚未就绪的冷启动窗口内，连续到达的划词搜索请求采用最新关键词优先语义，仅保留最新一条待投递关键词并在前端监听就绪后立即应用。

动作声明在 `output.schema` 中定义了严格的结构化输出（`additionalProperties: false`），必填字段为 `query`、`windowShown`、`windowFocused` 与 `indexConfigured`。

<!-- edm-dep: fw-capabilities.json @ 93fb95e4cbcf -->
