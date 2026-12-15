# ADR-174：并行与长流程的吞吐与韧性收口

**状态**：**部分落地（Accepted-in-part）**（2026-12-14 更新）
- §2.1（门禁②流水线化）：**已落地**（`gate-pipeline-parallel` 切片，`parallel-executor.ts` 的 `createFinishPipelines`；拉闸判定在门禁之前）
- §3.3（重试路径丢 `projectRoot`）：**已落地**
- §3.4（批次级预算上限 + 起跑前预检）：**已落地**（`adr-174-batch-budget` 切片：`batch.budget` 配置 + 起跑前预检，见 §7）
- §2.2、§2.3、§2.4–§2.7、§3.1、§3.2、§3.5：**提案，未实现**
- §3.6–§3.8（计划期信号）：**部分落地**（`adr-174-plan-signals` 切片：合并序预演 +
  跨版本警告呈现 + 接口摘要提取；`buildAffinityContext` 接线与 `plan confirm` 页呈现
  为文档接线点，见 §7）
- §2.3 的 `maxConcurrency`：**代码中零实现**（只在 `specs/slices/gate-pipeline-parallel.md` 的风险段被引用）；本 ADR 不声称它已存在。

**日期**：2026-12-12（初稿）/ 2026-12-14（状态对齐）
**决策人**：项目负责人（待定）
**相关**：
ADR-019（分阶段执行）、ADR-020（拉闸）、ADR-024（亲和调度）、
ADR-047（agent 失败要退状态）、ADR-052（重试预算）、ADR-055（超时续跑）、
ADR-056（版本级分支）、ADR-097（门禁按写集收窄）、ADR-107（共享文档写集）、
ADR-133（ACP 执行器）、ADR-157（合并期预演 + 准入收窄）、
ADR-160（越界判据问归属）、ADR-161（会话文件跟项目根）、
ADR-163（预算闸门要造得出才算有）、ADR-164（收尾看门狗）
**约束自查**：C1（状态只在文件里）、C2（`core/` 只依赖 Node 内置）、
C3（判定确定性）、C4（append-only 事件）、C7（LLM 只产草稿）、
C9（写集预约运行时强制）

---

## 1. 背景

并行度的**判定算法**已经成熟：依赖分层、写集冲突降级、契约层收窄、
git 版本不满足时 fail closed 降级，各有 ADR 与测试守着。
199 处约束、几十份 ADR 之后，剩下的瓶颈不在「怎么判」，而在**编排时序**：

- 一个批次的墙钟时间 = 准备（串行）+ agent（并行）+ **门禁（串行）**；
- 批次只能前台跑，终端一关就没了；
- 批次中断之后没有「从哪继续」的记录；
- 几处判据在不同路径上口径不一致（一条路径降级、另一条 abort）。

本文把这些问题收成一组**可独立实施的条目**，每条给出病灶、决定、理由与
不变量自查。所有条目都**不改变**任何一条不变量，也不碰 AGENTS.md 的负向清单。

---

## 2. 并行处理

### 2.1 门禁②流水线化（阶段完成后立即验）

**病灶**：`executeSlicesParallel` 的 Phase 6 是逐片 `for` 循环，
每片 `await autoGateAfterRun(st.id)`（`src/cli/commands/parallel-executor.ts`）。
所有 agent 结束后才开始验，N 片的门禁时间**线性相加**。长项目里
门禁常常比 agent 本身还长，批次总时长 = `max(agent) + Σ(gate)`。

**决定**：门禁不再集中在一个循环里，而是挂在每片自己的 promise 上
（agent 一结束就开始验），或阶段内并发跑门禁并受 §2.3 的并发上限约束。

**理由**：
- 每片在自己的 worktree 里跑门禁，互不干扰（worktree 隔离本来就是这个保证）；
- 门禁的输入是 agent 留下的现场，agent 一结束现场就定稿了，没必要等别人；
- 与拉闸/预算的交互不变：被拉闸或被预算拦下的片本来就不进门禁。

**后果**：阶段墙钟从 `max(a) + Σ(g)` 降到约 `max(a + g)`。
需要确认门禁内部的构建锁（`scripts/build-lock.mjs`）在并发下仍是
「排队但可见」而不是「卡住」—— ZD-041/042 修过这一点，本文只是新增并发来源。

> **实现状态（2026-12-14）**：**已落地**。收尾流水线在 `parallel-executor.ts`
> 的 `createFinishPipelines` 里（每片一个 promise、同片只跑一次、门禁前查拉闸），
> 行为测试见 `tests/adr-174-parallel-finish.test.ts`。门禁耗时按并发口径
> 记进事件（`via: auto-gate:parallel|serial`），复盘据此分组取样
> （否则 `gate-slow` 的 p90 基线不可比）。

### 2.2 准备阶段并行化

**病灶**：Phase 2 的 `startRun → constraints bundle → ensureWorktree →
installRuntimeGuard → run.started` 是逐片串行循环，N 片准备时间线性叠加。

**决定**：把**无状态依赖**的部分并发化（`ensureWorktree`、bundle 读写、
`run.started` 事件组装），**有状态迁移**的部分（`startRun`）保持串行。

**理由**：worktree 创建是 I/O 与 git 子进程，是准备阶段的大头；
`startRun` 是一次状态迁移，并发做同一件事只会增加竞态面。

**后果**：准备时间显著缩短；中止时的整批回退（D-64 的
`revertStartedRound`）必须仍然覆盖所有已 `startRun` 的片，语义不变。

### 2.3 批次并发上限

**病灶**：Phase 3 一次性拉起所有 agent（`Promise.allSettled`），
没有任何信号量或上限。几十片时是几十个构建同时跑、几十份上下文同时烧 token。

**决定**：引入 `maxConcurrency`（配置项，默认不限，与现状一致），
批次内按上限放行；排队中的片排在最前，状态显示为「排队」。

> **实现状态（2026-12-14）**：**未实现**。代码里没有任何信号量或上限，
> 本 ADR 只是决定「要引入」，不是「已经引入」。

**理由**：
- 预算闸门是「花超了才拦」，并发上限是「一开始就别花那么多」；
- 机器资源（CPU、磁盘、内存）在 N 片构建时是真实瓶颈；
- 与拉闸的交互：排队中的片属于「还没开始的新工作」，
  过期的拉闸请求不拦它（ZD-023 口径），新鲜的拉闸请求拦它。

**后果**：默认行为不变（不限），需要的人配上限。

### 2.4 阶段失败只跳过受影响的下游

**病灶**：`executeSlicesByPhase` 里某阶段 `!result.ok` 时，
`skipped.push(...phases.slice(p + 1).flat())` 把**后面所有阶段**都跳过，
即使它们与失败片没有任何依赖关系。

**决定**：按依赖图算出失败片的**下游闭包**，只跳过闭包内的片；
独立分支继续跑。闭包的算法是纯图运算（C3）。

**理由**：「依赖没满足就跑下去多半也是错的」针对的是**有依赖**的片；
一个无关分支被拖下水，是「整批 abort」的另一种形态（ADR-019 已经反对过）。

**后果**：需要把「阶段失败」与「阶段跳过」分开呈现给人；
最终 `ok` 结论仍然反映有失败。

### 2.5 准入冲突口径与阶段降级统一（行为修正）

**病灶**：`execution-plan.ts` 已经按阶段把冲突片降级为串行，
但 `executeSlicesParallel` 里的 `scheduler.checkConflicts(...)` 一旦有冲突
就整批 `return { aborted: true }`。同一批切片，两条路径给出两种结论。

**决定**：准入层的整批 abort 改为与阶段规划同一口径 ——
要么由阶段规划负责拆开（推荐，执行器不再二次 abort），
要么执行器也按同样规则降级并留痕。**二选一需人拍板**（见 §6）。

**理由**：这是 ADR-107 §2 点名的形态「同一 codebase 里正确想法与错误行为并存」；
两处判据必然漂移，而漂移的后果是「计划里说能跑，执行时却 abort」。

**后果**：需要更新依赖「冲突即 abort」的既有测试与文档。

### 2.6 亲和只在与冲突相关时串行

**病灶**：`splitPhaseByAffinity` 让同亲和组的片在阶段内切成串行轮次，
即使写集完全不冲突。亲和是**只读建议**（ADR-024），却单独成了并行度上限。

**决定**：同组串行**只保留在写集重叠（或软重叠）的成员之间**；
写集不相交的同组片仍然并行。或在配置里提供开关，默认保留现行为。

**理由**：亲和的目的是给后跑者提供前序上下文，不是限制吞吐；
把「建议」变成「硬限制」是 ADR-157 §1.2 抱怨过的同一种并行度塌缩。

**后果**：组内前序上下文（`affinityPrevious`）在并行时仍可只读提供，
只是不再保证「前序片已经跑完」。

### 2.7 轮询开销合并

**病灶**：每片一个 1s 等待轮询（`waitForExitOrHalt`）、一个 2s 渲染定时器、
一个进展探针。几十片时是几百个定时器。

**决定**：合并成单个定时器驱动所有片（或改用事件驱动），探针按需轮询。

**理由**：纯粹的开销优化，不改语义；在大批次下才明显。
优先级最低，可与 §2.1 一起做。

---

## 3. 长流程

### 3.1 并行批次的 `--detach` 与监督进程

**病灶**：单片 `run` 有独立监督进程（`supervisor.ts`：心跳、重接管、
收尾看门狗、日志落盘），**并行批次只能前台跑**，终端一关整批就没了。

**决定**：为批次提供一个批次级监督进程（或复用现有框架的批次模式），
负责：保持批次存活、写心跳、崩溃后可重接管、收尾时释放所有预约。

**理由**：并行批次是**长了才最值钱**的工作，而它恰恰是现在最容易被终端
关掉丢掉的那个。单片已经有完整方案，批次是同一问题的放大版。

**后果**：需要一份批次级任务文件（C1），并定义「接管」的判据
（参照单片：进程表探活 + agent 会话反查，不靠计时器猜）。

### 3.2 批次可断点续跑

**病灶**：事件流里有 `coord.phase_ready` / `coord.phase_complete`，
但没有一份「批次运行记录」告诉 `resume` 从哪继续；重启后只能靠人读事件流。

**决定**：批次开始时写一份批次记录（`C1` 文件：批次 id、阶段计划、
每片状态），续跑时读它决定：已完成的阶段/片跳过，未完成的重跑。

**理由**：与单片 `resume` 同一形态；记录是**文件状态**，不是内存状态。
续跑不是「自动」的，仍然由人显式触发（同 ADR-018 的纪律）。

**后果**：需要定义「完成」的判据（门禁通过？已签字？）。
建议按阶段完成记录，重跑未完成阶段。

### 3.3 重试路径丢 `projectRoot`（缺陷修正）

**病灶**：`createExecutorAdapter` 有 5 个参数，最后一次是 `projectRoot`；
首轮创建时传了，**重试路径重建 adapter 时没传**
（`src/cli/commands/parallel-executor.ts` 的重试分支）。ADR-161 的结论是
「会话文件跟着项目根走，不跟着 cwd 走」；重试时 `projectRoot` 缺省成 cwd，
而 cwd 是 worktree → **会话文件落到 worktree 里**，`zelto status` /
看门狗在项目根下找不到它。

**决定**：重试路径重建 adapter 时传入同一个 `projectRoot`。
这条是**缺陷修正**，不是优化。

**理由**：ADR-161 已经把这个坑填过一次，这里是一条漏掉的路径；
「每条路径都接上了」不等于「每条路径都接全了」（D-56/D-66 的教训）。

**后果**：补一条回归测试：重试后的会话文件必须在项目根下。

### 3.4 预算与配额的事前能力

**病灶**：预算只在 1s 轮询里事后判定，依赖 pricing / stream-json；
配额耗尽只能在失败后从输出识别（ADR-142）。

**决定**（分批）：
1. **批次级预算上限**（各片之和），与现有的片级上限并存；
2. **起跑前预检**：能读到的配额/余额不足时提前告知，但不阻断
   （读不到 ≠ 判为 0，同 ADR-163 的「测不到就不判定」）；
3. 配额不可测量时**显式告警**一次，而不是静默照跑。

**理由**：并行是烧钱最快的场景（ADR-163 已经写过这一点），
事前一句话比事后一条 `stall.classified` 便宜得多。

**后果**：需要人决定批次级上限的配置键名与默认值（见 §6）。

### 3.5 长项目的线性成本

**病灶**：事件流无归档、hook 预检无缓存（ZD-080）、worktree 依赖共享策略未决。

**决定**：按 `docs/zelto-下一步优化方向.md` 的第 4、9 项执行：
hook 增量缓存（本地轻量、CI 全量）、事件归档（旧事件迁到归档文件，
查询仍跨文件）。worktree 依赖共享策略需要人先拍板（§6）。

**理由**：这两条是确定性的纯优化，不碰判定；
依赖共享是「软链 / junction / 每次重装」的取舍，影响跨平台一致性与门禁可靠性，
不能由实现者默认选。

### 3.6 合并顺序按实测冲突优化

**病灶**：ADR-157 已把真冲突判定移到合并期，但合并顺序仍只按依赖拓扑。

**决定**：在 `zelto merge` 的计划阶段，用 `merge-tree --write-tree`
两两预演，排出冲突最少的合并序；预演结果进 `merge.planned` 事件。

**理由**：预演是**只读**的，不合并任何东西；
「合并预演 → 人确认 → 批量执行显式 `zelto merge`」不违反「自动合并」禁区，
因为最后一步仍然是人发起的显式合并。

**后果**：需要 `--plan` 预览输出里加一列「预估冲突」。

### 3.7 跨版本冲突反馈进排期

**病灶**：`core/sched/cross-version.ts` 能检出两个版本碰同一批文件，
但结论只打印，不进任何计划。

**决定**：跨版本冲突作为**警告**进入版本计划确认页与 `version start`
的计划输出（不阻断，与 D5-B 一致）；`--strict` 时阻断。

**理由**：「并行跑得顺利、合主干才炸」应该提前暴露在计划阶段。

**后果**：只改呈现，不改准入。

### 3.8 前序片的对外接口摘要进亲和上下文

**病灶**：`buildAffinityContext` 只给前序片的冻结规格、写集、已合入 commit，
不给 diff 或对外接口摘要。并行 agent 最容易出的岔子是「各自造词 / 接口漂移」。

**决定**：给一份**只读**的「前序片导出符号/接口摘要」（从规格与已合入 diff
确定性提取；提取不了就明说「无摘要」，不猜）。

**理由**：仍是 C7 的建议性上下文，不参与判定；
比多跑一轮门禁便宜，且直接针对并行开发最典型的失败。

**后果**：摘要的提取必须是确定性的（C3），不能调模型。

---

## 4. 不变量自查

| 不变量 | 本文怎么做 |
|---|---|
| C1 | 批次记录、排队状态、监督进程状态全部落在文件里，不引入内存状态或常驻进程（批次监督进程是一次性的，随批次结束而退出） |
| C2 | 所有判定（下游闭包、预演排序、摘要提取）在 `core/` 内，只用 Node 内置与 git 子进程 |
| C3 | 没有一条改动把模型调用或网络引入 `core/policy/`、`core/gate/`、`core/sched/` |
| C4 | 新增的每个动作（排队、跳过、续跑、预演、跨版本告警）都写事件 |
| C7 | 接口摘要与亲和上下文仍是只读建议，不参与准入与门禁判定 |
| C9 | 写集预约与 PreToolUse 钩子一条不动；并发上限与准备并行化不改变「每片只能写自己的写集」 |

**不动的东西**：冲突判定收窄 + 合并期实测 + git 版本降级 fail closed、
阶段内写集降级、拉闸安全点、空转超时与 `markProgress`、监督进程的心跳/收尾看门狗、
D-64 整批回退、预算闸门与拉闸分开记。

---

## 5. 落地顺序（建议）

1. **缺陷先修**：§3.3（重试丢 `projectRoot`）、§2.5（口径统一）。
2. **收益最直接**：§2.1（门禁流水线化）。
3. **长批次的稳定性**：§3.1（批次 detach）+ §3.2（断点续跑）。
4. **其余按需**：§2.2、§2.3、§2.4、§2.6、§2.7、§3.4–§3.8、
   §3.5 的事件归档与 hook 缓存。

---

## 6. 待人决策（不自作主张）

1. **§2.5 的口径**：由阶段规划负责拆开（执行器不再 abort），
   还是执行器也降级留痕？两条都对，但改的测试面不同。
2. **§2.3 并发上限的默认值**：默认不限（与现状一致）还是默认 `N`？
   默认值会改变所有人的行为。
   *已定（2026-12-14）*：默认**不限**（与现状一致）。需要的人配
   `maxConcurrency: N`。默认值改变所有人的行为，所以不给默认上限。
3. **§3.1 批次监督的形态**：复用现有 `supervisor.ts` 框架的批次模式，
   还是新建一个批次入口？
   *已定（2026-12-14）*：新建批次入口（`batch-supervisor.ts` + `batch-supervisor-entry.ts`），
   复用 `supervisor.ts` 的日志/探活工具（`makeLogger`、`readLogTail`），
   但批次有自己的记录格式与续跑语义，不塞进单片监督进程的分支里。
4. **§3.2 「完成」的判据**：门禁通过、已签字、还是已合入阶段分支？
   三者对续跑的语义不同。
   *已定（2026-12-14）*：以**门禁②通过（`completed`）** 为不重跑的判据。
   已签字与已合入是之后的人工步骤，续跑不替人做；其余状态
   （`failed`/`stalled`/`asked`/`halted`）都重跑，`running` 视为中断也重跑
   （重跑前仍走写集预约，C9 不变）。
5. **§3.4 批次级预算键名与默认值**，以及与片级上限的叠加方式。
   *已定（2026-12-14，切片 `adr-174-batch-budget`）*：键名 `batch.budget`，
   默认（未配置）= 各片上限之和（沿用片级口径，语义不变）；`0` = 不限（与片级同义）。
   叠加方式：与片级 `budgetLimitUsd` 并存，两者都配时批次花不过更严的那个 ——
   片级闸门各自拦到片级上限，批次预检按批次上限告知、只告知不阻断。
6. **§3.5 worktree 依赖共享**：软链 / junction / 每次重装
   （并行自治计划 §6 第 4 问，至今未决）。
   *已定（2026-12-14，切片 `adr-174-long-project-cost` 拍板）*：
   Windows junction 优先（指向主仓 `node_modules`，方向正确、可删）；
   junction 失败（权限 / 跨卷）退回原有重装路径并说明原因；
   共享失败不阻断切片运行。
7. **§2.6 亲和串行的收窄**：默认收窄，还是提供开关保持现行为？
   *已定（2026-12-14）*：**默认收窄**（同组只对写集重叠的成员串行），
   配置 `affinityStrictSerial: true` 退回「整组串行」。默认收窄是为了让
   ADR-157 §1.2 抱怨过的并行度塌缩不再由亲和单独造成；想回到旧行为的人
   有一个显式开关，而不是反过来。

---

## 7. 落地记录

### 2026-12-14 · §3.3 重试路径丢 `projectRoot`

已修：重试重建 adapter 时传同一 `projectRoot`，并加回归测试。

### 2026-12-14 · §2.1 门禁②流水线化

已实现：阶段完成即验，不再等整轮跑完统一验。

### 2026-12-14 · §3.1 批次 `--detach` 与监督进程 + §3.2 断点续跑

- **批次记录（C1）**：`.zelto/batches/<batchId>.json`，由 `batch-record.ts` 读写；
  更新走 `patchBatchRecord`（读-改-写补丁式），避免并发写者互相覆盖（D-50/D-53）。
  记录含批次 id、事件键、来源、阶段计划及各阶段/各片状态、监督进程 pid、
  日志路径、起止时间。
- **监督进程**：`batch-supervisor.ts` 负责派生子进程（入口
  `batch-supervisor-entry.ts`），日志落 `.zelto/supervisor/<batchId>.log`；
  沿用 ADR-125：独立进程、1.2s 启动探活（`isProcessAlive`）、unref 心跳、
  收尾后宽限期内强制退出。已完成的批次不再重复执行。
- **detach 触发**：`zelto run --parallel` 在交互终端里默认 detach
  （`--foreground` 保持前台，`--json`/`--dry-run` 不 detach）；
  `zelto version start` 同样支持 `--detach`。驾驶舱不在 detach 下启动。
- **续跑**：`zelto resume --batch <batchId>` 读记录，只重跑未到终态的片，
  跳过剩余未完成阶段的已通过片；恢复前写 `batch.resumed` 事件（C4）。
  续跑由人显式触发（ADR-018 纪律），不自动。
- **查看**：`zelto batches`（列出）/ `zelto batches <id>`（详情）。
- **判据**（对应 §6 第 4 问已定项）：`completed` 不重跑；
  `failed`/`stalled`/`asked`/`halted`/`running` 重跑，重跑照常走写集预约。
- **测试**：`tests/adr-174-batch-record.test.ts`（14 例：记录落盘、补丁隔离、
  确定性批次 id、可续跑判定、待续跑片集合、摘要、监督参数解析）；
  快测 2688 例、验收 295 例全绿。
- **事件与文档对账**：新增 `batch.resumed`，事件类型 78 → 79；
  命令目录新增 `batches`，70 → 71；README 与五份文档计数同步更新。

### 2026-12-14 · §2.2–§2.7 阶段编排吞吐（切片 adr-174-phase-throughput）

一个批次串行执行准备、全开 agent、集中跑门禁、失败整批 skip、冲突整批 abort、
亲和硬串行、几十个定时器 —— 这些吞吐瓶颈一次收口。判定本身（依赖分层、
写集冲突、拉闸、预算闸门）一律不动。

- **§2.2 准备阶段并行化**：`startRun`（状态迁移 frozen → running）保持逐片串行；
  它之后的准备（约束包构建/写盘、`ensureWorktree`、装运行时守卫、
  `run.started` 事件）互不依赖，只读写各自切片自己的文件，改为
  `Promise.allSettled` 并发执行。并发准备里任何一片失败，中止路径的
  `revertStartedRound(startedThisRound, reason)` 仍覆盖**全部**已 `startRun` 的片
  （D-64 语义不变），已装好的守卫一并释放。
- **§2.3 并发上限**：新增 `core/parallel/semaphore.ts`（进程内计数信号量，
  C1 例外：批次运行期的调度瞬时状态，不落盘）。配置键 `maxConcurrency: N`
  由 `core/parallel/config.ts` 从 `.zelto/config.yaml` 读取（行前缀解析，
  不扩展 ZeltoConfig 类型），默认**不限**（对应 §6 第 2 问已定项）。
  排队中的片状态为 `queued`、渲染显示「排队」；许可只罩「agent 在跑」的时间段，
  agent 退出即释放。排队中的片**不响应过期拉闸、响应新鲜拉闸**
  （`isBlockingNewWork`，ZD-023 口径）。
- **§2.4 阶段失败只跳下游闭包**：新增 `core/parallel/downstream.ts`
  `downstreamClosure(deps, failedIds)` —— 纯图运算（反向邻接 BFS，C3）。
  `executeSlicesByPhase` 增加可选 `deps`；传了 → 阶段失败只跳过失败片的下游闭包，
  无关分支继续跑；没传 → 回退旧行为（阶段失败即整批停）。失败与跳过分开
  呈现（`result.skipped`），最终 `ok` 仍为 false。
- **§2.5 准入冲突不再整批 abort**：`executeSlicesParallel` 的
  `scheduler.checkConflicts` 冲突只 `console.warn`（提示「已由执行计划降级」），
  不再 `return { aborted: true }`。冲突片的拆分以 `execution-plan` 的阶段降级
  为唯一口径。
- **§2.6 亲和收窄**：`splitPhaseByAffinity` 增加可选 `{ writesBySlice, strictSerial, judgeMode }`。
  缺省（`narrowing`）= 同组只对写集**重叠/软重叠**的成员分轮串行，写集不相交的
  组内成员仍并行；普通代码路径重叠（ADR-157 的 `deferred`）与阶段规划同一判据
  放行，合并期 `merge-tree` 实测兜底。没传写集数据 → 保守整组串行（fail closed）。
  配置 `affinityStrictSerial: true` 退回「整组串行」（对应 §6 第 7 问已定项）。
  组内前序上下文（`affinityPrevious`）在并行时仍以只读建议方式提供（C7）。
- **§2.7 轮询合并**：新增 `core/parallel/poll-hub.ts` `PollHub` —— 单一
  `setInterval` tick 驱动所有订阅者（等待轮询 / 进展探针 / 预算闸门 / 拉闸判定 /
  渲染），第一个订阅者出现自动启动、最后一个退订自动停止、`unref()` 不阻塞进程。
  每片的 `waitForExitOrHalt` 等待轮询与渲染定时器都挂到同一个枢纽；渲染按 2s
  节流。行为语义不变（拉闸、空转超时判据不动）。
- **测试**：`tests/adr-174-phase.test.ts`（26 例：下游闭包、信号量、轮询枢纽、
  亲和收窄、阶段配置解析、接线源码断言）。既有 47 例相关回归（halt-wait /
  d66 源码断言 / affinity-groups / ZD-007）保持全绿。

### 2026-12-14 · §3.4 批次级预算上限 + 起跑前预检（切片 adr-174-batch-budget）

批次这一档的预算上限与起跑前配额预检。判定链路（聚合与判定是纯计算，C3）：
配置读取在 `core/config`，上限聚合在 `core/budget`，预检判定在 `core/parallel`，
接线在 `cli/`。

- **配置**：`batch: { budget: N }` —— 批次上限就是 N 美元，与片级 `budgetLimitUsd`
  **并存**（互不覆盖）。没配 → 批次上限 = 各片上限之和（默认沿用片级口径，语义不变）；
  `0` = 不限（`Infinity`，与片级同义）。负数 / 解析不出数 → 当作没配。
- **上限聚合**：`core/budget/batch-cap.ts` `resolveBatchCap({ configured, sliceLimits })` ——
  纯函数（C3）。配置优先；未配置 = 各片上限之和。与片级 `budgetLimitUsd` 并存，
  两者都配时批次花不过更严的那个（片级闸门各自拦到片级上限，批次预检按批次上限告知）。
- **读上限**：`run-support.ts` `readBatchBudgetLimit(ids)` —— 复用 `BudgetCollector.getLimit`
  的片级口径与 `loadConfig`。返回 `null` = 读不到上限 → **不判定**（不得当作 0 或当作无限）。
- **起跑前预检**（`parallel-executor.ts`，agents 拉起之前）：
  1. 读批次上限；读不到 / 不限 → 跳过判定；
  2. 配额测不测得到用与片级同一套 `diagnoseRuntimeBudgetGate`（pricing / stream-json /
     适配器 live usage）；
  3. 测不到 → `markBatchUnmeasurableWarned()` 进程内布尔锁**告警一次**，说清
     「测不到 ≠ 判为 0」，不静默照跑；
  4. 测得到 → `BudgetCollector.getSpentDetail` 读各片已用 →
     `aggregateBatchSpend` 聚合 → `evaluateBatchPreflight` 判「余额不足」
     （已用 `unmeasured` / `unavailable` 不参与超限判定）→ 打印告知
     （含上限、已用、原因），**只告知、不阻断**（退出码不受影响）。
- **测试**：`tests/adr-174-budget.test.ts`（配置解析、上限聚合、已用聚合、
  预检判定、一次性告警锁、消息渲染、`readBatchBudgetLimit`、接线源码断言）。
  无新事件类型（预检只告知，不写事件）。

### 2026-12-14 · §3.6–§3.8 计划期信号（切片 adr-174-plan-signals）

计划期的三路「把风险提前暴露」信号，全部只读、不改准入：
预演排序（纯计算在 `core/sched`，git 接线在 `cli`）、
跨版本冲突呈现（core 可复用层）、接口摘要提取（core 纯函数，接线点留给 engine.ts）。

- **§3.6 合并序预演**：`core/sched/merge-plan.ts` 提供纯函数
  `rehearsalPairsFor`（选对：全量两两；对总数超过 16 对上限退回相邻对并注明
  「部分预演」）、`sumRehearsalConflicts`（只累计**可判定**的对 —— 判不了的不计，
  不是 0）、`optimizeMergeOrder`（按冲突数升序**稳定**重排同阶段切片，阶段划分不动）、
  `buildRehearsalSummary` / `formatRehearsalPreview`（预览的「预估冲突」段，
  全部判不了时不输出，不把判不了当 0）。`cli/commands/merge.ts` 在**预览路径**
  （`merge plan` / `--dry-run`）且 ≥2 片时用 `git merge-tree --write-tree`
  （`mergeTreePreview`）两两实测冲突文件数，重排结果写回阶段，并把 `rehearsal`
  载荷写进 `merge.planned` 事件 —— **不新增事件类型**，只加载荷字段
  （event-contract-parity 不变）。默认计划路径不跑预演（O(n²) 风险控制）；
  预演发生在 `commitPendingWorktrees` 之前，只读不碰 git 状态。
  `MergeResult`（merge-output.ts，本切片写集外）用类型扩展接上 `rehearsal` 预览载荷。
- **§3.7 跨版本冲突进计划输出**：`core/sched/cross-version.ts` 新增可复用呈现
  `formatCrossVersionWarningLines`（error 级「高风险重叠」块 + 非 error「较低风险」块 +
  启发式声明），与 `version-runtime.ts` 既有 `formatCrossVersionConflicts` 同一口径；
  `printExecutionPlan` 增可选参数 `crossVersionConflicts`，非空时在计划后追加警告块。
  只改呈现、不改准入（D5-B）；`--strict` 阻断由既有调用方负责。
  `plan confirm` 确认页的接线点不在本切片写集内，落地记录于文档。
- **§3.8 前序片对外接口摘要**：`core/sched/affinity-context.ts` 提供确定性提取
  `extractInterfaceSummary` / `interfaceSummaryBlock` —— 从冻结规格的接口小节
  （`接口` / `Interfaces` / `API` 标题；子标题如 `### CLI` 不退出小节）与已合入 diff
  的新增 `export` 行提取，稳定去重、限量截断；两边都没有 → 明说「无摘要」，不猜。
  摘要仍只读建议（C7）。`buildAffinityContext` 的接线点在 engine.ts（本切片写集外），
  本切片交付函数 + 测试 + 文档接线点。
- **测试**：`tests/adr-174-plan-signals.test.ts`（33 例：预演对选择、冲突聚合、
  稳定重排、预览渲染、真实 git merge-tree 预演、跨版本呈现、执行计划打印接警告、
  接口摘要提取、源接线断言）。既有相关回归保持全绿。

### 2026-12-14 · §3.5 长项目的线性成本（切片 adr-174-long-project-cost）

三件事收口「长项目成本线性」：hook 预检增量缓存、事件归档、worktree 依赖共享。
前两件在本片落地并测试；第三件的实现另开切片
`adr-174-worktree-dep-junction`（写集含 `src/core/worktree/**`）。

- **hook 增量缓存**（`src/hook/cache.ts` + `src/hook/pretool.ts`）：
  本地轻量、CI 全量（检测到 CI 环境变量即不读缓存）。键 = 策略哈希 +
  anchor + 规范化路径 + 操作 —— 策略或 `policy/lock.json` 的 anchor 一变，
  键就变，旧缓存自然失效（验收标准 1）。只缓存 `evaluateRules` 的**纯函数结果**
  （C3），**不**缓存 `judgeWriteTargets` 的整体结论 —— 整体判定还依赖写集预约、
  切片 id、符号链接解析等**不在键里**的输入，缓存它等于用旧上下文判新请求。
  缓存文件损坏 / 写失败一律 miss 退回重算，命中与否结论必然一致。
  状态只在 `.zelto/cache/hook/`（C1），无常驻进程。
- **事件归档**（`src/core/archive/split.ts` + `src/core/events/stream.ts`）：
  活动文件超过阈值（默认 512 KiB，构造可配）时，把「除链尾之外的所有旧行」
  搬进 `.zelto/events/<slice>/archive/events.jsonl`（append-only，不重排不改写，C4）。
  切分是纯函数 `planArchiveSplit`（C3），在事件锁内执行；顺序是
  「先追加归档段、再收尾活动文件」—— 崩溃最坏结果是事件重复
  （`verifyChain` 可检出），绝不是删除。`read` / `loadChain` / `verifyChain`
  跨「归档 + 活动」拼接，哈希链不变；`appendChainedEvent` 只读活动文件的
  链尾算 prevHash / runSeq，所以归档必须留一条链尾。
- **worktree 依赖共享**（junction）：决策已定（见 §6 第 6 项）——junction 优先、
  失败退回重装、共享失败不阻断切片运行。实现落在
  `src/core/worktree/dependencies.ts` 的 `prepareVersionDependencies`，
  由切片 `adr-174-worktree-dep-junction` 落地（本片写集不含该目录）。
- **测试**：`tests/adr-174-cost.test.ts`（32 例：CI 检测、缓存键与命中、
  anchor 读入、缓存一致性、归档切分纯函数、端到端归档、跨文件读链、接线源码断言）。

### 2026-12-14 · §3.5 worktree 依赖 junction 共享（切片 adr-174-worktree-dep-junction）

已落地：`src/core/worktree/dependencies.ts` 的 `prepareVersionDependencies`。

- **共享优先**：`planVersionDependencies` 判出 `link`（锁文件一致）时，
  Windows 上优先用 `fs.symlinkSync(source, dest, 'junction')` 把版本工作目录
  的 `node_modules` 指向主仓那一份（`shareVersionNodeModules`）。方向
  worktree → 主仓；junction 是目录重解析点，`rmSync` 可普通删除，且只删
  连接本身、不碰主仓依赖（Windows 实测）。纯文件操作（C1），判定可确定（C3）。
- **失败退回**：junction 创建失败（权限不足 / 跨卷）、主仓没有 `node_modules`、
  非 Windows —— 都不尝试 junction，直接走原「独立安装」路径，并把原因
  （说事实，不猜）经 `error` 字段带回调用方，由 `version start` 的输出展示。
  退回路径仍能完成依赖准备，共享失败不阻断切片运行。
- **只读判断**：只有 `link` 策略（锁文件一致 → 依赖只读、无需新装）才建
  junction；`install` 策略（锁文件不一致 → 版本要独立装依赖）不进共享路径，
  在版本工作目录里独立安装，不会写进主仓。
- **测试**：`tests/adr-174-dep-junction.test.ts`（10 例：非 Windows 不尝试、
  主仓缺 `node_modules` 不尝试、junction 方向与可删性、已有 `node_modules`
  不动、创建失败原因带回、`prepareVersionDependencies` 的 dryRun / 共享成功 /
  退回不抛 / install 策略不建 junction）。真实安装仍属验收测试领域，单元层
  只测判定与文件操作。

### 2026-12-14 · 合入主干（切片 A–E 收口）

五个切片（A 阶段吞吐、B 批次预算、C 计划期信号、D 长项目成本、E 依赖 junction）
均已合入 `main`。合并时与同期合入的 `v3-hook-cache` 在 `src/hook/pretool.ts` 冲突：
保留 v3 的多目标预检路径（`precheckTargets`），本 ADR 的「CI 全量」改为
经 `useCache: cache !== undefined` 接线（CI 下不建缓存对象 → 不读缓存），
两边的缓存都不改变判定结果。合并后 `tests/adr-174-cost.test.ts` 的一条源码断言
同步改为检查该接线点。合入后快测 4872 例通过；`dev-worktree verify` 在隔离环境
对 `98215e6` 验证通过（构建 + 快测）。

### 2026-12-15 · §2.5 冲突判定单一真源与降级留痕（切片 v3-src-cli-policy）

§2.5 定项收口，三项决策：

1. **阶段规划拥有冲突拆分**：冲突拆分/降级决策只由阶段规划
   `src/core/sched/batch.ts` 的 `planExecutionPhases` 产出（`phases` + `downgrades`）；
   命令层（`execution-plan.ts`、`parallel-executor.ts`）只调用不另写分批逻辑，
   执行器不再二次整批 abort。
2. **两条路径共享同一纯判定**：准入（评审路径）与执行（命令路径）直接共享
   `src/core/sched/conflict-mode.ts` 的纯判定导出
   （`gradeWriteSetsConflict` / `blocksParallel` / `resolveConflictJudgeMode`）；
   `PhaseDowngrade` 携带 `judgeMode`、`blockingPaths` 与 `reason`。
3. **降级在事件中留痕**：每次阶段降级经 `conflictDegradationPayloads`
   构造 `kind: conflict-degradation` 载荷写入事件流（复用既有事件类型
   `coord.phase_ready`，不新增类型）；准入 `sched.blocked` 同步补齐判据字段
   （`judgeMode`、`degraded`、`blockingPaths`）。模式降级（git < 2.38 →
   `path-level`）时 `degraded: true` 且 `reason` 说明原因。无降级零写入。
