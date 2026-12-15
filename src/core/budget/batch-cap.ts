// 批次级预算上限的聚合（ADR-174 §3.4）
//
// 批次上限只是把片级上限从「片」提到「批次这一档」。聚合是**纯计算**（C3）：
// 输入配置里 `batch.budget` 与各片上限，输出批次这一档的有效上限。
//
// 语义（与 `core/budget/collector.ts` 的 `getLimit` 同一口径）：
// - `batch.budget > 0` → 批次上限就是 N 美元；
// - `batch.budget: 0` → 不限（`Infinity`）—— 与片级 `0 = 不限` 同义；
// - 没配 `batch.budget` → 批次上限 = 各片上限之和（默认沿用片级口径，语义不变）。
//
// 与片级 `budgetLimitUsd` **并存**：两者都配时批次花不过更严的那个 ——
// 片级闸门各自拦到片级上限，批次预检按批次上限告知（ADR-174 §3.4 风险条）。
//
// C2：本文件属于 core/，只用 Node 内置。
// C3：确定性 —— 纯计算，不调模型、不触网。

import { UNLIMITED_BUDGET } from './collector.js';

export interface BatchCapOptions {
  /** 配置里的 `batch.budget`；undefined = 未配置（= 用各片上限之和） */
  configured?: number;
  /** 各片上限（USD，Infinity = 不限）—— 未配置 batch.budget 时用它们的和 */
  sliceLimits: number[];
}

export function resolveBatchCap(opts: BatchCapOptions): number {
  if (opts.configured !== undefined) {
    return opts.configured === 0 ? UNLIMITED_BUDGET : opts.configured;
  }
  return opts.sliceLimits.reduce((sum, limit) => sum + limit, 0);
}
