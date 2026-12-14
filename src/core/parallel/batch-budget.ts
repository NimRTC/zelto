// 批次预算聚合与起跑前预检（ADR-174 §3.4）
//
// 这里住批次这一档的**纯判定**与**纯渲染**：
//   - 批次已用 = 各片已用的聚合；
//   - 预检 = 「能读到的配额/余额不足时提前告知，但不阻断起跑」；
//   - 配额不可测量时**显式告警一次**，说清「测不到 ≠ 判为 0」。
//
// 聚合与判定都是纯计算（C3，不调模型、不触网）；「一次性告警」走进程内
// 布尔锁（C1 例外：批次运行期的瞬时状态，不落盘 —— 与 core/parallel/
// semaphore.ts 同一条例外）。为什么锁是进程内：批次按阶段拆成多次
// executeSlicesParallel 调用时，同一进程里「测不到」只该说一次。
//
// 与 `core/budget/collector.ts` 的 `getSpentDetail` 同一套三态口径：
//   - `measured`    —— 测到了金额（金额可能就是 0）
//   - `unavailable` —— 核查过但拿不到金额
//   - `unmeasured`  —— 压根没核查
// 「测不到 ≠ 判为 0」：`unmeasured` / `unavailable` 的已用**不参与**超限判定。
//
// C2：本文件属于 core/，只用 Node 内置。

import type { BudgetGateCause } from '../budget/gate-availability.js';
import { isOverBudget } from '../budget/runtime-guard.js';

/** 批次已用的「测没测到」—— 与 `CostMeasurement` 同三态。 */
export type BatchMeasurement = 'unmeasured' | 'unavailable' | 'measured';

export interface BatchSliceSpend {
  spent: number;
  measurement: BatchMeasurement;
}

export interface BatchSpendAggregate {
  spentUsd: number;
  measurement: BatchMeasurement;
}

/**
 * 批次已用 = 各片已用的聚合。
 *
 * 三态优先级与 `BudgetCollector.getSpentDetail` 一致：
 * - 任何一片 `measured` → 聚合为 `measured`（金额 = 测到的那些之和）；
 * - 只有 `unavailable` → 聚合为 `unavailable`；
 * - 全 `unmeasured` → 聚合为 `unmeasured`。
 */
export function aggregateBatchSpend(perSlice: BatchSliceSpend[]): BatchSpendAggregate {
  let total = 0;
  let measured = false;
  let unavailable = false;
  for (const s of perSlice) {
    if (s.measurement === 'unavailable') {
      unavailable = true;
      continue;
    }
    if (s.measurement === 'measured') {
      measured = true;
      total += s.spent;
    }
  }
  return {
    spentUsd: total,
    measurement: measured ? 'measured' : unavailable ? 'unavailable' : 'unmeasured',
  };
}

export interface BatchPreflightVerdict {
  /** 批次上限；null = 读不到上限（不判定，也不当作 0 或无限） */
  capUsd: number | null;
  spentUsd: number;
  measurement: BatchMeasurement;
  insufficient: boolean;
}

/**
 * 起跑前预检的判定（纯函数）。
 *
 * 验收判据逐条落到这里：
 * - 读不到上限（`capUsd === null`）→ **不判定**（不得当作 0 或当作无限）；
 * - 上限「不限」（`Infinity`）→ 没有可比较的上限 → 不判定；
 * - 已用 `unmeasured` / `unavailable` → 测不到 ≠ 判为 0 → 不判「不足」；
 * - 已用 `measured` 且 ≥ 上限 → `insufficient`（只告知，不阻断由接线负责）。
 */
export function evaluateBatchPreflight(opts: {
  capUsd: number | null;
  perSliceSpend: BatchSliceSpend[];
}): BatchPreflightVerdict {
  if (opts.capUsd === null) {
    return { capUsd: null, spentUsd: 0, measurement: 'unmeasured', insufficient: false };
  }
  if (!Number.isFinite(opts.capUsd)) {
    return { capUsd: opts.capUsd, spentUsd: 0, measurement: 'unmeasured', insufficient: false };
  }
  const aggregate = aggregateBatchSpend(opts.perSliceSpend);
  return {
    capUsd: opts.capUsd,
    spentUsd: aggregate.spentUsd,
    measurement: aggregate.measurement,
    insufficient:
      aggregate.measurement === 'measured' && isOverBudget(aggregate.spentUsd, opts.capUsd),
  };
}

/**
 * 「配额测不到」的进程内一次性告警锁。
 *
 * 返回 true = 本次调用**抢到**这次告警（应该打印）；false = 已经告警过。
 */
let batchUnmeasurableWarned = false;

export function markBatchUnmeasurableWarned(): boolean {
  if (batchUnmeasurableWarned) return false;
  batchUnmeasurableWarned = true;
  return true;
}

/** 测试专用：重置一次性告警锁（进程内状态不跨用例共享）。 */
export function resetBatchUnmeasurableWarnedForTests(): void {
  batchUnmeasurableWarned = false;
}

/** 配额不可测量时的告警 —— 说清「测不到 ≠ 判为 0」，而不是静默照跑。 */
export function batchUnmeasurableMessage(opts: {
  capUsd: number;
  cause: BudgetGateCause;
  /** 适配器类型（给人看的，如 `claude-agent`）。 */
  adapterType?: string;
}): string[] {
  const causeLine =
    opts.cause === 'missing_pricing'
      ? '配置里没有 llm.pricing —— 烧掉的 token 折不成金额。'
      : opts.cause === 'stream_json_disabled'
        ? 'agent 用一次性输出（--output-format json），运行中拿不到用量。'
        : `适配器${opts.adapterType ? `（${opts.adapterType}）` : ''}报不出运行中的用量。`;
  return [
    `⚠️ 批次级预算预检：上限 $${opts.capUsd.toFixed(2)}，但**测不到**批次已用 —— 测不到 ≠ 判为 0。`,
    `   原因：${causeLine}`,
    '   本批次照常起跑（预检只告知、不阻断）；但这个上限只是跑完后的复判，不是「花到就停」。',
  ];
}

/** 余额不足的告知 —— 只打印，不阻断起跑（退出码不受影响）。 */
export function batchPreflightInsufficientMessage(opts: {
  capUsd: number;
  spentUsd: number;
  sliceCount: number;
  reason: string;
}): string[] {
  return [
    `⚠️ 批次级预算预检：${opts.sliceCount} 片累计已用 $${opts.spentUsd.toFixed(4)} / 批次上限 $${opts.capUsd.toFixed(4)} —— ${opts.reason}。`,
    '   这只是告知，**不阻断**起跑 —— 各片仍按片级上限受运行中闸门约束（两者都配时取更严的）。',
    '   要收紧先调 batch.budget；已超支的切片重跑前会先被 Phase 1 的 checkBudget 拦下。',
  ];
}
