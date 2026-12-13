# Slice: notify-webhook

## 目的
把 zelto 的关键状态变化（待签字、停机、拉闸、门禁失败、版本交付）推送到外部通知渠道：
通用 Webhook，以及 IM（企业微信 / Slack）适配。通知是**单向只读**的旁路：
只读事件流、只发消息，绝不修改 zelto 状态，也绝不参与判定。

## 范围

要改的（这些是 agent 会去改的文件）：
- `src/adapters/notify/**` —— 通知适配器（webhook / 企业微信 / Slack）
- `src/cli/commands/notify.ts` —— `zelto notify test` 与 `zelto notify list` 命令入口
- `src/cli/commands/catalog.ts` —— 登记新命令
- `tests/acceptance/notify-webhook/acceptance.test.cjs` —— 验收测试

只读参考（不得修改，agent 只许读）：
- 只读 `src/core/events/stream.ts` —— 通知触发点来自事件类型，不另立状态
- 只读 `src/core/pending/**` —— 「眼下该做什么」的既有判定，通知内容直接复用
- 只读 `src/core/config/loader.ts`、`src/adapters/github/index.ts` —— 配置读取与 HTTP 适配的既有写法
- 只读 `.zelto/config.yaml` —— 参考配置布局；本片不写它（由人维护）

## 需求

### R1 配置
读取项目中可选的 `notify:` 配置段（webhook url、IM 渠道 token），缺省时不启用。
本片只实现读取；配置段的写入由人完成，配置格式属于契约变化，需配套 ADR。

### R2 触发
由事件类型驱动：`sign.requested`、`stall.classified`、`halt.*`、`gate.*` 失败、`version.delivered`。
每类可单独开关。

### R3 发送
Webhook 用 HTTP POST 发送 JSON；IM 适配器把同一份摘要渲染成渠道格式。失败重试有上限，失败只记日志。

### R4 只读旁路
通知路径不得写 `.zelto/` 状态、不得改变切片状态、不得阻塞主流程。

## 验收标准

1. **AC-01 缺省不启用**：无 `notify:` 配置时不发任何请求。验证方式：`tests/acceptance/notify-webhook/acceptance.test.cjs` 起本地测试服务器断言零请求。
2. **AC-02 触发正确**：对应事件出现时恰好发送一次；开关关闭时不发。
3. **AC-03 内容复用**：消息内容来自 `core/pending` 的判定，不另写一份。
4. **AC-04 只读**：发生通知前后切片状态与事件文件不变。
5. **AC-05 失败不阻塞**：测试服务器返回 500 时主流程照常，且重试有上限。
6. **AC-06 契约**：配置段有对应 ADR 与 schema 说明。

## 不包含
- 不做双向 IM 交互（如通过 IM 签字）
- 不做通知历史存储（由事件流与审计导出覆盖）

## 风险
1. 通知路径若持有状态或阻塞，会违反 C1 或拖慢主流程。应对：发送异步、失败只记日志。
2. IM token 泄露。应对：token 只从环境变量读取（ADR-026 既有做法），不落文件。
