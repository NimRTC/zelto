// 追认的证据判定（ADR-148）
//
// ## 为什么这个模块存在
//
// 「代码已经落地、但治理记录停在 `draft`」是一个**类别**，不是一个切片：
//
// - 开发中途改了主意，直接把代码合进主干，切片就没人管了；
// - 老项目迁移到 zelto 时，历史代码全在，追溯记录是空的；
// - agent 跑完但 CLI 崩了 —— 代码在 worktree 里，状态停在 `running`。
//
// 这三类形状的共同点：**产物的真实存在有客观证据（git 事实），
// 而治理记录没跟上**。
//
// zelto 现在对这类情况**没有任何出口** —— 人只能 `zelto abandon`
// （丢掉追溯）或手工改状态文件（绕过事件流，违反 C4）。
//
// ## 这个模块只回答一个问题
//
// **「这片切片的产物，真的在它该在的地方吗？」**
//
// 判据全部来自 git 事实与文件状态，不调模型、不触网（C3）。
// 编排（状态迁移 + 写事件）在 `core/lifecycle/retro.ts`。
//
// C2：core/ 内，不依赖 adapters/，只用 Node 内置。

import { verifyArtifactsWithTree, type RefTree } from '../git/facts.js';
import type { SliceData } from '../slice/store.js';
import type { SliceState } from '../slice/state.js';

/** 追认的证据判定结果。 */
export interface RetroEvidence {
  /** 能不能追认 */
  ok: boolean;
  /** 产物该在的 ref（`HEAD` / `refs/heads/version/vN` / tag） */
  target: string;
  /** 已就位的写集路径 */
  satisfied: string[];
  /** 缺失的写集路径（正常为空） */
  missing: string[];
  /** 阻断项（人话） */
  blocking: string[];
  /** 提示项（不阻断） */
  advisories: string[];
}

/**
 * 能被追认的状态。
 *
 * 终态（`completed` / `abandoned`）追认没有意义 ——
 * 前者已经完成，后者是**人明确放弃**的（追认它等于推翻人的决定）。
 *
 * `running` 在列：agent 跑完但 CLI 崩了 —— 代码在，状态停在 `running`。
 * 这是最需要追认的形态之一。
 */
export const RETRO_ALLOWED_STATES: readonly SliceState[] = [
  'draft',
  'clarifying',
  'frozen',
  'running',
];

/** 状态能不能追认。 */
export function isRetroEligibleState(state: string): boolean {
  return (RETRO_ALLOWED_STATES as readonly string[]).includes(state);
}

/**
 * 写集里有没有 glob —— 有就不能逐条核实。
 *
 * **为什么 glob 写集不能追认**：`verifyArtifactsWithTree` 对 glob 写集
 * 采取「保守地认为它已就位」的处理（因为运行时守卫逐写判定管着它，C9）。
 * 那是**合并**场景的宽松 —— 合并不成功还有别的路走。
 *
 * 追认不同：它是**给人签字的动作**，判据必须能一条条说清。
 * 「产物在」如果核不实，就不该签。
 */
export function hasGlobWrite(writes: readonly string[]): boolean {
  return writes.some((w) => {
    const p = w.trim();
    return p.length > 0 && (p.includes('*') || p.includes('?'));
  });
}

/**
 * 核实的输入。
 *
 * 依赖全部注入 —— core/ 不认识全局单例，也不该自己跑 git
 * （Web 驾驶舱多根，repoRoot 各不相同）。
 */
export interface RetroEvidenceInput {
  /** 切片状态 */
  slice: SliceData;
  /** 产物该在的 ref（`HEAD` / `refs/heads/version/vN` / tag） */
  target: string;
  /** 仓库根（跑 git 用） */
  repoRoot: string;
  /** 按 ref 缓存的文件树（同一轮里同一 ref 只查一次） */
  treeCache: Map<string, RefTree>;
}

/**
 * 核实一片切片的产物是否在它的落点上。
 *
 * 判据：**逐条具体写集路径**在目标 ref 的树上存在
 * （或它在目标 ref 的历史上被删过 —— 搬迁类切片，ADR-071 §3 D1 的同一口径）。
 *
 * 为什么不用「分支已合入」：分支合入只证明「指针动过」，
 * 证明不了「产物进去了」（ADR-079 的教训）。
 */
export function verifyRetroEvidence(input: RetroEvidenceInput): RetroEvidence {
  const { slice, target, repoRoot, treeCache } = input;
  const blocking: string[] = [];
  const advisories: string[] = [];

  // ── 写集非空 ────────────────────────────────────────────────────
  //
  // 没有写集 = 没有产物可核实 = 「已就位」无从谈起。
  const writes = (slice.writes ?? []).map((w) => w.trim()).filter(Boolean);
  if (writes.length === 0) {
    return {
      ok: false,
      target,
      satisfied: [],
      missing: [],
      blocking: ['切片没有写集 —— 没有产物可核实，无法追认。'],
      advisories,
    };
  }

  // ── 写集不能含 glob ─────────────────────────────────────────────
  //
  // glob 写集无法逐条核实 —— 而追认是**给人签字的动作**，
  // 判据必须能一条条说清。
  if (hasGlobWrite(writes)) {
    const globs = writes.filter((w) => w.includes('*') || w.includes('?'));
    return {
      ok: false,
      target,
      satisfied: [],
      missing: [],
      blocking: [
        `写集含 glob（${globs.join('、')}）—— 无法逐条核实产物是否就位，不能追认。`,
      ],
      advisories,
    };
  }

  // ── 产物在落点上吗 ──────────────────────────────────────────────
  const { missing, satisfied } = verifyArtifactsWithTree(writes, target, repoRoot, treeCache);

  if (missing.length > 0) {
    blocking.push(
      `产物不在落点 "${target}" 上（缺 ${missing.length} 条）：${missing.join('、')}`,
    );
    // 缺产物时要说清「落点在哪」—— 人可能想换个落点重来。
    advisories.push(
      `落点解析为 "${target}"。若产物确实在别处，先把产物合到落点（或用 --target 指定），再追认。`,
    );
  }

  return {
    ok: blocking.length === 0,
    target,
    satisfied,
    missing,
    blocking,
    advisories,
  };
}
