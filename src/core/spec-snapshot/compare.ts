// 执行后对比 + spec.diff 事件（v1-slice-state）
//
// 「执行完成后与实际提交的规格对比」：把规格文件此刻的**实际内容**与切片开始时
// 捕获的**快照**逐行对比，差异持久化进切片状态（`spec.diff`），并追加为
// `spec.diff` 事件提醒人工复核。
//
// ## spec.diff 事件类型为什么是字面量强转
//
// 事件类型清单（`EVENT_TYPES`）与契约 schema 是**另一个切片边界**（core/events），
// 本切片的写集不含它 —— 不能在 `core/events/**` 里给 `EVENT_TYPES` 加
// `'spec.diff'`。而本规格明确要求「差异写入 `spec.diff` 事件」。
//
// 所以这里用受控强转把 `'spec.diff'` 追加进事件流：
//   - 事件本身照常走 `EventStream.append`（上链、append-only，C4 不受影响）；
//   - 事件类型的**注册**（进 `EVENT_TYPES` 与契约 schema）留给拥有 core/events
//     边界的后续切片 —— 它只需要把 `'spec.diff'` 加进两处清单，
//     本模块的写入点不用改。
//   - 审计摘要会暂时退化成兜底文本（`Event: spec.diff`）—— 本规格风险 3 已承认
//     「字段格式在需求正文缺失时无据可依」，先按最小字段集落地。
//
// C1: 状态只落在文件里（切片状态 + 事件流）
// C2: core/ 内只用 Node 内置 + 其它 core 模块
// C3: 判定确定性 —— 只读文件、纯计算
// C4: 每个动作写 append-only 事件

import type { EventStream, EventType } from '../events/stream.js';
import { hashContent } from '../io/atomic-write.js';
import { resolveRepoRoot } from '../project/repo-root.js';
import type { SliceStore, SpecDiffRecord } from '../slice/store.js';
import { diffLines } from './diff.js';
import { readSpecContent } from './snapshot.js';
import type { CompareSnapshotOptions, SpecCompareResult } from './types.js';

/** spec.diff 事件类型 —— 见文件头的说明（注册留给拥有 core/events 的切片）。 */
export const SPEC_DIFF_EVENT = 'spec.diff';

function buildDiff(
  partial: Omit<SpecDiffRecord, 'comparedAt'>,
  comparedAt: string,
): SpecDiffRecord {
  return { ...partial, comparedAt };
}

/**
 * 快照 vs 实际规格 —— 纯对比，不写状态、不写事件。
 *
 * 结论的 `needsReview`：为 true 当且仅当对比发现规格与快照**不一致**
 * （`modified` / `missing`）。没有快照（`no-snapshot`）不算需要复核——
 * 那是「当时没留基准」，不是「规格被改」。
 */
export async function compareSpecSnapshot(
  store: SliceStore,
  sliceId: string,
  opts: CompareSnapshotOptions = {},
): Promise<SpecCompareResult> {
  const slice = await store.read(sliceId);
  const snapshot = slice.spec.snapshot ?? null;
  const repoRoot = opts.repoRoot ?? resolveRepoRoot();
  const comparedAt = new Date().toISOString();

  const currentContent = readSpecContent(repoRoot, slice.spec.path);
  const currentHash = currentContent === null ? null : hashContent(currentContent);

  if (snapshot === null) {
    return {
      sliceId,
      snapshot: null,
      needsReview: false,
      diff: buildDiff(
        {
          changed: false,
          kind: 'no-snapshot',
          oldHash: null,
          newHash: currentHash,
          lines: [],
          note: '切片开始时未捕获规格快照，无法执行后对比',
        },
        comparedAt,
      ),
    };
  }

  if (currentContent === null) {
    return {
      sliceId,
      snapshot,
      needsReview: true,
      diff: buildDiff(
        {
          changed: true,
          kind: 'missing',
          oldHash: snapshot.hash,
          newHash: null,
          lines: [],
          note: '执行完成后规格文件不存在（可能被移动或删除）',
        },
        comparedAt,
      ),
    };
  }

  if (currentHash === snapshot.hash) {
    return {
      sliceId,
      snapshot,
      needsReview: false,
      diff: buildDiff(
        {
          changed: false,
          kind: 'unchanged',
          oldHash: snapshot.hash,
          newHash: currentHash,
          lines: [],
          note: null,
        },
        comparedAt,
      ),
    };
  }

  return {
    sliceId,
    snapshot,
    needsReview: true,
    diff: buildDiff(
      {
        changed: true,
        kind: 'modified',
        oldHash: snapshot.hash,
        newHash: currentHash,
        lines: diffLines(snapshot.content, currentContent),
        note: null,
      },
      comparedAt,
    ),
  };
}

/**
 * 执行后对比的**完整动作**：对比 → 持久化差异 → 有差异时追加 `spec.diff` 事件。
 *
 * 与 `compareSpecSnapshot` 的区别：这里把结论落进切片状态文件
 * （`spec.diff`），并在差异存在时写事件 —— 事后审计翻事件流就能看到
 * 「执行后规格被改过」这个事实（C4）。
 */
export async function applySpecDiff(
  store: SliceStore,
  events: EventStream,
  sliceId: string,
  opts: CompareSnapshotOptions = {},
): Promise<SpecCompareResult> {
  const result = await compareSpecSnapshot(store, sliceId, opts);

  const slice = await store.read(sliceId);
  slice.spec.diff = result.diff;
  await store.write(slice);

  if (result.diff.changed) {
    await appendSpecDiffEvent(events, sliceId, result.diff, opts.actor ?? 'system');
  }
  return result;
}

/**
 * 把一次规格差异追加为 `spec.diff` 事件。
 *
 * 载荷按本规格风险 3 约定的最小字段集：slice id、差异内容、时间戳。
 */
async function appendSpecDiffEvent(
  events: EventStream,
  sliceId: string,
  diff: SpecDiffRecord,
  actor: string,
): Promise<void> {
  await events.append(sliceId, SPEC_DIFF_EVENT as unknown as EventType, actor, {
    sliceId,
    changed: diff.changed,
    kind: diff.kind,
    oldHash: diff.oldHash,
    newHash: diff.newHash,
    lines: diff.lines,
    comparedAt: diff.comparedAt,
    note: diff.note,
  });
}
