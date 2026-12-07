// Slice state machine — states and transitions
// See docs/zelto-技术架构.md §5.2

export type SliceState = 'draft' | 'clarifying' | 'frozen' | 'running' | 'completed' | 'abandoned';

export type SliceEvent =
  | 'CLARIFY_START'
  | 'CLARIFY_CONVERGED'
  | 'FREEZE'
  | 'REFREEZE'
  | 'RUN_START'
  | 'RUN_FINISH'
  | 'GATE_PASS'
  | 'SIGN_APPROVE'
  | 'SIGN_REJECT'
  // ADR-094 §5.1：人类门的另外两档 —— 人审出毛病时把片打回去重来，
  // 而不是像 SIGN_REJECT 那样整片作废（终态 abandoned）。
  //
  //   SIGN_REVISE  completed → frozen  退回重跑：方向对，细节要改
  //   SIGN_RETURN  completed → draft   退回上游：方向不对，规格要改
  //
  // 两者都**只退状态、不起跑** —— 起跑是人的显式动作（ADR-094 D4，
  // 与 ADR-018「签字不自动合并」同一条原则）。
  | 'SIGN_REVISE'
  | 'SIGN_RETURN'
  // ADR-148：追认 —— 「代码已经落地，但治理记录没跟上」。
  //
  //   RETRO  draft/clarifying/frozen/running → completed
  //
  // 为什么是**独立事件**而不是复用 `GATE_PASS`：
  // `GATE_PASS` 的语义是「门禁②跑过了」—— 追认**没跑过门禁**。
  // 复用它会让事件流说假话（审计会以为这片验过）。
  //
  // 为什么允许从 `running` 直接追认：agent 跑完但 CLI 崩了 ——
  // 代码在，状态停在 `running`。这是最需要追认的形态之一。
  | 'RETRO'
  // ADR-159：重锚 —— 验收套件在冻结**之后**落地，人确认后重新锚定验收摘要。
  //
  //   REANCHOR  frozen/running → frozen
  //
  // 为什么需要它：验收套件是 agent 在 `run` 阶段的隔离工作树里写的，
  // 冻结时它通常**不在**主库里。ADR-153 把验收目录算进 `boundaryHash`，
  // 于是「冻结时为空、校验时有内容」→ **每一片都报漂移**。
  //
  // 为什么是**人**的动作（不自动重锚）：验收套件是**人批准的验收标准**。
  // 自动重锚 = 事后放宽断言不留痕 —— 恰恰是 ADR-153 §1 要挡的那件事。
  //
  // 为什么与 `REFREEZE` 分开：`REFREEZE` 重新锚定的是**规格与写集**
  // （`spec.frozenHash` + 写集），要重过门禁①；`REANCHOR` 只重锚
  // **验收摘要**，规格与写集一个字都不动。
  | 'REANCHOR'
  | 'ABANDON';

export const SLICE_TRANSITIONS: Record<SliceState, Partial<Record<SliceEvent, SliceState>>> = {
  draft: {
    CLARIFY_START: 'clarifying',
    FREEZE: 'frozen',
    // ADR-148：追认 —— 产物已在落点上，记录没跟上。
    RETRO: 'completed',
    ABANDON: 'abandoned',
  },
  clarifying: {
    CLARIFY_CONVERGED: 'draft',
    RETRO: 'completed',
    ABANDON: 'abandoned',
  },
  frozen: {
    RUN_START: 'running',
    GATE_PASS: 'completed',
    SIGN_APPROVE: 'completed',
    // ADR-148：追认。
    RETRO: 'completed',
    // ADR-159：重锚验收摘要（验收套件在冻结后落地，人确认一次）。
    REANCHOR: 'frozen',
    // 重新冻结：人改了规格（最常见是扩写集），确认后重新走一次冻结。
    // 回到 draft 而不是直接回 frozen —— 中间要重新过门禁①与追溯物化。
    REFREEZE: 'draft',
    ABANDON: 'abandoned',
  },
  running: {
    RUN_FINISH: 'frozen',
    // ADR-148：追认 —— agent 跑完但 CLI 崩了，代码在，状态卡在 running。
    RETRO: 'completed',
    // ADR-159：重锚验收摘要（验收套件在冻结后落地）。
    REANCHOR: 'frozen',
    ABANDON: 'abandoned',
  },
  completed: {
    SIGN_APPROVE: 'completed',
    SIGN_REJECT: 'abandoned',
    // ADR-159：重锚验收摘要 —— **状态不变**（completed → completed）。
    //
    // 为什么 completed 也要能重锚：验收套件是 agent 在 `run` 阶段写的，
    // 冻结时它**不在**主库里 —— 于是冻结时物化的摘要与今天重算的摘要
    // 必然不同（ADR-159 §1.2）。而验收套件落地、并进主库、跑过门禁②、
    // 交付签字，全都在冻结**之后**。
    //
    // 也就是说：**验收套件落地这件事本身，发生在切片已 completed 之后** ——
    // 这不是边缘形态，是 ADR-153 之后每一片的常态。
    //
    // 所以 `completed` 态必须有一条重锚路径，否则「人确认过一次」这个动作
    // 在片已交付后就**无处可做** —— 人只能改验收套件然后眼看着片报漂移。
    //
    // 语义与 `frozen`/`running` 态**完全一致**：只改验收摘要，
    // 规格、写集、门禁命令、交付物一个字都不动，状态也**不动**。
    //
    // 为什么**不放行** `abandoned`：那片是终态 —— 人明确放弃了它，
    // 重锚等于推翻那个决定，该开新切片。
    REANCHOR: 'completed',
    // ADR-094 §5.1：退回重跑 → frozen（可以再跑一次）
    SIGN_REVISE: 'frozen',
    // ADR-094 D5：退回上游 → draft。
    //
    // 回 draft 而不是 frozen —— 规格**还没改**，得让人改完再走门禁① + 冻结。
    // 直接回 frozen 会跳过门禁①。
    SIGN_RETURN: 'draft',
    RUN_START: 'running',
    ABANDON: 'abandoned',
  },
  abandoned: {},
};

export function transitionSlice(current: SliceState, event: SliceEvent): SliceState {
  const next = SLICE_TRANSITIONS[current]?.[event];
  if (!next) {
    throw new Error(`Invalid transition: ${current} → ${event}`);
  }
  return next;
}

/**
 * 终态 —— 不会再回到工作流里的状态。
 *
 * 终态的切片不该再带停机分类（ADR-041 §3.3）：
 * 停机的语义是「这片现在卡住了，需要人介入」，
 * 而一片已经完成或已放弃的切片，「卡着」这个结论本身就是错的。
 */
export function isTerminalState(state: SliceState): boolean {
  return state === 'completed' || state === 'abandoned';
}
