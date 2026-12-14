// 从事实到报告（ADR-175 D3）—— **纯函数**，不做 IO
//
// C3: 同样输入逐字节同输出；不调模型、不触网、不读时钟
//     （生成时刻由调用方传入 —— 那是唯一的时间来源）
//
// ── 为什么把「读文件」留在外面 ───────────────────────────────────────
//
// 报告里有两类东西：
//   1. 从事件流算出来的（判据、证据）—— 纯计算；
//   2. 从盘上读来的（切片状态、验收目录在不在、版本归属）—— IO。
//
// 第 2 类如果混进来，`buildDebrief` 就没法在单测里「同一份输入跑两次」了
// （每次都要摆一遍临时目录）。所以 IO 在 `core/lifecycle/debrief.ts` 里做，
// 做完把**已读好的事实**传进来。这与 `insights.ts` 分事实/判定是同一条纪律。

import type { EventEnvelope } from '../events/stream.js';
import { collectFacts } from './facts.js';
import {
  annotateVersionTarget,
  computeInsights,
  type InsightInput,
  type SliceSideFacts,
} from './insights.js';
import { factsDigest } from './store.js';
import type { DebriefReport, DebriefScope } from './types.js';
import { scopeSlug } from './types.js';

/** 版本归属：切片 → 它在计划里属于哪个版本。 */
export interface SliceOwner {
  planId: string;
  version: string;
}

/** `buildDebrief` 的全部入参 —— 都是**已读好的事实**，没有 IO。 */
export interface BuildDebriefInput {
  scope: DebriefScope;
  /** 生成时刻（ISO 8601）—— 唯一的时间来源 */
  generatedAt: string;
  /** 参与本次复盘的切片 id（scope 决定的集合，已排好序） */
  sliceIds: string[];
  /**
   * 切片 id → 它的事件（按文件顺序，即写入顺序）。
   *
   * 只放 **scope 内**切片 —— 用于「时间窗」与「证据选择」。
   * 基线（`gate-slow` 的跨切片历史）**不从这里取**，见 `baselineEventsBySlice`。
   */
  eventsBySlice: Map<string, EventEnvelope[]>;
  /**
   * 切片 id → 事件 —— **全量**，只在算基线时用。
   *
   * 为什么与 `eventsBySlice` 分开：两件事的语义不同。
   * - 时间窗 / sliceCount / 证据 = 「这次复盘看的是哪批事实」→ scope 内；
   * - `gate-slow` 的 p90 基线 = 「这台机器上这条命令通常多慢」→ 全量。
   *
   * 混成一份时，小 scope 的基线凑不到 5 条样本，判据静默失效
   * （2026-12-12 实测：按切片 scope 命中 2 条，按计划 scope 命中 0 条）。
   * 不传则退化为 `eventsBySlice`（测试与旧调用方行为不变）。
   */
  baselineEventsBySlice?: Map<string, EventEnvelope[]>;
  /** 切片 id → 切片侧事实（验收目录在不在 / 状态） */
  sliceFacts: Map<string, SliceSideFacts>;
  /** 切片 id → 版本归属（可选；决定 `accept` 的 T1 能否落） */
  sliceOwners?: Map<string, SliceOwner>;
}

/**
 * 事实 → 报告。
 *
 * **不做 IO、不读时钟** —— `generatedAt` 由调用方给。
 * 这一步是「同样的事实跑两次，报告逐字节相同」这条验收标准的实现处。
 */
export function buildDebrief(input: BuildDebriefInput): DebriefReport {
  // 基线用全量事实（缺省退化为 scope 内，保持旧调用方行为）。
  const baselineFacts = collectFacts(input.baselineEventsBySlice ?? input.eventsBySlice);
  const insightInput: InsightInput = {
    facts: baselineFacts,
    sliceIds: input.sliceIds,
    sliceFacts: input.sliceFacts,
  };
  const { insights, advisories } = computeInsights(insightInput);

  // 归属版本只影响「人采纳后能落到哪」，不影响「有没有这条建议」。
  // 所以它改的是 proposal 的收尾，不是判据的产物（id / evidence 不动）。
  if (input.sliceOwners) {
    for (const insight of insights) {
      if (!insight.sliceId) continue;
      const owner = input.sliceOwners.get(insight.sliceId);
      if (owner) annotateVersionTarget(insight, owner);
    }
  }

  const withoutDigest: Omit<DebriefReport, 'factsDigest'> = {
    id: reportId(input.scope, input.generatedAt),
    scope: input.scope,
    generatedAt: input.generatedAt,
    window: computeWindow(input.eventsBySlice, input.sliceIds),
    sliceCount: input.sliceIds.length,
    insights,
    advisories,
    decisions: [],
  };

  return { ...withoutDigest, factsDigest: factsDigest(withoutDigest) };
}

/**
 * 报告 id —— `<scope-slug>-<ts>`。
 *
 * `<ts>` 用 ISO 时刻去掉分隔符（`2026-12-12T07:30:00.000Z` →
 * `20261212T073000000Z`），这样它既是文件名，又能**按名字排序等于按时间排序**。
 */
export function reportId(scope: DebriefScope, generatedAt: string): string {
  const stamp = generatedAt.replace(/[-:.]/g, '').replace(/Z$/, 'Z');
  return `${scopeSlug(scope)}-${stamp}`;
}

/**
 * 参与统计的时间窗（最早 ~ 最晚事件的 `ts`）。
 *
 * 没有可用时间戳时返回 null —— 「测不到」不是「空区间」。
 *
 * ── 为什么排除 `debrief.*`（2026-12-12 实测修正）────────────────
 *
 * 复盘自己也在同一片的事件流里写事件（生成 / 采纳 / 拒绝，C4）。
 * 把这几条算进时间窗，会让**紧接着第二次生成**的报告窗口比第一次晚，
 * 于是 `factsDigest` 变了 —— 而事实一条都没变。
 * 人看到「什么都没做，摘要却变了」会怀疑报告不可信。
 *
 * 它们也不是事实：是「这份报告生成/处理过」的元记录。
 * 时间窗要描述的是「这次复盘看的那批事实覆盖哪段」。
 */
const META_EVENT_TYPES = new Set(['debrief.generated', 'debrief.accepted', 'debrief.rejected']);

function computeWindow(
  eventsBySlice: Map<string, EventEnvelope[]>,
  sliceIds: string[],
): { from: string; to: string } | null {
  let from: string | null = null;
  let to: string | null = null;
  for (const id of sliceIds) {
    for (const e of eventsBySlice.get(id) ?? []) {
      if (typeof e.ts !== 'string' || !e.ts) continue;
      if (META_EVENT_TYPES.has(e.type)) continue;
      if (from === null || e.ts < from) from = e.ts;
      if (to === null || e.ts > to) to = e.ts;
    }
  }
  return from && to ? { from, to } : null;
}
