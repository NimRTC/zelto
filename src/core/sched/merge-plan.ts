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
