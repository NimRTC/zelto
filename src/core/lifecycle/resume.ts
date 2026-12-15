// 续跑编排（ADR-086）
//
// `resume` 的判定本来就住在 core（`core/sched/engine.ts` 的 `Scheduler.resume`），
// 所以本模块是个**薄封装**：补上「结果分类」与「面向人的说明」。
//
// 为什么还要包一层：CLI 与 Web 要**同一份**「结果怎么说」。
// `Scheduler.resume` 返回 `{ retryBudgetReset }` ——
// 它没告诉调用方「这次到底做了什么」（是放弃了、跳过了、还是恢复重跑）。
//
// C3: 判定确定性 —— 委托给 Scheduler，本模块不另立判据。

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { SignManager } from '../gate/sign.js';
import { judgeResume, type ResumeJudgment, type SessionContinuation } from '../halt/safe-resume.js';
import { readHaltSnapshot } from '../halt/snapshot.js';
import type { HaltSnapshot } from '../halt/snapshot-types.js';
import { PROTECTED_PATTERNS } from '../policy/engine.js';
import type { ArchGuardRule, PolicyConfig, PolicyRule } from '../policy/types.js';
import { Scheduler } from '../sched/engine.js';
import { findRunConclusion } from '../sched/run-conclusion.js';
import type { LifecycleContext, LifecycleOutcome } from './types.js';
import { fail, ok } from './types.js';

/** 续跑的选项。 */
export interface ResumeOptions {
  /** 标记停机已解决，但**不**重跑 */
  skip?: boolean;
  /** 直接放弃这片 */
  abandon?: boolean;
  /** 重置自动重试预算 */
  resetRetry?: boolean;
}

/**
 * 续跑一片停机的切片。
 *
 * 与 CLI `zelto resume` **同一份判定**（直接调 `Scheduler.resume`）。
 */
export async function resumeSlice(
  ctx: LifecycleContext,
  sliceId: string,
  options: ResumeOptions = {},
): Promise<LifecycleOutcome> {
  const { store, events, via } = ctx;

  // 策略是准入判定的一部分 —— `Scheduler` 要读它来判追溯准入。
  // 用 core 的 `loadPolicy`（不依赖 CLI 的 `loadPolicyConfig`）。
  const policyConfig = await buildPolicyConfig(ctx.repoRoot);

  const scheduler = new Scheduler(store, events, policyConfig);

  const before = await store.read(sliceId);
  const autoResolvedBefore = before.stall.autoResolved;

  // ── 「不处于停机」的分诊（ZD-078）────────────────────────────────────
  //
  // 病灶：`resume` 的判据只有一条 ——「这片停过机没有」。
  // 于是「**从来没停机过**、但被人 `sign --revise` 退回」的片
  // 撞上去只会得到一句 `Slice "x" is not stalled` ——
  // 一句**否定**，不给出路。人拿到它只能去翻文档。
  //
  // 而这一类片**有明确的下一步**（重跑），只是不是 `resume`：
  //
  // | 状态 | 停过机？ | 正确动作 |
  // |---|---|---|
  // | 被退回重跑（`sign --revise`） | **否** | `zelto run <id>` |
  // | 被退回上游（`sign --return`） | **否** | 改规格后重新冻结 |
  // | 真停机 | 是 | `zelto resume <id>` |
  //
  // 所以这里**先分诊**：认出「不是停机、是被退回重跑」，
  // 把错误信息换成**能走的那条命令**。
  //
  // **为什么在编排层而不是 Scheduler 里**：
  // Scheduler 只管状态机，它不认识签字请求（那是 `core/gate/sign.js` 的领域）；
  // 而「被退回」这个事实住在签字请求里 —— 要读它就得引 SignManager。
  // 编排层本来就是「把多个领域的判定编排起来」的地方。
  if (before.stall.class === null && !options.resetRetry) {
    const rerunHint = await diagnoseNotStalled(ctx, sliceId);
    if (rerunHint) {
      return fail(`续跑失败：${rerunHint}`);
    }
  }

  try {
    // `via` 传进去 —— `Scheduler` 写的 `run.resumed` 事件里就带着它。
    //
    // **为什么不在这里补写第二条 `run.resumed`**：
    // 「人做的决定要留痕」（C4）不等于「同一次决定留两条痕」。
    // 补写会让「这片被续跑了几次」翻倍 —— 而 `rework_rate` 之类
    // 「事件条数 ÷ 门禁次数」的指标会被这个翻倍直接带偏。
    // `via` 是**同一条事件的第二个维度**（ADR-084 §4），不是第二条事件。
    const result = await scheduler.resume(sliceId, {
      skip: options.skip,
      abandon: options.abandon,
      resetRetry: options.resetRetry,
      via,
    });

    const after = await store.read(sliceId);

    const advisories: string[] = [];

    // 重试预算：说清楚人自己在重置什么。
    //
    // 「预算已重置」是这次动作**唯一**的效果，混在一堆话里容易被忽略。
    if (options.resetRetry) {
      advisories.push(
        result.retryBudgetReset
          ? `自动重试预算已重置（${autoResolvedBefore} → 0）—— 本次重跑会重新获得自动重试`
          : '自动重试预算本来就是 0，无需重置',
      );
    } else if (autoResolvedBefore > 0) {
      // 预算已用尽却不重置 —— 人重跑后会发现「第一次失败就停机」，
      // 而原因在这里。不说，等于让下一个 agent 轮次白跑。
      const maxRetries = await readMaxRetries(ctx.repoRoot);
      if (maxRetries !== null && autoResolvedBefore >= maxRetries) {
        advisories.push(
          `自动重试预算已用尽（${autoResolvedBefore}/${maxRetries}）—— 重跑后第一次失败就会停机`,
        );
        advisories.push(`修好问题后若要恢复自动重试：zelto resume ${sliceId} --reset-retry`);
      }
    }

    if (options.abandon) {
      return ok(
        '切片已放弃',
        { sliceId, state: after.state, resolution: 'manual_abandon' },
        advisories,
      );
    }
    if (options.skip) {
      return ok(
        '停机已标记为解决（未重跑）',
        { sliceId, state: after.state, resolution: 'manual_skip' },
        advisories,
      );
    }
    if (before.stall.class !== null) {
      return ok(
        '已恢复以便重跑',
        { sliceId, state: after.state, resolution: 'manual_retry' },
        advisories,
      );
    }
    // 没有停机可恢复、也没别的动作时，只报预算那一句就够了 ——
    // 说「已恢复以便重跑」是假话（它本来就没停机）。
    return ok('未执行状态变更', { sliceId, state: after.state, resolution: 'none' }, advisories);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return fail(`续跑失败：${message}`);
  }
}

/**
 * 「这片没停机」的分诊 —— 认出「被退回重跑」，并给出**能走的那条命令**。
 *
 * 认不出来就返回 `null`（= 不是「被退回」这一类，按原样报错）。
 *
 * **判据**：这条片**最新一条**签字请求的状态是 `revised`（退回重跑）
 * 或 `returned`（退回上游）。
 *
 * **为什么要看「最新一条」而不是「有没有一条」**：
 * 一片可能有多条签字请求（重签、撤销后再签）——
 * 判据只看最新那条，否则撤销过的片会一直被判成「被退回」，
 * 而它其实早就签完了。
 *
 * **为什么不给「已停机」也分诊**：
 * `stall.class !== null` 的片 `resume` 本来就能走 ——
 * 那是 `resume` 的**正当用途**，不需要分诊。
 *
 * @returns 给人看的诊断（含出路），或 `null`（不是「被退回」这一类）
 */
async function diagnoseNotStalled(ctx: LifecycleContext, sliceId: string): Promise<string | null> {
  let latest: { status: string } | undefined;
  try {
    const signs = new SignManager(join(ctx.repoRoot, '.zelto'), ctx.events, ctx.store);
    const requests = await signs.list();
    // `list()` 按 requestedAt 倒序 —— 首个命中的就是最新的。
    latest = requests.find((r) => r.sliceId === sliceId);
  } catch {
    // 读不到签字请求 —— **不猜**（猜错 = 给一条走不通的命令）。
    return null;
  }
  if (!latest) return null;

  if (latest.status === 'revised') {
    return (
      `Slice "${sliceId}" 没有停机，但被退回重跑（签字请求 revised）—— ` +
      `该走的是重跑，不是续跑：zelto run ${sliceId}`
    );
  }
  if (latest.status === 'returned') {
    return (
      `Slice "${sliceId}" 没有停机，但被退回上游（签字请求 returned）—— ` +
      `该走的是改规格后重新冻结：zelto check ${sliceId} && zelto freeze ${sliceId}`
    );
  }
  return null;
}

/**
 * 构造 Scheduler 要的策略配置。
 *
 * 与 CLI 的 `loadPolicyConfig` 同口径：**没有项目策略就用兜底**，
 * 但兜底的 `source` 必须是 'fallback'（写集×策略判定只认 'project'）。
 */
async function buildPolicyConfig(repoRoot: string): Promise<PolicyConfig> {
  const { loadPolicy } = await import('../policy/data-access.js');
  const loaded = loadPolicy(repoRoot);
  if (loaded && loaded.rules.length > 0) {
    return {
      rules: loaded.rules as unknown as PolicyRule[],
      protected: [...PROTECTED_PATTERNS],
      ...(loaded.arch ? { arch: loaded.arch as unknown as ArchGuardRule[] } : {}),
    };
  }
  return {
    rules: [
      {
        id: 'allow-src-ts',
        match: { path: 'src/**/*.ts', operation: 'write' },
        action: 'allow',
        basis: 'policy.yaml#allow-src-ts',
      },
      {
        id: 'allow-tests',
        match: { path: 'tests/**/*.ts', operation: 'write' },
        action: 'allow',
        basis: 'policy.yaml#allow-tests',
      },
    ],
    protected: [...PROTECTED_PATTERNS],
  };
}

/**
 * 读配置里的 agent.maxRetries —— 用来判断「预算是否已用尽」。
 *
 * 读不到就返回 null（**不编一个默认值**）：
 * 「不知道上限」与「上限是 2」是两件事，前者不该让人以为预算用尽了。
 */
async function readMaxRetries(repoRoot: string): Promise<number | null> {
  try {
    const { readFileSync, existsSync } = await import('node:fs');
    const { join } = await import('node:path');
    const configPath = join(repoRoot, '.zelto', 'config.yaml');
    if (!existsSync(configPath)) return null;
    const content = readFileSync(configPath, 'utf-8');
    // 配置是 YAML —— 这里只取一个数字字段，不引第三方解析器（core 零依赖，C2）。
    // 用行扫描而不是完整 YAML 解析：只需要 agent.maxRetries 这一个值，
    // 而完整 YAML 解析会把 core 拖进第三方依赖。
    const lines = content.split(/\r?\n/);
    let inAgent = false;
    for (const raw of lines) {
      const line = raw.replace(/#.*$/, '').trimEnd();
      if (/^agent:\s*$/.test(line)) {
        inAgent = true;
        continue;
      }
      if (inAgent) {
        if (/^\S/.test(line)) break; // 离开 agent: 段
        const m = /^\s+maxRetries:\s*(\d+)/.exec(line);
        if (m) {
          const raw = m[1];
          if (raw === undefined) return null;
          return Number.parseInt(raw, 10);
        }
      }
    }
    return null;
  } catch {
    return null;
  }
}

// ─── 从快照续跑还是全量重跑（v1-halt-snapshot-core）────────────────────────
//
// ── 这一层做什么 ────────────────────────────────────────────────────────
// `resumeSlice` 管的是**状态机**（停机分类、状态迁移、预算）。
// `planResume` 管的是另一件事：**从哪儿接着跑**。
//
//   - 有可用的拉闸快照、且判定安全 → 续跑（续同一个会话，ADR-140）；
//   - 否则 → **显式**全量重跑，并把「为什么不续」逐条说出来。
//
// ── 为什么不自动开始跑 ──────────────────────────────────────────────────
// `core/` 不许 import `adapters/`（C2），所以这里不做真正的 agent 启动。
// 这里产出的是**判定结论**（续哪个会话 / 重跑），由 CLI 层
// （v2-halt-resume-cli）照它执行。判定在 core，执行在边界。
//
// ── 为什么住在 resume.ts 而不是新文件 ───────────────────────────────────
// 与 `resumeSlice` 是同一件事的两半（状态怎么走 + 从哪儿跑），
// 调用方总是两个一起用；分开文件反而让人以为可以只用一半。
//
// C1: 只读文件 + 返回结论，不写状态（快照由 halt 一侧写）
// C3: 判定确定性 —— 读文件、纯计算，不调模型、不触网

/** 规划续跑所需的入参。 */
export interface PlanResumeOptions {
  /** `.zelto` 目录 */
  zeltoDir: string;
  /** 切片状态存储 */
  store: import('../slice/store.js').SliceStore;
  /** 事件流（读结论与最新 runId） */
  events: import('../events/stream.js').EventStream;
  /**
   * agent 进程是否还活着。
   *
   * `undefined` = 不知道。CLI 层从预约 / 会话 pid 查出来传进来；
   * core 自己不查进程表（那是平台相关的，且判定要可复现）。
   */
  processAlive?: boolean;
  /** 会话续接能力（CLI 层从适配器能力声明读；不知道就是 'unknown'） */
  sessionContinuation?: SessionContinuation;
  /** 工作目录是否存在（不传则按快照里的 cwd 用 existsSync 判断） */
  worktreeExists?: boolean;
}

/** 规划结论 —— 给 CLI 层执行用。 */
export interface ResumePlan {
  sliceId: string;
  judgment: ResumeJudgment;
  /** 续跑时要续的会话（全量重跑时为 null） */
  sessionId: string | null;
  /** 续跑时的工作目录（全量重跑时也为 null） */
  cwd: string | null;
  /** 人话总结（CLI 直接打印） */
  summary: string;
  /** 快照本身（人要看 stdout/stderr 尾部证据时用） */
  snapshot: HaltSnapshot | null;
}

/** 事件流里出现过的最大的 runId（按出现顺序取最后一个非空的）。 */
function latestRunIdOf(events: ReadonlyArray<{ payload?: unknown }>): string | null {
  let latest: string | null = null;
  for (const e of events) {
    const payload = e.payload as Record<string, unknown> | undefined;
    const runId = payload?.runId;
    if (typeof runId === 'string' && runId.length > 0) latest = runId;
  }
  return latest;
}

/**
 * 规划一次续跑：从快照续，还是全量重跑。
 *
 * 只做判定，不做执行 —— 也**不改任何状态**。
 */
export async function planResume(sliceId: string, options: PlanResumeOptions): Promise<ResumePlan> {
  const snapshot = await readHaltSnapshot(options.zeltoDir, sliceId);
  const slice = await options.store.read(sliceId).catch(() => null);
  const events = await options.events.read(sliceId).catch(() => []);

  const runConclusion = findRunConclusion(events, snapshot?.position.runId ?? null);

  const cwd = snapshot?.position.cwd ?? null;
  const worktreeExists = options.worktreeExists ?? (cwd === null ? null : existsSync(cwd));

  const judgment = judgeResume({
    snapshot,
    sliceState: slice?.state ?? 'unknown',
    processAlive: options.processAlive,
    sessionContinuation: options.sessionContinuation ?? 'unknown',
    worktreeExists,
    runConclusion: runConclusion ? { type: runConclusion.type, at: runConclusion.at } : null,
    latestRunId: latestRunIdOf(events),
  });

  if (judgment.decision === 'resume-from-snapshot' && snapshot) {
    return {
      sliceId,
      judgment,
      sessionId: snapshot.position.sessionId,
      cwd: snapshot.position.cwd,
      summary:
        `从快照续跑：续会话 ${snapshot.position.sessionId}` +
        (snapshot.position.runId ? `（运行 ${snapshot.position.runId}）` : ''),
      snapshot,
    };
  }

  const why = judgment.reasons.length > 0 ? judgment.reasons.join('；') : '没有可用快照';
  return {
    sliceId,
    judgment,
    sessionId: null,
    cwd: null,
    summary: `全量重跑：${why}`,
    snapshot,
  };
}
