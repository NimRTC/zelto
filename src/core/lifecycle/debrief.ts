// 复盘编排（ADR-175）—— 生成 / 采纳 / 拒绝
//
// ## 为什么编排住在这里
//
// 与 `freeze.ts` / `gate.ts` / `resume.ts` 同一条理由（ADR-086）：
// **CLI 与 Web 必须调同一份编排**。判定与写入序列各写一遍就会分叉，
// 而复盘的分叉后果是「终端里采纳写了计划、网页里采纳没写」——
// 追溯链上会出现两种采纳。
//
// ## 这一层做 IO，`core/debrief/*` 不做
//
// `build.ts` / `insights.ts` 是纯函数（C3 的「同样输入同输出」）。
// 读事件流、读切片状态、问验收目录在不在、写草稿 —— 全部在这里。
//
// ## 采纳只写三类位置（D5）
//
//   T1 `plan-note`       → `applyPlanPatch` 改 VersionSlice.note（**不新增写入路径**）
//   T2 `spec-fragment`   → `.zelto/debriefs/snippets/<name>.md`（草稿片段，无人自动读）
//   T3 `pending-hint`    → `.zelto/debriefs/hints.json`（只影响呈现）
//
// 白名单校验是**运行时**的：伪造一个 `target: 'policy'` 的条目必须被拒绝，
// 且事件流里不得出现任何 `policy.*` / `spec.*` 写入（D5 + §8 验收标准 5）。
//
// C1: 草稿、片段、提示都是文件
// C2: core/ 内，不 import adapters/
// C3: 判定委托给 core/debrief/insights.ts；本层只做 IO 与事件
// C4: 生成 / 采纳 / 拒绝各写一条 append-only 事件

import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  type BuildDebriefInput,
  buildDebrief,
  DEBRIEF_ROOT,
  type DebriefHint,
  type DebriefReport,
  type DebriefScope,
  DebriefStore,
  INSIGHT_TARGETS,
  type Insight,
  type InsightTarget,
  renderMarkdown,
  type SliceOwner,
  type SliceSideFacts,
  scopeEventKey,
  scopeSlug,
} from '../debrief/index.js';
import type { EventEnvelope } from '../events/stream.js';
import { atomicWriteJson, atomicWriteText } from '../io/atomic-write.js';
import { readVersionPlans } from '../version/branch.js';
import { applyPlanPatch, type PlanPatch } from '../version/patch.js';
import { VersionStore } from '../version/store.js';
import type { VersionPlan } from '../version/types.js';
import type { LifecycleContext, LifecycleOutcome } from './types.js';
import { fail, ok } from './types.js';

/**
 * 给每条建议补一段人话解释的端口（ADR-175 D8）。
 *
 * **为什么是回调而不是直接 import `llm/`**：C2 不许 `core/` import `llm/`。
 * 上层（CLI / Web）把「怎么生成说明」注进来，`core/` 只知道「有这么个能力」。
 * 这样 C3 也就自然成立 —— 判定路径上不出现模型，模型只在生成这一步、只写 `narration`。
 */
export type NarrationPort = (
  insights: Array<{
    id: string;
    title: string;
    kind: string;
    sliceId?: string;
    evidence: Array<{ source: string; count: number; sample: string[] }>;
    proposal: string;
  }>,
) => Promise<Record<string, string>>;

/** 生成复盘的可选项。 */
export interface GenerateDebriefOptions {
  /**
   * 生成时刻（ISO 8601）。
   *
   * 收它是为了可测：单测要断言「同样的事实跑两次报告逐字节相同」，
   * 而两次 `new Date()` 必然不同。生产路径不传（用当前时刻）。
   */
  now?: string;
  /**
   * 说明生成端口（D8，可选）。不传 = 只有确定性草稿，`narration` 缺席。
   *
   * **它只写 `narration`** —— 拿回结果后这里再做一层过滤（键必须已存在、
   * 值必须非空），即使端口返回了篡改过的内容，`title` / `evidence` / `proposal`
   * 也一个字节都不会变。
   */
  describe?: NarrationPort;
}

/** 采纳的可选项。 */
export interface AcceptDebriefOptions {
  /** 采纳时刻（ISO 8601）；不传用当前时刻 */
  now?: string;
}

/** 拒绝的可选项。 */
export interface RejectDebriefOptions {
  /**
   * 拒绝理由（**必填**，D6）。
   *
   * 与 ADR-148 决策四同一条纪律：不给理由的拒绝，
   * 事后只知道「有人拒过」，不知道「凭什么拒」。
   */
  reason: string;
  /** 拒绝时刻（ISO 8601）；不传用当前时刻 */
  now?: string;
}

// ─── 生成 ─────────────────────────────────────────────────────────────

/**
 * 算一份复盘草稿。
 *
 * @param scope 必须显式给（D11）—— 不给就报用法错误，并列出可选 scope。
 */
export async function generateDebrief(
  ctx: LifecycleContext,
  scope: DebriefScope,
  options: GenerateDebriefOptions = {},
): Promise<LifecycleOutcome> {
  const repoRoot = ctx.repoRoot;
  const plans = readVersionPlans(join(repoRoot, '.zelto', 'versions'));

  // ── scope → 切片集合 ──────────────────────────────────────────────
  const scopeResult = resolveScopeSlices(ctx, scope, plans);
  if (!scopeResult.ok) {
    return fail(scopeResult.reason, scopeResult.details, listAvailableScopes(plans));
  }

  // ── 读事实（全部 IO 都在这里）────────────────────────────────────
  const eventsBySlice = new Map<string, EventEnvelope[]>();
  const sliceFacts = new Map<string, SliceSideFacts>();

  for (const id of scopeResult.sliceIds) {
    eventsBySlice.set(id, await ctx.events.read(id));

    // 计划里点名但还没创建的切片：没有状态、没有验收目录。
    // **不伪造** `state: 'draft'` —— 那会让 `unverified-acceptance` 判成「没跑」。
    let state = '';
    let acceptanceDir: string | null = null;
    try {
      const slice = await ctx.store.read(id);
      state = slice.state;
      acceptanceDir = slice.acceptance?.dir ?? null;
    } catch {
      // 保持空状态：这是「这片还没建」，不是「这片是 draft」。
    }
    const dir = acceptanceDir ?? join('tests', 'acceptance', id);
    sliceFacts.set(id, {
      hasAcceptanceDir: existsSync(join(repoRoot, dir)),
      state,
    });
  }

  const input: BuildDebriefInput = {
    scope,
    generatedAt: options.now ?? new Date().toISOString(),
    sliceIds: scopeResult.sliceIds,
    eventsBySlice,
    baselineEventsBySlice: await readBaselineEvents(ctx, eventsBySlice),
    sliceFacts,
    sliceOwners: collectOwners(plans),
  };

  // buildDebrief 是纯函数 —— `generatedAt` 固定时，两次得到同一份报告。
  const report = buildDebrief(input);

  // ── 人话解释（D8，可选）──────────────────────────────────────────
  //
  // 只在**生成**这一步发生，且只写 `narration`。
  // 注意顺序：先算 digest、再补 narration —— `factsDigest` 的口径不含 narration
  // （它属于「表述」，不属于「事实」），否则「换个模型说明就换了事实摘要」。
  if (options.describe && report.insights.length > 0) {
    try {
      const narration = await options.describe(
        report.insights.map((i) => ({
          id: i.id,
          title: i.title,
          kind: i.kind,
          ...(i.sliceId ? { sliceId: i.sliceId } : {}),
          evidence: i.evidence.map((e) => ({
            source: e.source,
            count: e.count,
            sample: e.sample,
          })),
          proposal: i.proposal,
        })),
      );
      const filtered = filterNarration(narration, report);
      if (Object.keys(filtered).length > 0) report.narration = filtered;
    } catch {
      // 端口挂了不该让复盘失败：草稿的结论与证据**全部**来自确定性计算，
      // 它已经完整了。这条 catch 与 `generateClarifyQuestions` 失败返回 []
      // 是同一条纪律 —— 可选增强失败要降级，不是要拖垮主路径。
    }
  }

  const store = new DebriefStore(repoRoot);
  const paths = await store.save(report, renderMarkdown(report));

  // ── 事件（C4）─────────────────────────────────────────────────────
  await ctx.events.append(scopeEventKey(scope), 'debrief.generated', ctx.actor, {
    scope,
    debriefId: report.id,
    insightCount: report.insights.length,
    advisoryCount: report.advisories.length,
    factsDigest: report.factsDigest,
    window: report.window,
    sliceCount: report.sliceCount,
    json: paths.json,
    markdown: paths.markdown,
    via: ctx.via,
  });

  return ok(
    report.insights.length === 0
      ? `复盘草稿 ${report.id} 已生成 —— 本轮没有命中的归因类别（空报告是合法结果）`
      : `复盘草稿 ${report.id} 已生成 —— ${report.insights.length} 条建议待复核`,
    {
      debriefId: report.id,
      scope,
      insightCount: report.insights.length,
      factsDigest: report.factsDigest,
      sliceCount: report.sliceCount,
      json: paths.json,
      markdown: paths.markdown,
      insights: report.insights.map((i) => ({
        id: i.id,
        kind: i.kind,
        title: i.title,
        target: i.target,
        sliceId: i.sliceId ?? null,
      })),
    },
    report.advisories,
  );
}

/**
 * 过滤说明端口返回的内容（D8 的最后一道）。
 *
 * 三道，都是「宁缺勿滥」：
 *   1. 键必须是**这份草稿里已存在的**建议 id —— 编造的 id 丢掉；
 *   2. 值必须非空字符串；
 *   3. 逐条**不改任何确定性字段** —— 这里只往 `narration` 里放东西，
 *      `title` / `evidence` / `proposal` 一个都不碰。
 */
function filterNarration(
  raw: Record<string, string>,
  report: DebriefReport,
): Record<string, string> {
  const known = new Set(report.insights.map((i) => i.id));
  const out: Record<string, string> = {};
  for (const [id, text] of Object.entries(raw ?? {})) {
    if (!known.has(id)) continue;
    const trimmed = typeof text === 'string' ? text.trim() : '';
    if (!trimmed) continue;
    out[id] = trimmed;
  }
  return out;
}

// ─── 采纳 ─────────────────────────────────────────────────────────────
/**
 * 采纳若干条建议（D5）。
 *
 * 白名单在**写入之前**整批预检：任一条目标不在三类里 → 整批拒绝，不写任何东西
 * （半批写入会让「采纳了哪些」说不清）。
 */
export async function acceptInsights(
  ctx: LifecycleContext,
  debriefId: string,
  insightIds: string[],
  options: AcceptDebriefOptions = {},
): Promise<LifecycleOutcome> {
  const loaded = await loadReport(ctx, debriefId);
  if (!loaded.ok) return fail(loaded.reason, loaded.details);

  const report = loaded.report;
  const now = options.now ?? new Date().toISOString();

  const ids = normalizeIds(insightIds);
  if (ids.length === 0) {
    return fail('没有指定要采纳的建议 id', [
      `zelto debrief accept ${debriefId} <insight-id> [<insight-id> ...]`,
      ...(report.insights.length > 0
        ? [`这份草稿里的建议：${report.insights.map((i) => i.id).join('、')}`]
        : ['这份草稿里没有建议 —— 没有可采纳的条目。']),
    ]);
  }

  // ── 逐条定位 + 已决检查 + 白名单 ─────────────────────────────────
  const picked: Insight[] = [];
  const blocking: string[] = [];

  for (const id of ids) {
    const insight = report.insights.find((i) => i.id === id);
    if (!insight) {
      blocking.push(`这份草稿里没有建议 ${id}`);
      continue;
    }
    const decided = report.decisions.find((d) => d.insightId === id);
    if (decided) {
      blocking.push(
        decided.decision === 'accepted'
          ? `${id} 已经采纳过了（${decided.at}）—— 不重复写`
          : `${id} 已被拒绝（${decided.at}）—— 拒绝是留痕的决定；重跑 debrief 生成新草稿再采纳`,
      );
      continue;
    }
    // **运行时白名单**：类型擦除之后字面量还在，但草稿是文件，可以被手改。
    if (!(INSIGHT_TARGETS as readonly string[]).includes(insight.target)) {
      blocking.push(
        `${id} 的采纳落点 "${String(insight.target)}" 不在允许的三类里` +
          `（${INSIGHT_TARGETS.join(' / ')}）—— 拒绝写入`,
      );
      continue;
    }
    picked.push(insight);
  }

  if (blocking.length > 0) {
    return fail('采纳被拒绝 —— 有条目不能采纳', blocking, [
      '允许的落点只有三类：plan-note（计划备注）/ spec-fragment（规格片段）/ pending-hint（待办提示）。',
      '采纳不改规格、不改写集、不改策略，也不触发运行、门禁或合并。',
    ]);
  }

  // ── 逐条写入 ─────────────────────────────────────────────────────
  const written: Array<{ insightId: string; target: InsightTarget; writtenTo: string }> = [];
  const advisories: string[] = [];

  for (const insight of picked) {
    const result = await applyInsight(ctx, report, insight, now);
    if (!result.ok) {
      // 落点写不进去 → **整批失败**。决定不记（草稿保持不变），
      // 但**已写的文件必须留痕**：磁盘已经变了，事件流不能是空的
      // （「有写入无审计」比半批采纳更难追溯）。
      if (written.length > 0) {
        await ctx.events.append(scopeEventKey(report.scope), 'debrief.accepted', ctx.actor, {
          debriefId: report.id,
          insightIds: written.map((w) => w.insightId),
          targets: written.map((w) => w.target),
          writtenTo: written.map((w) => w.writtenTo),
          // 半批：文件已写、草稿未记决定 —— 读事件的人必须知道这两件事不同步。
          partial: true,
          failedInsightId: insight.id,
          failedReason: result.reason,
          via: ctx.via,
        });
      }
      return fail(`采纳 ${insight.id} 失败：${result.reason}`, [
        ...(result.details ?? []),
        ...(written.length > 0
          ? [
              `注意：这之前已写入 ${written.map((w) => w.insightId).join('、')} —— ` +
                '草稿里没有记下这些决定，请重跑 debrief 复核实际状态。',
            ]
          : []),
      ]);
    }
    written.push({ insightId: insight.id, target: insight.target, writtenTo: result.writtenTo });
    advisories.push(...(result.advisories ?? []));
  }

  // ── 记决定 + 重写草稿 ────────────────────────────────────────────
  for (const w of written) {
    report.decisions.push({
      insightId: w.insightId,
      decision: 'accepted',
      at: now,
      actor: ctx.actor,
      reason: null,
      writtenTo: w.writtenTo,
    });
  }
  await new DebriefStore(ctx.repoRoot).update(report, renderMarkdown(report));

  // ── 事件（C4）─────────────────────────────────────────────────────
  await ctx.events.append(scopeEventKey(report.scope), 'debrief.accepted', ctx.actor, {
    debriefId: report.id,
    insightIds: written.map((w) => w.insightId),
    targets: written.map((w) => w.target),
    writtenTo: written.map((w) => w.writtenTo),
    via: ctx.via,
  });

  return ok(
    `已采纳 ${written.length} 条建议（写入 ${written.length} 处）`,
    {
      debriefId: report.id,
      accepted: written,
      // ADR-018 / D5：采纳不等于批准执行。这句要回到调用方。
      nextStep: '采纳只改了这三类位置 —— 它不批准执行、不合并、不改切片状态。',
    },
    advisories,
  );
}

// ─── 拒绝 ─────────────────────────────────────────────────────────────

/** 拒绝若干条建议（D6：理由必填）。 */
export async function rejectInsights(
  ctx: LifecycleContext,
  debriefId: string,
  insightIds: string[],
  options: RejectDebriefOptions,
): Promise<LifecycleOutcome> {
  const reason = (options.reason ?? '').trim();
  if (!reason) {
    return fail('拒绝必须给出理由', [
      `zelto debrief reject ${debriefId} <insight-id> --reason "为什么不采纳"`,
      '理由会进事件流 —— 下次同一个形状又出现时，人要能看到「上次判断过，理由是 X」。',
    ]);
  }

  const loaded = await loadReport(ctx, debriefId);
  if (!loaded.ok) return fail(loaded.reason, loaded.details);
  const report = loaded.report;
  const now = options.now ?? new Date().toISOString();

  const ids = normalizeIds(insightIds);
  if (ids.length === 0) {
    return fail('没有指定要拒绝的建议 id', [
      `zelto debrief reject ${debriefId} <insight-id> --reason "为什么不采纳"`,
    ]);
  }

  const blocking: string[] = [];
  for (const id of ids) {
    if (!report.insights.some((i) => i.id === id)) {
      blocking.push(`这份草稿里没有建议 ${id}`);
      continue;
    }
    const decided = report.decisions.find((d) => d.insightId === id);
    if (decided) {
      blocking.push(`${id} 已经做过决定（${decided.decision} @ ${decided.at}）—— 不重复记`);
    }
  }
  if (blocking.length > 0) return fail('拒绝被拒绝 —— 有条目不能重复决定', blocking);

  for (const id of ids) {
    report.decisions.push({
      insightId: id,
      decision: 'rejected',
      at: now,
      actor: ctx.actor,
      reason,
      writtenTo: null,
    });
  }
  await new DebriefStore(ctx.repoRoot).update(report, renderMarkdown(report));

  await ctx.events.append(scopeEventKey(report.scope), 'debrief.rejected', ctx.actor, {
    debriefId: report.id,
    insightIds: ids,
    reason,
    via: ctx.via,
  });

  return ok(`已拒绝 ${ids.length} 条建议（理由已留痕）`, {
    debriefId: report.id,
    rejected: ids,
    reason,
  });
}

// ─── 采纳的三种写入 ───────────────────────────────────────────────────

interface ApplyResult {
  ok: boolean;
  reason?: string;
  details?: string[];
  writtenTo: string;
  advisories?: string[];
}

/**
 * 把一条建议写进它的落点。
 *
 * **只有三类** —— 其余一律返回 `ok: false`（调用方那一层是「整批预检」，
 * 这里是「逐条执行」时的最后一道）。
 */
async function applyInsight(
  ctx: LifecycleContext,
  report: DebriefReport,
  insight: Insight,
  now: string,
): Promise<ApplyResult> {
  switch (insight.target) {
    case 'plan-note':
      return applyPlanNote(ctx, report, insight);
    case 'spec-fragment':
      return writeSnippet(ctx.repoRoot, report, insight, now);
    case 'pending-hint':
      return appendHint(ctx.repoRoot, report, insight, now);
    default:
      // 类型上不可达；运行时仍要挡住手改过的草稿。
      return {
        ok: false,
        reason: `采纳落点 "${String(insight.target)}" 不在允许的三类里`,
        details: [`允许：${INSIGHT_TARGETS.join(' / ')}`],
        writtenTo: '',
      };
  }
}

/** T1：版本计划的切片备注（走 `applyPlanPatch`，不新增写入路径）。 */
async function applyPlanNote(
  ctx: LifecycleContext,
  report: DebriefReport,
  insight: Insight,
): Promise<ApplyResult> {
  const sliceId = insight.sliceId;
  if (!sliceId) {
    return {
      ok: false,
      reason: '这条建议没有归属切片，落不到计划备注',
      details: ['计划备注要写进某个 VersionSlice —— 没有切片就没有落点。'],
      writtenTo: '',
    };
  }

  const plans = readVersionPlans(join(ctx.repoRoot, '.zelto', 'versions'));
  const hits: Array<{ plan: VersionPlan; version: string; note: string | undefined }> = [];
  for (const plan of plans) {
    for (const v of plan.versions) {
      const slice = v.slices.find((s) => s.id === sliceId);
      if (slice) hits.push({ plan, version: v.version, note: slice.note });
    }
  }

  if (hits.length === 0) {
    return {
      ok: false,
      reason: `切片 ${sliceId} 不在任何版本计划里`,
      details: [
        '计划备注只能写进计划里已有的切片。',
        '先把这一片加进计划（zelto plan patch --version <v> --add-slice <id> ...），再采纳。',
      ],
      writtenTo: '',
    };
  }
  if (hits.length > 1) {
    return {
      ok: false,
      reason: `切片 ${sliceId} 同时出现在多个版本里（${hits
        .map((h) => `${h.plan.id}/${h.version}`)
        .join('、')}）`,
      details: ['归属有歧义时不替你选 —— 先用 zelto plan patch 消歧。'],
      writtenTo: '',
    };
  }

  const { plan, version, note } = hits[0];
  const appended = `${note ? `${note}\n` : ''}[复盘 ${report.id} / ${insight.id}] ${insight.title}`;

  const patch: PlanPatch = {
    versions: [{ version, slices: [{ sliceId, note: appended }] }],
  };
  const { plan: patched, changed, missingVersions, missingSlices } = applyPlanPatch(plan, patch);
  if (missingVersions.length > 0 || missingSlices.length > 0) {
    return {
      ok: false,
      reason: '计划修正没有匹配到目标切片',
      details: [...missingVersions, ...missingSlices],
      writtenTo: '',
    };
  }
  if (changed.length === 0) {
    return {
      ok: false,
      reason: '备注内容与现有值相同 —— 没有需要写入的变化',
      details: ['同一条建议已经写进过这条 note。'],
      writtenTo: '',
    };
  }

  const versionStore = new VersionStore(join(ctx.repoRoot, '.zelto'));
  await versionStore.save(patched);

  return {
    ok: true,
    writtenTo: `plan:${plan.id}/${version}#${sliceId}`,
    advisories: [
      `计划 ${plan.id} 的 ${version}/${sliceId} note 已更新 —— ` +
        '它走的是 zelto plan patch 的同一条通道（applyPlanPatch）。',
    ],
  };
}

/** T2：规格片段（新建片段文件，供人复制进下一份规格）。 */
async function writeSnippet(
  repoRoot: string,
  report: DebriefReport,
  insight: Insight,
  now: string,
): Promise<ApplyResult> {
  const dir = join(repoRoot, DEBRIEF_ROOT, 'snippets');
  mkdirSync(dir, { recursive: true });

  const name = snippetName(report, insight);
  const rel = `${DEBRIEF_ROOT}/snippets/${name}`.replace(/\\/g, '/');

  const lines: string[] = [];
  lines.push(
    `<!-- 复盘片段 —— 来自 ${report.id} / ${insight.id}，生成于 ${report.generatedAt} -->`,
  );
  lines.push('<!-- 这是**草稿片段**：没有任何代码路径自动读它。用它的方式是复制进下一份规格。 -->');
  lines.push('');
  lines.push(`### ${insight.title}`);
  lines.push('');
  if (insight.sliceId) lines.push(`- 切片：\`${insight.sliceId}\``);
  lines.push(`- 归因类别：\`${insight.kind}\``);
  lines.push('');
  lines.push(insight.proposal);
  lines.push('');
  lines.push('证据：');
  for (const ev of insight.evidence) {
    const window = ev.window ? `，${ev.window.from} ~ ${ev.window.to}` : '';
    lines.push(`- \`${ev.source}\` 命中 ${ev.count} 条${window}`);
    for (const s of ev.sample) lines.push(`  - ${s}`);
  }
  lines.push('');
  lines.push(`采纳于 ${now}（${insight.id}）。`);

  await atomicWriteText(join(dir, name), lines.join('\n'));
  return { ok: true, writtenTo: rel };
}

/** T3：待办提示（只影响呈现，不影响任何判定）。 */
async function appendHint(
  repoRoot: string,
  report: DebriefReport,
  insight: Insight,
  now: string,
): Promise<ApplyResult> {
  const store = new DebriefStore(repoRoot);
  const existing = store.readHintsSync();

  const hint: DebriefHint = {
    debriefId: report.id,
    insightId: insight.id,
    ...(insight.sliceId ? { sliceId: insight.sliceId } : {}),
    text: insight.title,
    at: now,
  };

  // 同一条建议重复采纳时**不重复追加** —— hints 是给人看的清单，
  // 同一条出现两次只会稀释它的分量。
  const already = existing.some(
    (h) => h.debriefId === hint.debriefId && h.insightId === hint.insightId,
  );
  const next = already ? existing : [...existing, hint];

  mkdirSync(store.root, { recursive: true });
  await atomicWriteJson(store.hintsPath(), next);

  return {
    ok: true,
    writtenTo: `${DEBRIEF_ROOT}/hints.json`.replace(/\\/g, '/'),
    advisories: already ? ['这条提示已经在 hints.json 里 —— 没有重复追加。'] : [],
  };
}

/** 片段文件名：`<kind>--<归属>--<id 后半段>.md`（可读 + 确定性 + 不撞名）。 */
function snippetName(report: DebriefReport, insight: Insight): string {
  const owner = insight.sliceId ?? scopeSlug(report.scope);
  return `${safeSegment(insight.kind)}--${safeSegment(owner)}--${insight.id.slice(4)}.md`;
}

function safeSegment(s: string): string {
  return s.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
}

// ─── 工具 ─────────────────────────────────────────────────────────────

interface LoadedReport {
  ok: true;
  report: DebriefReport;
}
interface LoadFailure {
  ok: false;
  reason: string;
  details: string[];
}

/**
 * 按报告 id 找草稿。
 *
 * 报告 id 里带 scope slug（`slice-foo-20261212T...`），但切片 id 本身
 * 可能含 `-`，**从 id 反推 scope 不可靠**。所以扫一遍 scope 目录 ——
 * 目录数很小（一个 scope 一份），比「猜前缀再回退」可靠。
 */
async function loadReport(
  ctx: LifecycleContext,
  debriefId: string,
): Promise<LoadedReport | LoadFailure> {
  const store = new DebriefStore(ctx.repoRoot);
  const wanted = debriefId.replace(/\.json$/, '');

  for (const scopeDir of store.listScopesSync()) {
    const hit = await store.tryReadScopeDir(scopeDir, wanted);
    if (hit) return { ok: true, report: hit };
  }
  return {
    ok: false,
    reason: `复盘草稿 ${debriefId} 不存在`,
    details: [
      '先跑 zelto debrief <slice-id> 或 zelto debrief --version <label> 生成一份。',
      `草稿在 .zelto/debriefs/ 下（当前已有：${store.listScopesSync().join('、') || '无'}）。`,
    ],
  };
}

function normalizeIds(ids: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    const id = (raw ?? '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

type ScopeResolution =
  | { ok: true; sliceIds: string[] }
  | { ok: false; reason: string; details: string[] };

/**
 * scope → 切片 id 列表（已排序）。
 *
 * 三种 scope 的语义：
 * - `slice`：就是这一片（不存在则报错 —— 拼错 id 不该得到空报告）
 * - `version`：所有计划里 label 相同的版本点名的切片
 * - `plan`：计划里全部切片
 */
function resolveScopeSlices(
  ctx: LifecycleContext,
  scope: DebriefScope,
  plans: VersionPlan[],
): ScopeResolution {
  const sliceIds: string[] = [];

  switch (scope.kind) {
    case 'slice': {
      if (!existsSync(join(ctx.repoRoot, '.zelto', 'slices', `${scope.id}.json`))) {
        return {
          ok: false,
          reason: `切片 ${scope.id} 不存在`,
          details: ['复盘只能针对已存在的切片 —— 拼错 id 不该得到一份空报告。'],
        };
      }
      sliceIds.push(scope.id);
      break;
    }
    case 'version': {
      for (const plan of plans) {
        for (const v of plan.versions) {
          if (v.version !== scope.label) continue;
          for (const s of v.slices) sliceIds.push(s.id);
        }
      }
      if (sliceIds.length === 0) {
        return {
          ok: false,
          reason: `没有任何版本计划里有版本 "${scope.label}"`,
          details: ['用 zelto version status 看看有哪些版本。'],
        };
      }
      break;
    }
    case 'plan': {
      const plan = plans.find((p) => p.id === scope.id);
      if (!plan) {
        return {
          ok: false,
          reason: `版本计划 ${scope.id} 不存在`,
          details: ['用 zelto plan list 看看有哪些计划。'],
        };
      }
      for (const v of plan.versions) {
        for (const s of v.slices) sliceIds.push(s.id);
      }
      if (sliceIds.length === 0) {
        return {
          ok: false,
          reason: `版本计划 ${scope.id} 里一个切片都没有`,
          details: ['计划是空的 —— 先往里加切片。'],
        };
      }
      break;
    }
  }

  return { ok: true, sliceIds: [...new Set(sliceIds)].sort() };
}

/**
 * 可选的 scope 清单（D11：不给 scope 时要**列出有什么可复盘**）。
 *
 * 「不知道有什么可复盘」和「不告诉你就不让跑」是两件不同的事，前者要解决。
 */
export function listAvailableScopes(plans: VersionPlan[]): string[] {
  const lines: string[] = [];
  const withSlices = plans.map((p) => ({
    plan: p,
    versions: p.versions.filter((v) => v.slices.length > 0),
  }));
  const any = withSlices.filter((x) => x.versions.length > 0);

  if (any.length === 0) {
    return ['当前没有带切片的版本计划 —— 用 zelto debrief <slice-id> 复盘单片。'];
  }

  lines.push('可复盘的 scope：');
  for (const { plan, versions } of any) {
    for (const v of versions) {
      lines.push(
        `  --version ${v.version}  （计划 ${plan.id}，${v.slices.length} 片，状态 ${v.status}）`,
      );
    }
    lines.push(`  --plan ${plan.id}  （计划 "${plan.title}"，含以上全部版本）`);
  }
  lines.push('  或直接给一个切片 id：zelto debrief <slice-id>');
  return lines;
}

/** 切片 id → 版本归属（来自全部计划）。第一条命中的胜出（与 `resolveSliceOwnership` 的告警互补）。 */
function collectOwners(plans: VersionPlan[]): Map<string, SliceOwner> {
  const owners = new Map<string, SliceOwner>();
  for (const plan of plans) {
    for (const v of plan.versions) {
      for (const s of v.slices) {
        if (!owners.has(s.id)) owners.set(s.id, { planId: plan.id, version: v.version });
      }
    }
  }
  return owners;
}

/**
 * 读**全量**事件（用于 `gate-slow` 的跨切片基线，ADR-175 D12）。
 *
 * ── 为什么需要这一步（2026-12-12 实测抓到的缺陷）────────────────────
 *
 * `gate-slow` 的判据是「本次耗时 > 该命令**自身历史 p90** × 1.5，样本 ≥ 5」。
 * 历史指「这台机器上这条命令通常多慢」，自然是**跨切片**的。
 * 但生成路径此前只 `read()` 了 scope 内的切片 —— 于是：
 *
 *   `zelto debrief adr-134-symlink-containment` → `gate-slow` 2 条 ✅
 *   `zelto debrief --plan plan-1795507341754`   → `gate-slow` 0 条 ❌
 *   （该计划 6 片里 `lint` 只有 3 次样本，`build` 只有 4 次 —— 都 < 5）
 *
 * 判据没报错，只是**悄悄不命中**。而 ADR-175 §4.3 记录的基线是 3 次命中，
 * 「按计划跑」看起来就像「这项目没问题」—— 这正是「判据静默失效」最坏的形态。
 *
 * ── 为什么把已读的 `eventsBySlice` 合进去而不是重读 scope ────────────
 *
 * scope 内的事件**已按同一口径读过一遍**（`ctx.events.read`）。重读会让
 * 「证据里的这条 gate.result」和「基线里的同一条」来自两次不同的读 ——
 * 中间若有人写了一条事件，两者会对不上。合进来就只有一个来源。
 *
 * ── 为什么不总是读全量 ────────────────────────────────────────────
 *
 * 时间窗、`sliceCount`、证据样本都必须是 scope 内的 —— 那是「这次复盘
 * 看的是哪批事实」。全量只用于基线。两件事分开，才不会被对方带偏。
 */
async function readBaselineEvents(
  ctx: LifecycleContext,
  scopeEvents: Map<string, EventEnvelope[]>,
): Promise<Map<string, EventEnvelope[]>> {
  const merged = new Map<string, EventEnvelope[]>(scopeEvents);
  for (const id of await ctx.events.listStreamIds()) {
    if (merged.has(id)) continue;
    merged.set(id, await ctx.events.read(id));
  }
  return merged;
}
