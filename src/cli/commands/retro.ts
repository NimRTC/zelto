// zelto retro —— 追认一片「产物已在目标上、但治理记录没跟上」的切片（ADR-148）
//
// ## 为什么要有这条命令
//
// 「代码已经落地、但切片状态停在 `draft`」是一个**类别**，不是一个切片：
//
// - 开发中途改了主意，直接把代码合进主干，切片就没人管了；
// - 老项目迁移到 zelto 时，历史代码全在，追溯记录是空的；
// - agent 跑完但 CLI 崩了 —— 代码在，状态停在 `running`。
//
// zelto 现在对这类情况**没有任何出口** —— 人只能 `zelto abandon`
// （丢掉追溯）或手工改状态文件（绕过事件流，违反 C4）。
//
// 这条命令是那个出口。
//
// ## 追认**不是**验收
//
// 追认核实的是「**产物在目标上**」—— 一个**存在性**判据。
// 它**不**证明产物正确（门禁才管）、**不**代表经过人签字。
// 事件里也不写「验收通过」—— 审计不能把它读成「门禁通过了」。
//
// ## 落点口径与「待合并」完全一致
//
// 落点由 `resolveEffectiveTargetFor` 解析（ADR-079 的同一份）——
// 追认的落点与合并的落点**必须是同一个**，否则两处会漂移（D-11 的老形状）。
//
// C1: 状态只落在文件里
// C3: 判定在 core/retro/evidence.ts —— CLI 不另立判据

import { register, store, events, ZELTO_DIR } from './shared.js';
import { retroSlice } from '../../core/lifecycle/retro.js';
import { resolveEffectiveTargetFor, type MergeCandidateSource } from '../../core/pending/merge-candidates.js';
import { worktreeManager } from './shared.js';

register('retro', async (args) => {
  const [id] = args;
  if (!id || id.startsWith('--')) {
    console.error('Usage: zelto retro <slice-id> --reason "<为什么现在追认>" [--target <ref>] [--json]');
    console.error('');
    console.error('追认 = 承认「这片已经做完了」，把治理记录补齐。');
    console.error('它要求：产物的每一条写集路径都在落点上。');
    console.error('它**不**代表门禁通过，也不代表经过签字。');
    return 1;
  }

  const reasonIdx = args.indexOf('--reason');
  const reason = reasonIdx >= 0 ? (args[reasonIdx + 1] ?? '') : '';
  const targetIdx = args.indexOf('--target');
  const explicitTarget = targetIdx >= 0 ? (args[targetIdx + 1] ?? '') : '';
  const isJson = args.includes('--json');

  if (!reason.trim()) {
    console.error('❌ 追认必须给出理由。');
    console.error('   理由会进事件流 —— 事后审计要能知道「凭什么追认」。');
    console.error(`   zelto retro ${id} --reason "为什么现在追认这一片"`);
    return 1;
  }

  const repoRoot = process.cwd();

  // ── 落点解析（与「待合并」同一口径，ADR-079）────────────────────────
  //
  // 追认的落点必须与合并的落点是**同一个** ——
  // 否则会出现「合并说该在版本分支、追认说该在主干」的分叉。
  const source: MergeCandidateSource = {
    store,
    events,
    repoRoot,
    worktreePath: (sliceId: string) => {
      const wt = worktreeManager().pathFor(sliceId);
      return wt;
    },
    branchFor: (sliceId: string) => `slice/${sliceId}`,
    versionsDir: `${ZELTO_DIR}/versions`,
    zeltoDir: ZELTO_DIR,
  };

  let target = explicitTarget;
  if (!target) {
    try {
      const effective = resolveEffectiveTargetFor(source, id);
      target = effective.ref;
    } catch {
      // 归属解析失败 → 兜底主干（与历史事件里缺 `target` 的写法对齐）。
      target = 'HEAD';
    }
  }

  const outcome = await retroSlice(
    {
      repoRoot,
      store,
      events,
      actor: 'cli',
      via: 'cli',
    },
    id,
    { reason, target },
  );

  if (isJson) {
    console.log(
      JSON.stringify(
        {
          ok: outcome.ok,
          reason: outcome.reason,
          details: outcome.details,
          advisories: outcome.advisories,
          ...(outcome.facts ?? {}),
        },
        null,
        2,
      ),
    );
    return outcome.ok ? 0 : 1;
  }

  if (!outcome.ok) {
    console.error(`❌ ${outcome.reason}`);
    for (const d of outcome.details) console.error(`   - ${d}`);
    for (const a of outcome.advisories) console.error(`   ℹ️  ${a}`);
    return 1;
  }

  console.log(`✅ ${outcome.reason}`);
  const facts = outcome.facts as { target?: string; satisfied?: string[] } | undefined;
  if (facts?.target) console.log(`   落点：${facts.target}`);
  if (facts?.satisfied?.length) {
    console.log(`   已核实的产物（${facts.satisfied.length} 条）：`);
    for (const p of facts.satisfied) console.log(`     - ${p}`);
  }
  for (const a of outcome.advisories) console.log(`   ℹ️  ${a}`);
  return 0;
});
