// 架构偏离的**归因**（ADR-173）—— 这条偏离是版本自己做的，还是主干本来就有的？
//
// 交付门（`zelto version deliver`）判的是「这个版本的整体架构偏离」。
// 但版本分支的树上同时有两种东西：
//   1. 这个版本自己的切片写出来的代码；
//   2. 追主干时合进来的主干历史。
// 护栏看合并后的结果，两者在它眼里没有区别 —— 于是主干上早就存在的偏离
// 会把一个什么错都没做的版本拦住（实测 ZD-065 / nimrtc-v14 v6）。
//
// 本文只做**归因**，不改**定级**：`own` 走原来的判定，`inherited` 不拦但必须可见。
//
// C1: 只读 git，不写状态
// C3: 判据是纯比较（git 本地只读查询 + 字符串集合），不调模型、不触网
// C2: core/ 内，只用 Node 内置 + core/git

import { type RangeChangeVerdict, rangeChangedPaths } from '../git/facts.js';
import type { Deviation } from './types.js';

/**
 * 一条偏离的归属。
 *
 * - `own`：这个版本改过产生它的文件（或**判不了**）
 * - `inherited`：产生它的文件全部没被这个版本碰过 —— 是主干带来的
 */
export type DeviationOrigin = 'own' | 'inherited';

/** 一条偏离 + 它的归属 */
export interface AttributedDeviation {
  deviation: Deviation;
  origin: DeviationOrigin;
  /** 判 `inherited` / 判不了时的说明（给人看）；`own` 且证据齐全时为 null */
  reason: string | null;
}

/** 归因用的锚点：两个**钉住的提交** */
export interface AttributionAnchor {
  /** 版本分支的 tip（`version/<label>` 的提交） */
  versionTip: string;
  /** 交付当时的主干 tip（**钉住**，不是移动的 `main`） */
  trunkTip: string;
}

/** 归因结论 */
export interface AttributionResult {
  /** 逐条带归属的偏离（顺序与输入一致） */
  items: AttributedDeviation[];
  /** 其中判为 inherited 的（便于事件与展示） */
  inherited: Deviation[];
  /** 判不了的条数（归因时 git 查询失败 / 锚点不可信） */
  undeterminable: number;
  /** 锚点本身可用吗（拿不到锚点时整批都只能判 own） */
  anchorUsable: boolean;
}

/**
 * 把一组偏离按「谁改的」归因。
 *
 * ── 判据（ADR-173 §2.1）────────────────────────────────────────────────
 *
 * 一条偏离归因到版本，当且仅当**产生它的文件里有文件是这个版本改过的**：
 *
 *     F(dev) = dev.evidenceFiles
 *     归因 = inherited  当且仅当  F(dev) 非空 且 区间内 F(dev) 一个都没被改过
 *     归因 = own        其它一切情况
 *
 * ── fail closed 的三处 ────────────────────────────────────────────────
 *
 * 1. **没有锚点** → 全部 `own`（判不了不能放行，ADR-156 / ADR-157）
 * 2. **`evidenceFiles` 为空** → `own`（`missing_dependency` 这类没有代码可查，
 *    不能因为「找不到文件」就判成 inherited）
 * 3. **git 查询失败 / 锚点不是有效提交** → `own`
 *
 * ── 设计漂移（ADR-173 §5 问题 1）────────────────────────────────────────
 *
 * 设计改了（模块路径 / 层归属 / 依赖声明），同一条边可能从「已声明」变「未声明」。
 * 设计文件住在 `.zelto/design/<id>.json`，实测**被 gitignore**（nimrtc：`.zelto/`），
 * 版本区间里查不到它 —— 于是「设计文件也没被改过」这个检查会永远判「没改过」，
 * 把设计造成的偏离误判成 inherited。判不了就当 own：
 * `designFile` 不可查时一律按 own 处理，只在它确实可查且没被改动时才算 inherited。
 */
export function attributeDeviations(
  deviations: Deviation[],
  anchor: AttributionAnchor | null,
  repoRoot: string,
  options?: {
    /** 设计文件的仓库相对路径；不传 = 按「不可查」处理（判 own） */
    designFile?: string | null;
    /** 工作树里有未提交改动的路径；命中的偏离一律判 own（fail closed） */
    dirtyPaths?: ReadonlySet<string>;
  },
): AttributionResult {
  const anchorUsable =
    anchor !== null && anchor.versionTip.length > 0 && anchor.trunkTip.length > 0;

  if (!anchorUsable) {
    return {
      items: deviations.map((d) => ({
        deviation: d,
        origin: 'own' as const,
        reason: '拿不到锚点（版本 tip / 主干 tip），判不了 —— 按 own 处理',
      })),
      inherited: [],
      undeterminable: deviations.length,
      anchorUsable: false,
    };
  }

  const designFile = options?.designFile?.trim() || null;
  // 逐条独立判定：每条偏离的文件集不同，且必须能分别解释「为什么是这个结论」。
  const verdictCache = new Map<string, RangeChangeVerdict>();

  const items: AttributedDeviation[] = deviations.map((dev) => {
    const files = dev.evidenceFiles;
    if (files.length === 0) {
      return {
        deviation: dev,
        origin: 'own' as const,
        reason: '这条偏离不带产生文件（缺失类）—— 判不了，按 own 处理',
      };
    }

    const key = [...files].sort().join('\0');
    let verdict = verdictCache.get(key);
    let reason: string | null = null;
    if (verdict === undefined) {
      const res = rangeChangedPaths(
        anchor.versionTip,
        anchor.trunkTip,
        files,
        repoRoot,
        options?.dirtyPaths,
      );
      verdict = res.verdict;
      reason = res.reason;
      verdictCache.set(key, verdict);
    }

    if (verdict !== 'untouched') {
      // changed → own（版本改过）；undeterminable → own（判不了）
      return {
        deviation: dev,
        origin: 'own' as const,
        reason: verdict === 'undeterminable' ? (reason ?? '判不了，按 own 处理') : null,
      };
    }

    // 到这里：版本没碰过这些文件。还要排除「设计改了口径」这一种情况。
    if (designFile !== null) {
      const designRes = rangeChangedPaths(
        anchor.versionTip,
        anchor.trunkTip,
        [designFile],
        repoRoot,
        options?.dirtyPaths,
      );
      if (designRes.verdict !== 'untouched') {
        return {
          deviation: dev,
          origin: 'own' as const,
          reason:
            designRes.verdict === 'changed'
              ? `设计文件 ${designFile} 是本版本改的（判定口径变了）`
              : `设计文件归因判不了（${designRes.reason ?? '未知'}）—— 按 own 处理`,
        };
      }
    }

    return {
      deviation: dev,
      origin: 'inherited' as const,
      reason: `产生它的文件本版本一个都没改过（${files.length} 个文件）`,
    };
  });

  return {
    items,
    inherited: items.filter((i) => i.origin === 'inherited').map((i) => i.deviation),
    undeterminable: items.filter((i) => i.origin === 'own' && i.reason !== null).length,
    anchorUsable: true,
  };
}
