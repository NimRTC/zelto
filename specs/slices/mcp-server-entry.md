# Slice: mcp-server-entry

## 目的
为 zelto 提供对外 MCP Server 入口：让外部 Agent（Cursor / Claude Code / 其它 MCP 客户端）通过 MCP 协议
查询 zelto 的状态、创建隔离会话、提交变更评审、读取历史 diff 与审计日志。
**高风险动作（合并、旁路规则）不通过 MCP 直接放行**：MCP 只「提申请」，判定仍走 zelto 的门禁（ADR-018）。

## 范围

要改的（这些是 agent 会去改的文件）：
- `src/adapters/mcp/**` —— MCP Server 实现（协议处理、工具注册、与 CLI 接口层共用同一接口）
- `src/cli/commands/mcp.ts` —— `zelto mcp serve` / `zelto mcp tools` 命令入口
- `src/cli/commands/catalog.ts` —— 登记新命令
- `tests/acceptance/mcp-server-entry/acceptance.test.cjs` —— 验收测试

只读参考（不得修改，agent 只许读）：
- 只读 `src/adapters/web/router.ts`、`src/adapters/web/api.ts` —— 已有只读查询与显式操作接口的形状，
  MCP 工具应与其语义一致，不另立一套判定
- 只读 `src/core/policy/**`、`src/core/gate/**`、`src/core/merge/**` —— 高风险动作的判定实源；MCP 只调用，不复制
- 只读 `core/lifecycle/gate.ts` —— 参考它「工具发起的签字请求 `requestedBy` 不写人」的既有口径（ADR-184，本片不改它）
- 只读 `src/cli/commands/shared.ts`、`src/cli/commands/catalog.ts` —— CLI 与界面共用接口的既有约定

## 需求

### R1 MCP Server 可启动
`zelto mcp serve` 以 stdio 传输启动一个 MCP Server，随前台进程存在，Ctrl+C 即停（C1：不常驻）。

### R2 只读工具
至少暴露：查询切片列表、查询切片详情、查询事件流、查询审计日志、查询停机列表、查询预算。
这些工具只读文件（C1），不写状态。

### R3 显式操作工具
暴露：创建隔离会话（等价于创建切片并冻结）、提交评审（发起签字请求）、回答 agent 提问。
这些工具调用既有 CLI 接口实现，不自行实现业务逻辑。

### R4 高风险动作只提申请
不暴露「合并」「批准签字」「旁路策略」工具。可以暴露「申请合并」——它只写一条待办/事件，
真正的合并仍必须由人显式执行 `zelto merge`。

### R5 不在 MCP 层做判定
MCP 工具不得自行判定写集、门禁、保护域；一律调用既有 core 判定（C3）。

### R6 写工具的调用者归因（ADR-184）
MCP 写工具写出的每一条事件、以及它发起的签字请求，`actor` / `requestedBy`
必须是 `mcp-client`，**不得**写成 `human`。

为什么：MCP 客户端是 agent（Cursor / Claude Code / 其它 MCP 客户端），不是人。
事件写 `human` 会让事后审计无法区分「人确实做了」与「agent 借人的名义做了」，
而「谁批准的」正是 zelto 追溯链要回答的那一问（C4 事件是追溯的唯一证据载体）。
actor 与 via 是两个维度（ADR-084 §4）：`via: 'mcp'` 说「在哪儿做的」，
`actor: 'mcp-client'` 说「谁做的」。

取 `mcp-client` 而不是 `agent`：MCP 服务器不知道调用者是 agent 还是别的自动化程序，
它只知道「这是一次 MCP 客户端调用」；与 `hook` / `zelto` / `cli` 同形（通道名，不是身份）。

同一件事的既有口径可对照：`core/lifecycle/gate.ts` 自动发起签字请求时，
`requestedBy` 固定为 `zelto`（工具发起的，不是人发起的）—— MCP 路径写 `human` 与之矛盾。
（该文件本片只读，只作口径对照。）

`initialize` 的 `clientInfo`（客户端名与版本）若有，记进事件 payload 的 `caller` 字段，
让审计能分辨是哪个客户端；没有则不写该字段（不编造）。

## 验收标准

1. **AC-01 启动**：`zelto mcp serve` 在 stdio 上完成 MCP 初始化握手，列出工具清单；进程随 stdin 关闭而退出。验证方式：`tests/acceptance/mcp-server-entry/acceptance.test.cjs`。
2. **AC-02 只读工具**：`tools/list` 包含 R2 的工具；调用查询工具返回与 CLI `--json` 同口径的数据，且不写任何文件。验证方式：验收测试对比调用前后事件流文件大小不变。
3. **AC-03 显式操作**：调用「提交评审」工具后，产生与 `zelto sign --request` 等价的状态变化与事件。
4. **AC-04 无高风险工具**：`tools/list` 不含合并、批准签字、旁路策略类工具。
5. **AC-05 判定不分叉**：MCP 工具处理路径中不出现自写的写集/门禁判定。验证方式：代码审阅 `src/adapters/mcp/**`。
6. **AC-06 不常驻**：serve 进程退出后不留后台进程。验证方式：验收测试检查进程树。
7. **AC-07 调用者归因**（ADR-184）：经 MCP 的写工具产生的事件 `actor` 为 `mcp-client`（不是 `human`），`submit_review` 的签字请求 `requestedBy` 也是 `mcp-client`；`via` 仍为 `mcp`。验证方式：`tests/acceptance/mcp-server-entry/acceptance.test.cjs`。

## 不包含
- 不做 MCP Client（zelto 调用外部 MCP），那是独立切片
- 不做 OAuth / 远程传输；v1 只支持 stdio
- 不修改 core 判定逻辑

## 风险
1. MCP 工具若绕过 CLI 直接读写文件，会绕过事件流（C4）。应对：所有写操作只经既有接口，禁止 adapter 直接写 `.zelto/`。
2. 工具描述过宽会把 MCP 变成无约束执行通道。应对：R4 白名单式暴露，验收测试守住工具清单。
