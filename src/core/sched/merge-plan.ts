// 合并计划构建 —— CLI 与 Web 驾驶舱共用
//
// C3：依赖解析与策略选择都是确定性计算，不调模型、不触网。
// C2：core/ 不 import adapters/（本文件在 core/ 层）。
//
// ── 为什么搬进 core ────────────────────────────────────────────────────
//
// ADR-147 决策一：驾驶舱要能**预览**合并计划（合并是两步 ——
// 预览 → 确认 → 执行），而合并计划依赖 git 事实与规格里的依赖声明。
//
// 计划若留在 CLI 层，Web 侧要显示「要合什么」就只能再写一份 ——
// 两份判定必然漂移，而合并场景漂移的后果是**合错分支**。
//
// 所以这里搬进 core：CLI 与 Web 调**同一个** `buildMergePlan`。
//
// 见 docs/adr/adr-012-parallel-coordination.md §3.2 / §3.4。

import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { resolveConflictJudgeMode } from '../sched/conflict-mode.js';
import { DependencyGraph } from '../sched/depgraph.js';
import type { MergePlan } from '../sched/merge.js';
import { MergePlanner } from '../sched/merge.js';
import type { SliceData } from '../slice/store.js';
import { parsePrerequisites } from '../spec/scope.js';

/** 构建计划所需的输入 */
export interface PlanInput {
  /** 参与合并的切片 id */
  ids: string[];
  /** 切片数据，key 为切片 id */
  slices: Map<string, SliceData>;
  /** 规格目录（用于读取「前置切片」章节） */
  specDir: string;
  /** 命令行显式声明的依赖，会覆盖规格里的声明 */
  cliDeps?: Map<string, string[]>;
}

/**
 * 构建依赖图并生成合并计划。
 *
 * 依赖来源有两条，命令行优先：
 * 1. 规格 Markdown 的 `## Prerequisites` 章节
 * 2. `--depends-on <id>=<dep>` 参数
 *
 * 抛出的错误信息面向使用者，不吞异常。
 */
export async function buildMergePlan(input: PlanInput): Promise<MergePlan> {
  const graph = new DependencyGraph();

  for (const id of input.ids) {
    const cliDeps = input.cliDeps?.get(id);
    let deps = cliDeps ?? [];

    if (!cliDeps) {
      deps = await readPrerequisitesFromSpec(input.specDir, id);
    }

    graph.addNode(id, deps);
  }

  const cycle = graph.checkCycles();
  if (cycle) {
    throw new Error(`循环依赖：${cycle.cycle.join(' → ')}`);
  }

  const sorted = graph.topologicalSort();
  // 判据模式按 git 事实解析（ADR-157 §6.1）：
  // git < 2.38 时没有 `merge-tree` 实测兜底 → 合并计划退回路径级硬拦。
  const planner = new MergePlanner(resolveConflictJudgeMode().mode);
  return planner.planFromDependencyGraph(sorted, input.slices);
}

/**
 * 读取规格里的「前置切片」章节。
 *
 * 规格文件缺失或读取失败时返回空数组——依赖关系是可选的，
 * 缺失不应阻断合并流程。
 */
async function readPrerequisitesFromSpec(specDir: string, sliceId: string): Promise<string[]> {
  try {
    const content = await readFile(resolve(specDir, `${sliceId}.md`), 'utf-8');
    return parsePrerequisites(content);
  } catch {
    return [];
  }
}

// ─── ADR-174 §3.6：合并序预演（纯计算，C3）───────────────────────────────
//
// 排序分两层：
//   1. 依赖拓扑给出**合法序**（阶段划分与阶段顺序不变）；
//   2. merge-tree 两两预演冲突数 → 同一阶段内按冲突升序稳定重排（局部优化）。
//
// git 调用（`mergeTreePreview`）由 CLI 层做，这里只处理纯计算：
// 选哪些对、怎么聚合冲突数、怎么重排、怎么给人看 —— 同一输入同一输出。

/** 预演对总数上限 —— 超过则只预演相邻对（部分预演）。 */
export const REHEARSAL_MAX_PAIRS = 16;

/** 一对切片的预演结果。 */
export interface RehearsalPairResult {
  /** 这对里的第一片 */
  a: string;
  /** 这对里的第二片 */
  b: string;
  /** 冲突文件数（判不出来时为 0，配合 determinable 区分） */
  conflictCount: number;
  /** 判得出来吗（git 版本不够 / ref 不存在 / 无共同祖先 → false） */
  determinable: boolean;
  /** 判不出来时的原因（给人看） */
  reason?: string;
}

/** 选了哪些对去预演。 */
export interface RehearsalPairSelection {
  /** 要预演的对（每对是无序的 [a, b]） */
  pairs: Array<[string, string]>;
  /** 是否只预演了相邻对（超过对上限） */
  partial: boolean;
  /** 给人看的说明（partial 时为原因；全量时 null） */
  note: string | null;
}

/**
 * 选出要预演的对（ADR-174 §3.6 风险控制）。
 *
 * 全量 = 每个阶段内两两枚举；对总数超过 `maxPairs` 时退回「每阶段内
 * 相邻对」（局部优化），并注明「部分预演」—— 不让人把局部结论
 * 当成全局结论。
 *
 * 结果确定性：枚举顺序固定（阶段序 → 阶段内 i<j），无随机。
 */
export function rehearsalPairsFor(
  phases: string[][],
  maxPairs: number = REHEARSAL_MAX_PAIRS,
): RehearsalPairSelection {
  const all: Array<[string, string]> = [];
  for (const phase of phases) {
    for (let i = 0; i < phase.length; i++) {
      for (let j = i + 1; j < phase.length; j++) {
        all.push([phase[i], phase[j]]);
      }
    }
  }
  if (all.length === 0) return { pairs: [], partial: false, note: null };
  if (all.length <= maxPairs) return { pairs: all, partial: false, note: null };

  const adjacent: Array<[string, string]> = [];
  for (const phase of phases) {
    for (let i = 0; i + 1 < phase.length; i++) {
      adjacent.push([phase[i], phase[i + 1]]);
    }
  }
  return {
    pairs: adjacent,
    partial: true,
    note: `超过预演对上限（${maxPairs} 对）—— 只预演相邻对，属部分预演`,
  };
}

/**
 * 每片的预演冲突数 = 它参与的所有**可判定**对的冲突数之和。
 *
 * 判不了的对不计（不是 0，是不参与）—— 免得「判不了」被当成「没冲突」。
 */
export function sumRehearsalConflicts(pairs: RehearsalPairResult[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const p of pairs) {
    if (!p.determinable) continue;
    counts.set(p.a, (counts.get(p.a) ?? 0) + p.conflictCount);
    counts.set(p.b, (counts.get(p.b) ?? 0) + p.conflictCount);
  }
  return counts;
}

/**
 * 按预演冲突数对每个阶段内的切片做**稳定升序**重排。
 *
 * 阶段划分与阶段顺序（依赖拓扑的合法序）**不动** —— 只调同一阶段内的先后。
 * 稳定排序保证冲突数相同的切片保持拓扑序（同一输入同一输出，C3）。
 * 未预演的对不贡献计数 → 相关切片按 0 计，是部分预演的已知近似。
 */
export function optimizeMergeOrder(phases: string[][], counts: Map<string, number>): string[][] {
  return phases.map((phase) =>
    [...phase].sort((x, y) => (counts.get(x) ?? 0) - (counts.get(y) ?? 0)),
  );
}

/** 预演的汇总（含重排结果）—— 写事件与打印都用这份。 */
export interface RehearsalSummary {
  /** full = 全量预演；partial = 只预演相邻对 */
  mode: 'full' | 'partial';
  /** 每对的实测结果 */
  pairs: RehearsalPairResult[];
  /** 给人看的说明（partial 时；否则 null） */
  note: string | null;
  /** 与输入阶段同构的重排结果 */
  optimizedPhases: string[][];
}

/**
 * 把实测结果汇总成 {@link RehearsalSummary}（纯计算）。
 *
 * CLI 测完每个对后调用：聚合冲突数 → 重排 → 打包。
 */
export function buildRehearsalSummary(
  phases: string[][],
  pairs: RehearsalPairResult[],
  selection: RehearsalPairSelection,
): RehearsalSummary {
  const counts = sumRehearsalConflicts(pairs);
  return {
    mode: selection.partial ? 'partial' : 'full',
    pairs,
    note: selection.note,
    optimizedPhases: optimizeMergeOrder(phases, counts),
  };
}

/**
 * 预览输出里的「预估冲突」段（ADR-174 §3.6 后果）。
 *
 * 只列**有预演结果**的切片（判不了的对不在列）；按 sliceId 排序，输出稳定。
 * 给人看的行是补充信息，不取代 `formatMergePlan` 的阶段清单。
 */
export function formatRehearsalPreview(summary: RehearsalSummary): string[] {
  if (summary.pairs.length === 0) return [];
  const counts = sumRehearsalConflicts(summary.pairs);
  const perSlice = [...counts.entries()].sort(([a], [b]) => a.localeCompare(b));
  if (perSlice.length === 0) return [];
  const lines: string[] = ['预估冲突（merge-tree 预演，只读，不合并）：'];
  for (const [sliceId, count] of perSlice) {
    lines.push(`  ${sliceId}: ${count}`);
  }
  if (summary.note) lines.push(`  ℹ️  ${summary.note}`);
  return lines;
}
