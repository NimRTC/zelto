// conflict-mode —— 写集冲突判定的**降级模式**（ADR-157 §6.1）
//
// ── 为什么要有这个文件 ────────────────────────────────────────────────
//
// ADR-157 §3.2 把准入期的硬拦**收窄到契约层**（类型定义 / API 契约），
// 普通代码路径的重叠放行 —— 因为真冲突在**合并期**由
// `git merge-tree --write-tree` **实测**判定（ADR-157 §3.1）。
//
// 但实测有一个前提：**git ≥ 2.38**。
//
// 2.38 之前只有 `--trivial-merge` 模式，而那个模式遇到冲突时**退出码仍是 0** ——
// 不检查版本就调 `merge-tree` 的工具，在老 git 上拿到的不是「报错」，
// 而是**一个自信的「合并是干净的」的错误答案**。
//
// 所以 §6.1 定了降级纪律：
//
// > **降级路径必须 fail closed**：git 版本低于 2.38 → **退回现行路径级硬拦**
// > （`writeSetsConflict().hard` 口径，即本 ADR 实施前的行为），
// > 而不是「放行但不检测」。
//
// **这条纪律在实施时被漏掉了** —— 准入（`Scheduler.admit`）、
// 阶段划分（`planExecutionPhases`）、批次冲突（`evaluateBatchConflicts`）、
// 合并计划（`MergePlanner`）四处**无条件**收窄到契约层，
// 只有合并执行器（`merge-executor.ts`）里的预演做了版本判据。
//
// 结果：在 git < 2.38 的机器上，真冲突**只能等真实 merge 失败才暴露** ——
// 而 §8 明确写了「反过来做会出事：先做第 2 步（放宽准入）而不做第 1 步
// = 真冲突漏到主干」。第 1 步的兜底在老 git 上等于不存在。
//
// ── 这个文件做什么 ────────────────────────────────────────────────────
//
// 它是**判据模式的唯一真源**：从 git 事实推出「这次该用哪种冲突判据」，
// 并给出**成对**的判定入口。三处调用点（准入 / 阶段划分 / 合并计划）
// 都从这里取，不再各写一份。
//
// C3: 判定确定性 —— 只读 git（一条 `git --version` 子进程，按进程缓存），
//     不调模型、不触网。同一份 git 事实永远给同一个结论。
// C2: core/ 内，只用 Node 内置。

import { gitSupportsMergeTree } from '../git/facts.js';
import { resolveRepoRoot } from '../project/repo-root.js';
import { contractPathsOverlap } from './artifact.js';
import {
  type GradedWriteSetConflict,
  writeSetsConflict,
  writeSetsConflictGraded,
} from './paths.js';

/**
 * 写集冲突的**判据模式**。
 *
 * - `contract-layer` —— **收窄**：只有契约层（类型定义 / API 契约）的重叠
 *   才算硬冲突；普通代码路径重叠放行，合并期由 `merge-tree` 实测兜底
 *   （ADR-157 §3.2）。**只有在 git 支持 `merge-tree --write-tree` 时才可用。**
 * - `path-level` —— **退回**：任何代码路径重叠都算硬冲突
 *   （ADR-107 的 `writeSetsConflict().hard` 口径）。
 *   这是 ADR-157 §6.1 规定的 fail closed 降级目标。
 */
export type ConflictJudgeMode = 'contract-layer' | 'path-level';

/**
 * 判据模式 → 人话（给人看 —— 「为什么这次这么严」）。
 *
 * 为什么要有这句人话：降级是**默默发生**的话，人会觉得
 * 「今天怎么这么严」—— 于是要么绕开工具，要么不再相信工具。
 * 降级必须**可见**（这也是 ADR-157 §6.1 的隐含要求：
 * fail closed 意味着行为变了，行为变了就得说出来）。
 */
export function describeJudgeMode(mode: ConflictJudgeMode): string {
  switch (mode) {
    case 'contract-layer':
      return '契约层判定（合并期由 git merge-tree 实测兜底）';
    case 'path-level':
      return (
        '路径级硬拦（降级模式：git 版本低于 2.38，merge-tree 不可用，' +
        '按 ADR-157 §6.1 fail closed 退回）'
      );
  }
}

/**
 * 判据模式的解析结果 —— 模式 + 降级原因。
 *
 * 为什么要带**原因**：降级时人需要知道「为什么这次比平时严」。
 * 只给一个枚举值的话，调用方要么硬编码一句解释（各写一份 = 漂移），
 * 要么什么都不说（降级变得不可见）。
 */
export interface ConflictJudgeResolution {
  /** 该用哪种判据 */
  mode: ConflictJudgeMode;
  /** 是否处于降级状态（true = 比 ADR-157 §3.2 严） */
  degraded: boolean;
  /** 降级原因（未降级时为 null） */
  reason: string | null;
}

/**
 * 解析当前该用哪种冲突判据。
 *
 * 判据：**git 支不支持 `merge-tree --write-tree`**（≥ 2.38）。
 *
 * - 支持 → `contract-layer`（ADR-157 §3.2 的收窄口径）
 * - 不支持 → `path-level`（ADR-157 §6.1 的 fail closed 降级）
 *
 * ⚠️ **「判不出来」落在「不支持」这一侧** ——
 * git 不存在 / `git --version` 输出格式不认识 / 进程起不来，
 * 一律判「不支持」→ 走 `path-level` 硬拦。
 *
 * 这是 ADR-157 §6.1 的降级纪律，也是 ADR-119「缺省拒绝」、
 * ADR-121 的 fail closed 纪律的同一原则：
 * **判不了 ≠ 判为安全**。
 *
 * ⚠️ **本判定依赖 git 事实，所以它不是纯字符串计算** ——
 * 但它仍然是**确定性**的：同一条 git 版本永远给同一个模式（C3）。
 * `gitSupportsMergeTree` 内部按进程缓存，同一轮里问一次就够。
 *
 * @param repoRoot 仓库根（问 git 用的目录；缺省上溯 `.git` 解析）
 */
export function resolveConflictJudgeMode(repoRoot?: string): ConflictJudgeResolution {
  if (gitSupportsMergeTree(repoRoot ?? resolveRepoRoot())) {
    return { mode: 'contract-layer', degraded: false, reason: null };
  }
  return {
    mode: 'path-level',
    degraded: true,
    reason:
      'git 版本低于 2.38（或版本判不出来）：`git merge-tree --write-tree` 不可用，' +
      '合并期无法实测真冲突 —— 按 ADR-157 §6.1 fail closed 退回路径级硬拦。',
  };
}

/**
 * 成对的冲突判定 —— 按判据模式给结论。
 *
 * 这是**三处调用点共用的唯一入口**：
 * 准入（`Scheduler.admit`）、阶段划分（`planExecutionPhases`）、
 * 批次冲突（`evaluateBatchConflicts`）。
 *
 * ⚠️ **为什么要有这个函数而不是各调用点自己判**：
 * ADR-107 §2 点名的病灶就是「同一 codebase 里有正确想法与错误行为并存」。
 * 降级逻辑如果散在四处，迟早有一处忘了判版本 —— 而那一处就是
 * 「真冲突漏到主干」的那个洞。
 *
 * @param mode 判据模式
 * @param a 写集 A
 * @param b 写集 B
 */
export function gradeWriteSetsConflict(
  mode: ConflictJudgeMode,
  a: string[],
  b: string[],
): GradedWriteSetConflict {
  if (mode === 'path-level') {
    // 降级口径 = ADR-107 的 `writeSetsConflict().hard` ——
    // 任何代码路径重叠都算硬冲突。
    //
    // 注意**软重叠的处理保持不变**：ADR-107 的「只追加文档不算硬冲突」
    // 在降级模式下**依然成立** ——
    // 降级的是「契约层收窄」这一层，不是「文档是追加式的」这一事实。
    // 两片各写各的一节 CHANGELOG.md，本来就合不到一块去。
    const { hard, soft } = writeSetsConflict(a, b);
    return { blocking: hard, deferred: [], soft };
  }
  return writeSetsConflictGraded(a, b, contractPathsOverlap);
}

/**
 * 这一对写集**该不该拦**（准入期硬拦的口径）。
 *
 * @param mode 判据模式
 * @param a 写集 A
 * @param b 写集 B
 * @returns 该拦则 true
 */
export function blocksParallel(mode: ConflictJudgeMode, a: string[], b: string[]): boolean {
  return gradeWriteSetsConflict(mode, a, b).blocking.length > 0;
}

/** 降级留痕需要的一条阶段降级事实（结构上与 batch.PhaseDowngrade 对齐，避免循环依赖）。 */
export interface ConflictDegradationInput {
  sliceId: string;
  conflictsWith: string[];
  blockingPaths?: string[];
  reason?: string;
}

/**
 * 阶段降级 → 事件载荷（纯函数，C3/C4）。
 *
 * ADR-174 §2.5 / v3-src-cli-policy AC4：降级必须留痕。载荷含原模式
 * （parallel）、目标模式（serial）、判据模式与是否模式降级、阻塞路径与原因。
 * 调用方（execution-plan）只负责把载荷写进事件流，不再自行拼字段——
 * 两条路径共用这一份形状，评审与执行才能对账。
 */
export function conflictDegradationPayloads(
  downgrades: ConflictDegradationInput[],
  resolution: ConflictJudgeResolution,
): Array<Record<string, unknown>> {
  return downgrades.map((d) => ({
    kind: 'conflict-degradation',
    decision: 'degrade-parallel-to-serial',
    sliceId: d.sliceId,
    conflictsWith: [...d.conflictsWith],
    blockingPaths: [...(d.blockingPaths ?? [])],
    fromMode: 'parallel',
    toMode: 'serial',
    judgeMode: resolution.mode,
    degraded: resolution.degraded,
    reason:
      d.reason ??
      (resolution.degraded
        ? (resolution.reason ?? '判据模式降级为路径级硬拦')
        : `写集与 ${d.conflictsWith.join(', ')} 重叠，阶段规划降级为串行`),
  }));
}
