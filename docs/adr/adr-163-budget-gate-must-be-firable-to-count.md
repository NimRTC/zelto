# ADR-163：预算闸门要**造得出**才算有 —— 「有闸门」与「闸门能开火」是一回事

**状态**：**已实施**（2026-12-08）
**日期**：2026-12-08
**决策人**：人（2026-12-08 拍板：三条缺陷全修，两份 ADR 分开实施）
**相关**：ZD-068（「预算**本该**是闸门，实际是事后统计」）、ZD-007（运行中预算拦截的由来）、
ADR-142（usage-limit 停机分类）、ADR-149（统一事件追加）、
`src/core/budget/runtime-guard.ts`（三态判定）、
`src/core/budget/gate-availability.ts`（ZD-068 的诊断）、
`src/cli/commands/run-support.ts`（闸门构造与诊断接线）、
`src/cli/commands/core-slice.ts`（单片前台/后台）、`src/cli/commands/parallel-executor.ts`（并行）、
`src/core/events/chain.ts`（`budget.spent` 事件的唯一来源）、
C1（状态只在文件里）、C2（core/ 零第三方依赖）、C3（判定确定性）、C4（append-only 事件流）

---

## 1. 摘要

ZD-068 已经落地了两条修法（起跑前诊断闸门可用性、定价表支持带斜杠的模型名）。
它的「剩余问题」写的是：

> 闸门开火后的行为还没实测……真开火这条路在 NimRTC 侧尚未跑过一轮。

**这句话把病灶说轻了。** 实测（2026-12-08）发现：**「超限 → 叫停 agent」的动作确实是通的**
（`adapter.stop()` → SIGTERM / abort → 进程真死 → `run.aborted` + `stall.classified` 留痕 → 退 `frozen` → 不进门禁），
但这条路上有**三个真缺陷**：

1. 🔴 **空闸门静默通过** —— 闸门造得出来 ≠ 闸门能开火。而 ZD-068 的告警条件恰恰是
   「闸门**造不出来**」时才触发。于是「造得出来但永远判不出超支」的闸门
   **既不告警、也不开火** —— 这是 ZD-068 原始病灶的**换皮复发**，且比原版更隐蔽。
2. 🔴 **叫停的那一轮花费不落账** —— 被拦下后直接返回，绕过了 `settleRunCost` →
   不写 `budget.spent` → 账本上这轮**记为 0**。
3. 🟠 **重试轮次守卫静默失效** —— 守卫在重试循环**外**构造，闭包捕获旧 `sessionId`；
   重试换新会话 → 读不到用量 → 不判定超支。**重试正是超支最常见的场景**。

本 ADR 修这三条。**不改事件类型枚举、不改 schema、不改 core/ 的依赖方向。**

---

## 2. 病灶

### 2.1 缺陷一：空闸门静默通过

两处判定用的是**两套判据**：

**造闸门**（`src/cli/commands/run-support.ts:988`）

```ts
if (!Number.isFinite(opts.limitUsd)) return null;
if (typeof opts.adapter.getLiveUsage !== 'function') return null;
// ← 只查这两条。不查 pricing，不查 streamJson。
const guard = new RuntimeBudgetGuard(opts.limitUsd, () => { … });
return guard.enabled ? guard : null;
```

**诊断**（`src/core/budget/gate-availability.ts:84`）查**四条**：
`limitUsd` 有限 → `canReportUsage` → `hasPricing` → `streamJson`。

**调用点**（`src/cli/commands/core-slice.ts:2567`）

```ts
if (budgetLimitUsd !== null && !budgetGuard) {
  //  ↑ 告警只在「闸门造不出来」时触发
```

把两条并起来看：

| 配置 | 闸门 | 告警 | 实际表现 |
|---|---|---|---|
| shell + `streamJson: true` + **缺 pricing** | **非 null**（方法存在） | **不告警** | 每次 `check()` 都得 `unknown` → **永不开火** |
| shell + `streamJson: false` + 有 pricing | 非 null | 不告警 | 同上 —— `getLiveUsage` 第一行就 `return null` |
| 适配器没有 `getLiveUsage` | null | 告警 ✓ | 对 |

**这就是「有闸门」与「闸门能开火」被混为一谈。**
而 `RuntimeBudgetGuard` 的三态设计（`ok` / `exceeded` / `unknown`）是**对的** ——
`unknown` 的语义是「测不到，不判定超支」，正是为了不把「测不到」当成「没花钱」。
问题在于：**一个永远只返回 `unknown` 的闸门，在报告里长得像一个正常的闸门。**

实测（NimRTC Track R，三轮连撞）的超支倍数每次都不一样
（2.5 倍 $15.34 / 5 倍 $30.61 / 2 倍 $12.32）—— 因为闸门**从来没开过火**。
而 ZD-068 的修法 A 加的那句告警，在这些配置下**一次都不会响**。

### 2.2 缺陷二：叫停的那一轮花费不落账

两条收尾路径：

**正常跑完**（`src/cli/commands/run-finish.ts:401`）

```ts
const cost = await settleRunCost(sliceId, adapter, sessionId);
// → recordAdapterUsage → 写 budget.spent 事件 → 账本认账
```

**被预算闸门叫停**（`src/cli/commands/core-slice.ts:2809`）

```ts
if (budgetExceededThisRun) {
  console.error('   状态: → frozen（stall: budget_exhausted）');
  console.error(`   继续: 调高 budgetLimitUsd 后 zelto resume ${id} → zelto run ${id}`);
  return 1;   // ← 直接返回，settleRunCost 根本没被调用
}
```

`run.aborted` 事件里虽然写了 `spentUsd`，但那是**当次轮询的快照**，
不是 `budget.spent` 事件。而 `BudgetCollector.getSpent()`（`src/core/budget/collector.ts:105`）
**只读 `budget.spent` 事件**：

```ts
if (evt.type === 'budget.spent') { … }
```

**后果**：闸门叫停的那一轮花在账本上**记为 0**。
「累计花费」永远偏低 —— 人永远看不到「闸门实际拦下多少钱」，
而那正是判断「这个上限设得合不合理」的唯一依据。

这不是「未验证」，是**确定的漏记**。

### 2.3 缺陷三：重试轮次守卫静默失效

```ts
// core-slice.ts:2549 —— 构造在重试循环【外】
const budgetGuard = budgetLimitUsd !== null
  ? createRuntimeBudgetGuard({ adapter, sessionId, limitUsd: budgetLimitUsd })
  : null;
```

`createRuntimeBudgetGuard` 的闭包捕获 `opts.sessionId`（`run-support.ts:992`）。
而重试时 `sessionId` 会被换掉（`core-slice.ts:2745` 附近的
`resumeForRetry` / `adapter.start()`）。

换会话后 → 新会话没有 token 累积 → `getLiveUsage(newSessionId)` 返回 null →
`unknown` → **不判定超支**。

**重试正是超支最典型的场景**：第一轮烧到接近上限，判定没超（或测不到），
重试再烧一轮 —— 而重试轮次**根本没有闸门**。

---

## 3. 决策

| # | 决策 | 依据 |
|---|---|---|
| 1 | **造闸门与诊断闸门用同一个判据** | 「有闸门」与「闸门能开火」必须是**同一件事**。两套判据 = 两套真相 = 漂移的根源（ZD-068 整族缺陷都是这个形状） |
| 2 | 闸门**造得出来但开不了火** → 视同「造不出来」，走同一条告警 | 一个永远返回 `unknown` 的闸门**没有闸门的作用**。报告里说「有闸门」是骗人 |
| 3 | 告警**不再依赖** `!budgetGuard` 这个条件，而是直接问诊断结果 | 判据从「闸门对象是不是 null」换成「闸门能不能开火」—— 前者是**代理指标**，后者是**事实** |
| 4 | 被闸门叫停时**也要记账**（写 `budget.spent`） | 账本必须认账。漏记让「累计花费」永远偏低，而闸门拦下的金额恰恰是最该被看见的数字 |
| 5 | 记账的金额用**闸门判定时读到的 `spentUsd`**（而不是叫停后再去 `getUsage`） | 叫停之后 agent 已经死了，`getUsage` 未必还能拿到最终用量；而且**闸门当时知道的数字**才是「为什么被拦」的那个数字 |
| 6 | 重试时**重建守卫**，并绑定新 `sessionId` | 守卫是**会话级**的，不是**轮次级**的。跨会话复用守卫 = 拿旧会话的尺子量新会话 |
| 7 | 守卫的 sessionId 改成**每次读用量时现取**，而不是闭包捕获 | 闭包捕获是「造闸门那一刻的会话」—— 换会话就失效。改成「读的时候问当前是谁」，从根上不漂移 |
| 8 | **不改事件类型枚举、不改 schema** | `budget.spent` 与 `run.aborted` 都是既有事件类型；`payload` 是自由对象。不动契约面 → 不需要改 `contracts/schemas/`、不改 `core/events/stream.ts` 的 `EVENT_TYPES`、不改 `core/audit/trail.ts` 的摘要 |
| 9 | 告警**覆盖三条路径**：单片前台、单片后台监督、并行 | ZD-068 的修法 A 只做在前台 —— 而**并行恰恰是烧钱最快的场景** |
| 10 | 定价表某档漏写 `inputPer1k` → **不静默按 0 算** | 折算出 0 = 按免费算 = 闸门**延后开火**。静默失效方向一律往「更保守」走 |

---

## 4. 实施

### 4.1 判据合一：闸门构造也走诊断

`src/cli/commands/run-support.ts`：

- `createRuntimeBudgetGuard` 增加 `hasPricing` / `streamJson` 两个入参，
  **并以诊断结果为准**：诊断说 `not_measurable` → 返回 null。
- 新增 `createRuntimeBudgetGuardWithDiagnosis`：返回
  `{ guard: RuntimeBudgetGuard | null; availability: BudgetGateAvailability }`
  —— 让调用方**一次**拿到「能不能开火」与「为什么」，
  不用先造闸门再单独诊断（那样又会漂移）。
- `readLiveUsage` 回调改成**每次现取 sessionId**（决策 7）：

```ts
// 之前：闭包捕获造闸门那一刻的 sessionId
const usage = opts.adapter.getLiveUsage?.(opts.sessionId);

// 之后：读的时候问「当前是谁」
const usage = opts.adapter.getLiveUsage?.(opts.currentSessionId());
```

### 4.2 告警覆盖三条路径

- `src/cli/commands/core-slice.ts`：单片前台（`:2567`）与后台监督（`:3252`）
- `src/cli/commands/parallel-executor.ts`：并行（`:818`）

三处都改成同一个形状：**先诊断，按诊断结果告警**，
而不是「闸门为 null 才告警」。

### 4.3 叫停时记账

`src/cli/commands/core-slice.ts`：被闸门叫停的分支里，
在返回前补一次记账（写 `budget.spent`），金额用闸门判定时读到的 `spentUsd`。

同时把 `spentUsd` / `limitUsd` 一并写进 `run.aborted`（已有字段，不改契约）。

### 4.4 重试时重建守卫

`src/cli/commands/core-slice.ts`：守卫从「循环外构造」改成
「每轮 attempt 开始时构造，绑定当前 sessionId」。

配合决策 7（sessionId 现取），即使某处忘了重建也不会静默失效。

### 4.5 定价表漏写单价不静默按 0

`src/core/config/loader.ts`：某档缺 `inputPer1k` / `outputPer1k` 时
**不填 0**，而是留 `undefined` 并让该档「不可用」。

`src/cli/commands/shared.ts` 的 `resolvePricePerKToken`：
命中一个**字段不全**的档时返回 null（测不到 → 不判定超支），
而不是按 0 折算。

**方向说明**：按 0 折算会让闸门**延后开火**（更危险）；
返回 null 是「测不到」（保守 —— 不判定超支，但起跑前会告警）。
两者都「不拦」，但后者**会说话**。

---

## 5. 影响

### 5.1 不变量

- **C2**：`core/budget/` 只用 Node 内置；`core/` 不 import `adapters/`。
- **C3**：判定纯计算，不调模型、不触网。`git`/适配器调用都在 `cli/` 层。
- **C1**：状态只在文件里 —— `budget.spent` 事件落在既有事件流。
- **C4**：事件只追加 —— 复用既有 `budget.spent` / `run.aborted`。

### 5.2 契约

**不改**：`contracts/schemas/event-envelope.json` 的事件类型枚举、
`src/core/events/stream.ts` 的 `EVENT_TYPES`、`core/audit/trail.ts` 的摘要。

**改**：`run.aborted` 与 `budget.spent` 的 `payload` 里多带几个字段 ——
`payload` 是自由对象，**不改 schema**。

### 5.3 行为变化（人可能察觉到的）

| 场景 | 之前 | 之后 |
|---|---|---|
| shell + 有 pricing + **无** streamJson | 不告警，闸门空转 | **告警**（`stream_json_disabled`） |
| shell + 有 streamJson + **缺** pricing | 不告警，闸门空转 | **告警**（`missing_pricing`） |
| 定价档漏写单价 | 按 0 折算，延后开火 | 该档不可用 → 告警 |
| 闸门叫停 | 账本记 0 | 账本**认账** |
| 重试轮次 | 无闸门 | **有闸门** |
| 并行 / 后台监督 | 不告警 | **告警** |

---

## 6. 验证

### 6.1 守门测试

`tests/zd068-budget-gate-availability.test.ts`（既有 19 例）+ 新增
`tests/adr-163-budget-gate-firable.test.ts`（**18 例**）：

- **判据合一**：诊断说 `not_measurable` → 闸门必须造不出来（反向：诊断说可用 → 必须造得出来）。
- **空闸门不再静默**：shell + streamJson + 缺 pricing → 必须告警
  （这是缺陷一的回归护栏 —— 既有测试**零覆盖**）。
- **叫停记账**：被闸门叫停后必须写 `budget.spent`，金额 = 闸门判定时读到的 `spentUsd`。
- **重试守卫有效**：换 sessionId 后守卫仍绑新会话。
- **定价档漏写单价**：不按 0 折算。
- **三条路径都告警**：前台 / 后台 / 并行。
- **三条路径都记账**：前台 / 后台 / 并行都调 `recordBudgetGateSpend`，
  且记账**紧跟**在各自的 `run.aborted` 之前（顺序反了的话，
  事件流里会先看到「被叫停」后看到「钱记上了」，
  审计读到中断点就断了，后面的记录像是没发生）。

**实施时踩到的坑（值得记）**：接线护栏要读**源码**，
而源码路径在两种布局下层级不同 ——
源码直跑（`tsx tests/x.ts`）时仓库根是 `tests/` 的上一级，
编译后跑（`dist-test/tests/x.js`）时是 `dist-test/` 的上一级。
原先按 `import.meta.url` 拼路径 → 在**编译后**布局下读不到源码，
测试**以 ENOENT 失败**（不是断言失败）—— 反而把「路径没适配」这件事
**暴露**了出来，而不是静默跳过。修法：从 cwd 往上找**认 `package.json`** 的目录。
两种布局都对。

### 6.2 实测

- `npm test`：单元 **4529/4529**、验收 **199/199**（退出码 0）
- `npm run lint`：**812** 文件 0 错
- `npm run check:encoding`：**1085** 文件 0 污染
- `node scripts/adr-trace-check.mjs`：通过

---

## 版本追溯

| 字段 | 值 |
|---|---|
| 所属版本号 | v0.7.1 |
| 关联 ADR 编号 | ADR-163 |
| 提交哈希 | `3ac8702` |
| 验证方式 | 本次实测：单元 **4529/4529**、验收 **199/199**、lint **812** 文件 0 错、编码 **1085** 文件 0 污染、adr-trace 通过、登记表校验通过 |

---

## 7. 剩余问题

- **软阈值**（接近上限提前告警）仍未实现 —— 需要「接近」的判据与文案，
  且它与「硬闸门」的处置不同（告警 vs 叫停）。
- **`getLiveUsage` 与 `getUsage` 的金额可能不一致**（流式估算 vs 最终精确）——
  闸门可能在最后一刻才跨线。这是**估算精度**问题，不是判据问题；
  要根治需要适配器上报**累计**用量而不是估算值。
- **并行路径的告警时机**在批次开始时（一次性），不是每片开始时 ——
  批次里每片的实际配置可能不同。
