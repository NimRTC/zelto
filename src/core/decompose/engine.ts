// 规格自动分解草稿的**编排** —— 生成 / 确认 / 作废
//
// slice: v2-spec-decompose。本片只铺设扩展点：
// 分解规则与验收标准待需求补齐后再固化。
//
// ── 分层 ──────────────────────────────────────────────────────────────
//
// 核心逻辑（本文件）不 import `llm/`（C6：依赖单向向下；C7：llm 只产草稿）。
// 调用方（CLI 命令）先在 `llm/` 里算好 `DecomposeGenerationResult`，
// 再交给这里落盘 + 写事件。这样「模型产出什么」与「草稿如何被治理」解耦。
//
// C1：状态只在文件里（草稿 JSON）。
// C3：判定确定（只读文件 + 纯状态比较，不调模型、不触网）。
// C4：每次动作写 append-only 事件（复用既有 `draft.*` 事件类型）。
// C7：草稿一律从 `draft` 起步，只有经人 confirm 才可进入下游。

import type { EventStream } from '../events/stream.js';
import type { DecomposeDraftStore } from './store.js';
import type { DecomposeDraft, DecomposeSliceDraft, DecomposeStatus } from './types.js';

/** 生成（LLM / 确定性降级）的结果 —— 由 `llm/` 产出，核心逻辑只负责落盘。 */
export interface DecomposeGenerationResult {
  slices: DecomposeSliceDraft[];
  source: 'llm' | 'deterministic';
  model: string | null;
  /** 说明（如确定性降级时注明「分解规则待需求补齐后再固化」）。只作记录。 */
  note?: string | null;
}

/** 一份被分解的规格。 */
export interface DecomposeDraftInput {
  /** 规格文件路径（相对项目根） */
  specPath: string;
  /** 规格正文 */
  specContent: string;
}

/** 处置一条分解草稿所需的依赖（注入 —— core/ 不认识全局单例）。 */
export interface DecomposeContext {
  /** 分解草稿存储 */
  store: DecomposeDraftStore;
  /** 事件流 */
  events: EventStream;
}

/** 处置的结果。 */
export type DecomposeDraftOutcome =
  | { ok: true; id: string; action: 'confirm' | 'discard'; status: DecomposeStatus }
  | {
      ok: false;
      id: string;
      /** 人话原因 —— 前端直接显示 */
      reason: string;
      /** 分类 —— 让调用方能区分「点错了」与「状态不对」 */
      kindOfFailure: 'not_found' | 'invalid_state' | 'invalid_reason';
    };

/**
 * 事件键 —— 沿用 `core/pending/draft-actions.ts` 的 `draft-<kind>-<id>` 约定
 * （ADR-146/147：同一族草稿的事件必须在同一个 key 下，查历史才不漏）。
 */
export function decomposeDraftEventKey(id: string): string {
  return `draft-decompose-${id}`;
}

/** 草稿 id —— 形如 `decomp-<毫秒时间戳>`。 */
export function nextDecomposeDraftId(): string {
  return `decomp-${Date.now()}`;
}

/**
 * 生成一份分解草稿并落盘。
 *
 * 无论来源是 LLM 还是确定性降级，草稿的初始状态**永远是 `draft`**（C7）——
 * 模型/工具的产出是可被覆盖的建议，进下游必须先经人 confirm。
 *
 * @throws 落盘或事件写入失败时抛错（调用方据此返回非 0）
 */
export async function createDecompositionDraft(
  ctx: DecomposeContext,
  input: DecomposeDraftInput,
  result: DecomposeGenerationResult,
): Promise<DecomposeDraft> {
  const id = nextDecomposeDraftId();
  const draft: DecomposeDraft = {
    id,
    specPath: input.specPath,
    source: result.source,
    model: result.model,
    note: result.note ?? null,
    slices: result.slices,
    status: 'draft',
    createdAt: new Date().toISOString(),
    confirmedAt: null,
    confirmedBy: null,
    confirmNote: null,
    discardReason: null,
    discardedAt: null,
  };

  await ctx.store.save(draft);
  await ctx.events.append(decomposeDraftEventKey(id), 'draft.created', 'zelto', {
    kind: 'decompose',
    id,
    specPath: input.specPath,
    source: result.source,
    model: result.model,
    note: result.note ?? null,
    sliceCount: result.slices.length,
    status: 'draft',
  });

  return draft;
}

/**
 * 确认一条分解草稿（C7 的人工确认动作）。
 *
 * 守卫（同 ADR-146 决策二）：`discarded` 是**终态** —— 作废的草稿不能再被确认。
 * 已经确认过的也不能重复确认（幂等地报 invalid_state，而不是静默通过）。
 */
export async function confirmDecompositionDraft(
  ctx: DecomposeContext,
  id: string,
  /** 人确认的理由。CLI 侧可选（同 ADR-146 决策四）。 */
  reason?: string | null,
): Promise<DecomposeDraftOutcome> {
  const trimmed = (reason ?? '').trim();

  if (!(await ctx.store.exists(id))) {
    return {
      ok: false,
      id,
      reason: `Decompose draft "${id}" not found.`,
      kindOfFailure: 'not_found',
    };
  }
  const draft = await ctx.store.read(id);
  if (draft.status !== 'draft') {
    return {
      ok: false,
      id,
      reason: `Decompose draft "${id}" is ${draft.status}. Only draft decompositions can be confirmed.`,
      kindOfFailure: 'invalid_state',
    };
  }

  draft.status = 'confirmed';
  draft.confirmedAt = new Date().toISOString();
  draft.confirmedBy = 'human';
  draft.confirmNote = trimmed || null;
  await ctx.store.save(draft);

  await ctx.events.append(decomposeDraftEventKey(id), 'draft.confirmed', 'zelto', {
    kind: 'decompose',
    id,
    specPath: draft.specPath,
    source: draft.source,
    sliceCount: draft.slices.length,
    confirmedBy: 'human',
    reason: trimmed,
  });

  return { ok: true, id, action: 'confirm', status: 'confirmed' };
}

/**
 * 作废一条分解草稿。
 *
 * 守卫（同 draft-actions）：只有 `draft` 状态的草稿可以作废；
 * 已确认的草稿要撤销确认是另一条治理路径（不在本片范围）。
 */
export async function discardDecompositionDraft(
  ctx: DecomposeContext,
  id: string,
  reason?: string | null,
): Promise<DecomposeDraftOutcome> {
  const trimmed = (reason ?? '').trim();

  if (!(await ctx.store.exists(id))) {
    return {
      ok: false,
      id,
      reason: `Decompose draft "${id}" not found.`,
      kindOfFailure: 'not_found',
    };
  }
  const draft = await ctx.store.read(id);
  if (draft.status !== 'draft') {
    return {
      ok: false,
      id,
      reason: `Decompose draft "${id}" is ${draft.status}. Only draft decompositions can be discarded.`,
      kindOfFailure: 'invalid_state',
    };
  }

  draft.status = 'discarded';
  draft.discardReason = trimmed || null;
  draft.discardedAt = new Date().toISOString();
  await ctx.store.save(draft);

  await ctx.events.append(decomposeDraftEventKey(id), 'draft.discarded', 'zelto', {
    kind: 'decompose',
    id,
    specPath: draft.specPath,
    reason: trimmed,
  });

  return { ok: true, id, action: 'discard', status: 'discarded' };
}
