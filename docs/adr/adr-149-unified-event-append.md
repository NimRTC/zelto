# ADR-149：事件写入的单一真源（hook 与 adapter 都必须上链）

**状态**：已决（2026-12-01）· **已实现**（实现见「实施记录」一节）
**相关**：ADR-100（事件流哈希链 P0）、ADR-105（`audit verify` 三态）、ADR-130（hook 判定带 runId）、ADR-004（事件是追溯的唯一载体）、C1 / C3 / C4 / C5

---

## 背景

ADR-100 给事件流加了哈希链：每条事件带 `hash`，`prevHash` 指向前一条已上链事件。
**校验的目标**是让外部读者能独立验证「证据没被动过」。

本 ADR 起因是一次实测：`zelto audit verify` 在 223 片里报出 **10 片 `broken`**。
挖下去发现，断链的**根因不是历史遗留，而是一条至今仍在运行的事件写入路径**。

### 事实一：hook 的事件完全绕过哈希链

`src/hook/pretool.ts` 的 `appendDecisionEvent()` 用**裸 `appendFileSync`** 直接追加
`policy.decision` 事件：

```typescript
const envelope: EventEnvelope = {
  ts: new Date().toISOString(),
  runSeq: nextRunSeq(eventFile),   // ← 从「文件最后一行」推算
  slice: sliceId,
  run: runRef,
  type: 'policy.decision',
  actor: 'hook',
  payload: runRef ? { ...payload, runId: runRef } : payload,
};
appendFileSync(eventFile, `${JSON.stringify(envelope)}\n`, 'utf-8');
```

它**不读链尾 hash、不算 hash、不写 `prevHash`**。
而唯一正确上链的路是 `src/core/events/stream.ts` 的 `EventStream.append()`
——它会读链尾、算 `sha256(canonicalEventContent(base))`、写 `prevHash`。

**后果**：hook 每写一条事件，就在链中间插一条**没有 hash 的事件**。
`verifyChain` 的规则是「链中间出现未上链事件 → 判失败」，
所以链从此 `broken`。

### 事实二：10 片 BROKEN 的未上链事件 100% 是 `policy.decision`、100% actor 为 `hook`

实测 10 片断链切片，未上链事件的类型分布**只有一个值**：`policy.decision`；
写入者**只有一个值**：`hook`。没有任何其它事件类型出现在未上链位置上。

```
adr-134-symlink-containment  50 条   2026-11-27 08:42 .. 09:49
adr-135-incomplete-changeset  80 条   2026-11-27 11:52 .. 14:19
probe-claude-smoke             3 条   2026-11-28 00:32 .. 00:33
v1-acceptance-triage         59 条   2026-11-24 09:52 .. 12:31
v1-adr-hashchain              17 条   2026-11-23 09:09 .. 09:17
v1-contracts-schemas          15 条   2026-11-23 09:06 .. 09:45
v1-event-hash-chain            3 条   2026-11-23 09:07 .. 09:08
v1-version-align              33 条   2026-11-24 09:52 .. 10:50
v2-adr-trace                  87 条   2026-11-24 16:01 .. 16:56
v2-tag-namespace              33 条   2026-11-24 15:34 .. 16:00
```

### 事实三：这是**活着的** bug，不是死历史

`probe-claude-smoke` 的 hook 事件写到 **2026-11-28**，
而 ADR-100 落地于 **2026-11-23**（`docs/adr-100-event-hashchain-p0.md`）。

也就是说：**ADR-100 落地之后，hook 仍在写未上链事件**。
今天每跑一次 hook 判定，就往链中间插一条断链事件。

`appendDecisionEvent` 自 ADR-014（`aec1690`）引入后**从未修改过**
（`git log -S 'appendDecisionEvent'` 只有一条记录）——
它写的时候哈希链还不存在，于是**没人回头改它**。

### 事实四：还有第二个后果 —— `runSeq` 撞号

`EventStream` 用**内存计数器** `this.seq` 发号，构造时异步 `restoreSeq()` 读回
文件里的最大 `runSeq`。但 `restoreSeq()` 是 **fire-and-forget**：

```typescript
constructor(baseDir: string) {
  this.baseDir = baseDir;
  this.restoreSeq().catch(() => { /* non-fatal */ });   // ← 不 await
}
```

`append()` 里 `this.seq++` **不看文件**。所以**新进程**首次 append 时，
`this.seq` 还没被 restore 覆盖，发出的是 `runSeq = 1` —— 与文件里已有的号撞了。

实测（用真实编译产物 `dist/core/events/stream.js`）：

```
文件里原有 runSeq = 7
新进程首次 append 后 runSeq 序列: 7,1        ← 撞号
第二次 append 后 runSeq 序列:     7,1,9      ← 9 > 7，看起来正常
```

`runSeq` 不是装饰字段 —— 它是 `contracts/schemas/event-envelope.json` 的
**必填字段**（`"Per-run monotonic sequence number"`），
也是审计报告里 `AuditEntry.seq` 的来源（`src/core/audit/trail.ts`）。
撞号让审计轨迹的序号**不再能唯一标识一条事件**。

实测全仓 **96 / 223 片存在 `runSeq` 重号**，共 5989 条。

### 事实五：还有第三处旁路 —— `claude-agent-sdk` 适配器

`src/adapters/claude-agent-sdk/index.ts` 的 `consumeGenerator()` 自己造信封：

```typescript
const envelope: EventEnvelope = {
  ts: new Date().toISOString(),
  runSeq: eventBuffer.length + 1,   // ← 从 1 开始，与文件里的号无关
  slice: sessionId.split('-')[1] ?? 'unknown',
  run: sessionId,
  type: inferEventType(msgType, msg),
  actor: 'agent',
  payload: msg as Record<string, unknown>,
};
```

它**也不上链**。当前这些事件只进内存（`sessionEvents`），
`adapter.events()` 的调用方没有把结果写进 `events.jsonl`，
所以**暂时没造成断链** —— 但它是一份**没有 hash 的信封**，
一旦哪天被写进事件流就会断链。

---

## 问题的准确定性

**不是**「哈希链实现有 bug」—— `verifyChain` 的判定完全正确，
它如实报告了「链中间有未上链事件」。

**是**「事件写入有三条互不相通的路，其中两条不上链」：

| 写入者 | 上链 | `runSeq` 来源 | 能独立编译 |
|---|---|---|---|
| `core/events/stream.ts` `EventStream.append` | ✅ | 内存计数器（**撞号**） | ❌ |
| `hook/pretool.ts` `appendDecisionEvent` | ❌ | 文件最后一行 + 1 | ✅ |
| `adapters/claude-agent-sdk` `consumeGenerator` | ❌ | 内存 buffer 下标 + 1 | ✅ |

**C4 说「事件是追溯的唯一证据载体」。**
现在这条载体有三个写入口，其中两个写进去的东西**外部读者验不了**。
追溯链在最需要它的时候（判定越界的那一刻）反而是断的。

---

## 决策

### 决策一：事件写入必须只有**一条**路，且它负责上链

所有写进 `.zelto/events/<slice>/events.jsonl` 的事件，
**必须**经由一个统一的追加原语，由它负责：读链尾 → 算 `hash` → 写 `prevHash` → 追加。

**为什么不许「各写各的、只靠约定」**：约定挡不住新人写新代码。
ADR-014 写 hook 时哈希链还不存在；ADR-100 加哈希链时没回头看 hook。
**这不是谁的疏忽，是「约定式一致性」在时间上的必然失败。**
必须让「正确的做法」是**唯一能走通的做法**。

### 决策二：上链原语放在 `core/events/`，`hook` 对它有一条**显式许可的窄依赖**

`src/hook/` 是**可独立编译的判定进程**（`src/hook/index.ts` 自称
"standalone policy decision process"），目前不 import `core/`。
`src/adapters/` 依赖 `src/core/ports` / `src/core/events` / `src/hook`（设计图声明）。

**决策（人已拍板）**：把「上链 + 发号 + 加锁」抽成一份**零第三方依赖**的实现，
放在 `src/core/events/`（新增 `chain.ts`），
并**允许 `src/hook/` 依赖它的上链原语** —— 一条**窄依赖**。

**「窄」的含义（必须逐条满足）**：
- `src/hook/` **只**允许 import `src/core/events/chain.ts` 这**一个**模块；
- 该模块**不得**反向 import `src/hook/`、**不得** import `src/adapters/`；
- 设计图里 `src/hook` 的 `dependencies` 要显式写出 `src/core/events`；
- 架构护栏要能验证「hook 只依赖这一个模块，不是整个 core」。

**为什么这条窄依赖是被许可的**：C2 的字面约束是
「`core/` 不得 import `adapters/`」—— `hook` 不在 C2 的约束面里，
它不是 `core` 的一部分。真正要守的是**判定内核与编排层分离**，
而 `chain.ts` 是**纯 IO + 纯计算**的上链工具，不含任何判定逻辑，
不触网、不调模型（C3），依赖方向仍然是单向向下（hook → core/events）。

**备选与否决理由**：
- ❌ hook 走 IPC/子进程调 `core` 的 append —— 每次判定多一次进程启动，
  hook 在 agent 的关键路径上，延迟敏感；而且判定失败时子进程挂了会牵连判定。
- ❌ 把上链逻辑复制进 `hook/` —— 那就有两份实现，迟早漂移
  （这正是 ADR-100 §3「规范内容固定字段序」要防的事：两份实现算不出同一个 hash）。
- ✅ **共享一份实现**，靠架构护栏保证「三方都走这一条」。

### 决策三：`runSeq` 必须**由文件事实**决定，不许靠内存计数器

`runSeq` 的语义是契约里写死的「Per-run monotonic sequence number」。
发号必须以**文件里已有的最大 `runSeq`** 为准，
**且必须读完文件再发号**（不是 fire-and-forget）。

**决策**：`append()` 在发号前**同步读**该切片事件文件的最后一条 `runSeq`，
取 `max(文件最大 runSeq, 内存计数) + 1`。

**为什么不能用内存计数器**：`runSeq` 的唯一价值是「唯一标识一条事件」。
一个在**进程重启后就会撞号**的计数器，恰恰在最需要它的场景
（长时间运行 + 重启续跑）失效。

**并发怎么办**：两个进程同时 append 同一片仍可能撞号。

**决策**：**本片一并处理并发撞号** —— 引入**文件锁**，
保证「同一片的 append 串行化」，从而发号与上链在并发下也正确。

（这条推翻了我最初的「另起 ADR」设想。人已拍板：并发撞号一并修。
下面是随之而来的具体决策。）

### 决策三之一：并发 append 用**单写者文件锁**串行化

锁的粒度是**单片**（一个切片事件文件一把锁），不是全局锁 ——
不同切片的事件流互不相干，全局锁会把并行切片的写入串成一条线。

**锁的实现**：`src/core/events/` 内的一个锁文件，
用 Node 内置的 `fs.open` + `wx` 独占创建做原语
（`wx` 失败即表示锁已被占），配合**有限次重试 + 超时**释放。

**为什么不用 `proper-lockfile` 之类第三方包**：C2 ——
`core/` 零第三方运行时依赖，只用 Node 内置。

**为什么不用「读-改-写」乐观重试**：事件流是 append-only 的证据载体，
读-改-写中间被插入会破坏链的连续性。**宁可等，不可乱序。**

**锁必须有的性质**：
- **不会死锁** —— 持有者崩溃时锁会留下，所以必须有**陈旧锁自愈**
  （超过阈值即视为失效并接管），否则一次崩溃会让该片永远写不了事件；
- **拿不到锁时不能静默丢事件** —— 必须按决策四处理（写 stderr 告警）。

### 决策三之二：发号在锁内完成

**锁内**重新读文件取最大 `runSeq`，**锁内**算 hash 与 `prevHash`，**锁内**追加。
锁外只做「判断要不要写」的准备工作。

**为什么必须整个发号过程在锁内**：如果只锁「追加」而锁外算 hash，
两个进程可能算出**同一个 `prevHash`** —— 链上就会出现两条 `prevHash` 相同的
事件，第二条的 `prevHash` 对不上第一条的 `hash`，**仍然断链**。
所以临界区必须覆盖「读链尾 → 算 hash → 写」这三步的**整体**。

### 决策三之三：hook 侧的锁语义必须**非阻塞**

hook 在 agent 的关键路径上（每次写文件都要过一遍）。
**决策**：hook 拿锁用**短超时**（如 200ms）+ 有限次重试；
拿不到锁时**不阻塞判定**，按决策四处理（判定照常给，事件写 stderr 告警）。

**为什么 hook 不能长时间等**：判定延迟直接加到 agent 的每一次写操作上，
而且 hook 卡住 = agent 卡住 = 人以为 zelto 死了。

**为什么不能「拿不到就跳过写事件」**：那会静默丢证据。
所以必须**显式告警** —— 人至少知道「这一刻的判定没进事件流」。

### 决策四：hook 的判定**绝不能**因为事件写盘失败而改变

hook 的第一原则是 **fail closed**：判定不了就拒绝写。
但「写事件」是**记录**，不是「判定」。

现状已经是「写盘失败不阻断判定」（`appendDecisionEvent` 里 `try/catch` 吞掉异常）。
**决策**：保持这个语义 —— 上链失败时，**判定结论照常给出**，
但**必须留下「本条事件没上链」的痕迹**（写 stderr 告警，且不吞掉静默）。

**为什么不能因为写事件失败就拒绝写**：那会让「事件流磁盘满」变成
「agent 一个字都写不了」—— 把追溯机制变成可用性单点。
**为什么也不能完全静默**：静默吞掉 = 证据凭空消失 = 违反 C4。

### 决策五：历史断链**不补链**，但必须能被区分

10 片 BROKEN 是**已发生的事实**。ADR-100 §5 明说「历史追补：本次不做」。

**决策**：
- **不重写历史事件文件**（那是篡改证据，比断链更严重）；
- **不改 `verifyChain` 的判定**（它如实报告才对）；
- **不改契约**（`runSeq` 仍是必填、单调；`hash` 仍是可选字段，老事件可读）。

**但必须补一件事**：`audit verify` 的输出要能让人**一眼看出**
「这条断链是**历史遗留**（2026-11-27 之前）还是**现在还在产生**」。
否则修完之后，人看到 10 片还是 BROKEN，会以为没修好。

**决策**：给 `verifyChain` 的三态**不新增第四态**，而是在 `broken` 的
`failures` 里带上**断点时间**，并在 CLI 输出里显示最早断点时间。
判定逻辑不变（C3），只是把证据呈现得更准。

### 决策六：ADR-130 的 runId 语义不变

`policy.decision` 事件带 `run` 与 `payload.runId`
（真 runId 原样填，推导值带 `derived:` 前缀）的语义**不变**。
本 ADR 只管**怎么上链**，不管**记什么**。

---

## 影响面

| 文件 | 改动 |
|---|---|
| `src/core/events/chain.ts`（**新增**） | 零第三方依赖的共享原语：**加锁** → 读链尾 → 算 hash → 构造信封 → 追加 |
| `src/core/events/lock.ts`（**新增**） | 单片粒度的单写者文件锁：`wx` 独占创建 + 有限重试 + **陈旧锁自愈** |
| `src/core/events/stream.ts` | `append()` 改走共享原语（锁内发号、锁内算 hash）；`verifyChain` 的 `failures` 增加断点时间 |
| `src/hook/pretool.ts` | `appendDecisionEvent` 改走共享原语（短超时、非阻塞、失败告警） |
| `src/adapters/claude-agent-sdk/index.ts` | 信封构造改走共享原语的**信封构造部分** |
| `src/cli/commands/audit.ts` | `broken` 输出显示最早断点时间 + 「历史遗留」标注 |
| 设计图（`.zelto/design/`） | 显式声明 `src/hook → src/core/events` 这条**窄依赖** |
| `tests/event-chain-unified.test.ts`（**新增**） | 三条写入路径都上链、`runSeq` 不撞号、并发不撞号 |

**不涉及**：哈希算法、字段序（ADR-100 §3 固定不变）、`verifyChain` 的判定规则、
保护域、policy。

## 对不变量的影响

- **C1**（状态只在文件里）：**不变** —— 事件仍只落在 `events.jsonl`；
  锁文件是**临时协调物**，不是状态（持有即释放，陈旧即自愈）。
- **C2**（依赖单向向下）：**触碰** —— 新增 `hook → core/events` 这条**窄依赖**。
  **已获人拍板许可**（见决策二），但必须**显式声明并在设计图里标注**，
  且**只限 `chain.ts` / `lock.ts` 这两个模块**。
- **C3**（判定确定性）：**不变** —— 上链与加锁是纯计算 + 文件读写，不调模型、不触网。
- **C4**（每个动作写 append-only 事件）：**加强** —— 事件**可被验证**了，
  且并发下不再撞号。
- **C5**（保护域与锚点）：**不变**。

## 验收标准

1. **hook 写的 `policy.decision` 事件带 `hash` 与 `prevHash`** ——
   验证方式：单测跑一次 hook 判定，断言事件文件里该条有 `hash`，
   且 `prevHash` 等于上一条已上链事件的 `hash`。
2. **hook 事件插在链中间不再导致 `broken`** ——
   验证方式：单测先写一条上链事件，再跑 hook，再断言 `verifyChain().status === 'ok'`。
3. **`runSeq` 在进程重启后不撞号** ——
   验证方式：单测造一个有 `runSeq = 7` 的事件文件，
   **新起进程**（或新起 `EventStream` 实例）首次 append，断言 `runSeq > 7`。
4. **新进程首次 append 后整条链仍 `ok`** ——
   验证方式：同 3，追加断言 `verifyChain().status === 'ok'`。
5. **并发 append 不撞号、不断链** ——
   验证方式：单测**并发**起 N 个进程 append 同一片，断言：
   (a) 所有 `runSeq` **互不相同**；
   (b) `verifyChain().status === 'ok'`；
   (c) 事件条数 == N。
6. **并发临界区内 `prevHash` 严格串联** ——
   验证方式：同 5，断言文件里第 i 条的 `prevHash` 等于第 i-1 条的 `hash`。
7. **陈旧锁能自愈** ——
   验证方式：单测先放一个**过期**的锁文件，再 append，断言成功（没被永久卡死）。
8. **hook 拿不到锁时判定不受影响** ——
   验证方式：单测占住锁（未过期），跑 hook 判定，断言**判定结论照常给出**
   且 stderr 有告警，且**没有静默丢事件**。
9. **`audit verify` 的 `broken` 输出带最早断点时间** ——
   验证方式：单测造一条断链，断言 CLI 输出里有断点时间。
10. **历史断链不被改写** ——
    验证方式：单测跑完修复流程后，断言老事件文件的字节内容不变。
11. **`src/hook/` 只依赖 `chain.ts` / `lock.ts` 两个模块** ——
    验证方式：单测扫 `src/hook/*.ts` 的 import，断言没有 import 整个 `core`。
12. **既有测试全绿、`npm test` 全绿、`npm run lint` 通过。**
13. **不越界** —— 改动只在写集内。

## 一个必须记住的边界

**「上链」不等于「事件没被篡改」。**

哈希链证明的是「**这一串事件在写下的那一刻是自洽的**」。
它不能证明「写它的人当时判断正确」，也不能证明「没漏写事件」。

审计时读 `slice.retrospected`（ADR-148）那类事件时，
链完整**只**说明「这条记录确实是那时写下的」，
**不**说明「当时做的事是对的」——
追认本身仍只是「产物在落点上」的存在性判据。

## 已拍板事项（2026-12-01）

| 事项 | 决定 |
|---|---|
| `hook → core/events` 窄依赖 | **允许**（见决策二的「窄」的四条约束） |
| 并发撞号 | **本片一并处理**，引入单片粒度文件锁（见决策三之一/二/三） |
| 本片范围 | **只出 ADR 提案，不实现**。实现另开切片，走 freeze → run → gate → sign 流程 |

### 仍未拍板（留给实现时决定）

**`claude-agent-sdk` 的内存事件要不要落盘？**

现状是只在内存里（`sessionEvents`），没进 `events.jsonl`，
所以**暂时没造成断链**。本 ADR 可以**只**统一它的信封构造
（让它带上正确的 `runSeq` 与 `hash`），
也可以顺手让它落盘 —— 但那是**新增行为**，属于功能扩张，
**不该混在「修 bug」这片的写集里**。
建议：实现时**只统一信封构造**，落盘另开一片。

## 参考

- 本仓库：`docs/adr-100-event-hashchain-p0.md`（哈希链）、
  `docs/adr-105-audit-verify-three-state.md`（三态结论）、
  `docs/adr-014-runtime-policy-enforcement.md`（hook 写事件的由来）、
  `docs/adr/adr-130-hook-decision-carries-run-id.md`（runId 语义）、
  `src/core/events/stream.ts`、`src/hook/pretool.ts`
- 实测数据：223 片事件流的三态分布（35 `ok` / 173 `no-chain` / 10 `broken`）、
  10 片断链的未上链事件全部为 `policy.decision`、
  96 片存在 `runSeq` 重号（5989 条）、
  用真实编译产物复现的 `restoreSeq` 撞号（`7,1,9`）

---

## 版本追溯

| 字段 | 值 |
| --- | --- |
| 所属版本号 | v0.7.1 |
| 关联 ADR 编号 | ADR-149 |
| 提交哈希 | `687d60a` |
| 验证方式 | `tests/event-chain-unified.test.ts`（13 条验收标准 / 18 个用例，全绿）· 全量 `npm test`（单元 4073 通过 0 失败 + 验收 199 通过 0 失败）· `npm run lint` 通过 · `node scripts/adr-trace-check.mjs` 通过 · 架构护栏实测「声明依赖 = 实际依赖 = `src/core/events`」· 并发反向验证（去掉锁后同一用例 24 条掉到 21 条） |

---

## 实施记录（2026-12-01）

**提案已落地，实现如下。**

### 落地的文件

| 文件 | 作用 |
| --- | --- |
| `src/core/events/chain.ts` | 共享上链原语：规范内容、哈希、读链尾、按文件事实发号、加锁追加 |
| `src/core/events/lock.ts` | 单片粒度的单写者锁（`open(..., 'wx')`）+ 陈旧锁自愈 |
| `src/core/events/stream.ts` | `EventStream.append` 改走共享原语；`verifyChain` 断点带时间 |
| `src/hook/pretool.ts` | `appendDecisionEvent` 改走共享原语（200ms 超时、失败告警、不阻断判定） |
| `src/adapters/claude-agent-sdk/index.ts` | 信封构造改走共享原语（字段序与 hash 算法与 core 逐字一致） |
| `src/cli/commands/audit.ts` | `audit verify` 的 `broken` 输出最早断点时间 + 历史遗留标注 |
| `tests/event-chain-unified.test.ts` | 13 条验收标准的回归守卫 |
| `.zelto/design/prj-1793970231984.json` | 声明 `src/hook` → `src/core/events` 窄依赖（决策二） |

### 实现的取舍

- **决策二落成了「一条边」**：`src/hook` 只 import `../core/events/chain.js`
  这**一个**模块（验收标准 11 断言这件事）。`chain.ts` / `lock.ts` 只用 Node 内置，
  不反向依赖 `hook` 或 `adapters`。
- **`runSeq` 改为按文件事实发号**（决策三之二）：读文件里**已用的最大号**再 +1，
  而不是靠内存计数器。内存计数器在进程重启后会撞号（实测 `7,1,9`）。
- **临界区覆盖「读链尾 → 算 hash → 写」整体**（决策三之二）：只锁写入而锁外算 hash，
  两个进程会算出同一个 `prevHash` —— 链照样断。
- **hook 侧拿锁 200ms 超时**（决策三之三）：超时**不阻断判定**，
  但**必须往 stderr 写明**（静默丢事件 = 证据凭空消失 = 违反 C4）。
- **历史 10 片断链不补链**（决策五）：按 ADR-100 §5 改写历史事件文件就是篡改证据。
  改为在 `verifyChain` 与 `audit verify` 里**带断点时间** ——
  人能一眼分辨「这条断链是历史遗留」与「现在还在产生」。

### 验证

- `tests/event-chain-unified.test.ts`：13 条验收标准全绿（18 个用例）
- **并发是真并发**：6 个独立 node 进程各写 4 条，共 24 条 ——
  `runSeq` 互不相同、`prevHash` 严格串联、`verifyChain` 判 `ok`
- **测试有牙齿**（反向验证）：临时把锁去掉后，同一个用例从 24 条**掉到 21 条**
  （3 条被交错写覆盖），且 hook 锁测试同时红 —— 证明它真的在测锁，不是在测运气
- 全量 `npm test`：单元 4073 通过 / 0 失败；验收 199 通过 / 0 失败
- `npm run lint` 通过；`node scripts/adr-trace-check.mjs` 通过
- 架构护栏：`src/hook` 的**声明依赖 = 实际依赖 = `src/core/events`**
