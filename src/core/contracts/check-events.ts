// 契约检查的破坏性结论 → 事件流（AC2：破坏性变更产生明确事件）
//
// 为什么补这一份：`contract.evolution_checked` 记的是「检查跑过了」（CLI 直接
// append），回答不了「这次检查里有没有破坏」。破坏是**事实**，事实要单独留痕 ——
// 审计翻事件流时，「有破坏」与「跑过」一眼分得清，不必去 re-parse 检查结果。
//
// 判定口径与 `evolution.ts` 一致（纯判定、不触网、不调模型，C3）：
// `changes` 里存在 `breaking === true` 才写；没有破坏就不写「有破坏」的事件。
//
// 为什么住在 core/contracts：事件是追溯的证据载体（C4），发射点属于核心；
// CLI（`zelto contract check`）的接线在写集外，这里先给出可复用的发射原语。

import type { EventStream } from '../events/stream.js';
import type { SchemaChange } from './evolution.js';

/**
 * 把一次契约检查的破坏性结论追加进事件流。
 *
 * 载荷带变更清单（`changes`）—— 事后审计能直接看到「哪里坏了、坏在哪个方向」，
 * 而不只是「有 N 处破坏」。
 *
 * @param events   事件流（core/events，C1 文件态）
 * @param opts.changes 该次检查的全部变化（含非破坏的，靠 `breaking` 区分）
 * @param opts.baselineUpdatedAt 本次检查对照的基线确认时间（可空）
 */
export async function appendContractBreakingEvent(
  events: EventStream,
  opts: { changes: SchemaChange[]; baselineUpdatedAt: string | null },
): Promise<void> {
  const breaking = opts.changes.filter((c) => c.breaking);
  if (breaking.length === 0) return;

  await events.append('contracts', 'contract.breaking', 'zelto', {
    count: breaking.length,
    baselineUpdatedAt: opts.baselineUpdatedAt,
    changes: opts.changes,
  });
}
