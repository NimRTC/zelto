// 合并序预演与版本归属判定（从 merge.ts 拆出）。
//
// 拆出来的理由只有一条：`merge.ts` 触到了文件大小棘轮的上限，
// 而棘轮的立意是「新代码进新模块」，不是「把基线往上抬」。
//
// 这两件事放在一起是自然的：预演回答「先合谁不打架」，
// 归属回答「该合到哪条分支」—— 都是**决定合并顺序与目标**的只读推理，
// 不执行任何合并。

import { join } from 'node:path';
import { type BranchIndex, mergeTreePreview, resolveBranchRef } from '../../core/git/facts.js';
import type { MergePlan } from '../../core/sched/merge.js';
import {
  buildRehearsalSummary,
  type RehearsalPairResult,
  type RehearsalSummary,
  rehearsalPairsFor,
} from '../../core/sched/merge-plan.js';
import { readVersionPlans } from '../../core/version/branch.js';
import { ZELTO_DIR } from './shared.js';

/**
 * 从分支名反查它属于哪个版本。
 *
 * 显式 `--target version/v2` 时用得上 —— 归属解析会回填版本 label，
 * 但显式指定时没有这一步，这里按命名规则反查。
 */
export function ownershipVersionOf(branch: string): string | null {
  if (!branch.startsWith('version/')) return null;
  return branch.slice('version/'.length) || null;
}

/**
 * 这个版本是否已经交付（`delivered`）。
 *
 * 为什么 merge 要问这件事：已交付的版本，它的分支与工作目录**已经清理掉了**。
 * 此时报「工作目录不存在，先跑 version start」是错的 —— `version start`
 * 对已交付的版本必然拒绝（`INVALID_STATE`）。判据只读版本计划文件（C3）。
 *
 * ── 为什么不能只看「有没有哪个计划说 v1 已交付」 ──────────────────────
 *
 * 版本号在**多份计划间复用**（实测：v1 在 plan-1796816917341 里是 delivered，
 * 在 plan-1797338362011 里是 integrated）。只要有任一计划说 delivered 就返回
 * true，会把「属于还在集成中的那份计划」的切片也判成熟。所以先按**切片归属**
 * 定位计划：哪份计划里这一版确实含这些切片，就以那份计划的状态为准。
 *
 * 定位不到（切片没登记进计划）才退回「任一计划里该版本已交付」。
 */
export function versionIsDelivered(label: string, sliceIds: string[]): boolean {
  const plans = readVersionPlans(join(ZELTO_DIR, 'versions'));
  const wanted = new Set(sliceIds);
  const matching = plans
    .map((p) => p.versions.find((v) => v.version === label))
    .filter((v): v is NonNullable<typeof v> => v !== undefined);
  const owner = matching.find((v) => v.slices.some((s) => wanted.has(s.id)));
  if (owner) return owner.status === 'delivered';
  // 定位不到归属（没给切片 id、或它没登记进计划）→ 必须**保守**：
  // 只有所有同名版本都已交付才算交付。否则「v1 在 A 计划已交付、在 B 计划
  // 还在集成中」会被判成已交付，把真正该去版本分支的合并误导到主干。
  return matching.length > 0 && matching.every((v) => v.status === 'delivered');
}

/**
 * ADR-174 §3.6：合并序预演（只读，不合并任何东西）。
 *
 * 用 `git merge-tree --write-tree` 两两实测切片分支的冲突文件数，
 * 再按冲突升序稳定重排同一阶段内的切片（`buildRehearsalSummary`）。
 * 预演只读 git 对象库（写一个不可达 tree），不碰工作区、索引与 ref。
 *
 * 风险控制（spec）：只在 `merge plan` / `--dry-run` 显式预览时调用；
 * 对总数超过阈值时 `rehearsalPairsFor` 退回相邻对（部分预演）。
 */
export async function rehearseMergePlan(
  plan: MergePlan,
  branchIndex: BranchIndex,
  repoRoot: string,
): Promise<RehearsalSummary> {
  const phases = plan.phases.map((p) => p.slices);
  const selection = rehearsalPairsFor(phases);
  const pairs: RehearsalPairResult[] = [];

  for (const [a, b] of selection.pairs) {
    const refA = resolveBranchRef(`slice/${a}`, branchIndex, repoRoot);
    const refB = resolveBranchRef(`slice/${b}`, branchIndex, repoRoot);
    if (!refA || !refB) {
      pairs.push({ a, b, conflictCount: 0, determinable: false, reason: '切片分支不存在' });
      continue;
    }
    const preview = mergeTreePreview(refA, refB, repoRoot);
    pairs.push({
      a,
      b,
      conflictCount: preview.determinable ? preview.conflictFiles.length : 0,
      determinable: preview.determinable,
      reason: preview.determinable ? undefined : preview.reason,
    });
  }

  return buildRehearsalSummary(phases, pairs, selection);
}
