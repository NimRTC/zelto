# ADR-164：收尾**过程中**挂住要能被看见 —— 监督进程自己带收尾看门狗

**状态**：**已实施**（2026-12-08）
**日期**：2026-12-08
**决策人**：人（2026-12-08 拍板：第 0 层 + 第 1 层；阈值按阶段分；不新增进程）
**相关**：ZD-058（「监督进程收尾完成后永远不退出 —— 进程表里挂着 11 个线程的「僵尸主管」」）、
ADR-125（「正常返回必须自己退，挂住要有 watchdog」—— **本 ADR 实施它的第二节**）、
ADR-123（看门狗放弃 ≠ 在跑 —— **与本 ADR 不是同一件事**）、
ADR-129（运行身份与收尾顺序）、ADR-142（usage-limit 停机分类）、
`src/cli/commands/run-finish.ts`（前台与后台**共用**的收尾流水线）、
`src/cli/commands/supervisor.ts`（监督进程主体）、`src/cli/commands/supervisor-entry.ts`（进程入口与退出契约）、
`src/cli/commands/supervisor-heartbeat.ts`（主管心跳）、
`src/core/lifecycle/finish-watchdog.ts`（本 ADR 新增的纯判据）、
C1（状态只在文件里）、C2（core/ 零第三方依赖）、C3（判定确定性）、C4（append-only 事件流）

---

## 1. 摘要

ZD-058 的「剩余问题」写的是：

> 收尾**过程**挂住（与「收尾之后挂住」不是一回事）仍只有日志可看
> —— ADR-125 第二节的 watchdog 未实现。

**这句话准确，但「未实现」比它听上去更彻底。** 实测（2026-12-08）确认：
**ADR-125 第二节整段是断的 —— 不是「接了一半」，是「一行都没写」**：

| ADR-125 第二节承诺的 | 实测 |
|---|---|
| 收尾流水线「每一步都写一条进度事件」 | ❌ 全程无阶段记录。唯一带阶段语义的事件是 `gate.executed` / `gate.result`，只覆盖门禁那一步 |
| 「最后一条进度事件距今超过 `GATE_TIMEOUT`」 | ❌ 无从取 —— 没有进度事件序列 |
| 超时后「主动退出并写 `run.aborted`」 | ❌ 无此逻辑 |
| `run.aborted` payload 带 `phase` / `lastProgressAt` | ❌ 全仓 `grep lastProgressAt` → **零命中**；`phase` 只有 `supervisor` 一个值，没有「卡在哪一步」的语义 |
| 收尾超时兜底 | ❌ `grep timeout\|Promise.race` 于 `run-finish.ts` → **零命中** |

**后果**：收尾挂住 → 主管进程**还活着**（挂着不动）→ `task-watchdog` 的判据是
「主管 pid 不在」→ **判据不成立** → 什么都不发生。人只能自己翻日志。

**现状不是「修了一半」，是「这条路整段没有」。**

---

## 2. 病灶

### 2.1 为什么「收尾挂住」比「收尾之后挂住」更难发现

ADR-125 第一节（已实施）管的是**收尾完成后**不许挂着：
心跳 `unref` + 3 秒强制退出。

但**收尾过程中**挂住是另一种形态：

```
zelto run --detach
  → 主管起 agent、等 agent  ← 这些都有超时
  → 收尾（finishRun）
      → 记账        ← 写文件
      → 写集审计     ← 调 git（execFileSync，60s 超时）
      → 停机分类     ← 写状态
      → 状态迁移     ← 写文件
      → 花费结算     ← 读适配器用量
      → 门禁②       ← spawn + setTimeout(timeoutSec*1000) + 杀树
      → 签字请求     ← 写事件
```

其中**几个 await 可以无限期挂住**：

| 挂点 | 原因 | 现有超时 |
|---|---|---|
| `store.recordRun` / `store.transit` | 写盘（一般不会挂） | ❌ |
| `enforceWriteSet` → `audit()` | `execFileSync('git', …)` —— **同步阻塞事件循环** | git 侧 60s；**外层 ❌** |
| `progressPayload()` → `collectProgress` | `execFileSync('cmd', ['/c', command])` —— **跑验收，120 秒，同步阻塞** | 120s ✅ |
| `events.append` → `acquireEventLock` | 事件流锁 | 5s ✅（会抛） |
| `autoGateAfterRun` → `GateExecutor.execute` | 跑门禁命令 | 命令级 ✅，**整体无上限**（重试会乘） |
| `guard.release()` | 撤钩子 + 释放预约 + 写事件 | 锁 5s ✅ |

**注意两个同步阻塞点**（`audit.ts` 的 `execFileSync('git')` 与
`progress/collect.ts` 的 `execFileSync('cmd')`）—— 它们会**占住事件循环**，
这直接决定了「看门狗能不能救自己」（见 §3.1）。

### 2.2 自指难题：看门狗是主管自己，还是外部的？

「主管卡在收尾里」与「主管自己就是那个看门狗」存在自指风险：

- **主管内的定时器**（`setInterval` + `unref`）能覆盖 **await 型挂住**
  （IO 等待、事件锁等待、子进程等待）。
- 但**覆盖不了同步阻塞型挂住** —— `execFileSync` 挂死时，
  **主管自己的定时器也不会跑**（事件循环被占住）。

那要不要新起一个外部看门狗进程？**那会撞 C1**（「无驻留 daemon」，
且在负向清单里明确禁止「常驻 daemon」）。所以必须先把边界划清楚。

**好消息**：仓里已经有一个现成的事实能覆盖「主管还活着但不动」——
**主管心跳文件**（`.zelto/supervisor/<taskId>.heartbeat`，30 秒一跳，
含 `at` 字段）。它能回答「主管最后一次露面是什么时候」。
但 `readSupervisorHeartbeat` 的**生产代码零调用**（只有测试用）。

---

## 3. 决策

| # | 决策 | 依据 |
|---|---|---|
| 1 | **第 0 层 + 第 1 层**（不做第 2 层的外部观察者） | 人 2026-12-08 拍板。第 2 层要「主动」就得常驻轮询 → **撞 C1**；做成被动则与现状差别不大，且它发现不了「同步阻塞型挂住」（主管死了才触发） |
| 2 | **不新增进程**、**不改事件类型枚举**、**不改 schema** | C1 / C2 / 契约面最小化。`run.aborted` 是既有事件类型，`payload` 是自由对象 → 加字段不改 schema |
| 3 | 判据放 **core**（`src/core/lifecycle/finish-watchdog.ts`），纯函数 | C3（确定性、零依赖）。CLI 层只做接线 |
| 4 | 阈值**按阶段分** | 门禁命令本来就可能跑满 `gate.timeoutSec`，还会重试 `retry.max` 次 → 照抄 `gate.timeoutSec` 会**误杀正在正常跑门禁的收尾**。误杀比挂住更糟：挂住只是浪费时间，误杀是**把好产物判成失败** |
| 5 | 阶段推进记进**已有的主管心跳文件**（加 `phase` / `phaseSince`） | 不新增状态载体（C1）。心跳 30 秒一跳本来就够用，且它是**覆盖写**，不产生事件流噪音 |
| 6 | 同步阻塞点**逐一确认**：已有的 `execFileSync` 都带 `timeout` 选项（子进程会被杀）→ **不会无限挂住**，但会**占住事件循环**（看门狗定时器在这段时间不跑）。**不在本 ADR 里大改同步函数** | 大改 `auditWorktreeWrites` / `collectProgress` 的同步签名会波及 merge / version-ship 等多条路径，风险远大于收益。改为**如实记录这条边界**（见 §7），并在收尾阶段记录里体现「这一步会占住事件循环」 |
| 7 | 超时后：**先写事件、再释放预约、然后退出**；写不出事件**也要退** | C4（每个动作都留痕）+ 「不许挂在进程表上」（ADR-125 第一节的契约）。**中间那步「释放预约」是实施时才发现的** —— `process.exit` 会**跳过 `finally` 块** → 写集预约不释放、钩子不撤 → **下一片撞写集冲突 → 整个队列卡住**（ADR-129 二的落盘顺序契约）。看门狗的处置因此必须**手动**做一遍释放 |
| 8 | 「卡在哪一步」写进 `run.aborted` 的 payload：`phase`（阶段名）+ `phaseSince` | 兑现 ADR-125「影响」节的承诺。`phase` 字段已有取值 `supervisor` / `foreground` / `watchdog` → **用新字段名** `finishPhase`，不占用 `phase` |

---

## 4. 实施

### 4.1 core：纯判据（新增）

`src/core/lifecycle/finish-watchdog.ts`：

- `FinishPhase` —— 收尾的七个阶段：`record` / `audit` / `settle` / `transit` / `gate` / `sign` / `done`。
- `PHASE_TIMEOUT_MULTIPLIER` —— 各阶段相对 `gate.timeoutSec` 的倍数。
  **门禁阶段额外乘 `(1 + gate.retry.max)`**（决策 4）。
- `decideFinishWatchdog(input)` → `{ action: 'none' }` / `{ action: 'abort', phase, stuckMs }`。
- `advanceFinishPhase(current, next, now)` → 新阶段与进入时刻。
  **同阶段不算推进** —— 否则死循环里的阶段能靠反复写自己骗过看门狗。
- `finishPhaseLabel(phase)` → 人能看的中文阶段名。

纯函数、零依赖、只读入参 → C2 / C3。

### 4.2 cli：阶段记录 + 看门狗

`src/cli/commands/supervisor-heartbeat.ts`：`SupervisorHeartbeat` 加两个可选字段：

```ts
/** 收尾阶段（ADR-164）：收尾中才有 */
finishPhase?: string;
/** 进入当前收尾阶段的时刻（ISO） */
finishPhaseSince?: string;
```

`src/cli/commands/run-finish.ts`：`finishRun` 每进入一个阶段就调一次
`onPhase?.(phase)` 回调（由主管侧接到心跳文件）。

`src/cli/commands/supervisor.ts`：
- 收尾期间起一个 `setInterval` 看门狗（**必须 `unref`**，否则它自己把进程吊住 ——
  正是 ADR-125 第一节修的那个病）；
- 每次 tick 读「当前阶段 + 进入时刻」→ `decideFinishWatchdog` →
  超了就写 `run.aborted`（`reason: 'finish_watchdog_timeout'`，
  payload 带 `finishPhase` / `finishPhaseSince` / `stuckMs`）→ 然后**退出**。

### 4.3 第 0 层：同步阻塞点的边界（**如实记录，不大改**）

收尾里两处同步阻塞点：

| 位置 | 命令 | 自带超时 |
|---|---|---|
| `core/sched/audit.ts` → `git()` | `execFileSync('git', …)` | 60 秒 |
| `core/progress/collect.ts` → `collectProgress` | `execFileSync('cmd', ['/c', command])` | `timeoutSec * 1000`（验收） |

**关键事实**：两处都带 `timeout` 选项 → 子进程**会被杀** → **不会无限期挂住**。
所以它们**不是**「挂住」的原因。

但它们会**占住事件循环**（同步调用期间，定时器不跑）→
看门狗在这段时间**不会触发**。这是真实的边界，如实记录：

- **不会无限挂住**（有 timeout 兜底）
- **但会延迟看门狗的判定**（最多延迟一个 timeout 的时长）
- 审计阶段给了 **2 倍**门槛 —— 就是给这个「事件循环被占住」的窗口留余量

**本 ADR 不大改同步签名**：把 `auditWorktreeWrites` / `collectProgress` 改成异步会波及
`merge-executor.ts` / `version-ship.ts` 等多条路径，风险远大于收益。
真正该做的是**机制**（见 §7 第 1 条），而不是逐个改。

---

## 5. 影响

### 5.1 不变量

- **C1**：不新增常驻进程。看门狗是**已有的监督进程内**的一个 `unref` 定时器 ——
  C1 禁的是「常驻 daemon」（一直待着不干活的进程），
  不是「本来就在跑、顺手带个超时闸门」的进程。仓里已有大量同形态先例
  （`core-slice.ts` 的前台看门狗、`supervisor-heartbeat.ts` 的心跳）。
  阶段状态落在**已有的**心跳文件里。
- **C2**：`core/lifecycle/finish-watchdog.ts` 只用 Node 内置；`core/` 不 import `adapters/`。
- **C3**：判定是纯函数，不调模型、不触网、不读进程表。
- **C4**：超时处置写 `run.aborted`（append-only 事件流）。

### 5.2 契约

**不改**：`contracts/schemas/event-envelope.json` 的事件类型枚举、
`src/core/events/stream.ts` 的 `EVENT_TYPES`、`core/audit/trail.ts` 的摘要。

**改**：`run.aborted` 的 `payload` 多带 `finishPhase` / `finishPhaseSince` / `stuckMs` ——
`payload` 是自由对象，**不改 schema**。

### 5.3 行为变化

| 场景 | 之前 | 之后 |
|---|---|---|
| 收尾卡在某一步 | 主管挂着不动，人只能看日志 | **主管主动退出** + `run.aborted` 写明卡在哪个阶段 |
| 门禁正常跑满 `timeoutSec` | —— | **不误杀**（门禁阶段阈值 = `timeoutSec × 3 × (1 + retry.max)`） |
| 收尾正常完成 | 主管挂着不动 3 秒后强制退 | 一样（3 秒强制退是 ADR-125 第一节的契约，不动） |

---

## 6. 验证

### 6.1 守门测试

`tests/adr-164-finish-watchdog.test.ts`（新增，**24 例**）：

- **core 纯函数**：各阶段阈值、门禁阶段的 `(1 + retry.max)` 倍数、
  超时判定、边界（含等号、时钟回拨）、同阶段不算推进、`advanceFinishPhase` 的时刻更新。
- **误杀侧**：门禁阶段的阈值必须 > 门禁命令自己的超时；
  且必须覆盖 `timeoutSec × (1 + retry.max)` 的最坏耗时。
- **接线侧**：主管真的装了看门狗（源码契约）——
  定时器 `unref`、判定用 core 的纯函数、每个阶段都报进度、
  阶段记进已有的心跳文件、**退出前释放写集预约**。

**实施时踩到的坑**：
1. **`process.exit` 会跳过 `finally`** —— 写集预约不释放 → 下一片撞写集冲突 →
   整个队列卡住（ADR-129 二的落盘顺序契约）。看门狗的处置因此必须**手动**
   `guard.release()` 一次。
2. **接线护栏读源码的路径在两种布局下不同** ——
   源码直跑（`tsx tests/x.ts`）时仓库根是 `tests/` 的上一级，
   编译后跑（`dist-test/tests/x.js`）时是 `dist-test/` 的上一级。
   按 `import.meta.url` 拼路径 → 编译后布局下读不到源码 → ENOENT。
   修法：从 cwd 往上找**认 `package.json`** 的目录。两种布局都对。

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
| 关联 ADR 编号 | ADR-164 |
| 提交哈希 | `3ac8702` |
| 验证方式 | 本次实测：单元 **4529/4529**、验收 **199/199**、lint **812** 文件 0 错、编码 **1085** 文件 0 污染、adr-trace 通过、登记表校验通过 |

---

## 7. 剩余问题

- **同步阻塞会延迟看门狗的判定**（不是「挂住」）：收尾里两处 `execFileSync`
  （`audit.ts` 的 git、`progress/collect.ts` 的验收）都带 `timeout` → **不会无限挂住**，
  但它们占住事件循环 → 定时器在这段时间不跑 → 看门狗最多延迟一个 timeout 才触发。
  审计阶段给了 2 倍门槛就是为这个留余量。
  **根治要靠机制**（lint 规则禁止在 `core/` 新增 `execFileSync`），不是逐个改 ——
  那是工具链约束，要另开一条。
- **「主管还活着但不动」仍是被动发现**：本 ADR 的看门狗在**主管自己**里 ——
  主管真死了，它也发现不了。那是 `task-watchdog`（ADR-129 §3）的职责，
  判据是「主管 pid 不在」。要覆盖「活着但不动」，
  需要用主管心跳的 `at` 做判据（第 2 层）—— 人拍板不做。
- **门禁阶段的阈值仍是估算**：`× 3 × (1 + retry.max)` 是按「一次门禁跑满 `timeoutSec`」
  估的。如果某个项目的门禁命令自己就带长超时（`cmd.timeoutSec` 可单独配），
  这个估算可能不够 —— 实测需要一个真卡住的场景来校准。
- **前台路径不接看门狗**：`finishRun` 的 `onPhase` 回调只有监督进程接。
  前台 `zelto run` 的收尾同样可能挂住 —— 但人**看得见终端**，
  且前台进程死了就是死了（不会有「挂着不动的孤儿主管」那个问题）。
  本 ADR 不覆盖前台。
