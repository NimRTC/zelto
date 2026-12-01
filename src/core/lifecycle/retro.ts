// 追认编排（ADR-148）
//
// ## 为什么要有这条编排
//
// 「代码已经落地、但治理记录停在 `draft`」是一个**类别**，不是一个切片。
// zelto 现在对这类情况**没有任何出口** —— 人只能 `zelto abandon`
// （丢掉追溯）或手工改状态文件（绕过事件流，违反 C4）。
//
// `zelto retro` 是那个出口：**承认「这片已经做完了」，并把治理记录补齐**。
//
// ## 追认**不是**验收
//
// 追认核实的是「**产物在目标上**」—— 一个**存在性**判据。
// 它**不**证明产物正确（门禁才管）、**不**代表经过人签字
// （追认记的是「已完成」，不是「已批准」）。
//
// 所以 `slice.retrospected` 事件里**没有**「验收通过」这层意思 ——
// 审计时不能把它读成「门禁通过了」。
//
// ## 追认**不**做什么（ADR-148 决策五）
//
// - **不合并**到任何地方（ADR-018：签字不自动合并，追认更不该）；
// - **不发起或代替签字**；
// - **不改写集**（ADR-128：写集是人批准的边界，事后追认会让
//   「批准的是这个边界」这句话消失）。
//
// C3: 判定确定性 —— 委托给 core/retro/evidence.ts，本模块不另立判据。
// C2: core/ 内，不依赖 adapters/。

import type { RefTree } from '../git/facts.js';
import type { SliceData } from '../slice/store.js';
import type { LifecycleContext, LifecycleOutcome } from './types.js';
import { fail, ok } from './types.js';
import { isRetroEligibleState, verifyRetroEvidence } from '../retro/evidence.js';

/** 追认的选项。 */
export interface RetroOptions {
  /**
   * 人给的追认理由（**必填**）。
   *
   * 为什么必填：追认是**人做的决定**（同 ADR-146 决策四、ADR-018 的形状）。
   * 事后审计只能知道「有人追认过」，不知道「凭什么追认」。
   *
   * **理由是「说明」不是「证据」** —— 判据永远是 git 事实。
   */
  reason: string;
  /**
   * 产物落点（ref 名）—— **必填**。
   *
   * **由调用方用 `resolveEffectiveTargetFor` 解析**
   * （`core/pending/merge-candidates.ts` 的落点解析，ADR-079）。
   *
   * 为什么不在这儿自己解析：追认的落点与合并的落点**必须是同一个** ——
   * 否则会出现「合并说该在版本分支、追认说该在主干」的分叉（D-11 的老形状）。
   * 复用**同一个函数**是保证不漂移的唯一办法。
   *
   * 所以这里收的是**已解析好的 ref**，不是「切片 id + 由谁去解析」。
   */
  target: string;
  /** 按 ref 缓存的文件树（同一轮里同一 ref 只查一次） */
  treeCache?: Map<string, RefTree>;
}

/**
 * 追认一片切片 —— 把「产物已在目标上」的切片收口为 `completed`。
 *
 * 与 CLI `zelto retro` **同一份判定**（直接调 `core/retro/evidence.ts`）。
 */
export async function retroSlice(
  ctx: LifecycleContext,
  sliceId: string,
  options: RetroOptions,
): Promise<LifecycleOutcome> {
  const { store, events, actor, via } = ctx;

  // ── 理由必填 ────────────────────────────────────────────────────
  const reason = (options.reason ?? '').trim();
  if (!reason) {
    return fail('追认必须给出理由', [
      'zelto retro <id> --reason "为什么现在追认这一片"',
      '理由会进事件流 —— 事后审计要能知道「凭什么追认」。',
    ]);
  }

  // ── 切片存在吗 ──────────────────────────────────────────────────
  let slice: SliceData;
  try {
    slice = await store.read(sliceId);
  } catch {
    return fail(`切片 "${sliceId}" 不存在`, [
      'zelto slices --json 看看有哪些切片。',
    ]);
  }

  // ── 状态允许追认吗 ──────────────────────────────────────────────
  if (!isRetroEligibleState(slice.state)) {
    return fail(
      `切片 "${sliceId}" 处于 ${slice.state}，不能追认`,
      [
        slice.state === 'completed'
          ? '它已经是完成状态了 —— 不需要追认。'
          : slice.state === 'abandoned'
            ? '它已被放弃 —— 追认等于推翻那个决定，请开新切片。'
            : '',
      ].filter(Boolean),
    );
  }

  // ── 落点 ────────────────────────────────────────────────────────
  //
  // 由调用方用 `resolveEffectiveTargetFor` 解析（ADR-079 的落点口径）——
  // 追认与合并共用**同一个**落点解析，否则两处会漂移。
  const target = options.target;

  // ── 证据核实 ────────────────────────────────────────────────────
  const evidence = verifyRetroEvidence({
    slice,
    target,
    repoRoot: ctx.repoRoot,
    treeCache: options.treeCache ?? new Map<string, RefTree>(),
  });

  if (!evidence.ok) {
    return fail(
      `切片 "${sliceId}" 的产物不在落点 "${target}" 上，不能追认`,
      evidence.blocking,
      evidence.advisories,
      {
        sliceId,
        target,
        satisfied: evidence.satisfied,
        missing: evidence.missing,
      },
    );
  }

  // ── 状态迁移 ────────────────────────────────────────────────────
  //
  // `RETRO` 转换（`core/slice/state.ts`）—— 独立事件，不是复用 `GATE_PASS`：
  // `GATE_PASS` 的语义是「门禁②跑过了」，追认**没跑过门禁**。
  // 复用它会让事件流说假话（审计会以为这片验过）。
  const previousState = slice.state;
  await store.transit(sliceId, 'RETRO', actor);

  // ── 事件 ────────────────────────────────────────────────────────
  //
  // 必须带 `satisfied` / `target` / `reason` ——
  // 审计要能回答「当时核实了哪些路径」「凭什么追认」。
  await events.append(sliceId, 'slice.retrospected', actor, {
    sliceId,
    previousState,
    target,
    satisfied: evidence.satisfied,
    missing: evidence.missing,
    reason,
    via,
  });

  // 状态迁移事件 —— 与常规流程一样留痕（C4）。
  await events.append(
    sliceId,
    'slice.state.changed',
    actor,
    { sliceId, from: previousState, to: 'completed', event: 'RETRO', via },
  );

  return ok(
    `切片 "${sliceId}" 已追认（${previousState} → completed）`,
    {
      sliceId,
      previousState,
      state: 'completed',
      target,
      satisfied: evidence.satisfied,
    },
    [
      ...evidence.advisories,
      '追认记的是「产物已在落点上，此前没记录」—— 它**不代表**门禁通过，也不代表经过签字。',
    ],
  );
}
