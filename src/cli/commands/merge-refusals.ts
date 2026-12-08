// 合并的**拒绝记账与呈现** —— ADR-158 的那一半
//
// ── 为什么拆出来 ────────────────────────────────────────────────────────
//
// ADR-158 决策十有一条纪律：
//
//   **记账与呈现必须分开** —— 记账（`refusals` 数组 + `merge.refused` 事件）
//   **无条件**做；呈现（人话怎么写、`--json` 怎么打）由各调用点自己决定。
//
// 原来这条纪律靠「每个拒绝点都手写一遍 `await refuse(...)` +
// `if (asJson) {...} else {...}`」来落实。后果是：
//
//   - **每个拒绝点重复两遍**「JSON 模式打 JSON / 人话模式渲染」；
//   - 有几处**漏了** —— 初版里 `_fail()` 这个辅助函数被定义但**从未调用**
//     （那是「人话模式也要能记账」的半成品残留）；
//   - 「两种模式同一套记账」这条纪律**看不出来** —— 它散在 17 个拒绝点里，
//     靠人记住每个都写对了。
//
// 拆出来之后：**记账只有一处**（`refuse()`），呈现只有一处（`render()`），
// 纪律变成**结构上**的事，而不是靠人记得。
//
// ── 为什么不把判定搬到 core ───────────────────────────────────────────
//
// 判定（码表、归因、人话、修法）**已经在** `core/merge/refusal.ts` 里
// （ADR-158 决策七）。这里只是**调用点**的记账与呈现 ——
// 它要碰 `events`（写事件）与输出模式，属于 CLI 侧的事。
//
// C3：判定确定性 —— 码表与归因在 core 里，纯计算；
//     这里只做记账与呈现，不判定「该不该拒」。
// C4：每个动作写 append-only 事件 —— `refuse()` 无条件写 `merge.refused`。

import {
  buildRefusal,
  formatRefusals,
  type MergeRefusal,
  type RefusalCode,
} from '../../core/merge/refusal.js';
import { type MergeOutput, printMergeJson } from './merge-output.js';

/** 事件流里写 `merge.refused` 的那一份（`shared.ts` 的单例）。 */
export interface RefusalEventSink {
  append(
    sliceId: string,
    type: string,
    actor: string,
    payload: Record<string, unknown>,
  ): Promise<unknown>;
}

/** 拒绝记账器 —— 一次合并里所有拒绝都记在这里。 */
export interface RefusalLedger {
  /**
   * 记一条拒绝（**无条件**记账 + 写事件），返回退出码。
   *
   * 只记账、**不呈现** —— 用于「同一批里逐片记多条」的场合
   * （每片一个码，呈现在最后统一做）。
   */
  refuse(
    code: RefusalCode,
    context?: Parameters<typeof buildRefusal>[1],
    extra?: { files?: string[] },
  ): Promise<number>;
  /**
   * 记完并**按输出模式呈现**。
   *
   * @param humanLines 补充上下文（各处的现场信息）—— **不取代**按码渲染
   */
  refuseAndPrint(
    code: RefusalCode,
    context?: Parameters<typeof buildRefusal>[1],
    extra?: { files?: string[] },
    humanLines?: string[],
  ): Promise<number>;
  /** 已记账的拒绝（`out.result.refusals`） */
  readonly refusals: MergeRefusal[];
  /**
   * 按码渲染成人话（人话模式用）。
   *
   * @param humanLines 补充上下文 —— **不取代**按码渲染
   */
  render(humanLines?: string[]): void;
  /**
   * 按输出模式呈现**已记账**的拒绝集合。
   *
   * JSON 模式 → 打 JSON；人话模式 → 按码渲染。
   *
   * @param humanLines 人话模式下的补充上下文
   * @param jsonMessages JSON 模式下要进 `messages` 数组的补充行
   *   （人话模式下这些行**不进** messages —— 它们直接打到 stderr）
   */
  present(humanLines?: string[], jsonMessages?: string[]): void;
}

/**
 * 造一个拒绝记账器。
 *
 * @param out 输出收集器（`createMergeOutput` 的产物）
 * @param events 事件流
 * @param asJson 输出模式 —— 决定「呈现」走哪条路
 */
export function createRefusalLedger(
  out: MergeOutput,
  events: RefusalEventSink,
  asJson: boolean,
): RefusalLedger {
  /**
   * 记一条拒绝并返回退出码（ADR-158）。
   *
   * **为什么每条拒绝都要走这里**：分类（actor）、人话、修法、
   * 一键修全在 `core/merge/refusal.ts` 收口 —— 调用方只报**事实**。
   * 若各处分头写 `out.result.error = ...`，那条链会重新长出来
   * （自由文本 → 驾驶舱只能解析人话），而那正是 ADR-147 决策十二
   * 要消除的东西。
   *
   * **同时写 `merge.refused` 事件**（ADR-158 决策六）：
   * 合并被拒也是一个**动作** —— C4 要求每个动作写 append-only 事件。
   * 今天它不写事件是**漏**，不是「不需要」：
   * 事后审计翻事件流，看到的是「这个切片签了字，但没有任何合并记录」，
   * 人分不清它是「合过但记录丢了」还是「压根没合过」。**追溯链断在这里**。
   */
  const refuse = async (
    code: RefusalCode,
    context: Parameters<typeof buildRefusal>[1] = {},
    extra: { files?: string[] } = {},
  ): Promise<number> => {
    const refusal: MergeRefusal = buildRefusal(code, context, extra);
    out.result.refusals.push(refusal);
    out.result.error = refusal.message;
    await events.append(context.sliceId ?? 'merge', 'merge.refused', 'zelto', {
      code: refusal.code,
      actor: refusal.actor,
      sliceId: refusal.sliceId ?? null,
      target: context.target ?? out.result.targetLabel ?? null,
      remedy: refusal.remedy ?? null,
      message: refusal.message,
      files: refusal.files ?? null,
    });
    return 1;
  };

  /**
   * 按码渲染成人话（ADR-158 决策七）。
   *
   * **为什么不各自写人话**：各处各写一句 = D-11 的同款病
   * （同一结论两处产出，且可能不一致）。人话会变，码不会 ——
   * 所以人话从码渲染，码才是契约。
   *
   * @param humanLines 补充上下文（各处的现场信息）—— **不取代**按码渲染
   */
  const render = (humanLines?: string[]): void => {
    const rendered = formatRefusals(out.result.refusals);
    for (const l of rendered) console.error(l);
    if (humanLines && humanLines.length > 0) {
      console.error('');
      for (const l of humanLines) console.error(l);
    }
  };

  /**
   * 按输出模式呈现**已记账**的拒绝集合。
   *
   * JSON 模式 → 打 JSON；人话模式 → 按码渲染。
   */
  const present = (humanLines?: string[], jsonMessages?: string[]): void => {
    if (asJson) {
      // JSON 模式的补充行进 `messages` —— 不打进 stdout（会污染 JSON 解析），
      // 但**不丢**（ADR-147 决策十二：人话收进 messages，不丢信息）。
      for (const l of jsonMessages ?? []) out.result.messages.push(l);
      printMergeJson(out.result);
    } else {
      render(humanLines);
    }
  };

  /**
   * 拒绝并返回退出码 —— **两种输出模式同一套记账**。
   *
   * **为什么不把 `refuse()` 嵌在 `if (asJson)` 里**：
   * 那样写的话，人话模式（默认）走的是另一条分支 ——
   * 那里既不往 `refusals` 里记，也不写 `merge.refused` 事件。
   *
   * 那不是「人话模式不需要分类」，而是**追溯链断在这里**：
   * C4 说每个动作写 append-only 事件，而「合并被拒」是绝大多数人
   * 实际遇到的路径 —— 人话模式下它**一个字都不留**。
   * 事后审计看到的是「这个切片签了字，但没有任何合并记录」，
   * 人分不清它是「合过但记录丢了」还是「压根没合过」。
   *
   * **所以记账与呈现分开**：
   * 记账（`refusals` 数组 + 事件）**无条件**做；
   * 呈现（人话怎么写、`--json` 怎么打）由各调用点自己决定。
   */
  const refuseAndPrint = async (
    code: RefusalCode,
    context: Parameters<typeof buildRefusal>[1] = {},
    extra: { files?: string[] } = {},
    humanLines?: string[],
  ): Promise<number> => {
    // 无条件记账 —— 两种模式都要留痕（C4）。
    const exit = await refuse(code, context, extra);
    present(humanLines);
    return exit;
  };

  return {
    refuse,
    refuseAndPrint,
    refusals: out.result.refusals,
    render,
    present,
  };
}
