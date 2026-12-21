// 停机诊断的关键路径（优化 #5：更好的错误报告）
//
// `zelto stall <id>` 现在会打印 gate.result 原文，但人还要自己从一堆输出里
// 找出「哪条命令、哪一行、哪个用例」。这里把已有证据（事件流 + 切片状态）
// 折叠成三类**可判定**的关键路径：
//   1. 写集冲突 —— 越界文件路径、写集边界、最小修复建议；
//   2. 门禁失败 —— 失败的命令 + 失败用例（gate.result 已有结构化清单）；
//   3. 验收卡住 —— 哪个用例没跑完（依据事件里的测试名 / 超时线索）。
//
// 只读 + 纯计算（C3）：不调模型、不触网；证据只有事件流与切片状态，
// 拿不到就返回 null（不编造一个「可能的失败用例」）。

import type { EventEnvelope } from '../events/stream.js';
import type { SliceData } from '../slice/store.js';

export interface CriticalPath {
  /** 分类短标签（给终端表格对齐） */
  kind: 'write-set' | 'gate' | 'acceptance' | 'agent';
  /** 一句话定位 */
  summary: string;
  /** 证据来源（事件类型 / 状态字段），让人能回去核对 */
  evidence: string;
  /** 可复制的最小复现 / 修复命令（没有确凿依据时为 null） */
  repro: string | null;
}

function payload(e: EventEnvelope): Record<string, unknown> {
  return (e.payload ?? {}) as Record<string, unknown>;
}

function lines(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

/** 最近一次写集越界：路径 + 写集边界 + 修复建议。 */
function writeSetPath(slice: SliceData, events: readonly EventEnvelope[]): CriticalPath | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.type !== 'run.aborted' && e.type !== 'policy.violation') continue;
    const p = payload(e);
    const violations = lines(p.violations);
    if (violations.length === 0) continue;
    return {
      kind: 'write-set',
      summary: `越界文件：${violations.join(', ')}`,
      evidence: `${e.type} @ ${e.ts}`,
      repro: `zelto set --field writes '${[...slice.writes, ...violations].join(', ')}'  # 扩写集后重跑（人确认）`,
    };
  }
  return null;
}

/** 最近一次门禁失败：命令 + 失败用例（原文，不转述）。 */
function gatePath(events: readonly EventEnvelope[]): CriticalPath[] {
  // 只看最后一次门禁结果：更早的失败可能已经被修好了（与 readGateFeedback 同口径）。
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.type !== 'gate.result' || payload(e).passed !== false) continue;
    const p = payload(e);
    const results = Array.isArray(p.results) ? (p.results as Array<Record<string, unknown>>) : [];
    const out: CriticalPath[] = [];
    for (const r of results) {
      if (r.passed !== false) continue;
      const failures = Array.isArray(r.failures)
        ? (r.failures as Array<Record<string, unknown>>)
        : [];
      const names = failures
        .map((f) => (typeof f.test === 'string' ? f.test : null))
        .filter((x): x is string => x !== null);
      const command = typeof r.command === 'string' ? r.command : '(gate)';
      out.push({
        kind: 'gate',
        summary:
          names.length > 0
            ? `失败命令：${command}；失败用例：${names.join(', ')}`
            : `失败命令：${command}`,
        evidence: `gate.result @ ${e.ts}`,
        repro: `npm test -- --test-name-pattern="${names[0] ?? ''}"  # 最小复现（按项目测试框架调整）`,
      });
    }
    if (out.length > 0) return out;
  }
  return [];
}

/** 验收卡住：最近一次 gate.result 里 acceptance=failed 且带 reason。 */
function acceptancePath(events: readonly EventEnvelope[]): CriticalPath | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.type !== 'gate.result') continue;
    const a = payload(e).acceptance as Record<string, unknown> | undefined;
    if (a?.status !== 'failed') continue;
    const reason = typeof a.reason === 'string' ? a.reason : '验收未通过';
    return {
      kind: 'acceptance',
      summary: `验收卡住：${reason.slice(0, 200)}`,
      evidence: `gate.result.acceptance @ ${e.ts}`,
      repro: null, // 没有测试名就不猜复现命令（不编造）
    };
  }
  return null;
}

/** agent 失败：退出码 + 停机分类（最粗糙但永远有一条）。 */
function agentPath(slice: SliceData, events: readonly EventEnvelope[]): CriticalPath | null {
  if (slice.stall.class === null) return null;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.type !== 'run.aborted') continue;
    const code = payload(e).exitCode;
    return {
      kind: 'agent',
      summary: `agent 退出码 ${typeof code === 'number' ? code : '(未知)'}；停机分类 ${slice.stall.class}`,
      evidence: `run.aborted @ ${e.ts}`,
      repro: null,
    };
  }
  return null;
}

/**
 * 给出关键路径清单（按可操作性排序：越界 → 门禁 → 验收 → agent）。
 *
 * 同一类可能有多条（多个失败 gate 命令），全部保留 —— 去掉任何一条
 * 都可能让「这个才是真的失败点」被漏掉。
 */
export function diagnoseCriticalPath(
  slice: SliceData,
  events: readonly EventEnvelope[],
): CriticalPath[] {
  const out: CriticalPath[] = [];
  const ws = writeSetPath(slice, events);
  if (ws) out.push(ws);
  out.push(...gatePath(events));
  const acc = acceptancePath(events);
  if (acc) out.push(acc);
  const agent = agentPath(slice, events);
  if (agent) out.push(agent);
  return out;
}

/** 终端行：一条关键路径压成两行（摘要 + 证据 / 最小复现）。 */
export function formatCriticalPath(p: CriticalPath): string[] {
  const lines = [`  [${p.kind}] ${p.summary}`, `      证据：${p.evidence}`];
  if (p.repro) lines.push(`      最小复现：${p.repro}`);
  return lines;
}
