// core/evolve/planner —— 每日自进化闭环的纯计算规划与停点判定（ADR-187）
//
// C2: core/ 内只用 Node 内置，不 import adapters/ / llm/
// C3: 纯计算 —— 输入批准条目 + 每日进度文件 + 切片状态，输出确定性执行计划与硬停点判定；
//     不调模型、不触网、不写文件、不做主观排序。
// C7: 不参与 LLM 判定；批准只来自人显式写入的 approved.json。

import { readFileSync } from 'node:fs';
import type { ApprovedEntry } from './approved.js';

export type EvolveStep = 'create' | 'check' | 'freeze' | 'run' | 'gate' | 'sign_requested';

export interface DailySliceProgress {
  id: string;
  specHash: string;
  steps: EvolveStep[];
  signRequestId?: string;
  gateFailed?: boolean;
}

export interface DailyProgress {
  date: string;
  status: 'finished' | 'not_implemented' | 'failed';
  planned: string[];
  slices: Record<string, DailySliceProgress>;
  skipped: string[];
  signRequested: number;
  gateFailed: number;
}

export interface SliceStateInput {
  state?: string;
  specHash?: string | null;
  pendingSignRequestId?: string | null;
}

export interface DailyPlanItem {
  entry: ApprovedEntry;
  nextStep: EvolveStep | 'skip' | 'done';
  reason: string;
}

export interface DailyPlan {
  date: string;
  /** 上限 3（ADR-187 §8 决策 2），与预算闸门分开 */
  maxSlices: 3;
  items: DailyPlanItem[];
  skippedDrift: string[];
}

/** 每日允许推进的硬上限（ADR-187 §8 决策 2：3 片） */
export const DAILY_MAX_SLICES = 3 as const;

/** 同一流程的合法步骤序列；sign_requested 是终点，之后无任何自动动作 */
export const EVOLVE_STEPS: readonly EvolveStep[] = [
  'create',
  'check',
  'freeze',
  'run',
  'gate',
  'sign_requested',
];

export function readDailyProgress(file: string): DailyProgress | null {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf-8');
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, '')) as Partial<DailyProgress>;
    if (parsed.date && parsed.status && typeof parsed.slices === 'object' && parsed.slices) {
      return {
        date: parsed.date,
        status: parsed.status,
        planned: Array.isArray(parsed.planned) ? parsed.planned : [],
        slices: parsed.slices,
        skipped: Array.isArray(parsed.skipped) ? parsed.skipped : [],
        signRequested: Number(parsed.signRequested ?? 0),
        gateFailed: Number(parsed.gateFailed ?? 0),
      };
    }
  } catch {
    // 坏文件视作不存在；不猜、不覆盖别人的状态
  }
  return null;
}

/**
 * 当日是否真的已经跑完（D6 幂等短路的唯一判据）。
 *
 * 只看 `status === 'finished'` 不够：进程在执行中崩溃会留下半截进度，而早期实现
 * 甚至在执行前就把 status 写成 finished —— 崩溃后重跑会被误判为「今日已完成」，
 * 未完成的切片被永久跳过（违背 D6 崩溃恢复与 C1）。因此必须同时满足：
 * 聚合状态为 finished **且** 每个计划切片都真的停在 sign_requested。
 */
export function isDailyComplete(progress: DailyProgress | null): boolean {
  if (progress?.status !== 'finished') return false;
  return progress.planned.every(
    (id) => progress.slices[id]?.steps.includes('sign_requested') ?? false,
  );
}

/**
 * 确定性规划：给定批准条目、漂移清单、当日进度和切片状态，决定每一条下一步。
 *
 * 关键不变量：
 * - 任一 sign_requested 已完成的条目永远返回 'done'，不会重复 create/freeze/run/gate。
 * - specHash 与批准锚点不一致 → 绝不给执行步骤，只给 'skip'。
 * - 硬停点：'sign_requested' 之后只有 'done'；sign.approved / merge.completed 永不出现在这里。
 */
export function planDaily(
  date: string,
  entries: ApprovedEntry[],
  mismatches: ReadonlyArray<{ id: string }>,
  progress: DailyProgress | null,
  sliceStates: Record<string, SliceStateInput>,
): DailyPlan {
  const driftIds = new Set(mismatches.map((m) => m.id));
  const sorted = [...entries].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const items: DailyPlanItem[] = [];

  for (const entry of sorted) {
    if (driftIds.has(entry.id)) {
      items.push({ entry, nextStep: 'skip', reason: 'specHash drift — 等人重新批准' });
      continue;
    }

    const recorded = progress?.slices[entry.id];
    if (recorded?.steps.includes('sign_requested')) {
      items.push({ entry, nextStep: 'done', reason: '已停在 sign.requested，等待人签字' });
      continue;
    }
    if (recorded?.gateFailed) {
      items.push({ entry, nextStep: 'skip', reason: '门禁失败，需人处理，不自动重试绕过' });
      continue;
    }

    const state = sliceStates[entry.id] ?? {};
    if (state.specHash && state.specHash !== entry.specHash) {
      items.push({ entry, nextStep: 'skip', reason: '冻结后的规格哈希与批准锚点不一致' });
      continue;
    }

    // 由文件状态推导下一步（C1/C3），与进度文件互为交叉校验
    let nextStep: EvolveStep;
    if (state.pendingSignRequestId) {
      nextStep = 'sign_requested';
    } else if (state.state === 'completed') {
      nextStep = 'sign_requested';
    } else if (state.state === 'running') {
      nextStep = 'gate';
    } else if (state.state === 'frozen') {
      nextStep = recorded?.steps.includes('run') ? 'gate' : 'run';
    } else if (state.state === 'draft') {
      nextStep = 'check';
    } else {
      nextStep = 'create';
    }

    const reason =
      nextStep === 'sign_requested'
        ? '门禁已通过或已有待签请求，停在 sign.requested'
        : `按文件状态推导下一步：${nextStep}`;
    items.push({ entry, nextStep, reason });
  }

  return {
    date,
    maxSlices: DAILY_MAX_SLICES,
    items,
    skippedDrift: [...driftIds].sort(),
  };
}

/**
 * 硬停点断言（ADR-187 D5）：evolve actor 绝不能发起或产生签字批准 / 合并 / 版本集成。
 * 供事件流审计与测试直接复用。
 */
export function isForbiddenEvolveEvent(actor: string, type: string): boolean {
  if (actor !== 'evolve' && actor !== 'owner-cli') return false;
  return type === 'sign.approved' || type === 'merge.completed' || type === 'version.integrated';
}
