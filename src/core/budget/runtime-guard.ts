// 运行中预算拦截（ZD-007）
//
// 病灶（nimrtc v1.4，2026-11-20）：一轮烧了 $5.86（上限 $1.00），
// 产物其实做完了，但因为超预算**没进门禁**，切片卡在 frozen。
// 更糟的是「预算耗尽」这个停机分类**误导人** —— 它看起来像「agent 跑砸了」，
// 实际是「agent 跑成了但超了闸门」，人第一反应是重跑 → 再烧一遍。
//
// 根因：`checkBudget` 只在**起跑前**调一次，跑完后由 `settleRunCost`
// 记账时复判 —— **运行期间没有任何地方查预算**。
// 于是 agent 想烧多少烧多少，闸门形同虚设。
//
// 本模块提供**可中断点**：运行期间定期查花费，超了就停手。
//
// C2：本文件属于 core/，只用 Node 内置。
// C3：确定性 —— 不调模型、不触网，只读文件 + 纯计算。

/**
 * 一次预算检查的结论。
 *
 * 为什么不是布尔：三种状态必须分开（与 `CostMeasurement` 同一原则）——
 * - `ok` —— 没超，继续跑
 * - `exceeded` —— 超了，**停手**
 * - `unknown` —— **测不到**花费（适配器报不出运行中用量）
 *   → **不判定超支**，继续跑。
 *
 * `unknown` 合并进「ok」是最容易犯的错：把「测不到」当成「没花钱」，
 * 预算闸门就成了假闸门 —— 恰恰是 ZD-007 要修的那个病。
 */
export type BudgetCheckResult =
  | { status: 'ok'; spentUsd: number; limitUsd: number }
  | {
      /** 软阈值告警（ZD-068）—— **只告警，不停手** */
      status: 'warning';
      spentUsd: number;
      limitUsd: number;
      /** 软阈值比例（0.8 = 80%） */
      threshold: number;
    }
  | { status: 'exceeded'; spentUsd: number; limitUsd: number }
  | { status: 'unknown'; spentUsd: null; limitUsd: number };

/**
 * 运行中预算检查器。
 *
 * 职责：给一个**正在跑**的 agent 会话定期查花费，超了就喊停。
 *
 * 花费从哪来：适配器的 `getLiveUsage`（运行中累计用量）。
 * 拿不到 → `unknown` → 不判定超支（但这意味着**这个切片没有运行中闸门**，
 * 只能靠起跑前那次检查与跑完后的复判兜底 —— 所以拿不到时值得提醒人）。
 */
export class RuntimeBudgetGuard {
  /**
   * @param limitUsd 上限（美元）。`Infinity` = 不限 → 永远不判超支。
   * @param readLiveUsage 读运行中累计用量的回调。返回 null = 测不到。
   * @param warnThreshold 软阈值比例（默认 0.8 = 80%）。**只告警，不停手**。
   */
  constructor(
    private readonly limitUsd: number,
    private readonly readLiveUsage: () => { costUsd: number } | null,
    private readonly warnThreshold: number = DEFAULT_WARN_THRESHOLD,
  ) {}

  /**
   * 上限是否「不限」。
   *
   * 不限时**不做检查** —— 没有上限就没有闸门，
   * 白花一次 IO 还会给人「有闸门在管」的错觉。
   */
  get enabled(): boolean {
    return Number.isFinite(this.limitUsd);
  }

  /**
   * 软阈值比例（0.8 = 80%）。
   *
   * 传进来的值会被**夹到 (0, 1]**：0 或负数会让「告警」变成「立刻告警」，
   * > 1 则永远不告警（等于关掉）。两个都要夹住。
   */
  get warnRatio(): number {
    if (!Number.isFinite(this.warnThreshold)) return DEFAULT_WARN_THRESHOLD;
    if (this.warnThreshold <= 0 || this.warnThreshold > 1) return DEFAULT_WARN_THRESHOLD;
    return this.warnThreshold;
  }

  /**
   * 查一次预算。
   *
   * 不抛异常 —— 查不到 / 读失败 → `unknown`（不判定超支）。
   * 预算闸门读失败不该把 agent 停掉：那是「测不到」，不是「超支」。
   */
  check(): BudgetCheckResult {
    if (!this.enabled) {
      return { status: 'ok', spentUsd: 0, limitUsd: this.limitUsd };
    }

    let usage: { costUsd: number } | null;
    try {
      usage = this.readLiveUsage();
    } catch {
      return { status: 'unknown', spentUsd: null, limitUsd: this.limitUsd };
    }

    if (!usage) {
      return { status: 'unknown', spentUsd: null, limitUsd: this.limitUsd };
    }

    const spentUsd = usage.costUsd;
    if (!Number.isFinite(spentUsd) || spentUsd < 0) {
      // 数据坏了 —— 按「测不到」处理，不拿它判超支。
      return { status: 'unknown', spentUsd: null, limitUsd: this.limitUsd };
    }

    if (spentUsd >= this.limitUsd) {
      return { status: 'exceeded', spentUsd, limitUsd: this.limitUsd };
    }

    // 软阈值：接近上限了，**说一声**（不停手）。
    //
    // 病灶（实测 R4：$15.34 / 上限 $6.00）：等到超限才叫停，
    // 人已经花掉了 2.5 倍的钱 —— 叫停只挡住「继续烧」，挡不住「已烧的」。
    //
    // 判据是**比例**（spent / limit），不是绝对金额 ——
    // 上限 $1 与上限 $100 的「接近」是不同的比例。
    const ratio = this.warnRatio;
    if (spentUsd >= this.limitUsd * ratio) {
      return { status: 'warning', spentUsd, limitUsd: this.limitUsd, threshold: ratio };
    }

    return { status: 'ok', spentUsd, limitUsd: this.limitUsd };
  }
}

/**
 * 软阈值的默认比例（80%）。
 *
 * 为什么是 80% 而不是 90%：
 *   90% 时留给「收手」的时间太少 —— agent 在 90% 那一刻才知道，
 *   而闸门的轮询间隔本身就是分钟级（`RUN_WATCHDOG_INTERVAL_MS`）。
 *   80% 给了至少两轮轮询的余量。
 */
export const DEFAULT_WARN_THRESHOLD = 0.8;

/**
 * 把「超预算」判据抽成一个纯函数（便于测，也便于两处共用同一口径）。
 *
 * @param spentUsd 已花费（null = 测不到）
 * @param limitUsd 上限（Infinity = 不限）
 */
export function isOverBudget(spentUsd: number | null, limitUsd: number): boolean {
  if (!Number.isFinite(limitUsd)) return false; // 不限 → 没有闸门
  if (spentUsd === null) return false; // 测不到 → 不判定超支
  if (!Number.isFinite(spentUsd) || spentUsd < 0) return false;
  return spentUsd >= limitUsd;
}

/**
 * 超预算时给人和 agent 看的话。
 *
 * 措辞要点：**说清是「闸门拦下的」而不是「跑砸了」**（ZD-007 的病灶之一）。
 * 人看到「预算耗尽」的第一反应是「agent 跑砸了，重跑」→ 再烧一遍。
 * 所以这里明说：产物可能已经在盘上，重跑只会再烧一遍钱。
 */
export function budgetInterceptionMessage(opts: {
  sliceId: string;
  spentUsd: number;
  limitUsd: number;
}): string {
  return [
    `⛔ 预算闸门：切片 ${opts.sliceId} 已花 $${opts.spentUsd.toFixed(4)}，` +
      `超过上限 $${opts.limitUsd.toFixed(4)} —— 已叫停 agent。`,
    '   注意：这不是「agent 跑砸了」，是「闸门在运行中拦下的」。',
    '   产物可能已经写在 worktree 里 —— 先看现场，别直接重跑（重跑会再烧一遍钱）。',
    '   要放行就调高 budgetLimitUsd（或设为 0 = 不限）再重跑。',
  ].join('\n');
}

/**
 * 软阈值告警的话（ZD-068）。
 *
 * 措辞要点（三条，缺一条就白说）：
 *   1. **说清这是告警不是拦截** —— 人看到「预算」两个字就以为被停了；
 *   2. **说清还能烧多少** —— 「已经 80%」不给出还剩多少，
 *      人没法判断「要不要现在收手」；
 *   3. **给出行动方向** —— 该做什么（收手 / 调上限 / 接受超出）。
 */
export function budgetWarningMessage(opts: {
  sliceId: string;
  spentUsd: number;
  limitUsd: number;
  threshold: number;
}): string {
  const pct = Math.round(opts.threshold * 100);
  const remaining = Math.max(0, opts.limitUsd - opts.spentUsd);
  return [
    `⚠️ 预算软阈值：切片 ${opts.sliceId} 已花 $${opts.spentUsd.toFixed(4)} / 上限 $${opts.limitUsd.toFixed(4)}` +
      `（达到 ${pct}%）。`,
    `   这**不是拦截** —— agent 还在跑，但只剩 $${remaining.toFixed(4)} 的额度。`,
    '   建议：该做的先收手（产物通常已经在 worktree 里），或调高 budgetLimitUsd 后重跑。',
    '   硬闸门还在 —— 花到上限仍会被叫停。',
  ].join('\n');
}
