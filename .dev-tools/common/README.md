> 归属：[开发工具总索引](../README.md)

# `common/`：零依赖共享支撑底座

本目录包含两部分与产品源码物理隔离的零第三方依赖公共支撑：

## 一、纯标准库 Go 公共底座（供 `.dev-tools/cmd/*` 共用）

| 子包 | 职责 |
| --- | --- |
| `toolutil` | `CLI > ENV > PATH` 外部工具定位、跨平台规范路径与 Windows 8.3/重解析点校验、原子落盘、流式 SHA-256、结构化诊断与排序、跨原子共享源码扫描与注释剥离辅助、超时错误类型、占位验证入口执行器（支持编号核查清单 `Checklist`）与通用基线模板提示原语（`BaselineNoticeSpec` / `PrintBaselineNotice`） |
| `localinst` | 隔离会话、按环境变量拆分哨兵目录、同时多端口预占与冲突占坑、跨平台整棵进程树终止（Windows JobObject + `taskkill /T /F` / Unix 进程组清扫）、受控截断与行级限流、活动看门狗超时、预热多轮基准/基线回归比对与工作区零污染守卫 |
| `testdatagen` | 可插拔三层造数引擎（必备基底 + 主题原子 + 预设 + 冻结故障样本）、确定性 PCG 随机数与固定时钟、标记清单生命周期与受保护路径守卫 |
| `ciroute` | 可注入测试的云端 CI 路由器（防递归守卫、脏工作区/游离 HEAD/远端 SHA 核验、历史复用、低频轮询、完成回调与失败日志尾部摘录） |
| `cilogs` | 云端测试与发版运行日志本机 100 次滚动归档引擎（单仓/多分支空间落点自适应、首次写入自动生成局部 `.gitignore`、全量原始日志与步骤耗时元数据增量拉取、总索引聚合与最旧记录自动淘汰） |
| `actionrunner` | `eucli-run.json` 解析、环境变量调用栈防环与深度上限守卫、跨平台 `RunShell` 外壳执行与进程树取消联动 |
| `preview` | 可复用本地隔离预览原语（单行就绪 JSON 协议、原子 `ready-file` 写入、`stdin` EOF/`stop` 与系统信号监听、环境黑名单过滤） |

## 二、原生 CDP 与桌面会话支撑（`node-cdp/`，纯 Node ESM）

供 `dev-preview/` 与 `general-verification-tools/` 中的原生 CDP 界面/桌面实机验收插件复用：
- `paths.mjs`、`ports.mjs`、`sentinel.mjs`、`git-guard.mjs`、`process.mjs`、`session.mjs`、`cdp.mjs`、`index.mjs`。

## 自测

```powershell
go -C .dev-tools test -count=1 ./common/...
node --test ".dev-tools/common/node-cdp/**/*.test.mjs"
```
