# ADR-184：MCP 写工具的调用者归因（提案）

**状态**：提案（待确认）—— 本文只出提案，不改任何代码、策略或契约
**已定**：方案 A；`actor` 取值 `mcp-client`（2026-12-17 由人确认）。
**未定**：重新冻结的时机与范围（见 §7）。
**日期**：2026-12-17
**相关**：ADR-018（签字不自动合并）、ADR-084（驾驶舱可接管：actor 与 via 是两个维度）、
ADR-149（统一事件追加）、ADR-158（合并拒绝分类的 actor 枚举）、
`src/adapters/mcp/tools.ts`、`src/core/gate/sign.ts`、`src/core/lifecycle/gate.ts`、
`specs/slices/mcp-server-entry.md`（已冻结）、
`tests/acceptance/mcp-server-entry/acceptance.test.cjs`（**保护域**）
**关联约束**：C3（判定确定性）、C4（append-only 事件）

---

## 1. 问题

MCP 的写工具把自己写的事件归因成 `human`：

```239:248:src/adapters/mcp/tools.ts
  await ctx.events.append(id, 'spec.drafted', 'human', {
    sliceId: id,
    title,
    specPath: slice.spec.path,
    via: 'mcp',
  });
```

同类写法共 6 处：`tools.ts:239`（`spec.drafted`）、`:248`（`freezeSlice` 的 `actor`）、
`:277`（`SignManager.request` 的 `requestedBy`）、`:322` / `:326`（`question.answered`
的 `actor` 与 `answeredBy`）、`:348`（`merge.planned`）。

**这不是「不够精确」，是写错了。** MCP 客户端是 agent（Cursor / Claude Code /
其它 MCP 客户端），不是人。事件说「人做的」，而实际上是人之外的进程做的。

追溯链因此被污染：C4 说事件是追溯的唯一证据载体，而「谁批准的」正是 zelto
区别于其它 AI 编程工具的那一问（AGENTS.md）。一条写着 `actor: 'human'` 的
agent 动作，让事后审计无法区分「人确实做了」与「agent 借人的名义做了」。

## 2. 两个维度必须分开

ADR-084 §4 已经立了这条规矩：**actor 说「谁做的」，via 说「在哪儿做的」**。
现在 `via: 'mcp'` 是对的，`actor: 'human'` 是错的。

## 3. 一个已有的反例，说明现在的口径自相矛盾

`core/lifecycle/gate.ts` 在门禁通过后自动发起签字请求时，**刻意**把
`requestedBy` 固定成 `'zelto'` 而不是 actor：

```637:647:src/core/lifecycle/gate.ts
    // `requestedBy` 固定是 'zelto'，**不是** actor。
    //
    // 为什么：签字请求是**工具在门禁通过后自动发起的**，
    // 不是「人」发起的（人批的是签字本身，不是「发起签字」这件事）。
```

同一件事（发起签字请求），门禁路径写 `zelto`，MCP 路径写 `human`。
两者必有一个错。按上面这条注释的理由，MCP 路径的 `human` 是错的。
`zelto sign --request` 在 CLI 里也确实用的 `human`（`sign-review.ts:93`），
区别在于：CLI 那条路是人真的敲了命令，MCP 这条路是 agent 发起的。

## 4. 阻塞点：验收测试把它写死了，而它在保护域里

`tests/acceptance/mcp-server-entry/acceptance.test.cjs` 断言：

- `:375` `assert.equal(mcpData.requestedBy, 'human');`
- `:391` `assert.equal(lock.requestedBy, 'human');`

而 `specs/slices/mcp-server-entry.md` 已冻结（`frozenHash` 已钉），
`policy/policy.yaml` 有 `deny-acceptance-direct`（`tests/acceptance/**` 写入一律拒绝）。

AGENTS.md 的规定：

> 不许改动 `tests/acceptance/**`（除非对应切片规格一起改并重新 freeze）

所以正确归因**必须**连同规格与验收测试一起改、并重新冻结。这不是顺手能做的改动，
也不能由 agent 自己决定。

## 5. 候选方案

### 方案 A：actor 用 `agent`，另加 `caller` 字段

事件 `actor: 'mcp-client'`，payload 里保留 `via: 'mcp'`，并新增
`caller: { name, version }`（来自 MCP `initialize` 的 `clientInfo`）。

- 优点：事实正确；区分不同客户端；与 ADR-084 的两维模型一致。
- 代价：`actor` 的取值集合变宽（现有代码里已有 `hook` / `zelto` / `agent` / `human` /
  `system` / `none` 等，本就是自由字符串，见 `event-envelope.json` 的 `actor: { type: string }`）；
  需要改冻结的规格与保护域里的验收测试并重新冻结。

### 方案 B：只把 `submit_review` 的 `requestedBy` 改成 `zelto`

对齐 `core/lifecycle/gate.ts` 的口径，其余事件维持现状。

- 优点：改动最小，只修最自相矛盾的那一处。
- 缺点：`spec.drafted` / `question.answered` / `merge.planned` 仍谎称 `human`。
  只修一处、留下五处，事后看反而更难解释。**不推荐**。

### 方案 C：维持 `human`，把「经过 MCP」写进 payload

- 优点：不动保护域。
- 缺点：这就是现状（`via: 'mcp'` 已经在），等于不修。**不推荐**。

## 6. 提议

提议**方案 A**，`actor` 取 `mcp-client`（已由人确认）。理由：它是唯一不留下假数据的方案，
而且实现代价很小（`initialize` 里已经有 `clientInfo`，只是协议层没保存）。

`mcp-client` 而不是 `agent` 的理由：MCP 服务器不知道调用者是「agent」还是别的
自动化程序，它只知道「这是一次 MCP 客户端调用」；`agent` 是一个关于调用者**是什么**的
断言，`mcp-client` 只断言**它是怎么进来的**。与 `hook` / `zelto` / `cli` 同形
（都是通道名，不是身份）。

## 7. 需要人决定的事

1. ~~采不采方案 A？~~ **已定：采纳 A。**
2. ~~`actor` 的取值用什么词？~~ **已定：`mcp-client`。**
3. **是否现在就重新冻结 `mcp-server-entry` 这一片？** 我的建议见下。

### 7.1 关于时机：建议现在做，理由是一条不可逆的约束

`mcp-server-entry` 已经是 `completed`。要改它的规格与验收测试，必须先把它退回：

```bash
zelto spec revise mcp-server-entry --comment "MCP 写工具把 agent 动作归因成 human（ADR-184）"
```

`zelto spec revise` 是**唯一**正确的入口（`sign --revise` 只到 `frozen`，规格不动；
`sign --return` 在 CLI 上并没有暴露）。它把片退回 `draft`，并**要求意见**（ADR-094 §5.2）。
它需要一条可退的签字请求 —— 这片有一条 `approved` 的
（`sign-mcp-server-entry-1797187517515`，ADR-094 D11 允许退已批准的）。之后：

改规格 → `zelto freeze mcp-server-entry` → 改验收测试 → 跑门禁 → 重新签字。

**为什么建议现在做而不是攒着**：
`:375` 与 `:391` 断言 `requestedBy === 'human'`，而这条断言**正在把错误的口径固化成契约**。
每多一个 MCP 写工具、每多一份引用它的文档，改正的成本就更高；
更糟的是它会成为「以后照抄这里」的先例。

但**这一步必须由人开**：`--return` 是对一片已交付切片的治理决定，不是 agent 能自己拍的。


## 8. 不变量自查（本提案若实施）

- **C1**：状态只在文件里 —— 只多写一个 payload 字段 ✓
- **C3**：判定确定性 —— 归因是记录事实，不参与判定 ✓
- **C4**：append-only 事件流 —— 只改新事件的内容，不改写历史 ✓
