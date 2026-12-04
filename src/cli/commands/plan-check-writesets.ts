// `zelto plan check-writesets` —— 计划里的写集 ↔ 合并提交实际改动的**对账**
//
// ADR-128 决策一（2026-12-02 人拍板）。
//
// ── 这个命令解决什么 ───────────────────────────────────────────────────
//
// ADR-127 修计划时逐片核对「计划里的 `writes` 与合并时实际带进
// `version/v3` 的文件」，**7 片没有一片对得上**。
//
// 写集是**人批准过的边界**（C9：写集预约运行时强制）。
// 而计划里的写集是**当初填计划时的名义值** —— 与「这一片到底改了什么」
// 从来没人对过账。于是：
//
//   - 审核的人看到的是错误边界（宽了会以为安全，窄了会漏掉真实改动）；
//   - 下一个切片的写集设计可能建立在错的「历史边界」上。
//
// 这个命令就是**对账**：对每一片已钉了合并提交的计划切片，
// 取该合并提交相对第一父的差集，与计划写集比较；
// 不一致就**列出差异并失败**。
//
// ── 为什么**不自动改**计划（ADR-128 §决策）──────────────────────────
//
// 写集是**人批准过的边界**；自动改把它变成「事后追认」——
// 追溯链上「批准的是这个边界」这句话就消失了。
// ADR-121 已明确：**计划态**与**盘上事实**分开呈现，自动回写是同一个反模式。
//
// 所以：`merge` 只留下证据（提交 sha），`plan patch` 负责人确认后修正，
// 本命令负责**查出不一致**。
//
// ── 判定口径 ───────────────────────────────────────────────────────────
//
// - 差集**包含** `docs/` 与 `specs/`（ADR-128 决策二）——
//   文档切片时这两类文件本来就是写集的一部分，排除反而失真。
// - 只对**显式钉过 `--merge-commit`** 的切片对账（ADR-128 决策三）——
//   历史切片不补（不能手改事件流，C4）。
// - 没钉合并提交的切片**不算错**，只是「不可对账」——
//   必须说清楚，不能让人误以为「验过了」。
//
// C3：只读文件 + 纯计算，不调模型、不触网。

import { join } from 'node:path';
import { resolveRepoRoot } from '../../core/project/repo-root.js';
import { VersionStore } from '../../core/version/store.js';
import type { VersionPlan } from '../../core/version/types.js';
import {
  reconcileWriteSets,
  type WriteSetReconciliation,
} from '../../core/version/write-set-reconciliation.js';
import { getDefaultFormatter } from '../output-formatter.js';
import { ZELTO_DIR } from './shared.js';

const f = getDefaultFormatter();

/** 把一片的对账结果渲染成人能看的样子 */
function formatReconciliation(r: WriteSetReconciliation): string[] {
  const lines: string[] = [];
  const where = `${r.sliceId}（${r.mergeCommit.slice(0, 8)}）`;

  if (!r.verifiable) {
    lines.push(`  ⚠️  ${where}：${r.note ?? '不可对账'}`);
    return lines;
  }

  if (r.uncovered.length === 0 && r.unused.length === 0) {
    lines.push(`  ✅ ${where}：写集与实际改动一致（${r.actualFiles.length} 个文件）`);
    return lines;
  }

  lines.push(`  ❌ ${where}：写集与实际改动不一致`);
  if (r.uncovered.length > 0) {
    lines.push(
      `     实际改了但**不在**计划写集覆盖内（${r.uncovered.length}）：` +
        `越界 —— 人批准的不是这个边界`,
    );
    for (const p of r.uncovered.slice(0, 10)) lines.push(`       + ${p}`);
    if (r.uncovered.length > 10) lines.push(`       … 还有 ${r.uncovered.length - 10} 个`);
  }
  if (r.unused.length > 0) {
    lines.push(
      `     计划写集覆盖了但**实际没改**（${r.unused.length}）：` +
        `声明了没兑现 —— 边界可能写宽了`,
    );
    for (const p of r.unused.slice(0, 10)) lines.push(`       - ${p}`);
    if (r.unused.length > 10) lines.push(`       … 还有 ${r.unused.length - 10} 个`);
  }
  return lines;
}

/**
 * `zelto plan check-writesets <plan-id>`
 */
export async function planCheckWriteSets(args: string[]): Promise<number> {
  const id = args[0];
  if (!id || id.startsWith('--')) {
    f.error('USAGE', 'Usage: zelto plan check-writesets <plan-id>');
    return 1;
  }

  // ── 路径解析：两个口径必须同源 ──────────────────────────────────────
  //
  // `VersionStore` 的 baseDir 是**相对路径**时，相对的是 **cwd**；
  // 而 `resolveRepoRoot` 是从 cwd **向上找**含 `.git` 的祖先。
  //
  // 两者不同源 → 人在**子目录**里跑这条命令时，
  // 计划查找落在 `<子目录>/.zelto/versions/`（不存在），
  // 于是报 `NOT_FOUND` —— 看起来像「计划不存在」，
  // 实际是「路径解析不一致」。
  //
  // 修法：先定 repoRoot，再让 store 从它底下找。两者同源。
  //
  // （ADR-156 决策 3 的同一原则：「人在哪个目录敲命令」不该是正确性前提。）
  const repoRoot = resolveRepoRoot(process.cwd());
  const versionStore = new VersionStore(join(repoRoot, ZELTO_DIR));
  if (!(await versionStore.exists(id))) {
    f.error('NOT_FOUND', `Version plan "${id}" not found.`);
    return 1;
  }

  const plan: VersionPlan = await versionStore.read(id);

  // 收集**钉了合并提交**的切片 —— 没钉的不参与对账（ADR-128 决策三）
  const candidates = plan.versions.flatMap((v) =>
    v.slices
      .filter((s) => Boolean(s.mergeCommit))
      .map((s) => ({ id: s.id, writes: s.writes, mergeCommit: s.mergeCommit })),
  );

  if (candidates.length === 0) {
    f.out(`计划 "${id}" 里没有钉了合并提交的切片 —— 无从对账。`);
    f.out('');
    f.out('钉合并提交：');
    f.out(`   zelto plan patch ${id} --version <v> --slice <slice-id> --merge-commit <sha>`);
    f.out('');
    f.out('sha 要是**该片自己的**合并提交 —— 不是目标分支当前的 tip。');
    f.out('');
    f.out('  取法：');
    f.out('     git log --merges --grep "Merge slice <slice-id>"');
    f.out('  （`zelto merge` 用 --no-ff 时产生这个合并提交，');
    f.out('    message 是 "Merge slice <id>" + "Refs-Slice: <id>" trailer。）');
    f.out('');
    f.out('⚠️ **不要用 `merge.completed` 事件的 `mergeCommit`** ——');
    f.out('   那是目标分支的 tip，**一次合并会把所有片合进去**，');
    f.out('   拿它对账每一片，算出来的是「所有片的总差集」，');
    f.out('   于是除最后一片外**全部假报越界**。');
    f.out('   （`merge.phase_complete` 的 `mergeCommit` 同理：它是该片合完之后的');
    f.out('    目标分支 tip，只有最后一片能用。）');
    f.out('');
    f.out('（ADR-128 决策三：历史切片不补 —— 只有显式钉过的才校验。）');
    return 0;
  }

  const results = reconcileWriteSets(candidates, repoRoot);

  f.out(`\n计划 "${id}" 的写集对账（${results.length} 片钉了合并提交）：`);
  for (const r of results) {
    for (const line of formatReconciliation(r)) f.out(line);
  }

  // ── 结论 ──────────────────────────────────────────────────────────
  //
  // 三态，不是布尔：
  //   - 有不一致 → 失败（这就是命令存在的意义）
  //   - 有查不到的 → **单独报**，不算失败但也不能说「验过了」
  //   - 全对     → 成功
  //
  // 「查不到」不算失败的理由：合并提交可能还没 push，
  // 或被 rebase 改写了 —— 那是**环境状态**，不是计划错了。
  // 但它必须被说出来（ADR-033：「不知道」不等于「没问题」）。
  const mismatched = results.filter(
    (r) => r.verifiable && (r.uncovered.length > 0 || r.unused.length > 0),
  );
  const unverifiable = results.filter((r) => !r.verifiable);

  f.out('');
  if (mismatched.length > 0) {
    f.error(
      'MISMATCH',
      `${mismatched.length} 片的写集与实际改动不一致：${mismatched.map((r) => r.sliceId).join(', ')}`,
    );
    f.out('');
    f.out('修法（人的治理动作 —— 工具不自动改计划，ADR-128 §决策）：');
    f.out('   1. 核对合并提交实际改了什么（上面的差异清单）；');
    f.out('   2. 用 `zelto plan patch ... --write <p> ...` 修正计划里的写集；');
    f.out('   3. 重新跑本命令。');
    return 1;
  }

  if (unverifiable.length > 0) {
    f.out(
      `⚠️  ${unverifiable.length} 片**查不到合并提交**（可能还没 push，或被 rebase 改写）：` +
        `${unverifiable.map((r) => r.sliceId).join(', ')}`,
    );
    f.out('   这些片**没有**被对账 —— 不等于「验过了」。');
    return 0;
  }

  f.success(`全部 ${results.length} 片的写集与实际改动一致。`);
  return 0;
}
