// 运行中预算闸门**不可用**时的诊断与告知（ZD-068）
//
// 病灶（NimRTC Track R，2026-12-02 ~ 12-03，三次连撞）：
//
//   R4：agent 跑了 7673s，花了 $15.34 / 上限 $6.00 —— **超支 2.5 倍**
//   R2：agent 跑了 12618s（约 3.5 小时），花了 $30.61 / 上限 $6.00 —— **超支 5 倍**
//   R5：agent 跑了 5354s，花了 $12.32 / 上限 $6.00 —— **超支 2 倍**
//
//   三次的**产物都是完好的**（写集 100% 合规、编译通过、ctest 全绿、验收全过），
//   都只差「门禁 + 签字 + 合并」三步，却都因为「超预算」退回 `frozen`，
//   要人手工补跑门禁。
//
// ── 根因 ─────────────────────────────────────────────────────────────
//
//   运行中预算闸门（ZD-007）**早就造好了**，但它有三条前提：
//
//   1. 适配器实现了 `getLiveUsage`；
//   2. 配置里配了 `llm.pricing`（否则 token 折不成金额）；
//   3. shell 适配器还要 `agent.streamJson: true`
//      （`--output-format json` 一次性输出，中途拿不到用量）。
//
//   这三条**任何一条不满足**，`createRuntimeBudgetGuard` 就返回 null ——
//   闸门**不存在**，但**没有任何一处告诉人这件事**。
//
//   于是 `budgetLimitUsd: 6` 看着像一道闸门，实际是**事后统计**：
//   agent 想烧多少烧多少，烧完了才复判超支。
//   超支倍数每次都不一样（2.5 / 5 / 2 倍）—— 因为闸门**从来没开过火**。
//
// ── 这个模块解决什么 ─────────────────────────────────────────────────
//
//   **在开跑前就说清楚「运行中没有闸门」** —— 而不是跑完 3.5 小时、
//   烧掉 5 倍的钱之后才从超支数字里反推。
//
//   「拦不了」必须**说出来**：
//   - 不说 → 人以为有闸门 → 把 `budgetLimitUsd` 当成本上限承诺 → 白烧钱；
//   - 说清 → 人知道要么补配置、要么接受「这个上限只是事后统计」。
//
//   注意这**不是**「预算配置错了」的指责 —— 缺配置是**合法的**选择
//   （「不限预算，只要别超太多」也是一种意图）。只是必须**可见**。
//
// C2：本文件属于 core/，只用 Node 内置。
// C3：确定性 —— 不调模型、不触网，纯判定 + 纯渲染。

/**
 * 运行中闸门**为什么**不存在。
 *
 * 为什么要区分三种「不拦」：
 *   - `no_limit`      —— 配置说「不限」。**这是人的意图**，不该报警。
 *   - `not_measurable` —— 有上限，但**测不到花费**（缺定价 / 缺能力）。
 *     → 上限形同虚设，**必须说**。
 *   - `ok`            —— 闸门在。
 *
 * 把 `no_limit` 与 `not_measurable` 混为一谈是最容易犯的错：
 * 「不限」是**明确的意图**，「测不到」是**能力缺失** ——
 * 前者不该打扰人，后者必须提醒。
 */
export type BudgetGateAvailability =
  | { available: true }
  | { available: false; reason: 'no_limit' }
  | { available: false; reason: 'not_measurable'; cause: BudgetGateCause };

/**
 * 测不到花费的**具体原因** —— 决定人该怎么补。
 */
export type BudgetGateCause =
  /** 适配器没有 `getLiveUsage`（拿不到运行中用量）。 */
  | 'adapter_cannot_report_usage'
  /** 配了上限，但没配 `llm.pricing` —— token 折不成金额。 */
  | 'missing_pricing'
  /**
   * shell 适配器默认 `--output-format json`（一次性输出），
   * 中途拿不到用量 —— 需要 `agent.streamJson: true`。
   */
  | 'stream_json_disabled';

/**
 * 诊断运行中闸门是否可用。
 *
 * @param limitUsd 上限（`Infinity` = 不限）
 * @param canReportUsage 适配器能否报出运行中用量
 * @param hasPricing 是否配了单价（折算金额的前提）
 * @param streamJson shell 适配器是否开了 stream-json（其它适配器传 true）
 */
export function diagnoseBudgetGate(opts: {
  limitUsd: number;
  canReportUsage: boolean;
  hasPricing: boolean;
  streamJson: boolean;
}): BudgetGateAvailability {
  // 不限 → 没有闸门是**对的**。不是缺陷，不该报警。
  if (!Number.isFinite(opts.limitUsd)) {
    return { available: false, reason: 'no_limit' };
  }

  // 适配器根本报不出运行中用量 → 拦不了。
  if (!opts.canReportUsage) {
    return {
      available: false,
      reason: 'not_measurable',
      cause: 'adapter_cannot_report_usage',
    };
  }

  // 能报 token、但没单价 → 折不成金额 → 拦不了。
  //
  // 注意这一条**排在 streamJson 之前**：没有单价的话，
  // 开 streamJson 也只是「知道烧了多少 token」，仍然不知道「花了多少钱」。
  if (!opts.hasPricing) {
    return { available: false, reason: 'not_measurable', cause: 'missing_pricing' };
  }

  // 能报用量、也有单价，但 shell 适配器没开 stream-json →
  // 运行中拿不到（`--output-format json` 只在最后吐整段）。
  if (!opts.streamJson) {
    return { available: false, reason: 'not_measurable', cause: 'stream_json_disabled' };
  }

  return { available: true };
}

/**
 * 把「运行中没有闸门」渲染成人能看的话。
 *
 * 措辞要点（ZD-068）：
 *   1. **先说事实**：上限是多少、运行中没有闸门；
 *   2. **再说后果**：这个上限是「跑完后的复判」，不是「花到就停」；
 *   3. **最后说怎么补**：给出具体的一行配置，而不是「请检查配置」。
 *
 * 不说的话，人看到 `budgetLimitUsd: 6` 会以为「最多烧 6 美元」——
 * 而实测是 5 倍（$30.61）。这个落差必须**开跑前**就说清。
 */
export function budgetGateUnavailableMessage(opts: {
  sliceId: string;
  limitUsd: number;
  cause: BudgetGateCause;
  /** 适配器类型（给人看的，如 `claude-agent`）。 */
  adapterType?: string;
}): string[] {
  const limit = `$${opts.limitUsd.toFixed(2)}`;
  const lines: string[] = [
    `⚠️  ${opts.sliceId}：运行中**没有**预算闸门 —— 上限 ${limit} 只是跑完后的复判，不是「花到就停」。`,
  ];

  switch (opts.cause) {
    case 'missing_pricing':
      lines.push(
        '    原因：配置里没有 llm.pricing —— 运行中只能数 token，折不出金额，拦不了。',
        '    补法：在 .zelto/config.yaml 的 llm 段加定价（单价按你实际用的模型查）：',
        '',
        '      llm:',
        '        pricing:',
        '          <模型名>:',
        '            inputPer1k: 0.00027',
        '            outputPer1k: 0.0011',
      );
      break;
    case 'stream_json_disabled':
      lines.push(
        '    原因：agent 用的是 --output-format json（一次性输出），运行中拿不到用量。',
        '    补法：在 .zelto/config.yaml 的 agent 段加一行：',
        '',
        '      agent:',
        '        streamJson: true',
        '',
        '    （需要同时配好 llm.pricing，否则只数 token 仍然拦不了。）',
      );
      break;
    case 'adapter_cannot_report_usage':
      lines.push(
        `    原因：${opts.adapterType ?? '这个适配器'}报不出运行中的用量 —— 拦不了。`,
        '    补法：换一个支持运行中用量上报的适配器（claude-agent-sdk 原生支持）。',
      );
      break;
  }

  lines.push(
    '    不补也行 —— 只是这一轮 agent 可能远超上限（实测有跑到 5 倍的）。',
    '    超了之后切片会退回 frozen，产物通常还在 worktree 里，人工补跑 zelto gate 即可。',
  );

  return lines;
}
