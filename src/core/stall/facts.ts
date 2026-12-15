// 停机分类 → 人话：分类名、原因摘要、结构化细节、下一步
//
// 病灶：驾驶舱只显示 `stallClass` 的原始英文串（`budget_exhausted`），
// 原因和数字（花了多少 / 上限多少、拉闸理由、提问 id）明明记在事件流里，
// 却没人把它们取出来。人看到「停机」还得自己翻事件流。
//
// 本模块是**唯一实源**：CLI（zelto stall <id>）与 Web 都从这里取，
// 不在两侧各写一份分类表（C3：同一件事不许两套判据）。
//
// C3：纯映射 + 纯读取（事件流由调用方传入），不调模型、不触网。
// C6：core/ 内，不依赖 adapters/。

import type { EventEnvelope } from '../events/stream.js';
import { stallNextStep } from './next-step.js';
import type { StallClass } from './types.js';

/** 10 个分类的中文名 —— 与 types.ts 的分类注释一一对应。 */
const CLASS_LABELS: Record<StallClass, string> = {
  permission_prompt: '权限确认',
  environment_failure: '环境失败',
  context_exhaustion: '上下文耗尽',
  cognitive_stuck: '认知卡壳',
  plan_gate: '计划门禁',
  budget_exhausted: '预算耗尽',
  gate_retry: '门禁重试耗尽',
  agent_question: 'agent 提问',
  human_halt: '人工拉闸',
  usage_limit: '配额耗尽',
};

/** 没有事件可依据时的兜底原因（只说分类本身，不编数字）。 */
const CLASS_FALLBACK: Record<StallClass, string> = {
  permission_prompt: '策略在等确认（hook 返回 ask）',
  environment_failure: '构建 / 测试反复失败',
  context_exhaustion: '上下文用尽（达到 max_turns）',
  cognitive_stuck: '同一处反复失败',
  plan_gate: 'agent 请求批准计划',
  budget_exhausted: '预算耗尽',
  gate_retry: '门禁重试次数用尽',
  agent_question: 'agent 提问，等待人回答',
  human_halt: '人工拉闸，等待人处理现场',
  usage_limit: 'agent 服务端配额耗尽',
};

/** 分类的中文名。认不出的分类原样返回（不吞信息）。 */
export function stallClassLabel(cls: string | null | undefined): string | null {
  if (!cls) return null;
  return CLASS_LABELS[cls as StallClass] ?? cls;
}

/** 一条结构化细节（给表格 / 定义列表用）。 */
export interface StallDetail {
  key: string;
  value: string;
}

/** 停机事实 —— 分类 + 人话原因 + 细节 + 下一步。 */
export interface StallFacts {
  class: StallClass | null;
  /** 中文分类名（null = 未分类） */
  label: string | null;
  /** 一句话原因（来自事件流，或按分类的兜底） */
  summary: string;
  /** 结构化细节（花了多少 / 上限、重试次数、提问 id …） */
  details: StallDetail[];
  /** 下一步建议（来自 stallNextStep，纯映射） */
  nextStep: string | null;
}

/** 金额格式化 —— 只保留必要的小数位，避免 `$0.10000000000000001`。 */
function usd(n: number): string {
  return `$${Number.isFinite(n) ? n.toFixed(n < 0.01 ? 4 : 2) : '?'}`;
}

/**
 * 从事件流里取停机事实。
 *
 * 取**最后一条** `stall.classified`（事件流 append-only，最后一条就是现状）。
 * 分类以切片状态文件里的 `stall.class` 为准（调用方传入）—— 事件只用来补
 * 「为什么 / 多少」，因为状态文件是被归一化过的那份（ADR-041）。
 *
 * @param cls    切片当前的停机分类（`slice.stall.class`）
 * @param events 该切片的事件（调用方已读好，避免重复 IO）
 * @param info   额外的状态文件信息（自愈次数 / 门禁重试次数）
 */
export function stallFacts(
  cls: StallClass | null,
  events: readonly EventEnvelope[],
  info: { autoResolved?: number; gateRetries?: number } = {},
): StallFacts {
  const label = stallClassLabel(cls);

  // 最后一条停机事件（分类可能对不上：人后来 resume 又重新停机过）
  let last: EventEnvelope | undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].type === 'stall.classified') {
      last = events[i];
      break;
    }
  }
  const p = (last?.payload ?? {}) as Record<string, unknown>;

  const details: StallDetail[] = [];
  const num = (v: unknown): number | null =>
    typeof v === 'number' && Number.isFinite(v) ? v : null;

  const spent = num(p.spent);
  const limit = num(p.limit);
  if (spent !== null || limit !== null) {
    details.push({
      key: '花费',
      value: `${spent !== null ? usd(spent) : '?'} / 上限 ${limit !== null ? usd(limit) : '?'}`,
    });
  }
  const retryCount = num(p.retryCount);
  const maxRetries = num(p.maxRetries);
  if (retryCount !== null) {
    details.push({
      key: '自动重试',
      value: `${retryCount}${maxRetries !== null ? `/${maxRetries}` : ''}${p.autoRetry ? '（这一轮是自动重试）' : ''}`,
    });
  }
  const exitCode = num(p.exitCode);
  if (exitCode !== null) details.push({ key: '退出码', value: String(exitCode) });
  if (typeof p.questionId === 'string') details.push({ key: '提问', value: p.questionId });
  if (typeof p.resetsAt === 'string') details.push({ key: '配额恢复', value: p.resetsAt });
  if (typeof p.scope === 'string') details.push({ key: '拉闸范围', value: p.scope });
  if (info.autoResolved) details.push({ key: '已自愈', value: `${info.autoResolved} 次` });
  if (info.gateRetries) details.push({ key: '门禁重试', value: `${info.gateRetries} 次` });

  // 原因摘要：事件里的 reason / summary 原文优先，其次按分类拼数字，最后兜底。
  let summary: string | null = null;
  if (typeof p.reason === 'string' && p.reason.trim()) summary = p.reason.trim();
  else if (typeof p.summary === 'string' && p.summary.trim()) summary = p.summary.trim();
  else if (cls && spent !== null && limit !== null && cls === 'budget_exhausted') {
    summary = `已花 ${usd(spent)}，上限 ${usd(limit)}`;
  } else if (cls && retryCount !== null && cls === 'gate_retry') {
    summary = `门禁重试已用尽（${retryCount}${maxRetries !== null ? `/${maxRetries}` : ''}）`;
  }
  if (!summary) summary = cls ? CLASS_FALLBACK[cls] : '原因未分类';

  return {
    class: cls,
    label,
    summary,
    details,
    nextStep: stallNextStep(cls),
  };
}
