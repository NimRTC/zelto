// 规格版本化与快照（优化 #8 / ADR-054）
//
// `core/spec-snapshot` 已经能做「捕获 → 对比 → 写 spec.diff 事件」，
// 但此前没有任何真实命令路径调它 —— 能力写着，追溯链上却没有快照。
// 这里把它接到 `zelto run` 的起跑与收尾两端：
//
//   起跑：captureSpecSnapshot 写切片状态 + 独立 md 文件（人能直接打开看
//         「这一轮开始时规格长什么样」）；
//   收尾：applySpecDiff 对比当前规格，差异进 spec.diff 事件，终端提醒复核。
//
// 不变量：
//   - 快照读不到（规格文件不存在）→ 返回 null，不编一个空快照；
//   - 对比失败不影响门禁结论（快照是追溯证据，不是判定输入）；
//   - C1：全部落文件；C3：判定纯读文件；不改 schema。

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { EventStream } from '../../core/events/stream.js';
import { resolveRepoRoot } from '../../core/project/repo-root.js';
import type { SliceStore } from '../../core/slice/store.js';
import { applySpecDiff, captureSpecSnapshot } from '../../core/spec-snapshot/index.js';

/** 快照独立文件的目录（相对 `.zelto`）。 */
export const SPEC_SNAPSHOT_DIR = 'snapshots';

export interface SpecSnapshotRunOptions {
  sliceId: string;
  runId: string | null;
  zeltoDir: string;
  repoRoot?: string;
  store: SliceStore;
  events: EventStream;
  write?: (line: string) => void;
}

/** 快照落点：`.zelto/snapshots/slice-<id>-<run>.md`（无 runId 时用 'norun'）。 */
export function specSnapshotPath(zeltoDir: string, sliceId: string, runId: string | null): string {
  const safeId = sliceId.replace(/[^a-zA-Z0-9._-]/g, '_');
  const safeRun = (runId ?? 'norun').replace(/[^a-zA-Z0-9._-]/g, '_');
  return join(zeltoDir, SPEC_SNAPSHOT_DIR, `slice-${safeId}-${safeRun}.md`);
}

/** 起跑：捕获快照，并在独立 md 文件里留一份可直接阅读的原文。 */
export async function captureRunSpecSnapshot(opts: SpecSnapshotRunOptions): Promise<string | null> {
  try {
    const record = await captureSpecSnapshot(opts.store, opts.sliceId, {
      repoRoot: opts.repoRoot ?? resolveRepoRoot(),
      actor: 'zelto',
    });
    if (!record) return null;
    const path = specSnapshotPath(opts.zeltoDir, opts.sliceId, opts.runId);
    mkdirSync(join(opts.zeltoDir, SPEC_SNAPSHOT_DIR), { recursive: true });
    const header = [
      `<!-- zelto spec snapshot: slice=${opts.sliceId} run=${opts.runId ?? 'unknown'} -->`,
      `<!-- capturedAt: ${record.capturedAt} hash: ${record.hash} -->`,
      '',
    ].join('\n');
    // 用 record.content 而不是重读文件 —— 快照就是这一刻的内容，重读可能已经变了。
    writeFileSync(path, `${header}${record.content}`, 'utf-8');
    return path;
  } catch {
    // 快照是追溯证据，不该阻断 run；失败时收尾的 applySpecDiff 会如实报 no-snapshot。
    return null;
  }
}

/** 收尾：对比实际规格 vs 起跑快照，差异进 spec.diff 事件，返回给人看的行。 */
export async function reconcileRunSpecSnapshot(opts: SpecSnapshotRunOptions): Promise<string[]> {
  try {
    const result = await applySpecDiff(opts.store, opts.events, opts.sliceId, {
      repoRoot: opts.repoRoot ?? resolveRepoRoot(),
      actor: 'zelto',
    });
    if (result.diff.kind === 'no-snapshot') {
      return ['规格快照：这一轮没有基准（起跑时未捕获），无从对比。'];
    }
    if (!result.needsReview) {
      return ['规格快照：实际规格与起跑快照一致。'];
    }
    const changedLines = result.diff.lines.filter((l) => l.type !== 'context').length;
    return [
      `⚠️ 规格漂移：执行期间规格与快照不同（${result.diff.kind}，${changedLines} 行变化）—— 请人工复核（spec.diff 事件已留痕）。`,
      `   快照：${specSnapshotPath(opts.zeltoDir, opts.sliceId, opts.runId)}`,
    ];
  } catch (err) {
    return [
      `规格快照对比失败（不影响门禁结论）：${err instanceof Error ? err.message : String(err)}`,
    ];
  }
}
