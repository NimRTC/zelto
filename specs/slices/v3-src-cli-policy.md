# Slice: v3-src-cli-policy

## 目的
统一准入（评审路径）与执行（命令路径）的写集冲突判定口径：冲突判定只由 `src/core/sched/conflict-mode.ts` 的纯函数给出，两条路径直接共享同一导出；冲突拆分/分批决策只由阶段规划（`src/core/sched/batch.ts` 的 `planExecutionPhases`）拥有，命令层只调用不实现；阶段降级（并行→串行）与判据模式降级都写入事件流留痕（`kind: conflict-degradation`），使评审结论与真实执行结论可对账。依据 ADR-174 §2.5 已定项收口。

## 范围
要改的（这些是 agent 会去改的文件）：
- `src/core/sched/conflict-mode.ts` —— 单一判定真源；新增降级载荷构造纯函数。
- `src/core/sched/batch.ts` —— `PhaseDowngrade` 携带判据模式、阻塞路径与原因；拆分逻辑不变。
- `src/core/sched/engine.ts` —— 准入降级留痕补齐（`sched.blocked` 也带判据字段）。
- `src/core/sched/merge-plan.ts` —— 经 `resolveConflictJudgeMode` 取模式（已接线，保持）。
- `src/cli/commands/execution-plan.ts` —— 构建计划时为每次阶段降级写降级事件。
- `src/cli/commands/parallel-executor.ts` —— 直接用 `conflict-mode` 判定分组冲突并呈现阻塞路径，不再整批 abort。
- `docs/adr/adr-174-parallel-and-long-run-throughput.md` —— 记录三项决策的落地。
- `tests/acceptance/v3-src-cli-policy/acceptance.test.cjs` —— 本片验收测试。

只读参考（不得修改，agent 只许读）：
- 只读 `src/core/sched/` 写集外文件、`src/core/events/` —— 参照既有事件类型与发射约定；新留痕复用既有事件类型，不新增类型。

## 需求
无（关联需求条目为空；规格以人已批准设计事实与 ADR-174 §2.5 决策为直接依据）。

## 验收标准
1. 单一纯判定：`gradeWriteSetsConflict`/`blocksParallel` 为确定性纯函数（同输入恒同输出）；`execution-plan.ts` 与 `parallel-executor.ts` 都直接 import `conflict-mode` 的导出；验证方式：真实 import 调用三类 fixture（无冲突/契约层冲突/路径级冲突）重复断言恒等，并静态断言两文件 import 来源。
2. 阶段规划拥有冲突拆分：冲突片被拆到不同阶段、与没冲突片同阶段的事实只来自 `planExecutionPhases` 产出（`phases`+`downgrades`）；验证方式：构造三片 fixture（两片契约文件冲突、一片无冲突），断言冲突两片分属不同阶段、无冲突片与先行片同阶段、`downgrades` 记录与拆分一一对应；静态断言两个 CLI 文件不含贪心分批实现（分组着色代码）。
3. 两条路径判定一致：对同一写集对，`blocksParallel` 结论与 `planExecutionPhases` 是否把两片拆开逐项一致（`path-level` 与 `contract-layer` 两模式各一组）；验证方式：共享 fixture 两两断言。
4. 降级必留痕：`buildExecutionPlan` 产出降级时，每条降级都写入事件流一条 `kind: conflict-degradation` 事件，含 `sliceId`、`conflictsWith`、`fromMode: parallel`、`toMode: serial`、`judgeMode`、`degraded`、`reason`；模式降级（git < 2.38 → `path-level`）时 `degraded: true` 且 `reason` 说明降级原因；验证方式：纯函数 `conflictDegradationPayloads` 输出逐项断言 + 临时 `EventStream` 写入回读断言 + 源码接线静态断言。
5. ADR-174 记录三项决策：阶段规划拥有冲突拆分、两条路径共享同一纯判定、降级在事件中留痕；验证方式：文件存在且含三项明确陈述。
6. 无冲突不回归：无冲突 fixture 的阶段划分与改动前一致（全部同阶段、`downgrades` 为空、判定结论不变）；验证方式：断言同组 fixture 的 `phases` 与 `downgrades`。

## 风险
- 新增事件类型需改契约真源（不在写集）→ 本片复用既有事件类型加 `kind` 载荷，避免契约漂移。
- `buildExecutionPlan` 新增事件写入改变其副作用面 → 只在确有降级时写；无降级零写入。
- 执行器改用直接判定后与 `Scheduler.checkConflicts` 口径漂移 → 两者都只调用 `conflict-mode` 同一函数，由验收 3 守住。

## 目录分级（默认授权，ADR-171）

| 目录 | 默认 |
|---|---|
| `interop/**`、`tests/**`、`examples/**`、`tools/**`、`docs/**` | 可写（driver/夹具层） |
| `src/modules/<本片模块>**` | 可写（只限本片所属模块） |
| `src/engine/**` 及其他产品模块 | 只读 |
| `policy/**`、`.zelto/**`、`.github/workflows/**` | 硬保护域（不可授权，C5） |

## 夹具依赖清单
- 夹具：无外部夹具；冲突 fixture 由验收测试自身构造。

## 起跑前预检
- 命令：`npm run build`（退出码 0 = 通过）
