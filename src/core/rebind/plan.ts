// 改绑的校验与「这一轮到底用谁」
//
// 两条判据分开写，因为它们的出错代价不同：
//
//   - `validateRebindRequest` 在人**建**改绑时跑：建错了，下一轮 run 会跑错后端，
//     所以宁可拒绝也不猜（`to` 必须是人给的合法名单里的一个）。
//   - `resolveRunAdapter` 在 run 时跑：它只回答「这一轮用谁」，**不改任何状态**。
//     消费（标记已用）由调用方在真的起了 agent 之后做 —— 起都没起来就记「已消费」，
//     等于把唯一一次的改绑白白烧掉。

import type { RebindRecord } from './types.js';
import { isRebindReason, REBIND_REASONS, SLICE_ID_PATTERN } from './types.js';

export interface RebindRequest {
  sliceId: string;
  to: string;
  reason: string;
  from?: string | null;
  why?: string;
  /** 合法后端名单（由 CLI 从 adapters 侧取，core 不认识 adapters）。 */
  knownAdapters: readonly string[];
  /** 该切片现有的待消费改绑（没有就 null）。 */
  existing: RebindRecord | null;
}

/** 返回全部问题；空数组 = 可以建。 */
export function validateRebindRequest(request: RebindRequest): string[] {
  const problems: string[] = [];
  if (!SLICE_ID_PATTERN.test(request.sliceId)) {
    problems.push(`切片 id 只能包含字母数字与 . _ -：${request.sliceId}`);
  }
  if (!request.knownAdapters.includes(request.to)) {
    problems.push(`未知后端 "${request.to}"，可选：${request.knownAdapters.join(' / ')}`);
  }
  if (request.from && request.from === request.to) {
    problems.push(`改到的正是原来的后端（${request.to}）：那不算换人，请直接 zelto run`);
  }
  if (!isRebindReason(request.reason)) {
    problems.push(`未知原因 "${request.reason}"，可选：${REBIND_REASONS.join(' / ')}`);
  }
  const pending = request.existing;
  if (pending && pending.consumedAt === null && pending.to !== request.to) {
    problems.push(
      `该切片已有一条未消费的改绑（→ ${pending.to}，${pending.createdAt}）。` +
        '要换成别的目标，先 `zelto rebind clear`。',
    );
  }
  return problems;
}

export interface RunAdapterResolution {
  /** 这一轮实际用谁；`undefined` 表示交给调用方的默认值。 */
  adapter: string | undefined;
  source: 'flag' | 'rebind' | 'default';
  /** 用了改绑时要打的提示（把「为什么换」当场说清楚）。 */
  notice: string | null;
}

/**
 * run 时决定用哪个后端。
 *
 * `--adapter` 显式给了就**永远**听它：命令行是这一刻人的意志，
 * 比盘上一条昨天的指令新。只有没给时才看改绑记录。
 */
export function resolveRunAdapter(
  flag: string | undefined,
  pending: RebindRecord | null,
): RunAdapterResolution {
  if (flag) return { adapter: flag, source: 'flag', notice: null };
  if (pending && pending.consumedAt === null) {
    const why = pending.why ? `：${pending.why}` : '';
    return {
      adapter: pending.to,
      source: 'rebind',
      notice:
        `改用 ${pending.to}（ADR-189 改绑 · ${pending.reason}${why}）` +
        `—— 这一轮的写集、基线、验收判据都不变，只是换执行者`,
    };
  }
  return { adapter: undefined, source: 'default', notice: null };
}

/** 一句话描述一条改绑记录（`rebind list` 用）。 */
export function describeRebind(record: RebindRecord): string {
  const state = record.consumedAt
    ? `已消费 ${record.consumedAt}（run ${record.consumedByRun ?? '?'}）`
    : '待消费';
  const from = record.from ?? '(默认)';
  const why = record.why ? ` — ${record.why}` : '';
  return `${record.sliceId}: ${from} → ${record.to}（${record.reason}）${why}  [${state}]`;
}
