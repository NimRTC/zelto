# Slice: adr-174-batch-budget

## 目的

按 ADR-174 §3.4 补上预算与配额的**事前能力**：批次级预算上限、
起跑前配额预检（只告知不阻断）、配额不可测量时显式告警一次。
并行是烧钱最快的场景，事后一条 `stall.classified` 远不如事前一句话。

## 范围

- `src/core/config/loader.ts`（`batch.budget` 配置键的解析与类型）
- `src/core/budget/`（批次级上限聚合、可测量性诊断的复用）
- `src/core/parallel/`（批次预算聚合的纯函数）
- `src/cli/commands/parallel-executor.ts`（批次起跑前预检与告警接线）
- `src/cli/commands/run-support.ts`（读上限/诊断的复用点）
- `tests/adr-174-budget.test.ts`
- `docs/adr/adr-174-parallel-and-long-run-throughput.md`（落地记录）

## 验收标准

1. 配置 `batch: { budget: N }` 时，批次级上限为 N 美元，与片级 `budgetLimitUsd` 并存；
   未配置时批次上限 = 各片上限之和的语义不变（默认沿用片级口径）。
   `0` = 不限，与片级同义。
2. 起跑前预检：能读到的配额/余额不足时，**提前打印告知**（含上限、已用、原因），
   但**不阻断**起跑（退出码不受影响）。
3. 配额不可测量（无 pricing / 无 stream-json / 适配器无 live usage）时，
   显式告警**一次**，说清「测不到 ≠ 判为 0」，而不是静默照跑。
4. 读不到上限 → 不判定（返回 null），不得当作 0 或当作无限。
5. `zelto check` 通过；快测全绿（除 main 上既有的环境性失败）。

## 设计

- 批次上限只是把片级上限换成「批次这一档」，聚合与判定都是纯计算（C3），
  放 `core/`；配置读取在 `core/config`；接线在 `cli/`。
- 预检只读不写判定状态：告知走 stdout，一次性告警走一次布尔锁（进程内）。
- 不引入新事件类型的话，告警不写事件；若需要留痕，必须同步更新事件计数与文档。

## 风险

- 预检读配额依赖外部来源，读不到时必须保持「不判定」，不能因读不到而阻断。
- 批次上限与片级上限叠加方式要写清：两者都配时取更严的。
