// 切片状态相关的待办事实 —— CLI 与 Web 驾驶舱共用
//
// 三类事实都只依赖「切片状态文件 + 版本计划文件」：
//
// | 事实 | 判据 | 为什么是待办 |
// |---|---|---|
// | 版本级 | 一版的片全完成了 → 交付；这版有停机 → 看状态 | 整版的进度人看不到 |
// | 自动恢复过 | `stall.autoResolved >= maxRetries` 且没停机 | 重试预算耗尽，下次失败就停机 |
// | 长跑 | running 超过 10 分钟 | 可能卡住了 —— 只在没别的事时才浮上来 |
//
// 为什么搬进 core：以前这些判据写在 CLI 层，Web 驾驶舱看不到它们。
// 驾驶舱首屏说「一切正常」而 CLI 说「有三片该看一眼」——
// 两处各说各话（D-11 的老形状）。
//
// C3：只读文件，不调模型、不触网。

import { isTerminalState } from '../slice/state.js';
import type { SliceData } from '../slice/store.js';
import { branchOfVersion, readVersionPlans } from '../version/branch.js';
import type { PendingFact } from './types.js';

/** 长跑阈值（分钟）—— 与 `zelto dashboard` 一致。 */
export const LONG_RUNNING_MINUTES = 10;

/**
 * 版本分支是否存在（git 事实）。
 *
 * 由调用方注入 —— `core/pending/` 不认识全局单例，
 * 也不该自己去跑 git（Web 驾驶舱多根，repoRoot 各不相同）。
 *
 * 缺省 = 一律认为存在（保守：宁可多列一条待办，也不漏）。
 */
export type VersionBranchExists = (branch: string) => boolean;

/**
 * 版本级待办 —— 一版的片都做完了 → 该交付；这版有停机 → 该看状态。
 *
 * 判据来自版本计划文件（`.zelto/versions/*.json`）里的版本状态与成员切片。
 * **不自己重算「这版做完了」** —— 那是版本计划的语义，
 * 这里只把已经算好的状态翻译成一条待办。
 *
 * ── 为什么必须看 `version.status`（实测 2026-11-30）───────────────────
 *
 * 原来只按「片都 completed 了吗」判定。可切片状态是**跨版本累积**的：
 * 一版交付完、片还是 completed —— 于是**已交付的版本**被反复列为
 * 「交付这一版」。实测 18 条版本待办全部指向已交付/已集成的版本：
 *
 *     $ zelto version deliver v3
 *     INVALID_STATE: Version "v3" is delivered. Must be "in_progress" to deliver.
 *
 * 人照建议敲下去只会撞错。待办是「该你做什么」，**不是**「这版做完了」。
 *
 * 所以按状态分流：
 *   - `integrated`  → 切片都进了版本分支、版本级验收也过了，只差**合入主干**
 *                     （`zelto version deliver` 的终点就是 integrated，
 *                      ADR-056 §3.5：delivered 只能由 ship 给）
 *   - `in_progress` → 还没验收；片都做完了才提示交付，否则看状态
 *   - `planned`     → 还没开始（有停机才值得一提）
 *   - `delivered`   → 已经进了主干 —— **不是待办**，不列
 *
 * ── 为什么命令必须带 `--plan` ─────────────────────────────────────────
 *
 * 多个计划里都可能有 `v1`。`zelto version deliver v1` 不给 `--plan` 时
 * 落到 `confirmed[0]`（ai-pipeline.ts 的缺省）—— 很可能是**别的计划**的 v1。
 * 待办给的命令必须**点得出是哪一版**，照抄就能跑对。
 */
export async function collectVersionTodos(
  versionsDir: string,
  sliceStates: Map<string, string>,
  /** 版本分支存不存在（git 事实）—— 缺省一律认为存在 */
  branchExists: VersionBranchExists = () => true,
): Promise<PendingFact[]> {
  const out: PendingFact[] = [];
  const plans = readVersionPlans(versionsDir);

  for (const plan of plans) {
    for (const version of plan.versions) {
      // 已进主干（delivered）—— 既不用交付也不用 ship，不是待办。
      if (version.status === 'delivered') continue;

      const total = version.slices.length;
      if (total === 0) continue;

      const done = version.slices.filter((s) => sliceStates.get(s.id) === 'completed').length;
      const stalled = version.slices.filter((s) => {
        const st = sliceStates.get(s.id);
        return st !== undefined && st !== 'completed' && st !== 'abandoned';
      }).length;

      // `--plan` 必须带上：多计划共用 v1/v2 标签，不带就是靠缺省蒙一个。
      // 先版本、后计划 —— 与 `zelto version <sub> <label> [--plan <id>]` 的参数顺序一致。
      const withPlan = (sub: string) => `zelto version ${sub} ${version.version} --plan ${plan.id}`;

      // 版本分支存不存在 —— 不存在的话 `ship` 直接 NOT_FOUND（实测 2026-11-30：
      // `zelto version ship v1` 报「版本分支 "version/v1" 不存在 —— 先跑
      // zelto version start v1」）。这时该先 adopt 补建分支。
      const branch = branchOfVersion(version);
      const hasBranch = branchExists(branch);

      if (version.status === 'integrated') {
        if (!hasBranch) {
          // 版本分支没了 —— 先补建，再合入主干。
          out.push({
            id: `${plan.id}/${version.version}`,
            title: `${version.version} · ${plan.title}`,
            prepare: '补建版本分支',
            action: withPlan('adopt'),
            reason: `版本分支 ${branch} 不存在 —— ship 需要它（先补建，再合入主干）`,
            versionPlanId: plan.id,
            versionLabel: version.version,
            versionAction: 'adopt',
          });
          continue;
        }
        // 版本分支验过、只差合入主干 —— ship 才是这一步的命令。
        out.push({
          id: `${plan.id}/${version.version}`,
          title: `${version.version} · ${plan.title}`,
          prepare: '合入主干',
          action: withPlan('ship'),
          reason: `版本级验收已过（integrated），还差合入主干`,
          versionPlanId: plan.id,
          versionLabel: version.version,
          versionAction: 'ship',
        });
      } else if (done === total) {
        // deliver 的前置条件是 `in_progress`（ADR-056 §3.5）——
        // `planned` 的版本不能直接交付（还没开工）。
        if (version.status !== 'in_progress') continue;
        out.push({
          id: `${plan.id}/${version.version}`,
          title: `${version.version} · ${plan.title}`,
          prepare: '交付这一版',
          action: withPlan('deliver'),
          reason: `全部 ${total} 片已完成`,
          versionPlanId: plan.id,
          versionLabel: version.version,
          versionAction: 'deliver',
        });
      } else if (stalled > 0) {
        out.push({
          id: `${plan.id}/${version.version}`,
          title: `${version.version} · ${plan.title}`,
          prepare: '看这一版的状态',
          action: withPlan('status'),
          reason: `${done}/${total} 完成，${stalled} 片还没做完`,
          versionPlanId: plan.id,
          versionLabel: version.version,
          versionAction: 'status',
        });
      }
    }
  }
  return out;
}
/**
 * 自动恢复过的片 —— 有自愈历史，**且重试预算已耗尽**，值得人瞄一眼。
 *
 * 为什么不是「自愈过就报」：`stall.autoResolved` 不会自动清零
 * （只有人显式 `zelto resume --reset-retry` 才归零），于是「自愈过一次」
 * 会在待办里挂到天荒地老 —— 切片合并了它还挂着，且这一行没有任何可做的动作。
 *
 * 只在预算耗尽（`autoResolved >= maxRetries`）时报：
 * 此时下一次失败就会直接停机，人确实需要看一眼。
 * 预算没耗尽的自愈历史在 `zelto stall <id>` 详情里可见，不必占待办。
 */
export function collectAutoResolved(
  slices: Iterable<SliceData>,
  maxRetries: number = 2,
): PendingFact[] {
  const out: PendingFact[] = [];
  for (const slice of slices) {
    if (slice.stall.autoResolved < maxRetries) continue;
    if (slice.stall.class !== null) continue; // 已经停机 → 走「停机」那条
    if (isTerminalState(slice.state)) continue; // 已经做完/放弃 → 没活可做
    out.push({
      id: slice.id,
      title: slice.title,
      prepare: '重试预算耗尽（自愈过多次）',
      action: `zelto resume ${slice.id} --reset-retry`,
      reason: `自动恢复 ${slice.stall.autoResolved}/${maxRetries} 次 —— 重跑后第一次失败就会停机`,
      at: slice.updatedAt,
    });
  }
  return out;
}

/** 跑很久的片 —— 超过阈值就值得人瞄一眼。 */
export function collectLongRunning(
  slices: Iterable<SliceData>,
  now: number = Date.now(),
): PendingFact[] {
  const out: PendingFact[] = [];
  for (const slice of slices) {
    if (slice.state !== 'running') continue;
    if (!slice.updatedAt) continue;
    const elapsed = Math.floor((now - new Date(slice.updatedAt).getTime()) / 60000);
    if (elapsed <= LONG_RUNNING_MINUTES) continue;
    out.push({
      id: slice.id,
      title: slice.title,
      prepare: '看看还在不在跑',
      action: `zelto stall ${slice.id}`,
      reason: `已跑 ${elapsed} 分钟`,
      at: slice.updatedAt,
    });
  }
  return out;
}
