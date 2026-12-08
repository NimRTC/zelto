// 合并命令的**参数解析** —— 与执行逻辑分开
//
// ── 为什么拆出来 ────────────────────────────────────────────────────────
//
// `merge.ts` 的主处理函数此前是**单个 863 行的闭包**（ADR-158 实施后）。
// 里面混着三件互不相干的事：
//
//   1. **参数解析** —— 哪些是切片 id、哪些是选项的值；
//   2. **拒绝记账与呈现** —— ADR-158 的 `refusals` 数组 + `merge.refused` 事件；
//   3. **合并编排** —— 签字门 → 归属解析 → 计划 → 执行。
//
// 三件事挤在一个函数里，于是：
//   - 「这个参数算不算切片 id」这条判据只有一处，但它埋在 800 行里 ——
//     谁改别处都不会注意到它；
//   - ADR-158 决策十那条纪律（「记账与呈现必须分开」）**看不出来**
//     —— 因为记账与呈现确实分开了，但它们和参数解析缠在一起。
//
// 拆开之后，每一份判据各自一处，且**都能单独测**。
//
// ── 为什么不改成「一个大函数拆成小函数」───────────────────────────────
//
// 因为这个闭包里的 `out`（输出收集器）、`events`（事件流）、
// `slices`（切片数据）是**共享状态**。拆成独立函数就要把它们
// 一路传下去 —— 参数列表会变成七八个，调用处比现在更难读。
//
// 真正能解耦的是**参数解析**与**拒绝记账**：它们各自是自洽的，
// 各自有明确的输入输出。
//
// C3：判定确定性 —— 只读 argv，纯计算，不触网、不调模型。

/** 带值的选项 —— 它们的值**不是**切片 id，必须从 ids 里排除。 */
export const MERGE_VALUE_OPTIONS = ['--strategy', '--target', '--plan', '--depends-on'];

/** 子命令名 —— 也不是切片 id。 */
export const MERGE_SUBCOMMANDS = ['plan', 'stash'];

export interface MergeArgs {
  /** 切片 id（已排除选项、子命令名与选项的值） */
  ids: string[];
  /** `zelto merge plan`（只看计划，不执行） */
  isPlanOnly: boolean;
  /** `zelto merge stash`（暂存挡路改动） */
  isStashOnly: boolean;
  /** `--json` —— 结构化输出（ADR-147 决策十二） */
  asJson: boolean;
  /** `--dry-run` —— 预览，不执行 */
  isDryRun: boolean;
  /** `--push` —— 合并后推送当前分支 */
  doPush: boolean;
  /** `--strategy <s>` —— 策略覆盖 */
  strategyOverride: string | undefined;
  /** `--target <branch>` —— 显式指定合并目标（ADR-056 §3.2） */
  targetOverride: string | null;
  /** `--plan <id>` —— 归属解析命中多个计划时消歧（ADR-056 §3.2） */
  planArg: string | null;
}

/**
 * 解析 `zelto merge` 的参数。
 *
 * ── 判据「什么算切片 id」为什么要这么写 ──────────────────────────────
 *
 * 一个朴素的实现是「排除以 `--` 开头的」—— 但那只排除了**选项本身**，
 * 没排除**选项的值**。于是：
 *
 *     zelto merge slice-a --target version/v2
 *
 * 的 ids 会变成 `['slice-a', 'version/v2']` ——
 * 「version/v2」被当成切片 id，合并时报「Slice(s) not found: version/v2」。
 *
 * 所以判据是**三段**：
 *   1. 以 `--` 开头 → 是选项，不是 id；
 *   2. 是子命令名（`plan` / `stash`）→ 不是 id；
 *   3. **前一个参数是带值选项** → 这个是它的值，不是 id。
 */
export function parseMergeArgs(args: string[]): MergeArgs {
  const ids = args.filter((a, i) => {
    if (a.startsWith('--')) return false;
    if (MERGE_SUBCOMMANDS.includes(a)) return false;
    const prev = args[i - 1];
    if (prev && MERGE_VALUE_OPTIONS.includes(prev)) return false;
    return true;
  });

  const strategyIdx = args.indexOf('--strategy');
  const targetIdx = args.indexOf('--target');
  const planIdx = args.indexOf('--plan');

  return {
    ids,
    isPlanOnly: args[0] === 'plan',
    isStashOnly: args[0] === 'stash',
    asJson: args.includes('--json'),
    isDryRun: args.includes('--dry-run'),
    doPush: args.includes('--push'),
    strategyOverride:
      strategyIdx >= 0 && strategyIdx + 1 < args.length ? args[strategyIdx + 1] : undefined,
    targetOverride: targetIdx >= 0 && targetIdx + 1 < args.length ? args[targetIdx + 1] : null,
    planArg: planIdx >= 0 && planIdx + 1 < args.length ? args[planIdx + 1] : null,
  };
}
