# ADR-149：事件写入的单一真源（hook 与 adapter 都必须上链）

**状态**：提案（待人拍板）· 2026-12-01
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

### 决策二：上链原语必须能被 hook 与 adapter 复用，且不破坏它们的可独立编译

`src/hook/` 是**可独立编译的判定进程**（`src/hook/index.ts` 自称
"standalone policy decision process"），不 import `core/`（C2 依赖方向单向向下）。
`src/adapters/` 依赖 `src/core/ports` / `src/core/events` / `src/hook`（设计图声明）。

**因此上链原语不能放在 `core/events/` 里然后让 hook 去 import** ——
那会让 `hook → core` 出现反向依赖，破坏 C2 的分层。

**决策**：把「上链 + 发号」抽成一份**零依赖的纯逻辑 + 极薄的文件 IO 适配**，
放在 `src/core/events/` 里作为**可被三方共享的最小单元**，并给 `src/hook/` 一条
**显式许可的窄依赖**（只针对这一个模块），在设计图与架构护栏里显式声明。

> **备选与否决理由**：
> - ❌ hook 走 IPC/子进程调 `core` 的 append —— 每次判定多一次进程启动，
>   hook 在 agent 的关键路径上，延迟敏感；而且判定失败时子进程挂了会牵连判定。
> - ❌ 把上链逻辑复制进 `hook/` —— 那就有两份实现，迟早漂移
>   （这正是 ADR-100 §3「规范内容固定字段序」要防的事：两份实现算不出同一个 hash）。
> - ✅ **共享一份实现**，靠架构护栏保证「三方都走这一条」。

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
**决策**：本 ADR **不**引入文件锁（那需要另起 ADR 讨论并发写事件流），
但**必须**做到「**单个进程内的发号永远正确**」——
这覆盖了 `restoreSeq` 未等待这个**实测可复现**的撞号路径。
并发撞号降级为**已知残余风险**，写进本文档。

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
| `src/core/events/stream.ts` | 抽出共享的上链原语；`append()` 改为**同步读文件**再发号 |
| `src/core/events/chain.ts`（**新增**） | 零依赖的共享原语：读链尾 → 算 hash → 构造信封 → 追加 |
| `src/hook/pretool.ts` | `appendDecisionEvent` 改走共享原语 |
| `src/adapters/claude-agent-sdk/index.ts` | 信封构造改走共享原语（或明确标注「不上链、不落盘」） |
| `src/core/events/stream.ts` | `verifyChain` 的 `failures` 增加断点时间 |
| `src/cli/commands/audit.ts` | `broken` 输出显示最早断点时间 + 「历史遗留」标注 |
| 设计图（`.zelto/design/`） | 显式声明 `src/hook → src/core/events` 这条**窄依赖** |
| `tests/event-chain-unified.test.ts`（**新增**） | 三条写入路径都上链、`runSeq` 不撞号 |

**不涉及**：哈希算法、字段序（ADR-100 §3 固定不变）、`verifyChain` 的判定规则、
保护域、policy。

## 对不变量的影响

- **C1**（状态只在文件里）：**不变** —— 事件仍只落在 `events.jsonl`。
- **C2**（依赖单向向下）：**触碰** —— `hook → core/events` 是新增边。
  必须**显式声明并在设计图里标注**，且**只限这一个模块**。
  这是本 ADR 需要人拍板的主要点。
- **C3**（判定确定性）：**不变** —— 上链是纯计算 + 文件读写，不调模型、不触网。
- **C4**（每个动作写 append-only 事件）：**加强** —— 事件**可被验证**了。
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
5. **`audit verify` 的 `broken` 输出带最早断点时间** ——
   验证方式：单测造一条断链，断言 CLI 输出里有断点时间。
6. **历史断链不被改写** ——
   验证方式：单测跑完修复流程后，断言老事件文件的字节内容不变。
7. **既有测试全绿、`npm test` 全绿、`npm run lint` 通过。**
8. **不越界** —— 改动只在写集内。

## 一个必须记住的边界

**「上链」不等于「事件没被篡改」。**

哈希链证明的是「**这一串事件在写下的那一刻是自洽的**」。
它不能证明「写它的人当时判断正确」，也不能证明「没漏写事件」。

审计时读 `slice.retrospected`（ADR-148）那类事件时，
链完整**只**说明「这条记录确实是那时写下的」，
**不**说明「当时做的事是对的」——
追认本身仍只是「产物在落点上」的存在性判据。

## 待人拍板

1. **`hook → core/events` 这条窄依赖许不允许？** ——
   许：需要改设计图 + 架构护栏显式声明 `src/hook` 的依赖。
   不许：那就只能走 IPC 或复制实现（两个备选都有上面列的代价）。
2. **并发写事件流的撞号，本片是否一并处理？** ——
   倾向**不**（需要文件锁，另起 ADR），但要在本文档里把残余风险写死。
3. **`claude-agent-sdk` 的内存事件要不要落盘？** ——
   现状是只在内存里（`sessionEvents`），没进 `events.jsonl`。
   本 ADR 可以**只**统一它的信封构造（让它带上正确的 `runSeq`），
   也可以顺手让它落盘（那是**新增行为**，属于功能扩张，不该混在本片里）。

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
| 提交哈希 | 待回填 |
| 验证方式 | 待回填 |
