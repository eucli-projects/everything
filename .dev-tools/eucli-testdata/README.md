> 归属：[开发工具](../README.md)

# eucli-testdata：everything 测试数据生成器

开发期测试数据生成器：在独立目录里生成可重复、可核验的 `everything` 客户端数据，用于空数据目录、外部访问密钥就绪态、大规模密钥压力态、定向注入与冻结异常样本回归。纯 Node ESM 实现，零第三方依赖，不修改产品源码、`package.json` 或 `pnpm-lock.yaml`。

全部 5 颗主题原子（`base` + 4 主题）与 3 套自由叠层封装均已挂载：

- 预设：`fresh-empty`、`access-ready`、`stress-keys`；
- 主题：`base`、`access-keys`、`bulk-keys`、`custom-inject`、`corrupt-and-legacy`。

## 快速开始

在仓库根运行：

```powershell
node .dev-tools/eucli-testdata/cli.mjs list --json
node .dev-tools/eucli-testdata/cli.mjs generate --out "$env:TEMP\everything-fresh" --json
node .dev-tools/eucli-testdata/cli.mjs generate --out "$env:TEMP\everything-ready" --preset access-ready --channel dev --instance td-demo --json
node .dev-tools/eucli-testdata/cli.mjs generate --out "$env:TEMP\everything-ready" --append --channel dev --instance td-demo --topics custom-inject --custom-json '{"keys":[{"name":"td-injected-demo","key":"td-ev-key-demo"}]}' --json
node .dev-tools/eucli-testdata/cli.mjs clean --out "$env:TEMP\everything-ready" --json
```

`generate` 的常用参数：

| 参数 | 说明 |
| --- | --- |
| `--out <dir>` | 输出目录，必填；必须是仓库之外的安全目录 |
| `--root <dir>` | 仓库根，缺省时从工具所在位置向上定位 |
| `--preset <name>` | 预设名称；与 `--topics` 同时给出时先预设后显式去重合并 |
| `--topics <a,b>` | 主题名称列表，逗号分隔 |
| `--seed <int>` | 随机种子，默认 `20261211` |
| `--scale <int>` | 生成规模，默认 `1`，必须大于等于 1 |
| `--channel <dev\|release>` | 数据渠道，默认 `dev` |
| `--instance <name>` | 隔离实例名；只保留 `[a-zA-Z0-9_-]`，与 `backend-go/identity.go` 的清洗规则一致 |
| `--reset` | 清空并重建本工具生成的目录 |
| `--append` | 在已有生成目录追加批次 |
| `--custom-file <path>` | 读取自定义规格原文 |
| `--custom-json <json>` | 直接提供自定义规格原文 |
| `--json` | 以 JSON 输出结果 |

退出码：成功 `0`，运行失败 `1`，参数错误 `2`。`clean --json` 额外返回 `removed`，表示目录是否真的从文件系统消失。

## 预设（自由叠层封装）

封装只声明主题组合与主题缺省值，不携带生成逻辑；`base` 由引擎自动前置，无需写入封装。

| 预设 | 主题组合 | 用途 |
| --- | --- | --- |
| `fresh-empty` | 仅引擎自动前置的 `base` | 空数据目录：只有元信息与规范化空外部访问配置 |
| `access-ready` | `access-keys` | 外部访问密钥就绪态：3 把确定性占位密钥，端口保持 0 |
| `stress-keys` | `access-keys`、`bulk-keys` | 密钥压力态：就绪态之上叠加随 `--scale` 线性放缩的批量密钥 |

## 主题原子

| 主题 | 类别 | 落盘模式 | 职责 |
| --- | --- | --- | --- |
| `base` | base | 常规 | 写入 `_meta.json` 与按渠道 / 实例派生的规范化空外部访问配置；`--append` 时只核验并复用 |
| `access-keys` | curated | 常规 | 追加密钥就绪态所需的确定性占位密钥，端口保持 0 |
| `bulk-keys` | synthetic | 常规 | 由 `--scale` 线性放缩的确定性大批量占位密钥 |
| `custom-inject` | custom | 常规 | 按 JSON 规格追加密钥条目或设置端口，未提供的字段维持既有值 |
| `corrupt-and-legacy` | legacy | standaloneRaw | 冻结异常样本，独立成批，禁止 `--append` 或与常规主题混跑 |

`custom-inject` 的规格形如：

```json
{
  "port": 0,
  "keys": [
    { "name": "td-injected-demo", "key": "td-ev-key-demo" }
  ]
}
```

- 顶层只允许 `port` 与 `keys`；两者至少出现一个；
- `port` 必须是 `0` 到真实上限之间的整数；省略时维持既有端口；
- `keys[].name` 必须是非空字符串，`keys[].key` 必须是 `td-` 前缀的占位密钥；
- `keys[].createdAtMs` 可选，缺省取本批次确定性基准时间；
- 相同密钥重复追加时自动去重，既有条目原样保留。

`corrupt-and-legacy` 在 `<outDir>/` 下生成 3 个隔离变体目录：

- `corrupt-access/`：外部访问配置被截断，命中侧车 `loadExternalAccessFileLocked` 解析失败路径；
- `invalid-port/`：端口为 `70000`，读取时归一化回退为 `0`；
- `corrupt-meta/`：`_meta.json` 被截断。

每个变体目录内的外部访问配置文件名与 `--channel` / `--instance` 派生结果一致，便于真实侧车直接命中。可通过 `--custom-json '{"variant":"corrupt-access"}'` 只生成指定变体，`all-variants` 或空变体表示全部。

## 数据契约来源

所有字段与文件名均以真实 Go 源码为准，引擎不硬编码版本数字：

- `backend-go/service.go`：`dataSchemaVersion`、`dataVersion`、`metaDoc` 与 `_meta.json`；
- `backend-go/identity.go`：`identityForChannelWithInstance` 的渠道、实例清洗与 `everything-access-<channel>[-<instance>].json` 命名规则；
- `backend-go/access.go`：`externalAccessFileDoc`、`normalizeExternalAccessDoc`、`maxAccessPort` 与访问文档版本。

`engine/paths.mjs` 在每次运行时解析 `service.go` 的两个数据版本整数、`access.go` 的访问文档版本与端口上限；分支升级契约后生成器自动跟随。

## 输出结构

常规主题在 `fresh` / `reset` 批次写入：

```text
<outDir>/
  .testdata-manifest.json
  _meta.json
  everything-access-<channel>[-<instance>].json
```

- `_meta.json`：`schemaVersion`、`dataVersion`、`updatedAt`（取本批次的确定性基准时间）；
- `everything-access-<channel>[-<instance>].json`：`{ version, port, keys }`，与 `externalAccessFileDoc` 完全对齐；
- 所有 JSON 均为两空格缩进并以换行结尾，与 Go 侧 `writeJSON` 输出一致。

`append` 批次的 `base` 只核验上述基底文件存在、JSON 合法且版本与当前仓库一致，随后原样复用，绝不覆盖已有内容；其余主题按各自语义合并。

清单 `.testdata-manifest.json` 由本工具独占维护：

```json
{
  "tool": "everything-testdata",
  "schemaVersion": 1,
  "dataSchemaVersion": 1,
  "dataVersion": 1,
  "batches": [
    {
      "batchIndex": 1,
      "batchPrefix": "b001",
      "mode": "fresh",
      "seed": 20261211,
      "preset": "access-ready",
      "topics": ["base", "access-keys"],
      "counts": { "base": { "meta": 1, "accessFile": 1, "keys": 0 } }
    }
  ]
}
```

`counts` 按主题名分组，指标值均为非负整数。清单采用同目录临时文件 + 原子重命名落盘。

## 确定性

- 批次基准时间固定为 `Date.UTC(2026, 0, 1) + batchIndex * 86400000`，绝不读取当前时钟；
- 每个主题的伪随机源由 `(seed, batchIndex, topicName)` 经 FNV-1a 与 mulberry32 派生，相同输入产出逐位一致的序列；
- 相同 `--seed`、相同批次与主题组合，在两个目录生成的产物逐字节一致；
- 占位密钥统一为 `td-ev-key-<8 位十六进制>`，绝不复用真实凭据形态。

## 安全守则

- 输出目录必须是仓库之外、文件系统根目录之外、当前用户主目录之外，且不能是当前工作目录、仓库根、仓库根的任意子路径或上级目录；
- 路径判定前先消解已存在父目录的符号链接；
- `fresh` 只接受不存在或为空的目录；
- `reset` 只接受空目录或带本工具合法清单的生成器目录；
- `clean` 只删除带本工具合法清单的目录，普通目录与外来清单一律拒绝；
- `append` 要求合法清单且数据契约版本一致；
- `fresh` / `reset` 在新建目录后若主题失败，自动回滚删除，不留半成品；
- 数据中的端口固定为 0 或显式注入值，默认绝不抢占宿主机端口。

## 目录与模块

```text
.dev-tools/eucli-testdata/
  cli.mjs                 CLI 入口：挂载全部主题与预设
  presets.mjs             新增 2 套自由叠层封装
  engine/
    errors.mjs            统一错误类型
    validation.mjs        共享值校验
    atomic-file.mjs       原子落盘
    paths.mjs             仓库根定位、契约常量解析、输出目录守卫
    identity.mjs          渠道 / 实例清洗与文件名派生
    access-io.mjs         外部访问配置规范化、读写与占位密钥生成
    prng.mjs              确定性伪随机源
    registry.mjs          主题与预设注册表
    manifest.mjs          清单结构与读写
    lifecycle.mjs         fresh / reset / append / clean 生命周期
    runner.mjs            批次上下文与主题编排
  topics/
    base.mjs              必备基底主题
    access-keys.mjs       密钥就绪态主题
    bulk-keys.mjs         大规模密钥压力主题
    custom-inject.mjs     定向注入主题
    corrupt-and-legacy.mjs 冻结异常样本主题
  tests/                  node:test 单测
```

## 主题接口

```js
{
  name: 'topic-name',
  category: 'base' | 'curated' | 'synthetic' | 'custom' | 'legacy',
  description: '主题说明',
  standaloneRaw: false,
  generate(context) {
    return { counts: { metric: 1 }, notes: ['可选说明'] }
  },
}
```

- `generate` 返回对象可省略；`counts` 为可选的非负整数指标表，`notes` 为可选的字符串说明数组；
- `standaloneRaw: true` 的主题不前置 `base`，且禁止与常规主题混跑、禁止用于 `--append`；
- 常规主题自动前置 `base`；
- 预设对象为 `{ name, description, topics, defaults? }`，`defaults` 会以浅拷贝写入共享的 `context.state.presetDefaults`。

## 验证

```text
node --test ".dev-tools/eucli-testdata/tests/**/*.test.mjs" ".dev-tools/general-verification-tools/verify-testdata/**/*.test.mjs"
node .dev-tools/eucli-testdata/cli.mjs list --json
node .dev-tools/general-verification-tools/verify-testdata/run.mjs
```

单测覆盖受保护路径守卫、完整生命周期、确定性、非生成器目录拒绝、版本不匹配拒绝、`standaloneRaw` 约束、3 套封装与 5 颗主题清单及叠加去重、各主题产物合法性与 CLI 退出码；`verify-testdata` 覆盖仓内 `localinst` 自隔离会话、真实本地侧车 IPC、冻结样本反证与 `clean` 安全回收。
