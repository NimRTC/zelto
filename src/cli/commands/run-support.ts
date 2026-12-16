// Run support helpers — 执行期共用的判定与门禁辅助
//
// 这些函数原先住在 core-slice.ts 里，但并行执行器（parallel-executor.ts）
// 也要用。把它们独立出来，避免两个模块互相 import 形成环。
//
// C1: 状态仍只落在文件里（切片文件 + 事件流）
// C4: 每个动作写 append-only 事件

import { readdirSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { checkSliceGateGuard, describeGuardKinds } from '../../core/arch/guard-wiring.js';
import { resolveBatchCap } from '../../core/budget/batch-cap.js';
import { BudgetCollector, UNLIMITED_BUDGET } from '../../core/budget/collector.js';
import {
  type BudgetGateAvailability,
  diagnoseBudgetGate,
} from '../../core/budget/gate-availability.js';
import { DEFAULT_WARN_THRESHOLD, RuntimeBudgetGuard } from '../../core/budget/runtime-guard.js';
import type { EventStream } from '../../core/events/stream.js';
import { GateExecutor } from '../../core/gate/executor.js';
import { resolveScope } from '../../core/gate/scope.js';
import { SignManager } from '../../core/gate/sign.js';
import type { GateConfig } from '../../core/gate/types.js';
import { detectSliceType } from '../../core/gate/types.js';
import { pathMatches } from '../../core/pathspec/index.js';
import type { AdapterUsage, ExecutorAdapter } from '../../core/ports/executor.js';
import type { GateCommandSummary, GateScopeSummary } from '../../core/sched/types.js';
import type { SliceData } from '../../core/slice/store.js';
import { parseScopePaths } from '../../core/spec/scope.js';
import { classifyStall, isAutoResolvable, type StallClass } from '../../core/stall/classifier.js';
// ADR-142：配额识别（纯函数，在 core/stall/ 下 —— C3 判定层）
import { detectUsageLimit } from '../../core/stall/usage-limit.js';
import { budgetExhaustedMessage, printOutcome } from './run-messages.js';
import { events, loadConfig, store, worktreeManager, ZELTO_DIR } from './shared.js';

/**
 * 求本片实际会跑的门禁命令（ADR-045）。
 *
 * 与 `GateExecutor.selectCommands` 同一口径：按切片类型查 profile，
 * 查不到就用默认命令。这里只**读**，不判定、不执行。
 *
 * 为什么要单独求一遍：门禁在 agent 跑完之后才执行，那时 agent 已经
 * 走了。agent 必须**事先**知道门禁会用哪套命令，才能用同一套验证自己
 * 的产物 —— 否则门禁②会在 agent 留下的现场上失败（CMake 生成器不一致
 * 是最典型的例子），而失败的报错指向「环境不对」，不指向「产物不对」。
 */
export function resolveGateCommands(sliceType: string): GateCommandSummary[] {
  const config = loadConfig();
  const profile = config.gate.profiles?.[sliceType];
  const commands = profile && profile.length > 0 ? profile : config.gate.commands;
  // 命令原样传下去 —— 裁剪字段就是丢配置（命令级 timeoutSec 会丢）。
  return commands.map((c) => ({
    name: c.name,
    run: c.run,
    ...(c.timeoutSec !== undefined ? { timeoutSec: c.timeoutSec } : {}),
  }));
}

/**
 * 按切片的写集推出它的类型（与门禁选 profile 的口径一致）。
 *
 * 本片**专属**的门禁命令优先（ADR-051）—— `slice.spec.gateCommands` 是
 * 人写的「这片怎么算验过了」，比项目级命令更具体。
 */
export function gateCommandsForSlice(slice: {
  writes: string[];
  spec?: { gateCommands?: Array<{ name: string; run: string; timeoutSec?: number }> };
}): GateCommandSummary[] {
  const specific = slice.spec?.gateCommands;
  if (specific && specific.length > 0) {
    // 原样传下去 —— 裁剪字段就是丢配置（命令级 timeoutSec 会丢）。
    return specific.map((c) => ({
      name: c.name,
      run: c.run,
      ...(c.timeoutSec !== undefined ? { timeoutSec: c.timeoutSec } : {}),
    }));
  }
  return resolveGateCommands(detectSliceType(slice.writes));
}

/**
 * 求本片这轮门禁的**作用域**（ADR-097）。
 *
 * 与门禁执行器同一口径（同一个 `resolveScope`）—— agent 必须知道
 * 「门禁会验哪些用例」，否则它会以为门禁跑全量、自己跑几个用例就行
 * （ADR-045 的教训：口径不一致 = 追溯链断）。
 *
 * 没配 `gate.scope` → 返回 null（包里不带这一段 = 老行为，零变化）。
 */
export function gateScopeForSlice(slice: { writes: string[] }): GateScopeSummary | null {
  const config = loadConfig();
  if (!config.gate.scope || config.gate.scope.rules.length === 0) return null;
  const match = resolveScope(slice.writes, config.gate.scope, pathMatches);
  return {
    scoped: match.source === 'config',
    labels: match.labels,
    reason: match.reason,
  };
}

/**
 * Detect common source directories for default write-set.
 * Scans the project root for typical source directory names.
 */
export function detectDefaultWrites(): string[] {
  const candidates = [
    'src',
    'lib',
    'app',
    'tools',
    'scripts',
    'tests',
    'docs',
    'include',
    'assets',
    'public',
    'components',
    'pages',
  ];
  const found: string[] = [];
  try {
    const entries = readdirSync(process.cwd());
    for (const entry of entries) {
      if (candidates.includes(entry)) {
        try {
          if (statSync(join(process.cwd(), entry)).isDirectory()) {
            found.push(`${entry}/**`);
          }
        } catch {
          /* skip */
        }
      }
      // Also detect root-level config files
      if (
        entry === 'CMakeLists.txt' ||
        entry === 'Makefile' ||
        entry === 'package.json' ||
        entry === 'Cargo.toml' ||
        entry === 'go.mod'
      ) {
        if (!found.includes(entry)) found.push(entry);
      }
    }
  } catch {
    /* cannot read cwd */
  }
  return found;
}

/**
 * Resolve the effective write-set for a slice.
 *
 * Fallback chain:
 *   1. `slice.writes` (already set) — use as-is
 *   2. spec 「范围」 section — parse backticked paths, write back to slice file
 *   3. `detectDefaultWrites()` — last-resort default
 *
 * C1: resolved write-set is persisted back into `.zelto/slices/<id>.json`.
 *
 * ADR-122：refreeze 的重推**不在这里** —— freeze 编排已下沉到
 * `core/lifecycle/freeze.ts`，CLI 的 freeze 命令只调 `freezeSlice`，
 * 由 core 的 `resolveEffectiveWrites(refreeze=true)` 统一重推（判定单一真源，C3）。
 * 本函数仅服务 run / batch 等只读口径，不接 refreeze 参数。
 *
 * @param persist false 时只算不写 —— 只读命令（zelto batch）用这个口径，
 *                免得「只查不跑」的命令把状态改了。
 * @returns the resolved write-set, and whether it was changed
 */
export async function resolveWriteSet(
  sliceId: string,
  persist: boolean = true,
): Promise<{ writes: string[]; changed: boolean; source: 'slice' | 'spec' | 'default' }> {
  const slice = await store.read(sliceId);

  if (slice.writes.length > 0) {
    return { writes: slice.writes, changed: false, source: 'slice' };
  }

  // 2. Parse the spec 「范围」 section
  let specWrites: string[] = [];
  try {
    const specContent = await readFile(slice.spec.path, 'utf-8');
    specWrites = parseScopePaths(specContent);
  } catch {
    specWrites = [];
  }

  if (specWrites.length > 0) {
    if (persist) {
      slice.writes = specWrites;
      await store.write(slice);
    }
    return { writes: specWrites, changed: true, source: 'spec' };
  }

  // 3. Fall back to directory detection
  const detected = detectDefaultWrites();
  if (detected.length > 0) {
    if (persist) {
      slice.writes = detected;
      await store.write(slice);
    }
    return { writes: detected, changed: true, source: 'default' };
  }

  return { writes: [], changed: false, source: 'slice' };
}

/**
 * 写集 × 策略的预检 —— 「这片注定跑不起来就别跑」（ADR-042）。
 *
 * 病灶（实测于 nimrtc-zelto v2-ai-decision，2026-11-17）：
 *   切片写集声明 `demo-agent-realtime/**`，policy.yaml 的 allow 规则不覆盖它
 *   → agent 起跑，第一次写文件就被 hook 按 `policy.yaml#default` 拒绝
 *   → 换路径再试 → 再被拒 → 一路烧 token 直到 30 分钟超时耗尽。
 *   **worktree 里一个字节代码都没留下。**
 *
 * 为什么这个检查要出现在三个地方（check / freeze / run）：
 *   `check` 早就有这个判据，但它**只是一个命令** —— 人不主动跑它，
 *   判定就只是屏幕上的一段字。真正的闸门在**会改变状态的路径**上：
 *     - `freeze`：把规格钉死成「基线」的那一刻
 *     - `run`：agent 真正开跑的那一刻（最后一道，也是最贵的一道）
 *   三处共用同一个判据，避免「check 拦得住但 run 拦不住」这种
 *   **判定有、闸门没接上**的半成品状态。
 *
 * 判据本身在 core/spec/write-set-policy.ts（纯计算，C2/C3 合规）。
 * 这里只负责：取策略 → 跑判定 → 落事件 → 决定放不放行。
 */
export interface WriteSetPolicyVerdict {
  /** 可以开跑 */
  ok: boolean;
  /** 阻断项的人话说明（空 = 无阻断） */
  details: string[];
  /** 提示项 */
  advisories: string[];
}

/**
 * 跑一次写集 × 策略的预检。
 *
 * @param sliceId 切片 id（用于把判定写进事件流）
 * @param writes  有效写集（必须是解析后的最终写集，不是 slice.writes）
 */
export async function precheckWriteSetAgainstPolicy(
  sliceId: string,
  writes: string[],
): Promise<WriteSetPolicyVerdict> {
  const { evaluateWriteSetAgainstPolicy } = await import('../../core/spec/write-set-policy.js');
  const { loadPolicyConfig } = await import('./shared.js');

  // 策略读不出来 = 没有判据 = 放行。
  // 读策略失败不该让流程卡死：策略本身有独立的存在性检查，
  // 这里判不了就说「判不了」，而不是编一个「跑不起来」的结论。
  let policyConfig = null;
  let policySource: 'project' | 'fallback' = 'fallback';
  try {
    const loaded = loadPolicyConfig();
    policyConfig = loaded;
    policySource = loaded.source;
  } catch {
    policyConfig = null;
  }

  // ── 兜底策略不能用来阻断 ─────────────────────────────────────────────
  //
  // 项目没有自己的 `policy/policy.yaml` 时，`loadPolicyConfig` 回落到的
  // 是 **zelto 自己的兜底策略**（`src/**/*.ts` / `tests/**/*.ts`）——
  // 那是给 TypeScript 项目用的。拿它去判一个 C++ 项目的写集
  // （`src/engine/src/foo.cpp`）会得出「不在任何允许规则覆盖范围内」，
  // **一个纯误判**：那个路径在项目自己的策略里很可能被允许，
  // 只是这个项目还没写策略而已。
  //
  // 「还没写策略」和「策略不允许」是两件事。前者不该拦人。
  // 阻断性判定只认项目自己的策略（source === 'project'）。
  if (policySource !== 'project') {
    return { ok: true, details: [], advisories: [] };
  }

  const result = evaluateWriteSetAgainstPolicy(writes, policyConfig);
  const details = result.conflicts.map((c) => c.message);
  const advisories = result.advisories.map((a) => a.message);

  if (details.length > 0 || advisories.length > 0) {
    // 判定要留痕（C4）：「为什么没跑」必须事后可查。
    await events.append(sliceId, 'spec.checked', 'cli', {
      sliceId,
      issues: details.length,
      passed: details.length === 0,
      details: [...details, ...advisories],
      phase: 'write-set-policy',
    });
  }

  return { ok: details.length === 0, details, advisories };
}

/**
 * 记一次 agent 会话的用量（ADR-035 §3.3 / §3.4）。
 *
 * 记账的唯一入口。适配器不知道切片 id、也不该知道事件流（C2：依赖单向向下），
 * 所以由 CLI 在 agent 退出后调用 `adapter.getUsage()`，把结果写成事件。
 *
 * 返回本次会话记下的花费（美元），拿不到用量数据时返回 null ——
 * **null 的含义是「没测到」，不是「零」**（两者必须能区分开，
 * 否则又是一道假闸门）。
 *
 * 记不到用量不是错误：适配器可能压根不实现 `getUsage`。
 * 那就什么都不写，让「没测到」这件事在 `run.finished.costUsd = null` 里可见。
 */
export async function recordAdapterUsage(
  sliceId: string,
  adapter: ExecutorAdapter,
  sessionId: string,
): Promise<number | null> {
  if (typeof adapter.getUsage !== 'function') return null;

  let usage: AdapterUsage | null;
  try {
    usage = adapter.getUsage(sessionId);
  } catch {
    // 适配器取数失败不是致命的 —— 记成「没测到」，不阻断流程
    return null;
  }
  if (!usage) return null;

  const payload: Record<string, unknown> = {
    amount: usage.costUsd,
    source: 'agent',
    adapter: adapter.name,
    sessionId,
  };
  if (usage.model !== undefined) payload.model = usage.model;
  if (usage.inputTokens !== undefined) payload.inputTokens = usage.inputTokens;
  if (usage.outputTokens !== undefined) payload.outputTokens = usage.outputTokens;

  try {
    await events.append(sliceId, 'budget.spent', 'zelto', payload);
  } catch (err) {
    // 写事件失败不是致命的 —— 账单漏记不该让整个 run 崩掉。
    // 但这件事必须让人看得见，所以打印一行警告。
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`  ⚠️  Could not record usage: ${msg}`);
  }
  return usage.costUsd;
}

/**
 * 把**闸门判定时读到的**花费记进账本（ADR-163 决策 5）。
 *
 * 为什么需要这条独立通道：
 *   被闸门叫停时，`settleRunCost` **不会被调用** ——
 *   而它才是写 `budget.spent` 的唯一入口。于是那一轮花的钱
 *   在账本上**记为 0**（`BudgetCollector.getSpent` 只读 `budget.spent` 事件）。
 *
 *   后果不是「少记一次」—— 是「累计花费永远偏低」，
 *   而闸门实际拦下的金额恰恰是判断「这个上限设得合不合理」的唯一依据。
 *
 * 为什么用**闸门判定时的**金额，而不是叫停后再去 `getUsage`：
 *   1. 叫停之后 agent 已经死了，`getUsage` 未必还能拿到最终用量；
 *   2. 更重要的是 —— **闸门当时知道的数字**才是「为什么被拦」的那个数字。
 *      用事后读到的另一个数字，账本就和「拦住的理由」对不上了。
 *
 * @param spentUsd 闸门判定时读到的累计花费（null = 测不到 → 不记）
 * @param limitUsd 上限（写进事件里，让人一眼看出超了多少）
 * @param eventStream 事件流（默认用共享实例；测试可注入自己的）
 */
export async function recordBudgetGateSpend(
  sliceId: string,
  adapter: ExecutorAdapter,
  sessionId: string,
  spentUsd: number,
  limitUsd: number,
  eventStream?: EventStream,
): Promise<void> {
  if (!Number.isFinite(spentUsd) || spentUsd < 0) return;

  const payload: Record<string, unknown> = {
    amount: spentUsd,
    source: 'budget_gate',
    adapter: adapter.name,
    sessionId,
    limitUsd,
  };

  try {
    await (eventStream ?? events).append(sliceId, 'budget.spent', 'zelto', payload);
  } catch (err) {
    // 写事件失败不是致命的 —— 账单漏记不该让整个 run 崩掉。
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`  ⚠️  Could not record budget-gate spend: ${msg}`);
  }
}

/** 一次运行的花费结算结果。 */
export interface RunCostSettlement {
  /** 本次会话花费（美元）；null = 没测到（不是零） */
  costUsd: number | null;
  /** 是否已超预算。超了就已经写下 `stall.classified` 停机事件 */
  exhausted: boolean;
  /** 累计已花费 */
  spent: number;
  /** 上限（Infinity = 不限） */
  limit: number;
}

/**
 * 一次 agent 会话结束后的花费结算（ADR-035 §3.4 / §3.5）。
 *
 * 做两件事，顺序不能换：
 * 1. **先记账** —— 把本次会话的真实花费写成 `budget.spent` 事件；
 * 2. **再复判预算** —— 记账之后才知道总额，超预算的切片不许进 gate。
 *
 * 「适配器没报用量」按「未测到」处理：**不判定超支**（没有数据不等于超支），
 * 但 `costUsd = null` 让「没测到」这件事在事件流里可见 —— 否则又是一道假闸门。
 *
 * 上限为「不限」时永远不算超支（`limit` 是 Infinity）。
 */
export async function settleRunCost(
  sliceId: string,
  adapter: ExecutorAdapter,
  sessionId: string,
): Promise<RunCostSettlement> {
  const costUsd = await recordAdapterUsage(sliceId, adapter, sessionId);

  let spent = 0;
  let limit = Number.POSITIVE_INFINITY;
  try {
    const budget = new BudgetCollector(events, ZELTO_DIR);
    [spent, limit] = await Promise.all([budget.getSpent(sliceId), budget.getLimit(sliceId)]);
  } catch {
    // 读不到账本就不判定超支 —— 闸门打不开不该由一次读取失败决定
    return { costUsd, exhausted: false, spent, limit };
  }

  const exhausted = Number.isFinite(limit) && spent >= limit;
  if (exhausted) {
    // 停机事件只在这里写一次 —— 判定与写事件绑在一起，
    // 免得「判定」和「留痕」两处实现漂移。
    await events.append(sliceId, 'stall.classified', 'zelto', {
      sliceId,
      class: 'budget_exhausted',
      spent,
      limit,
    });
  }

  return { costUsd, exhausted, spent, limit };
}

/**
 * Check if a slice has exceeded its budget limit.
 * Returns true if budget is OK, false if exhausted.
 */
export async function checkBudget(id: string): Promise<boolean> {
  try {
    const budget = new BudgetCollector(events, ZELTO_DIR);
    const exhausted = await budget.isExhausted(id);
    if (exhausted) {
      const [spent, limit] = await Promise.all([budget.getSpent(id), budget.getLimit(id)]);
      // 措辞与 run-messages 共用 —— 起跑前超预算与跑完超预算是同一件事，
      // 只是发生时机不同，不该让人以为是两种错误。
      printOutcome(budgetExhaustedMessage({ sliceId: id }, spent, limit));
      await events.append(id, 'stall.classified', 'zelto', {
        sliceId: id,
        class: 'budget_exhausted',
        spent,
        limit,
      });
      return false;
    }
    return true;
  } catch (_err) {
    // Budget check failure is non-fatal — proceed without enforcement
    return true;
  }
}

/**
 * Run gate② for a finished slice and file a sign request.
 *
 * The gate executes inside the slice's worktree so it validates the agent's
 * actual output, not the main worktree.
 *
 * @param options.mode 门禁是从哪条路径发起的（`'serial'` 前台单片 / `'parallel'` 批次收尾）。
 *   只进事件的 payload（`gateMode`），不参与判定。ADR-174 §2.1 之后同一批门禁
 *   可能是串行也可能是并发跑的，两种耗时分布不可比 —— 复盘要能把它们分开取样。
 */
export async function autoGateAfterRun(
  id: string,
  options: { mode?: 'serial' | 'parallel' } = {},
): Promise<void> {
  const config = loadConfig();
  const gateConfig: GateConfig = {
    commands: config.gate.commands.map((c) => ({
      name: c.name,
      run: c.run,
      ...(c.timeoutSec !== undefined ? { timeoutSec: c.timeoutSec } : {}),
    })),
    profiles: config.gate.profiles,
    ...(config.gate.acceptance ? { acceptance: config.gate.acceptance } : {}),
    // 门禁作用域（ADR-097）—— 自动门禁与手动门禁**同一套**规则，
    // 否则「agent 验过的东西」与「门禁验的东西」口径不一致（ADR-045）。
    ...(config.gate.scope ? { scope: config.gate.scope } : {}),
    timeoutSec: config.gate.timeoutSec,
    ...(config.gate.submoduleCheck !== undefined
      ? { submoduleCheck: config.gate.submoduleCheck }
      : {}),
    retry: { max: config.gate.retry.max, budgetStepUsd: 0.05 },
  };

  // Gate runs inside the slice's worktree so it validates the agent's actual output
  const manager = worktreeManager();
  const gateRoot = manager.exists(id) ? manager.pathFor(id) : process.cwd();

  // ── 架构护栏（切片级，ADR-027 Q2）────────────────────────────────
  // 与 `zelto gate` 同一口径：只看与本片写集相关的偏离，无设计时跳过。
  // 拦下时不进门禁、不改状态 —— 等人修好或改 policy 后重跑。
  try {
    const slice = await store.read(id);
    const sliceGuard = await checkSliceGateGuard(slice.writes, { scanRoot: gateRoot });
    if (sliceGuard?.verdict.blocked) {
      console.log(
        `  Arch:     ❌ 架构护栏拦截：${describeGuardKinds(sliceGuard.verdict, 'blocked')}`,
      );
      console.log(`  Design:   ${sliceGuard.designId}`);
      console.log('  修好偏离或改 policy.yaml 的 arch 段后重跑门禁。');
      return;
    }
    if (sliceGuard?.verdict.needsConfirm) {
      console.log(
        `  Arch:     ⚠️  待确认（不拦）：${describeGuardKinds(sliceGuard.verdict, 'pending')}`,
      );
    }
  } catch {
    // 读不到切片或扫不到图就不拦 —— 门禁自己的命令会给出结论
  }

  const executor = new GateExecutor(store, events, gateConfig, gateRoot);
  console.log(`\n  Auto-running gate②...`);
  console.log(`  CWD: ${gateRoot}`);
  const report = await executor.execute(
    id,
    'zelto',
    options.mode ? { via: `auto-gate:${options.mode}` } : {},
  );

  console.log(`  Gate commands: ${report.results.length}`);
  // 门禁作用域（ADR-097）：自动门禁也必须说清楚「这次跑的是全量还是收窄」。
  if (report.scope) {
    if (report.scope.scoped) {
      console.log(
        `  Scope: 🎯 收窄（标签：${report.scope.labels.join('、')}）—— 跑了 ${report.scope.testCount ?? '?'} / ${report.scope.totalTestCount ?? '?'} 个用例`,
      );
    } else {
      console.log(`  Scope: 全量（${report.scope.reason}）`);
    }
  }
  for (const r of report.results) {
    const icon = r.passed ? '✅' : '❌';
    console.log(
      `    ${icon} ${r.command} (${r.durationMs.toFixed(0)}ms, exit ${r.exitCode ?? 'signal'})`,
    );
    if (!r.passed) {
      // ZD-027：先给结构化失败用例清单，再退回裸 stderr。
      const failures = r.failures ?? [];
      if (failures.length > 0) {
        const runner = r.runner && r.runner !== 'unknown' ? ` · ${r.runner}` : '';
        console.log(`       ✗ 失败用例${runner}：${failures.length} 个`);
        for (const f of failures.slice(0, 8)) {
          const name = f.test?.trim() || '(未命名用例)';
          const loc = f.location ? `  ${f.location}` : '';
          console.log(`         ✗ ${name}${loc}`);
          if (f.message) {
            for (const ml of f.message.split('\n').slice(0, 4)) {
              console.log(`             ${ml.slice(0, 200)}`);
            }
          }
        }
        if (failures.length > 8) {
          console.log(`         … 另有 ${failures.length - 8} 个（见 gate.result 事件）`);
        }
      } else if (r.stderr) {
        const stderrLines = r.stderr
          .split('\n')
          .filter((l) => l.trim())
          .slice(0, 5);
        for (const line of stderrLines) {
          console.log(`       ${line.slice(0, 200)}`);
        }
      }
    }
  }

  if (report.passed) {
    console.log(`  Gate: ✅ Passed (${report.totalDurationMs.toFixed(0)}ms)`);
    await store.transit(id, 'GATE_PASS');
    await events.append(id, 'slice.state.changed', 'zelto', {
      sliceId: id,
      from: 'frozen',
      to: 'completed',
      event: 'GATE_PASS',
    });

    const signManager = new SignManager(ZELTO_DIR, events, store);
    const signReq = await signManager.request(id, 'zelto');
    console.log(`  Sign: 📋 Request created (${signReq.id})`);
    console.log(`  Next: zelto sign ${id} --approve`);
  } else {
    console.log(`  Gate: ❌ Failed (${report.totalDurationMs.toFixed(0)}ms)`);
    if (report.retryCount > 0) {
      console.log(`  Retries: ${report.retryCount}`);
    }
    console.log(`  Run: zelto gate ${id} to retry`);
  }
}

/**
 * 标记一片「停机」：退回 `frozen` + 写停机分类 + 留痕。
 *
 * 这是**停机的唯一落点** —— 前台跑、并行跑、后台跑三条路径的失败都走这里，
 * 免得三处各写各的、行为漂移（ADR-047）。
 *
 * 三件事，顺序不能换：
 *
 * 1. **退回 `frozen`**（`RUN_FINISH`）—— 状态机里 `running --RUN_FINISH--> frozen`
 *    正是这条退路（frozen 可再次 `RUN_START`）。不退回的话切片卡在 `running`，
 *    准入只认 frozen / completed，于是 `run` / `merge` / `resume` 全堵死，
 *    唯一出路是 `abandon` —— 整个切片作废，规格得重写。
 *    「agent 挂一次，切片就废了」不是设计意图：失败通常重跑就能过。
 *
 * 2. **写停机分类** —— 让它出现在 `zelto stall` / `zelto next` 里，
 *    人被交还控制权，就得看得见哪些切片等着他处理。
 *
 * 3. **写 append-only 事件** —— 停机是追溯链上的一环（C4）。
 *
 * @returns 是否真的退了状态（`false` 表示切片本来就不在 running）
 */
export async function markSliceStalled(
  id: string,
  stallClass: StallClass,
  options?: {
    exitCode?: number | null;
    reason?: string;
    actor?: string;
    /**
     * ADR-142：配额重置时间（`resetAt` / `retryAfterSec`）。
     *
     * **只在 `usage_limit` 时有意义** —— 别的分类没有「等多久」这回事。
     * 取不到就传 null —— **如实留空，不编**。
     */
    resetAt?: string | null;
    retryAfterSec?: number | null;
  },
): Promise<{ reverted: boolean; from: string | null; to: string | null }> {
  const actor = options?.actor ?? 'zelto';
  const exitCode = options?.exitCode ?? null;

  // 先退状态：哪怕后面写分类失败，切片也已经是可重跑的 frozen，
  // 而不是卡死的 running。
  const rollback = await rollbackStalledSlice(id, { reason: options?.reason, actor });

  try {
    const slice = await store.read(id);
    slice.stall.class = stallClass;
    slice.stall.gateRetries = 0;
    await store.write(slice);

    await events.append(id, 'stall.classified', actor, {
      sliceId: id,
      class: stallClass,
      exitCode,
      runAborted: true,
      stateFrom: rollback.from,
      stateTo: rollback.to,
      // ADR-142：配额重置时间（只有 usage_limit 才有）。
      // 取不到 → null（**不编**）。
      ...(stallClass === 'usage_limit'
        ? {
            resetAt: options?.resetAt ?? null,
            retryAfterSec: options?.retryAfterSec ?? null,
          }
        : {}),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`  ⚠️ Could not write stall info: ${msg}`);
  }

  return rollback;
}

/**
 * Handle a failed agent execution. For auto-resolvable stalls (permission_prompt,
 * environment_failure, context_exhaustion), automatically retry up to maxRetries.
 * For non-auto-resolvable stalls, write stall info and return 'stall'.
 *
 * ## `agentOutput` —— 配额识别（ADR-142）
 *
 * `options.agentOutput` 是**可选**的 agent 输出文本（stdout + stderr）。
 * 传了就用它识别「服务端配额耗尽」；不传 = 拿不到输出 = 识别不了 =
 * 退回改动前的行为。
 *
 * **为什么必须靠输出而不是退出码**：agent 撞配额时退出码就是普通的非 0 ——
 * 退出码**说不了**这件事。
 *
 * **为什么识别了就直接停机**：配额墙**不会**因为重试而恢复 ——
 * 重试只是再撞一次同样的墙，还要重新起一个 agent 会话重新烧 token，
 * 并把重试预算烧光（真需要重试的机会也没了）。
 *
 * @returns 'retry' if auto-retry is happening, 'stall' if the slice should stall
 */
export async function handleAgentFailure(
  id: string,
  exitCode: number | null,
  // attempts 统一语义：调用方传「本次失败之前已失败的次数」（循环下标/retry 计数，
  // 首次失败传 0 或不传）。函数内 +1 得到含本次的总次数再喂 classifyStall。
  // 不许在调用方预先 +1 —— supervisor 曾在自增后传值导致双重计数。
  options?: { maxRetries?: number; agentOutput?: string; attempts?: number },
): Promise<{ action: 'retry' | 'stall'; retryCount?: number }> {
  // ADR-142：先看是不是服务端配额耗尽。
  //
  // **为什么放在 classifyStall 之前**：识别结果决定的是 **type**，
  // 而 `classifyStall` 只接 type 字符串（core 的判定层不读输出 ——
  // 那会让 core 依赖「输出存在哪」的形状）。
  const usageLimit = detectUsageLimit(options?.agentOutput);

  const stallClass = classifyStall({
    type: usageLimit.isUsageLimit
      ? 'usage_limit'
      : exitCode === null
        ? 'build_failure'
        : 'test_failure',
    message: `Agent exited with code ${exitCode ?? 'signal'}`,
    // 真实的重试轮次，不是写死的 1。
    //
    // 病灶：三处调用都传 `attempts: 1`，于是 `classifyStall` 里
    // 「attempts >= 2 → cognitive_stuck」这条规则**永远不可能触发**，
    // 同一失败每轮都被归成 environment_failure（可自愈），重试预算被烧光。
    // 传真实轮次：第一次失败 attempts=1，第二次起就是 2 → 不可自愈 → 停机。
    attempts: (options?.attempts ?? 0) + 1,
  });

  const maxRetries = options?.maxRetries ?? 2;

  // Check if this stall class is auto-resolvable
  let budgetExhausted = false;
  if (isAutoResolvable(stallClass)) {
    try {
      const slice = await store.read(id);
      const currentRetries = slice.stall.autoResolved ?? 0;

      if (currentRetries < maxRetries) {
        // Auto-retry: increment counter, log, return retry signal
        slice.stall.autoResolved = currentRetries + 1;
        // Don't set stall.class — slice is not stalled, just retrying
        await store.write(slice);

        await events.append(id, 'stall.classified', 'zelto', {
          sliceId: id,
          class: stallClass,
          exitCode,
          runAborted: true,
          autoRetry: true,
          retryCount: currentRetries + 1,
          maxRetries,
        });

        console.log(`  🔄 Auto-retrying (${currentRetries + 1}/${maxRetries})...`);
        return { action: 'retry', retryCount: currentRetries + 1 };
      }

      // Max retries exhausted — fall through to stall
      budgetExhausted = true;
      console.log(`  ⚠️ Auto-retry exhausted (${currentRetries}/${maxRetries}) — stalling`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`  ⚠️ Could not check retry state: ${msg}`);
      // Fall through to stall
    }
  }

  // Non-auto-resolvable or retries exhausted: 停机 = 退 frozen + 写分类。
  const rollback = await markSliceStalled(id, stallClass, {
    exitCode,
    reason: `agent failed: ${exitCode ?? 'signal'}`,
    // ADR-142：配额重置时间进事件（取不到就是 null —— 不编）。
    resetAt: usageLimit.resetAt,
    retryAfterSec: usageLimit.retryAfterSec,
  });

  // Prominent stall notification
  const border = '═'.repeat(46);
  console.log(`\n  ╔${border}╗`);
  console.log(`  ║  ⚠️  SLICE STALLED: ${id.padEnd(28)}║`);
  console.log(`  ║  Class: ${stallClass.padEnd(36)}║`);
  console.log(`  ║  Action: zelto resume ${id.padEnd(22)}║`);
  console.log(`  ╚${border}╝\n`);
  if (rollback.reverted) {
    console.log(`  切片已退回 frozen —— 修好问题后直接重跑: zelto run ${id}\n`);
  }
  // 预算耗尽要说清 —— 不说，人重跑后才发现「第一次失败就停机」，
  // 而那时候已经白跑了一轮 agent（ADR-052）
  if (budgetExhausted) {
    console.log(
      `  ⚠️ 自动重试预算已用尽（${maxRetries}/${maxRetries}）—— 不重置预算的话，` +
        `下次失败会直接停机`,
    );
    console.log(`     恢复自动重试: zelto resume ${id} --reset-retry\n`);
  }

  // ADR-142：配额耗尽**必须说清「等，别重跑」** ——
  //
  // 配额耗尽的退出码与普通失败**一模一样**，
  // 人看到「agent failed」的第一反应必然是「重跑」→ 再撞一次墙 → 再烧一遍。
  //
  // 而且它**没有**走上面的「重试预算用尽」那条提示 ——
  // 配额不可自动恢复，压根不进重试分支。必须**单独**说。
  if (usageLimit.isUsageLimit) {
    console.log(`  ⚠️ Agent 服务端配额已耗尽（识别特征: ${usageLimit.matched}）`);
    console.log(`     重试没用 —— 配额不会因为重试而恢复（zelto 也不自动重试它）。`);
    if (usageLimit.resetAt) {
      console.log(`     恢复时间: ${usageLimit.resetAt}`);
    } else if (usageLimit.retryAfterSec !== null) {
      console.log(`     恢复时间: 约 ${usageLimit.retryAfterSec} 秒后`);
    } else {
      console.log(`     恢复时间: 未知（agent 没报）—— 查服务商的配额页面`);
    }
    console.log(`     人要做的: 等配额恢复，或换个账号 / 模型。\n`);
  }

  return { action: 'stall' };
}

/**
 * 把「跑挂了」的切片退回 `frozen`（ADR-047）。
 *
 * 为什么必须退状态，而不是只写停机分类：
 *
 * 切片卡在 `running` 时，四条路全堵死：
 *   - `zelto run` 拒绝跑（准入只认 frozen / completed）
 *   - `zelto merge` 不收它（没签字）
 *   - `zelto resume` 说它没停机 —— 或者反过来：清了停机却仍是 running
 *   - 唯一出路是 `zelto abandon` —— 整个切片作废，规格得重写
 *
 * 也就是「agent 挂一次，切片就废了」。这不是设计意图：agent 失败通常意味着
 * **重跑就能过**（环境抖动、上下文超限、边界划窄），人看一眼就能重跑。
 *
 * 状态机里 `running --RUN_FINISH--> frozen` 正是这条退路（frozen 可再次
 * RUN_START），所以这里用 `RUN_FINISH` 事件退回 frozen —— 与 ADR-037 的
 * 越界回退同一条路径、同一个语义：「这一轮跑完了，但不算数」。
 *
 * 不自动重试：agent 失败不该由 zelto 替人决定「再试一次」——
 * 重试预算由 `handleAgentFailure` 的自动重试逻辑管（那是配置里写明的），
 * 退到 frozen 是把控制权交还给人。
 *
 * C1: 状态只落在文件里；C4: 留痕写 append-only 事件
 */
export async function rollbackStalledSlice(
  id: string,
  options?: { reason?: string; actor?: string },
): Promise<{ reverted: boolean; from: string | null; to: string | null }> {
  const actor = options?.actor ?? 'zelto';

  let slice: SliceData;
  try {
    slice = await store.read(id);
  } catch {
    return { reverted: false, from: null, to: null };
  }

  const from = slice.state;
  if (from !== 'running') {
    // 不是 running 就不用退 —— frozen / completed 本来就能再跑，
    // 硬转会撞「Invalid transition」。
    return { reverted: false, from, to: from };
  }

  try {
    await store.transit(id, 'RUN_FINISH', actor);
    await events.append(id, 'slice.state.changed', actor, {
      sliceId: id,
      from,
      to: 'frozen',
      event: 'RUN_FINISH',
    });
    return { reverted: true, from, to: 'frozen' };
  } catch {
    // 状态被别处改过（比如人手工改过）—— 不强改，停机分类照写。
    return { reverted: false, from, to: from };
  }
}

/**
 * 「agent 还没起来就中止了」—— 把切片退回 `frozen`，不留停机分类。
 *
 * 病灶（实测于 nimrtc-zelto v4-ai-teammate，2026-11-18）：
 *
 *   `zelto version start v4` → 并行执行器先 `startRun`（切片 → `running`），
 *   再建 worktree、再装写集守卫。装守卫时 git status 超时（ETIMEDOUT），
 *   执行器 abort 整批 —— 但**切片留在了 `running`**。
 *
 *   而这个状态**没人能救**：
 *   - `zelto run` 拒绝跑（准入只认 frozen / completed）
 *   - `zelto merge` 不收它（没签字）
 *   - `zelto stall --reap` 看不见它 —— 见 `findOrphanShells`：它按
 *     「会话/任务文件里的活性记录」判定，而这片**连会话文件都没写**
 *     （agent 根本没起），`classifyLiveness(null)` 返回 `finished`
 *     （不是 stale/dead）→ 不算空壳 → 不在清理名单里
 *   - 唯一出路是 `zelto abandon` —— 整个切片作废，规格得重写
 *
 * 也就是「环境抖一下，切片就废了」。这不是设计意图：拿不到预约是
 * **环境问题**，重跑就行（与「agent 失败通常重跑就能过」同一条理）。
 *
 * 为什么**不**写停机分类：停机的语义是「agent 跑了但没成」，
 * 而这里 agent 压根没跑 —— 写分类会让 `zelto next` 把人往一片
 * 根本没开工的切片上引。退到 `frozen` 就够了：它本来就是「可再跑」。
 *
 * 与 `markSliceStalled` 的区别：那个写停机分类（agent 跑了没成），
 * 这个不写（agent 没跑）。两条退路都落到 `frozen`。
 *
 * C1: 状态只落在文件里；C4: 留痕写 append-only 事件
 */
export async function revertRunAbortedBeforeStart(
  id: string,
  options?: { reason?: string; actor?: string },
): Promise<{ reverted: boolean; from: string | null; to: string | null }> {
  const actor = options?.actor ?? 'zelto';
  const reason = options?.reason ?? 'agent 未开跑即中止';

  // 退状态 —— 与 ADR-037 的越界回退同一条路、同一个语义：
  // 「这一轮没跑成，但不算数，可以再跑」。
  const rollback = await rollbackStalledSlice(id, { reason, actor });
  if (!rollback.reverted) return rollback;

  // 留痕：为什么这一轮没跑成。事件里说清「agent 没起」，
  // 否则人看到 run.aborted 会以为 agent 跑了却没成果。
  await events.append(id, 'run.aborted', actor, {
    sliceId: id,
    reason,
    agentStarted: false,
    stateFrom: rollback.from,
    stateTo: rollback.to,
  });

  return rollback;
}

/**
 * 处置「写集越界」的切片：退回 `frozen` 并留痕。
 *
 * 为什么必须退回 `frozen`（而不是把切片留在 `running`）：
 *
 * 越界之后 agent 已经跑完了，但这一轮**不算数** —— 门禁没跑、签字没发。
 * 如果状态留在 `running`，人就再也动不了这个切片：
 *   - `zelto run` 拒绝跑（状态必须是 frozen 或 completed）
 *   - `zelto merge` 不收它（没签字）
 *   - `zelto resume` 说它没停机
 *   - 唯一出路是 `zelto abandon` —— 整个切片作废，规格得重写
 *
 * 也就是「越界一次，切片就废了」。这不是设计意图：越界通常意味着**写集
 * 划窄了**（agent 需要动一个没写进写集的文件），人扩一下写集重跑就行。
 *
 * 状态机里 `running --RUN_FINISH--> frozen` 正是这条退路（frozen 可再次
 * RUN_START）。所以这里用 `RUN_FINISH` 事件退回 frozen：
 *   - 可重跑：人扩写集后 `zelto run` 直接能跑
 *   - 不自动重试：越界不是 agent 的错，是边界划错了，重试还是越界
 *   - 不进 gate、不发签字请求 —— 与 ADR-014 §5 一致
 *
 * C1: 状态只落在文件里；C4: 留痕写 append-only 事件
 */
export async function handleWriteSetViolation(
  id: string,
  options?: {
    violations?: string[];
    tampered?: string[];
    reason?: string;
    /**
     * 额外写进事件 payload 的字段。
     *
     * 现在带的是 `progress`（「做成了什么」）——
     * 越界被拦下恰恰是最需要它的时候：agent 越界写了一个文件，
     * 其余活儿基本做完了，但事件里只有 violations，
     * 人看到「又跑废了」，实际是「差一步」。
     */
    [key: string]: unknown;
  },
): Promise<void> {
  const violations = options?.violations ?? [];
  const tampered = options?.tampered ?? [];
  const reason = options?.reason ?? 'write-set violation';

  try {
    // 退回 frozen，让切片可以重跑。状态机不认这个转换时也不阻断后续留痕。
    await store.transit(id, 'RUN_FINISH');
  } catch {
    // 状态已经在 frozen 或别的态 —— 留痕照样要写。
  }

  const { violations: _v, tampered: _t, reason: _r, ...extra } = options ?? {};

  await events.append(id, 'run.aborted', 'zelto', {
    sliceId: id,
    exitCode: null,
    reason,
    violations,
    tampered,
    ...extra,
  });
}

/**
 * 读预算上限（ZD-007）。
 *
 * 与 `BudgetCollector.getLimit` **同一口径**（同一份配置、同一条语义）：
 * - `budgetLimitUsd > 0` → 这个数就是上限
 * - `budgetLimitUsd: 0` → 不限（`Infinity`）
 * - 没有这一项 / 解析不出数 → 默认 `1.0`
 *
 * 这里**直接复用** collector 的读法而不是自己再解析一遍 config.yaml ——
 * 两份实现漂移的后果是「起跑前那道闸门按 $1 判、运行中那道按 $100 判」，
 * 人会看到一个自相矛盾的账。
 *
 * 返回 null 表示「读不到上限」→ 不设运行中闸门（退回老口径）。
 */
export async function readBudgetLimit(): Promise<number | null> {
  try {
    const budget = new BudgetCollector(events, ZELTO_DIR);
    return await budget.getLimit('');
  } catch {
    return null;
  }
}

/**
 * 读**批次级**预算上限（ADR-174 §3.4）。
 *
 * 语义（与 `readBudgetLimit` 同一原则，多一层「批次」聚合）：
 * - 配置了 `batch.budget > 0` → 这个数就是批次上限（与片级 `budgetLimitUsd` 并存）；
 * - `batch.budget: 0` → 不限（`Infinity`，与片级 `0 = 不限` 同义）；
 * - 没配 `batch.budget` → 批次上限 = 各片上限之和（默认沿用片级口径，语义不变）。
 *
 * 返回 null 表示「读不到上限」→ 不判定（不得当作 0 或当作无限）。
 */
export async function readBatchBudgetLimit(ids: string[]): Promise<number | null> {
  try {
    const cfg = loadConfig();
    const configured = cfg.batch?.budget;
    if (configured !== undefined) {
      return configured === 0 ? UNLIMITED_BUDGET : configured;
    }
    const budget = new BudgetCollector(events, ZELTO_DIR);
    const sliceLimits = await Promise.all(ids.map((id) => budget.getLimit(id)));
    return resolveBatchCap({ sliceLimits });
  } catch {
    return null;
  }
}

/**
 * 造一个**运行中**的预算闸门（ZD-007）。
 *
 * 为什么这里造：`RuntimeBudgetGuard` 是纯计算（core/），
 * 而「上限从哪来」「运行中用量从哪读」是**接线**（CLI/）。
 * 分开是为了让 core 不认识适配器（C2）。
 *
 * 四种情况返回 null（= 不拦）：
 * 1. 上限是「不限」（`budgetLimitUsd: 0` → Infinity）—— 没有上限就没有闸门；
 * 2. 适配器**没有** `getLiveUsage` —— 跑不到运行中用量，拦不了；
 * 3. 配置里没有单价 —— 折不出金额，同样拦不了；
 * 4. shell 适配器没开 `streamJson` —— 中途拿不到用量。
 *
 * 第 2、3、4 条尤其要说清楚：**拦不了不等于放行无阻**，
 * 起跑前那次检查与跑完后的复判仍在（那是老的两道闸门）。
 * 但运行中**确实**没有第三道闸门 —— 这是事实，不该被含糊过去。
 *
 * ── ADR-163：判据必须与诊断**合一** ────────────────────────────────
 *
 * 此前这里只查前两条（上限有限 + 有 `getLiveUsage` 方法），
 * 而诊断（`core/budget/gate-availability.ts`）查四条 ——
 * 两套判据必然漂移，实测漂移出的后果是：
 *
 *   shell + `streamJson: true` + **缺 pricing**
 *     → 闸门造得出来（非 null）
 *     → 但 `getLiveUsage` 每次都返回 null（没有单价折不出金额）
 *     → 每次 `check()` 都是 `unknown` → **永不开火**
 *     → 而告警只在 `!budgetGuard` 时触发 → **也不告警**
 *
 * 也就是：**一个永远开不了火的闸门，在报告里长得像一个正常的闸门。**
 * 那正是 ZD-068 原始病灶的换皮复发（而且比原版更隐蔽）。
 *
 * 所以：**造闸门之前先问诊断**，诊断说测不到就不造。
 * 「有闸门」与「闸门能开火」必须是同一件事。
 *
 * @param hasPricing 是否配了单价（折算金额的前提）
 * @param streamJson shell 适配器是否开了 stream-json（其它适配器传 true）
 * @param currentSessionId 取当前会话 id 的回调 —— **每次读用量时现取**，
 *        不闭包捕获（ADR-163 决策 7：闭包捕获的是「造闸门那一刻的会话」，
 *        换会话就失效 —— 而重试正是换会话的场景）。
 */
export function createRuntimeBudgetGuard(opts: {
  adapter: ExecutorAdapter;
  sessionId: string;
  limitUsd: number;
  hasPricing: boolean;
  streamJson: boolean;
  /** 取当前会话 id（重试会换会话）。默认用构造时传入的那个。 */
  currentSessionId?: () => string;
  /** 软阈值比例（0–1）。不传 = 用默认 0.8（ADR-165 §4）。 */
  warnThreshold?: number;
}): RuntimeBudgetGuard | null {
  const availability = diagnoseRuntimeBudgetGate(opts);
  if (!availability.available) return null;

  const currentSessionId = opts.currentSessionId ?? ((): string => opts.sessionId);
  const guard = new RuntimeBudgetGuard(
    opts.limitUsd,
    () => {
      const usage = opts.adapter.getLiveUsage?.(currentSessionId());
      return usage ? { costUsd: usage.costUsd } : null;
    },
    opts.warnThreshold ?? DEFAULT_WARN_THRESHOLD,
  );
  return guard.enabled ? guard : null;
}

/**
 * 造一个运行中预算闸门，**并说清造不出来的原因**（ZD-068）。
 *
 * 为什么单独一个函数（而不是改 `createRuntimeBudgetGuard` 的返回形状）：
 *   改返回形状会动到三处调用点（单片前台 / 并行 / 后台监督），
 *   而它们真正需要的只是「能不能拦」——
 *   「为什么造不出来」只用于**开跑前的那一句告知**。
 *   所以：闸门照旧从 `createRuntimeBudgetGuard` 拿，
 *   原因从本函数拿，两者互不影响。
 *
 * ZD-068 的病灶正是「造不出来却**没人说**」：
 *   实测三轮连撞（超支 2.5 倍 / 5 倍 / 2 倍），每次都是
 *   `budgetLimitUsd: 6` 看着像闸门，实际**从来没开过火**，
 *   而人直到超支才从数字里反推出来。
 *
 * ── ADR-163：本函数是闸门可用性的**唯一判据** ───────────────────────
 *
 * `createRuntimeBudgetGuard` 现在也走这里 —— 两边用同一个判据，
 * 才不会出现「诊断说测不到、闸门却造出来了」。
 *
 * @param hasPricing 是否配了单价（折算金额的前提）
 * @param streamJson shell 适配器是否开了 stream-json（其它适配器传 true）
 */
export function diagnoseRuntimeBudgetGate(opts: {
  adapter: ExecutorAdapter;
  limitUsd: number;
  hasPricing: boolean;
  streamJson: boolean;
}): BudgetGateAvailability {
  return diagnoseBudgetGate({
    limitUsd: opts.limitUsd,
    canReportUsage: typeof opts.adapter.getLiveUsage === 'function',
    hasPricing: opts.hasPricing,
    streamJson: opts.streamJson,
  });
}
