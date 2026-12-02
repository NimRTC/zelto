// 规划草稿的**处置** —— CLI 与 Web 驾驶舱共用
//
// ADR-147 决策五：草稿 confirm / discard 是**二选一**的显式动作，
// 两者都必须带理由。
//
// ── 为什么搬进 core ────────────────────────────────────────────────────
//
// ADR-146 把「作废草稿」的语义定下来了，但实现在 CLI 层
// （`cli/commands/ai-pipeline.ts` 里三份几乎一样的代码）。
//
// 驾驶舱要能处置草稿（ADR-147），于是要么：
//   a) Web 侧复制三份 → 三处判定会漂移（ADR-146 决策二说 discarded 是终态，
//      复制一份就可能漏掉这条守卫）；
//   b) 搬进 core —— CLI 与 Web 调同一份。
//
// 选 b。三个 store 本来就在 core/（requirements / design / version），
// 搬进来不引任何新依赖（C2）。
//
// C1：状态只在文件里（草稿的 markdown / json 文件）。
// C3：判定确定（只读文件 + 纯比较）。
// C4：每次处置写 append-only 事件。

import { DesignStore } from '../design/store.js';
import type { EventStream } from '../events/stream.js';
import { RequirementStore } from '../requirements/store.js';
import { checkSliceId } from '../slice/store.js';
import { checkVersionLabel } from '../version/branch.js';
import { VersionStore } from '../version/store.js';

/** 草稿的种类 —— 与 CLI 的子命令同名（require / design / plan）。 */
export type DraftKind = 'require' | 'design' | 'plan';

/** 处置的结果。 */
export type DraftOutcome =
  | { ok: true; kind: DraftKind; id: string; title: string; action: 'confirm' | 'discard' }
  | {
      ok: false;
      kind: DraftKind;
      id: string;
      /** 人话原因 —— 前端直接显示 */
      reason: string;
      /** 分类 —— 让调用方能区分「点错了」与「状态不对」 */
      kindOfFailure: 'not_found' | 'invalid_state' | 'invalid_reason';
    };

/**
 * 事件键 —— 与 CLI 侧**逐字一致**。
 *
 * 为什么重要：追溯链上「这条草稿被确认过」这条事件，
 * 不管是 CLI 点的还是网页点的，都得在**同一个 key** 下 ——
 * 否则查这条草稿的历史时，会漏掉一半。
 */
export function draftEventKey(kind: string, id: string): string {
  return `draft-${kind}-${id}`;
}

/**
 * 处置草稿所需的依赖（注入 —— core/ 不认识全局单例）。
 */
export interface DraftActionsContext {
  /** `.zelto` 根 */
  zeltoDir: string;
  /** 事件流 */
  events: EventStream;
}

/**
 * 确认一条规划草稿。
 *
 * 语义（ADR-146 决策一）：「这是人批准的出处，下面的代码都该能追溯到这里」。
 *
 * 守卫（ADR-146 决策二）：`discarded` 是**终态** —— 作废的草稿不能再被批准。
 * 把它又确认成 approved，等于**抽掉作废决定** ——
 * 人会重新看到一条待办，却不知道它已经被判过死刑。
 */
export async function confirmDraft(
  ctx: DraftActionsContext,
  kind: DraftKind,
  id: string,
  /** 人批准的理由。CLI 侧可选（ADR-146 决策四）；Web 侧必填（ADR-147 决策五）。 */
  reason?: string | null,
): Promise<DraftOutcome> {
  const trimmed = (reason ?? '').trim();

  if (kind === 'require') {
    const store = new RequirementStore(ctx.zeltoDir);
    if (!(await store.exists(id))) {
      return {
        ok: false,
        kind,
        id,
        reason: `Requirement "${id}" not found.`,
        kindOfFailure: 'not_found',
      };
    }
    const doc = await store.read(id);
    if (doc.status === 'discarded') {
      return {
        ok: false,
        kind,
        id,
        reason: `Requirement "${id}" is discarded. Discarded requirements cannot be confirmed.`,
        kindOfFailure: 'invalid_state',
      };
    }
    doc.status = 'confirmed';
    doc.confirmedAt = new Date().toISOString();
    await store.save(doc);
    await ctx.events.append(draftEventKey('requirement', id), 'draft.confirmed', 'zelto', {
      kind: 'requirement',
      id,
      title: doc.title,
      // ADR-147 决策五：理由是**人做的决定**的凭据 ——
      // 载荷与 CLI 侧一致（那边没有理由字段时是空串），
      // 但这里有理由就一定带上 —— 给了不存等于没给。
      reason: trimmed,
    });
    return { ok: true, kind, id, title: doc.title, action: 'confirm' };
  }

  if (kind === 'design') {
    const store = new DesignStore(ctx.zeltoDir);
    if (!(await store.exists(id))) {
      return {
        ok: false,
        kind,
        id,
        reason: `Design "${id}" not found.`,
        kindOfFailure: 'not_found',
      };
    }
    const doc = await store.read(id);
    if (doc.status === 'discarded') {
      return {
        ok: false,
        kind,
        id,
        reason: `Design "${id}" is discarded. Discarded designs cannot be confirmed.`,
        kindOfFailure: 'invalid_state',
      };
    }
    doc.status = 'confirmed';
    doc.confirmedAt = new Date().toISOString();
    await store.save(doc);
    await ctx.events.append(draftEventKey('design', id), 'draft.confirmed', 'zelto', {
      kind: 'design',
      id,
      title: doc.title,
      reason: trimmed,
    });
    return { ok: true, kind, id, title: doc.title, action: 'confirm' };
  }

  // plan
  const store = new VersionStore(ctx.zeltoDir);
  if (!(await store.exists(id))) {
    return { ok: false, kind, id, reason: `Plan "${id}" not found.`, kindOfFailure: 'not_found' };
  }
  const plan = await store.read(id);
  if (plan.status === 'discarded') {
    return {
      ok: false,
      kind,
      id,
      reason: `Plan "${id}" is discarded. Discarded plans cannot be confirmed.`,
      kindOfFailure: 'invalid_state',
    };
  }

  // ── 确认前校验计划里的标识符 ──
  //
  // 版本 label 与切片 id 都会被**拼进路径**
  // （`.zelto/version-worktrees/<label>/`、`.zelto/slices/<id>.json`、
  // `specs/slices/<id>.md`、`tests/acceptance/<id>/`、`.zelto/worktrees/<id>/`）。
  // 而计划的 label 与切片 id **可能来自 LLM 产出** ——
  // 那条路不经过命令行的 id 白名单。
  //
  // 确认是**人签字的时刻**：此刻拒掉，比跑到 `version start` 才炸清楚得多。
  //
  // ADR-147 决策一：这条校验搬进 core —— CLI 与 Web 调同一份。
  // 漏掉它的话，网页确认会让非法 label 落进路径 —— 那就晚了。
  const invalidVersions: Array<{ label: string; reason: string }> = [];
  for (const v of plan.versions) {
    const check = checkVersionLabel(v.version);
    if (!check.valid) {
      invalidVersions.push({ label: v.version, reason: check.reason ?? '非法 label' });
    }
  }
  const invalidSlices: Array<{ id: string; reason: string }> = [];
  for (const v of plan.versions) {
    for (const s of v.slices) {
      const check = checkSliceId(s.id);
      if (!check.valid) {
        invalidSlices.push({ id: s.id, reason: check.reason ?? '非法 id' });
      }
    }
  }
  if (invalidVersions.length > 0 || invalidSlices.length > 0) {
    const details = [
      ...invalidVersions.map((v) => `   版本 label ${v.reason}`),
      ...invalidSlices.map((s) => `   切片 id ${s.reason}`),
    ];
    return {
      ok: false,
      kind,
      id,
      reason:
        `计划 "${id}" 里有不能作为路径的标识符 —— 先改掉再确认：\n` +
        details.join('\n') +
        '\n   改法：zelto plan patch <id> --version <label> ... ，或直接编辑计划文件。',
      kindOfFailure: 'invalid_state',
    };
  }

  plan.status = 'confirmed';
  plan.confirmedAt = new Date().toISOString();
  await store.save(plan);
  await ctx.events.append(draftEventKey('plan', id), 'draft.confirmed', 'zelto', {
    kind: 'plan',
    id,
    title: plan.title,
    versions: plan.versions.map((v) => v.version),
    reason: trimmed,
  });
  return { ok: true, kind, id, title: plan.title, action: 'confirm' };
}

/**
 * 作废一条规划草稿 —— 「这条不需要再实现了」。
 *
 * 为什么要这条路（而不是直接确认）：确认的语义是
 * 「这是人批准的出处，下面的代码都该能追溯到这里」。
 * 而已实现的活下面**什么都没有** —— 确认它会造出
 * 「已批准但无下游」的假批准（追溯链里有一条指向空的边）。
 *
 * 守卫（ADR-146 决策二）：**只有草稿能作废**。
 * 已确认的需求可能已经有切片引用它 —— 作废它等于抽掉已有代码的追溯出处，
 * 那是「改历史」不是「清理待办」。
 */
export async function discardDraft(
  ctx: DraftActionsContext,
  kind: DraftKind,
  id: string,
  /** 作废理由 —— ADR-146 决策四：给了就一定存。CLI 侧可选。 */
  reason?: string | null,
): Promise<DraftOutcome> {
  const trimmed = (reason ?? '').trim();

  if (kind === 'require') {
    const store = new RequirementStore(ctx.zeltoDir);
    if (!(await store.exists(id))) {
      return {
        ok: false,
        kind,
        id,
        reason: `Requirement "${id}" not found.`,
        kindOfFailure: 'not_found',
      };
    }
    const doc = await store.read(id);
    if (doc.status !== 'draft') {
      return {
        ok: false,
        kind,
        id,
        reason: `Requirement "${id}" is ${doc.status}. Only draft requirements can be discarded.`,
        kindOfFailure: 'invalid_state',
      };
    }
    doc.status = 'discarded';
    doc.discardReason = trimmed;
    doc.discardedAt = new Date().toISOString();
    await store.save(doc);
    await ctx.events.append(draftEventKey('requirement', id), 'draft.discarded', 'zelto', {
      kind: 'requirement',
      id,
      title: doc.title,
      reason: trimmed,
    });
    return { ok: true, kind, id, title: doc.title, action: 'discard' };
  }

  if (kind === 'design') {
    const store = new DesignStore(ctx.zeltoDir);
    if (!(await store.exists(id))) {
      return {
        ok: false,
        kind,
        id,
        reason: `Design "${id}" not found.`,
        kindOfFailure: 'not_found',
      };
    }
    const doc = await store.read(id);
    if (doc.status !== 'draft') {
      return {
        ok: false,
        kind,
        id,
        reason: `Design "${id}" is ${doc.status}. Only draft designs can be discarded.`,
        kindOfFailure: 'invalid_state',
      };
    }
    doc.status = 'discarded';
    doc.discardReason = trimmed;
    doc.discardedAt = new Date().toISOString();
    await store.save(doc);
    await ctx.events.append(draftEventKey('design', id), 'draft.discarded', 'zelto', {
      kind: 'design',
      id,
      title: doc.title,
      reason: trimmed,
    });
    return { ok: true, kind, id, title: doc.title, action: 'discard' };
  }

  // plan
  const store = new VersionStore(ctx.zeltoDir);
  if (!(await store.exists(id))) {
    return { ok: false, kind, id, reason: `Plan "${id}" not found.`, kindOfFailure: 'not_found' };
  }
  const plan = await store.read(id);
  if (plan.status !== 'draft') {
    return {
      ok: false,
      kind,
      id,
      reason: `Plan "${id}" is ${plan.status}. Only draft plans can be discarded.`,
      kindOfFailure: 'invalid_state',
    };
  }
  plan.status = 'discarded';
  plan.discardReason = trimmed;
  plan.discardedAt = new Date().toISOString();
  await store.save(plan);
  await ctx.events.append(draftEventKey('plan', id), 'draft.discarded', 'zelto', {
    kind: 'plan',
    id,
    title: plan.title,
    reason: trimmed,
  });
  return { ok: true, kind, id, title: plan.title, action: 'discard' };
}
