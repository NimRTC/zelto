// ADR-181 一期：切片按归属分组与排序（从 api.ts 拆出）
//
// 为什么单独一个文件：api.ts 已在文件大小棘轮登记表里（只许变小），
// 而这套分组逻辑是自洽的一块纯函数（入参 → 分组键与序位），
// 拆出来既不改变调用方接口，也让判据只有一个出处。

import type { SliceOwnershipClassification } from '../../core/slice/ownership.js';
import type { VersionPlan } from '../../core/version/types.js';
import type { SliceGroup } from './api.js';

/**
 * 非计划类别的固定序（ADR-181 §6.1 分组树：Hotfix → 独立主干 →
 * 基线（未入计划）→ 待处理）。`planned` 只出现在计划组里，
 * 这里仅作兜底（声明了计划归属但计划已不在当前计划文件里时）。
 */
const NON_PLAN_CATEGORY_ORDER: Array<SliceGroup['category']> = [
  'hotfix',
  'standalone',
  'baseline',
  'unassigned',
  'planned',
  'unknown',
];
const NON_PLAN_CATEGORY_RANK = new Map<SliceGroup['category'], number>(
  NON_PLAN_CATEGORY_ORDER.map((c, i) => [c, i]),
);

interface OwnedGroup {
  group: SliceGroup;
  /** 排序域：计划组按（组序位, 计划内切片序）；类别组按固定类别序 + 现有稳定顺序 */
  sortKey:
    | { kind: 'plan'; groupIdx: number; sliceIdx: number }
    | { kind: 'category'; rank: number; updatedAt: string; id: string };
}

/**
 * ADR-181 一期：给切片行附加 `group` 并按归属分组序位排序（AC-01 / AC-02）。
 *
 * 分类**复用** `classifySliceOwnership` 的结果（`toSummary` 已算好放进
 * `row.ownership`）—— 不另写一套判据（D-11）。`ownership` 缺失
 * （分类在 `toSummary` 里抛异常）→ `category: 'unknown'`，排在最后，
 * 不伪装成 `unassigned`。
 *
 * 排序：
 *   - 计划内（含入计划的基线片）按 `planId + version + slices[]` 数组位置，
 *     与 `updatedAt` 无关；
 *   - 非计划类别按固定类别序，类别内按现有稳定顺序
 *     （`mergeSliceSummaries` 的 updatedAt 倒序、id 字典序）。
 */
export function groupAndOrderSlices<
  T extends { id: string; updatedAt: string; ownership?: SliceOwnershipClassification },
>(rows: T[], plans: VersionPlan[]): Array<T & { group: SliceGroup }> {
  // 计划组在计划数组序里的扁平索引 —— 每个（planId, version）一组。
  // `key` 恒为 `planId + version`（ADR-181 §5.2）。
  const planGroups: Array<{ key: string; planId: string; version: string; sliceIds: string[] }> =
    [];
  for (const plan of plans)
    for (const v of plan.versions)
      planGroups.push({
        key: `${plan.id}/${v.version}`,
        planId: plan.id,
        version: v.version,
        sliceIds: v.slices.map((s) => s.id),
      });

  const entries = rows.map((row) => ({ row, ...ownedGroupOf(row, planGroups) }));
  entries.sort((a, b) => {
    const ka = a.sortKey;
    const kb = b.sortKey;
    if (ka.kind === 'plan' && kb.kind === 'plan') {
      if (ka.groupIdx !== kb.groupIdx) return ka.groupIdx - kb.groupIdx;
      return ka.sliceIdx - kb.sliceIdx;
    }
    if (ka.kind === 'category' && kb.kind === 'category') {
      if (ka.rank !== kb.rank) return ka.rank - kb.rank;
      if (ka.updatedAt !== kb.updatedAt) return ka.updatedAt < kb.updatedAt ? 1 : -1;
      return ka.id < kb.id ? -1 : ka.id > kb.id ? 1 : 0;
    }
    return ka.kind === 'plan' ? -1 : 1;
  });
  return entries.map(({ row, group }) => ({ ...row, group }));
}

function ownedGroupOf(
  row: { id: string; updatedAt: string; ownership?: SliceOwnershipClassification },
  planGroups: Array<{ key: string; planId: string; version: string; sliceIds: string[] }>,
): OwnedGroup {
  const ownership = row.ownership;
  if (!ownership) {
    const rank = NON_PLAN_CATEGORY_RANK.get('unknown') ?? 0;
    return {
      group: {
        key: 'unknown',
        category: 'unknown',
        reason: null,
        source: 'none',
        planId: null,
        planStatus: null,
        version: null,
        branch: null,
        order: { group: rank, slice: -1 },
      },
      sortKey: { kind: 'category', rank, updatedAt: row.updatedAt, id: row.id },
    };
  }
  // 计划内（planned 与入计划的基线片）—— 分组键恒为 planId + version。
  if (ownership.planId && ownership.version) {
    const idx = planGroups.findIndex(
      (g) => g.planId === ownership.planId && g.version === ownership.version,
    );
    if (idx >= 0) {
      const group = planGroups[idx];
      const inArray = group.sliceIds.indexOf(row.id);
      // 声明了归属但不在 slices[] 里（frontmatter 兼容入口）→ 排在组内计划片之后，
      // `order.slice` 仍如实报 -1（没有数组位置）。
      const sliceIdx = inArray >= 0 ? inArray : group.sliceIds.length;
      return {
        group: {
          key: group.key,
          category: ownership.category,
          reason: ownership.reason,
          source: ownership.source,
          planId: ownership.planId,
          planStatus: ownership.planStatus,
          version: ownership.version,
          branch: ownership.branch,
          order: { group: idx, slice: inArray },
        },
        sortKey: { kind: 'plan', groupIdx: idx, sliceIdx },
      };
    }
  }
  const rank =
    NON_PLAN_CATEGORY_RANK.get(ownership.category) ?? NON_PLAN_CATEGORY_RANK.get('unknown') ?? 0;
  return {
    group: {
      key: ownership.category,
      category: ownership.category,
      reason: ownership.reason,
      source: ownership.source,
      planId: ownership.planId,
      planStatus: ownership.planStatus,
      version: ownership.version,
      branch: ownership.branch,
      order: { group: rank, slice: -1 },
    },
    sortKey: { kind: 'category', rank, updatedAt: row.updatedAt, id: row.id },
  };
}
