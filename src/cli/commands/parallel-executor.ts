// 并行执行器 —— `zelto run --parallel` 与 `zelto version start` 共用同一套执行语义。
//
// 为什么要抽出来：版本层要「并行进入高速开发」，就必须和单切片执行用同一套
// 隔离与约束机制（worktree 隔离 + 写集预约守卫 + 门禁② + 签名请求）。
// 两份实现各写一遍迟早会漂移 —— 版本层一旦漏掉守卫，就会出现
// 「并行 agent 在主仓互相覆盖」这种最伤可控性的事故（AGENTS.md C9）。
//
// 不变量：
// C1 状态只落在文件里（切片文件 + 事件流 + 预约文件）
// C3 准入 / 冲突 / 预算判定都是确定性的（不调模型、不触网）
// C4 每个动作都写 append-only 事件
// C9 写集预约在运行时由 hook 强制执行

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { budgetGateUnavailableMessage } from '../../core/budget/gate-availability.js';
import { BudgetCollector, type RuntimeBudgetGuard } from '../../core/budget/index.js';
import { budgetWarningMessage } from '../../core/budget/runtime-guard.js';
import { HaltStore, rollbackHaltedSlice } from '../../core/halt/index.js';
import {
  batchPreflightInsufficientMessage,
  batchUnmeasurableMessage,
  evaluateBatchPreflight,
  markBatchUnmeasurableWarned,
} from '../../core/parallel/batch-budget.js';
import { readPhaseConfig } from '../../core/parallel/config.js';
import { downstreamClosure } from '../../core/parallel/downstream.js';
import { PollHub } from '../../core/parallel/poll-hub.js';
import { Semaphore } from '../../core/parallel/semaphore.js';
import type { ExecutorAdapter } from '../../core/ports/executor.js';
import { resolveRepoRoot } from '../../core/project/repo-root.js';
import {
  gradeWriteSetsConflict,
  resolveConflictJudgeMode,
} from '../../core/sched/conflict-mode.js';
import { Scheduler } from '../../core/sched/engine.js';
import { makeRunId } from '../../core/sched/run-id.js';
import { classifyStall } from '../../core/stall/classifier.js';
import type { WorktreeInfo } from '../../core/worktree/index.js';
import {
  type BatchPhaseRecord,
  type BatchSliceStatus,
  setPhaseStatus,
  setSliceStatus,
} from './batch-record.js';
import { judgeDuplicateAgent } from './orphan-records.js';
import { recoverOrphanRuns } from './orphan-recover.js';
import { SliceProgressProbe } from './progress-probe.js';
import { detectQuestion, suspendSliceForQuestion } from './question.js';
import { runStartedIdentity } from './run-identity.js';
import {
  agentFailedMessage,
  budgetExhaustedMessage,
  printOutcome,
  writeSetOutcomeLines,
} from './run-messages.js';
import {
  autoGateAfterRun,
  checkBudget,
  createRuntimeBudgetGuard,
  diagnoseRuntimeBudgetGate,
  gateCommandsForSlice,
  gateScopeForSlice,
  handleAgentFailure,
  markSliceStalled,
  precheckWriteSetAgainstPolicy,
  readBatchBudgetLimit,
  readBudgetLimit,
  recordBudgetGateSpend,
  resolveWriteSet,
  revertRunAbortedBeforeStart,
  settleRunCost,
} from './run-support.js';
import {
  enforceWriteSet,
  installRuntimeGuard,
  type RuntimeGuard,
  releaseGuards,
} from './runtime-guard.js';
import {
  buildSpecIntegrity,
  createExecutorAdapter,
  ensureWorktree,
  events,
  harnessForAdapter,
  loadConfig,
  loadPolicyConfig,
  resolveAgentCommand,
  resolvePricePerKToken,
  store,
  worktreeManager,
  writeGuardForAdapter,
  ZELTO_DIR,
  zeltoOwnedPaths,
} from './shared.js';

// ─── Types ───────────────────────────────────────────────────────────────────

/** 单个切片在并行批次里的结局 */
export type SliceOutcomeStatus = 'completed' | 'failed' | 'stalled' | 'asked' | 'halted';

/**
 * 取 agent 的输出文本（**永不抛**）—— ADR-142 配额识别用。
 *
 * 为什么要有这个包装：`getOutput()` 会读会话文件 —— 会话文件可能已经
 * 坏了、删了、或者适配器实现不同（有的读内存、有的读盘）。
 * 拿不到输出只意味着「识别不了配额」—— **不该因此崩掉整条失败路径**。
 *
 * 拿不到就返回空串 —— `detectUsageLimit('')` 返回「不是配额」。
 */
function safeGetOutput(
  adapter: ExecutorAdapter | null | undefined,
  sessionId: string | null,
): string {
  if (!adapter || !sessionId) return '';
  try {
    return adapter.getOutput(sessionId) ?? '';
  } catch {
    return '';
  }
}

export interface SliceOutcome {
  id: string;
  status: SliceOutcomeStatus;
  exitCode: number | null;
  elapsedSec: number;
  /** 门禁②是否通过；null 表示根本没走到门禁 */
  gatePassed: boolean | null;
  /** 是否已经发起签名请求 */
  signRequested: boolean;
  /** agent 以提问收尾时的提问记录 */
  question?: { id: string; question: string };
}

export interface ParallelExecutionOptions {
  /** 要并行执行的切片 id */
  ids: string[];
  /** agent 命令（默认取配置） */
  agentName?: string;
  /** 执行器适配器类型（默认取配置） */
  adapterType?: string;
  /** 进度显示用的标题 */
  title?: string;
  /** 是否自动跑门禁②并发起签名请求（默认 true） */
  autoGate?: boolean;
  /** 事件归属键（版本级用 version-<label>，run --parallel 用 batch） */
  eventKey?: string;
  /** 拉闸作用域（默认取 eventKey）——批次键或 'all' */
  haltScope?: string;
  /** 亲和分组（ADR-024）：sliceId → groupId，无命中为 null；缺省等价全 null */
  affinity?: Map<string, string | null>;
  /** 组内排在本片之前的切片 id（按执行序）；缺省为空 */
  affinityPrevious?: Map<string, string[]>;
  /**
   * 只做准入 + 冲突 + 预算检查，不建 worktree、不 startRun、不起 agent。
   *
   * `zelto run --parallel ... --dry-run` 用。此前的并行路径完全忽略
   * `--dry-run`，把 dry-run 当成了真跑 —— 会把切片推到 `running` 又因
   * 非法状态跃迁崩溃，留下没人管的 orphan running（只能靠 `stall --reap` 回收）。
   */
  dryRun?: boolean;
  /**
   * 切片基点覆盖（ADR-056 §3.3）。
   *
   * 版本里的切片基点来自**版本分支的 tip**，不是主仓 HEAD ——
   * 否则同版本的切片看不到本版本其它切片的改动。
   */
  baseCommitOverride?: string | null;
}

export interface ParallelExecutionResult {
  outcomes: SliceOutcome[];
  completed: number;
  failed: number;
  stalled: number;
  asked: number;
  /** 被拉闸打断的切片数（人主动喊停） */
  halted: number;
  /** 本批次的拉闸作用域（解除时要用它） */
  haltScope: string;
  /** 是否全部走完且没有失败/停机 */
  ok: boolean;
  /** 准入 / 冲突 / 预算阶段就退出了 —— 一个 agent 都没跑起来 */
  aborted: boolean;
  /** 提前退出的原因 */
  abortReason: string | null;
  /** 因为前面的阶段没过而没来得及执行的切片 */
  skipped: string[];
}

// ─── zelto 自己写进 worktree 的文件 ──────────────────────────────────────────

// ADR-139：`zeltoOwnedPaths` 搬到了 `shared.ts`。
//
// 为什么搬：它原先住在这里，而**本文件 import 了 `question.ts`**
// （并行路径要检测提问）。于是 `question.ts` 无法 import 它（成环）——
// 提问回路的续跑段就拿不到托管文件清单（ADR-139 修的正是那条路）。
//
// `shared.ts` 不 import 任何 CLI 命令文件，所以它谁都能 import。
//
// 这里保留 re-export：既有调用点（`core-slice.ts`、`supervisor.ts`）
// 从本文件 import 的写法不用改，判定仍然只有**一份**。
export { zeltoOwnedPaths };

/**
 * 打印批次小结（完成 / 停机 / 提问三类）。
 * 两种调用方（`run --parallel` 与 `version start`）共用同一份小结格式。
 */
export function printParallelSummary(result: ParallelExecutionResult): void {
  console.log('');
  console.log(
    `?? 并行批次结束：${result.completed} 通过，${result.stalled} 停机，${result.asked} 待回答${result.halted > 0 ? `，${result.halted} 已被拉闸` : ''}`,
  );

  const haltedOutcomes = result.outcomes.filter((o) => o.status === 'halted');
  if (haltedOutcomes.length > 0) {
    console.log('');
    console.log(`⏸️  已被拉闸的切片（现场保留，处理完可重跑）:`);
    for (const o of haltedOutcomes) {
      console.log(`  ⏸️  ${o.id}`);
    }
    console.log(`     处理完：zelto halt --clear --scope ${result.haltScope}  →  重新跑批次`);
  }

  const asked = result.outcomes.filter((o) => o.status === 'asked');
  if (asked.length > 0) {
    console.log('');
    console.log(`❓ 等待回答的切片:`);
    for (const o of asked) {
      console.log(`  ❓ ${o.id} — ${o.question?.question ?? ''}`);
      console.log(`     zelto answer ${o.question?.id ?? ''} "<your answer>"`);
    }
  }

  const stalled = result.outcomes.filter((o) => o.status === 'stalled' || o.status === 'failed');
  if (stalled.length > 0) {
    console.log('');
    console.log(`??  需要人处理的切片:`);
    for (const o of stalled) {
      console.log(`  ❌ ${o.id} — exit ${o.exitCode ?? 'signal'} (zelto resume ${o.id})`);
    }
  }

  const completed = result.outcomes.filter((o) => o.status === 'completed');
  if (completed.length > 0) {
    console.log('');
    console.log(`✅ 完成的切片:`);
    for (const o of completed) {
      const gate = o.gatePassed ? '门禁通过，已发起签名' : '门禁未通过';
      console.log(`  ✅ ${o.id} — ${gate} (${o.elapsedSec}s)`);
    }
  }
}

// ─── 拉闸：等待 agent 时也能被叫停 ──────────────────────────────────────────

/** 等待结果：正常退出，或被人拉闸打断 */
export interface ExitOrHalt {
  exitCode: number | null;
  halted: boolean;
  reason?: string;
  /** ZD-007：预算闸门在运行中拦下 */
  budgetExceeded?: boolean;
  /** 拦截时的已花费（美元） */
  spentUsd?: number;
  /** 拦截时的上限（美元） */
  limitUsd?: number;
}

/**
 * 等 agent 退出，同时盯着拉闸请求。
 *
 * 为什么要「边等边听」：批次跑起来之后，人往往是在看到某个 agent
 * 跑偏了才想喊停。等到 agent 自己结束再停，就没有「拉闸」可言了。
 *
 * 停了之后现场保留（worktree、写集预约、切片状态都还在），
 * 人处理完 `zelto halt --clear` 再重跑批次。
 *
 * ── D-66：这里还要**喂进展** ──────────────────────────────────────────
 * 适配器的超时是**空转超时**（没进展才杀，D-55），而「进展」不只有 stdout：
 * Claude Code 跑 `--output-format json`，stdout 直到最后才有内容。
 * 只看输出的话，一个正在连续调用工具的 agent 在适配器看来是「一声不吭」，
 * 会在整整 timeoutMs 那一刻被砍掉。
 *
 * 病灶（实测于 nimrtc-zelto v4-ai-teammate，2026-11-18）：
 *   `zelto version start v4` 走的就是这条并行路径。第一轮跑了整整 30 分钟，
 *   事件流里 20:41–20:51 每分钟都有新事件（agent 一直在调工具），
 *   但会话文件写的是 `[zelto: no progress for 1800000ms — killed]` ——
 *   **倒计时一次都没被重置过**。
 *
 * 根因：D-55 把 `markProgress` 接到了**单片路径**（`core-slice.ts` 的
 * `waitForExitWithWatchdog`）和**后台监督路径**（`supervisor.ts`），
 * 但**并行执行路径**没接 —— 适配器的倒计时只认 `markProgress`，
 * 没人叫它就一路数到 1800 秒。
 *
 * 这跟 D-56（看门狗路径漏了 progress）是同一个形态：
 * 「每条路径都接上了」不等于「每条路径都接全了」。
 * 两条路都在真实项目上跑一遍才看见的。
 *
 * ── ADR-174 §2.7：轮询合并 ────────────────────────────────────────────
 * 传了 `hub` 时，进展/预算/拉闸的轮询全部挂到**单个共享定时器**上，
 * 不再每片各开一个 1s setInterval。没传（单片调用等）则退回每调用一个
 * 定时器。
 *
 * C3：只读文件、比对作用域，没有模型参与。
 */
export async function waitForExitOrHalt(
  adapter: {
    waitForExit(id: string): Promise<number | null>;
    stop(id: string): Promise<void>;
    /** D-66：报告「这一轮有进展」—— 可选能力，没实现不受影响 */
    markProgress?(id: string): void;
    /** ZD-007：运行中累计用量 —— 可选能力，没有就拦不了 */
    getLiveUsage?(id: string): { costUsd: number } | null;
  },
  sessionId: string,
  haltStore: HaltStore,
  scope: string,
  /** D-66：进展探针（读切片事件流大小） */
  progressProbe?: SliceProgressProbe,
  /**
   * ZD-007：运行中预算闸门。
   *
   * 不传 → 不拦（并行路径的旧行为）。
   * 传了就每轮询查一次，超了当场叫停 agent。
   */
  budgetGuard?: RuntimeBudgetGuard,
  /** ADR-174 §2.7：共享轮询枢纽 —— 传了就把轮询挂到它上面 */
  hub?: PollHub,
): Promise<ExitOrHalt> {
  let finished = false;
  let halted = false;
  let reason: string | undefined;
  let budgetExceeded = false;
  let spentUsd: number | undefined;
  let limitUsd: number | undefined;
  // ZD-068 软阈值：告警**只发一次**（每轮轮询喊一遍会把终端刷爆）。
  let budgetWarned = false;
  // 防止共享 tick 重入（一次 tick 还没查完，下一个 tick 又来了）。
  let ticking = false;

  const tick = async (): Promise<void> => {
    if (finished || ticking) return;
    ticking = true;
    try {
      // ── D-66：进展探针先行 ──────────────────────────────────────────
      // 事件流变长了 = agent 又动了一次 = 空转倒计时重新开始。
      // 探针只读文件大小，失败不阻断拉闸判定。
      if (progressProbe) {
        try {
          if (progressProbe.poll()) adapter.markProgress?.(sessionId);
        } catch {
          /* 探针失败不影响拉闸判定 */
        }
      }

      // ── ZD-007：运行中预算闸门 ─────────────────────────────────────
      //
      // 与单片路径同一口径：测不到 → 不判定超支（继续跑）；
      // 超了 → 叫停 agent，且**与拉闸分开记**（原因不同，处置不同）。
      if (budgetGuard?.enabled) {
        const verdict = budgetGuard.check();
        if (verdict.status === 'exceeded') {
          budgetExceeded = true;
          spentUsd = verdict.spentUsd;
          limitUsd = verdict.limitUsd;
          try {
            await adapter.stop(sessionId);
          } catch {
            // agent 已经退出了 —— 停不到也没关系
          }
          return;
        }

        // ── 软阈值告警（ZD-068）─────────────────────────────────────
        //
        // 与单片路径同一口径：**只告警一次**，不停手。
        // 并行路径尤其重要 —— 一批 agent 同时烧钱，
        // 等到超限时钱已经花掉了。
        if (verdict.status === 'warning' && !budgetWarned) {
          budgetWarned = true;
          try {
            process.stderr.write(
              `\n${budgetWarningMessage({
                sliceId: scope,
                spentUsd: verdict.spentUsd,
                limitUsd: verdict.limitUsd,
                threshold: verdict.threshold,
              })}\n\n`,
            );
          } catch {
            /* 告警写不出去不该影响运行 */
          }
        }
      }

      const req = await haltStore.isHalted(scope);
      if (!req) return;
      halted = true;
      reason = req.reason;
      try {
        await adapter.stop(sessionId);
      } catch {
        // agent 已经退出了 —— 停不到也没关系
      }
    } finally {
      ticking = false;
    }
  };

  let unsubscribe: (() => void) | null = null;
  if (hub) {
    // 共享轮询枢纽：tick 由批次唯一定时器驱动（ADR-174 §2.7）
    unsubscribe = hub.subscribe(() => {
      void tick();
    });
  } else {
    // 没有枢纽（单片调用）：每调用一个 1s 定时器
    //
    // 不 unref：等待期间这个定时器是拉闸/预算判定的唯一驱动。
    // unref 后，waitForExit 只剩纯 Promise 挂起时，事件循环会先排空，
    // 进程被判「无事可做」提前退出（node:test 报 cancelledByParent）。
    // 定时器在 waitForExit 返回时统一 clearInterval，不会泄漏。
    const timer = setInterval(() => {
      void tick();
    }, 1000);
    unsubscribe = () => clearInterval(timer);
    // 等待开始时先查一次：开始等待前已经拉闸的，应立刻叫停，
    // 不必干等第一轮 1s 轮询（也让判定与「边等边听」语义一致）。
    void tick();
  }

  const exitCode = await adapter.waitForExit(sessionId);
  finished = true;
  unsubscribe?.();

  return { exitCode, halted, reason, budgetExceeded, spentUsd, limitUsd };
}

// ─── 内部状态 ────────────────────────────────────────────────────────────────
interface SliceState {
  id: string;
  status: 'admitted' | 'queued' | 'running' | 'completed' | 'failed';
  exitCode: number | null;
  sessionId: string | null;
  branchName: string;
  /** 隔离 worktree 路径 */
  worktreePath: string | null;
  elapsedSec: number;
}

// ─── 准备阶段任务调度（ADR-174 §2.2）────────────────────────────────────────

/**
 * 准备任务的类型标签。
 *
 * 为什么要显式标签（而不是靠「谁先谁后」隐式表达）：
 * `startRun` 是**有状态迁移**（frozen → running，写切片文件），并发触发会
 * 破坏状态一致性；而 worktree 创建 / 约束包写入 / 装守卫是**无状态**的
 * （各自只读写自己切片的文件），可以并发。把类型写进任务本身，
 * 调度器按类型分队列，测试也能直接断言「哪类任务进了哪条队列」。
 */
export type PrepareTaskKind = 'stateful' | 'stateless';

/** 任务被路由到的队列：stateful → 串行队列；stateless → 并发池。 */
export type PrepareTaskLane = 'serial' | 'pool';

/** 一个准备任务。`run()` 只做一件事，失败就抛。 */
export interface PrepareTask<T = unknown> {
  readonly id: string;
  readonly kind: PrepareTaskKind;
  run(): Promise<T>;
}

/** 单个任务的执行记录（测试据此断言并发 / 串行）。 */
export interface PrepareTaskOutcome<T = unknown> {
  id: string;
  kind: PrepareTaskKind;
  lane: PrepareTaskLane;
  status: 'fulfilled' | 'rejected';
  value?: T;
  reason?: unknown;
  /** 相对批次开始的毫秒数（开始 / 结束） */
  startedAt: number;
  finishedAt: number;
}

export interface PrepareSchedulerReport<T = unknown> {
  outcomes: PrepareTaskOutcome<T>[];
  /** 失败的任务（按结束顺序） */
  failed: PrepareTaskOutcome<T>[];
}

export interface PrepareSchedulerOptions {
  /**
   * 并发池的并发上限（默认 4）。
   *
   * 为什么要有上限：并发创建 worktree 会争抢 git 共享锁（index.lock /
   * refs 锁）。`WorktreeManager` 对锁冲突做了退避重试，但**有限度的并发**
   * 是第二道保险 —— 上限太大时重试次数会被大量瞬时冲突吃掉。
   * 无状态任务本身互不依赖，4 路已经足够把准备阶段压短。
   */
  statelessConcurrency?: number;
}

/** 并发池默认并发上限（见 `PrepareSchedulerOptions.statelessConcurrency`）。 */
export const DEFAULT_PREPARE_CONCURRENCY = 4;

/**
 * 按任务类型分队列执行准备任务。
 *
 * 语义：
 * 1. **有状态任务严格串行**：按给定顺序逐个 await，前一个结束（成功或失败）
 *    之后才开始下一个。多个 stateful 任务之间**绝不重叠**。
 * 2. **无状态任务进并发池**：有状态队列**全部结束之后**才启动（保持原执行
 *    顺序：先 startRun，再建 worktree / 装守卫），并发度受上限约束。
 * 3. **有状态队列失败 → 并发池不启动**：`startRun` 失败时没有切片被推到
 *    `running`，也就没有 worktree 要建；调用方直接整批回退。
 *    并发池内部的失败则**不半途返回**：仍然等所有已启动的并发任务结束，
 *    再返回完整报告（回退前先等任务终止，避免与仍在运行的准备工作竞态）。
 *
 * 不抛异常：失败通过报告的 `failed` 返回。调用方（执行器）决定如何回退。
 *
 * C1: 不落盘（执行记录只在进程内）。C3: 纯调度，不调模型、不触网。
 */
export async function runPrepareTasks<T = unknown>(
  tasks: ReadonlyArray<PrepareTask<T>>,
  options: PrepareSchedulerOptions = {},
): Promise<PrepareSchedulerReport<T>> {
  const startedAtMs = Date.now();
  const outcomes: PrepareTaskOutcome<T>[] = [];
  const failed: PrepareTaskOutcome<T>[] = [];

  const recordFailure = (outcome: PrepareTaskOutcome<T>): void => {
    failed.push(outcome);
  };

  // ── 队列 1：有状态任务（严格串行）────────────────────────────────
  const stateful = tasks.filter((t) => t.kind === 'stateful');
  for (const task of stateful) {
    const startedAt = Date.now() - startedAtMs;
    try {
      const value = await task.run();
      outcomes.push({
        id: task.id,
        kind: task.kind,
        lane: 'serial',
        status: 'fulfilled',
        value,
        startedAt,
        finishedAt: Date.now() - startedAtMs,
      });
    } catch (reason) {
      const outcome: PrepareTaskOutcome<T> = {
        id: task.id,
        kind: task.kind,
        lane: 'serial',
        status: 'rejected',
        reason,
        startedAt,
        finishedAt: Date.now() - startedAtMs,
      };
      outcomes.push(outcome);
      recordFailure(outcome);
      // 有状态迁移失败 → 不进入并发池（见函数说明第 3 条）
      return { outcomes, failed };
    }
  }

  // ── 队列 2：无状态任务（并发池）──────────────────────────────────
  const stateless = tasks.filter((t) => t.kind === 'stateless');
  if (stateless.length > 0) {
    const limit = Math.max(1, options.statelessConcurrency ?? DEFAULT_PREPARE_CONCURRENCY);
    const semaphore = new Semaphore(limit);
    const poolOutcomes = await Promise.all(
      stateless.map(async (task): Promise<PrepareTaskOutcome<T>> => {
        await semaphore.acquire();
        const startedAt = Date.now() - startedAtMs;
        try {
          const value = await task.run();
          return {
            id: task.id,
            kind: task.kind,
            lane: 'pool',
            status: 'fulfilled',
            value,
            startedAt,
            finishedAt: Date.now() - startedAtMs,
          };
        } catch (reason) {
          return {
            id: task.id,
            kind: task.kind,
            lane: 'pool',
            status: 'rejected',
            reason,
            startedAt,
            finishedAt: Date.now() - startedAtMs,
          };
        } finally {
          semaphore.release();
        }
      }),
    );
    for (const outcome of poolOutcomes) {
      outcomes.push(outcome);
      if (outcome.status === 'rejected') recordFailure(outcome);
    }
  }

  return { outcomes, failed };
}

// ─── 执行器 ──────────────────────────────────────────────────────────────────

// ─── 收尾流水线（ADR-174 §2.1 的可单测那一段）────────────────────────────

/** 收尾流水线依赖的动作 —— 全部注入，测试才能给可控延时（不碰真门禁 / 真拉闸）。 */
export interface FinishPipelineDeps {
  /**
   * 拉闸判定。返回原因字符串 = 已拉闸；null = 没拉闸。
   *
   * 用 `isHalted` 语义（**不看过期**）：这是「在跑的活」的收尾，
   * 人两小时前踩下的刹车也还是要停。
   */
  haltReasonFor: (sliceId: string) => Promise<string | null>;
  /**
   * 跑门禁②并发签名请求。
   * @returns true=门禁通过，false=未通过，null=没跑（autoGate 关掉时）
   */
  runGate: (sliceId: string) => Promise<boolean | null>;
  /** 读切片当前状态（门禁通过会把状态推到 completed） */
  readState: (sliceId: string) => Promise<string | null>;
}

/** 一片的收尾结论。 */
export interface FinishPipelineResult {
  sliceId: string;
  /** 收尾前发现已拉闸 → 没进门禁、没发签名请求 */
  halted: boolean;
  haltReason: string | null;
  gatePassed: boolean | null;
  signRequested: boolean;
}

/**
 * 每片一条收尾流水线：**同一片只跑一次**，不同片各自并发。
 *
 * 为什么抽出来：ADR-174 §2.1 把门禁从批次末尾的串行循环挂到每片自己的
 * 等待之后。这个并发改动此前**没有任何行为测试**（只断言源码文本）。
 * 这里把「并发 + 只跑一次 + 门禁前查拉闸」收成一个纯依赖注入的函数，
 * 执行器与测试走**同一条代码路径**。
 *
 * 拉闸判定在门禁之前：agent 退出之后才到的拉闸请求也必须拦得住
 * （`specs/slices/gate-pipeline-parallel.md` 验收 #3）。
 */
export function createFinishPipelines(deps: FinishPipelineDeps): {
  run: (sliceId: string) => Promise<FinishPipelineResult>;
} {
  const pending = new Map<string, Promise<FinishPipelineResult>>();

  const run = (sliceId: string): Promise<FinishPipelineResult> => {
    const existing = pending.get(sliceId);
    if (existing) return existing;

    const created = (async (): Promise<FinishPipelineResult> => {
      // ① 拉闸优先于门禁。
      const haltReason = await deps.haltReasonFor(sliceId);
      if (haltReason !== null) {
        return { sliceId, halted: true, haltReason, gatePassed: null, signRequested: false };
      }
      // ② 门禁 + 签名请求（同片串行：签名请求是「读状态再写」）。
      const gate = await deps.runGate(sliceId);
      if (gate === null) {
        return { sliceId, halted: false, haltReason: null, gatePassed: null, signRequested: false };
      }
      const state = gate ? await deps.readState(sliceId) : null;
      const gatePassed = gate && state === 'completed';
      return { sliceId, halted: false, haltReason: null, gatePassed, signRequested: gatePassed };
    })();

    pending.set(sliceId, created);
    return created;
  };

  return { run };
}

/**
 * 并行执行一批切片。
 *
 * 流程：
 * 1. 准入 + 写集解析 + 跨切片冲突检测 + 预算检查
 * 2. 准备阶段（ADR-174 §2.2）：startRun **串行**，其后 worktree / 守卫 / 事件
 *    **并发**（类型分队列见 `runPrepareTasks`）
 * 3. 并行拉起 agent，逐个等待退出（失败按配置重试）
 * 4. 成功的切片：写集审计 → 状态回写 → 门禁② → 签名请求
 * 5. 提问回路（ADR-013）：以问题收尾的切片挂起，批次里其它切片不受影响
 *
 * 主仓工作树全程不被切换分支、也不被 agent 写入。
 */
export async function executeSlicesParallel(
  options: ParallelExecutionOptions,
): Promise<ParallelExecutionResult> {
  const ids = options.ids;
  const title = options.title ?? 'zelto run --parallel';
  const autoGate = options.autoGate !== false;

  // ADR-161：项目根 —— 会话文件、事件流、预约都在它下面。
  // **不绑 cwd** —— 在子目录里跑 CLI 时，cwd 不是仓库根，
  // 会话文件就会落错地方（与 ADR-156 决策 3 同一条理由）。
  const projectRoot = resolveRepoRoot();

  // ─── 拉闸：人喊停的通道 ──────────────────────────────────────────────
  // 批次进程不能常驻（AGENTS.md 禁区），所以人写一份暂停请求到文件，
  // 正在跑的批次在安全点上读到它就收手（C1：状态只在文件里）。
  const haltStore = new HaltStore(ZELTO_DIR);
  const haltScope = options.haltScope ?? options.eventKey ?? 'batch';

  const empty = (): ParallelExecutionResult => ({
    outcomes: [],
    completed: 0,
    failed: 0,
    stalled: 0,
    asked: 0,
    halted: 0,
    haltScope,
    ok: false,
    aborted: false,
    abortReason: null,
    skipped: [],
  });

  if (ids.length === 0) {
    return { ...empty(), abortReason: '没有要执行的切片', aborted: true };
  }

  const scheduler = new Scheduler(store, events, loadPolicyConfig());

  /**
   * 把本轮「已 startRun 但还没起 agent」的切片一起退回 `frozen`（D-64）。
   *
   * 为什么是**整批**退而不是只退失败的那一片：并行批次里，第 2 片装守卫失败时，
   * 第 1 片已经被 startRun 推到 `running`、守卫也装了，但 agent 一次都没起
   * （Phase 3 在整个准备循环之后才拉 agent）。整批 abort 时，第 1 片同样卡在
   * running —— 而它的守卫会被 `releaseGuards` 摘掉，剩下一个
   * 「running 但没人管、也没预约」的壳子。
   *
   * 这种壳子**没人能救**（实测 nimrtc-zelto v4-ai-teammate，2026-11-18）：
   *   - `run` 拒绝跑（准入只认 frozen / completed）
   *   - `merge` 不收它（没签字）
   *   - `stall --reap` 看不见它（连会话文件都没写 → 活性判定不是 stale/dead）
   *   - 唯一出路是 `abandon` —— 整个切片作废，规格得重写
   */
  async function revertStartedRound(started: string[], reason: string): Promise<void> {
    for (const id of started) {
      await revertRunAbortedBeforeStart(id, { reason });
    }
  }

  /** 被拉闸打断、没能跑起来的切片 */
  const haltedIds = new Set<string>();

  /**
   * 被**预算闸门**拦下的切片（ZD-007）。
   *
   * 与 `haltedIds` **分开记** —— 两者处置相似（都交回人）但**原因不同**：
   * - `haltedIds` = 人喊停 → 走 `rollbackHaltedSlice`（人工介入）；
   * - `budgetExhaustedIds` = 闸门拦下 → 走预算停机路径（`stall.classified`
   *   记 `budget_exhausted`）。
   *
   * 混在一起的后果：人看到「halted」会以为是自己喊停的，
   * 于是去 `zelto halt --clear` 找原因 —— 而真相是「钱烧完了」。
   */
  const budgetExhaustedIds = new Set<string>();

  /**
   * 被预算闸门拦下的切片的花费明细（ZD-007）。
   *
   * 为什么要单独存：`SliceState` 里没有这两个字段，
   * 而事后打印时需要它们（「花了多少 / 上限多少」）——
   * 现场被交回给人时，人第一件事就是想看这个数。
   */
  const budgetSpent = new Map<string, { spentUsd: number; limitUsd: number }>();

  /** 拉闸原因（人写的）—— 写进事件与 stall 记录，给人自己看 */
  let haltReason: string | undefined;

  const states: SliceState[] = ids.map((id) => ({
    id,
    status: 'admitted',
    exitCode: null,
    sessionId: null,
    branchName: `slice/${id}`,
    worktreePath: null,
    elapsedSec: 0,
  }));

  // ── Phase 1: 准入 / 写集 / 冲突 / 预算 ─────────────────────────────
  console.log(`${title} — admitting ${ids.length} slices...`);

  // 孤儿收尾补写：已退出孤儿先补齐收尾，再进准入。
  if (!options.dryRun) {
    await recoverOrphanRuns({ sliceIds: ids }).catch(() => null);
  }

  for (const st of states) {
    const result = await scheduler.admitInBatch(st.id, ids);
    if (result.decision !== 'admitted') {
      console.error(`  ❌ ${st.id}: ${result.reason}`);
      return { ...empty(), abortReason: `${st.id}: ${result.reason}`, aborted: true };
    }
  }

  // 先解析写集 —— 冲突检测要用的是生效写集，不是切片文件里那个原始值
  for (const id of ids) {
    const resolved = await resolveWriteSet(id);
    if (resolved.changed) {
      console.log(
        resolved.source === 'spec'
          ? `  ??  ${id}: write-set from spec: ${resolved.writes.join(', ')}`
          : `  ??  ${id}: auto-detected write-set: ${resolved.writes.join(', ')}`,
      );
    }
  }

  const slices = await Promise.all(ids.map((id) => store.read(id)));

  // 跨切片冲突：**不再整批 abort**（ADR-174 §2.5）。
  //
  // 冲突在**阶段规划**（execution-plan.ts 的 planExecutionPhases）已经降级拆开；
  // 执行器若在准入期二次硬拦，会把「规划说能并行」的切片整批打死，
  // 也让直接 `run --parallel`（不分阶段）的调用在 git 新版本上卡死。
  // 这里只留诊断输出；真冲突由合并期 `merge-tree` 实测判定（ADR-157 §3.1）。
  // v3-src-cli-policy：执行器直接用 conflict-mode 纯判定分组冲突（不再经
  // Scheduler.checkConflicts 转手），与阶段规划/准入共用同一导出——两条路径判定必然一致。
  const judgeResolution = resolveConflictJudgeMode(projectRoot);
  for (let i = 0; i < slices.length; i++) {
    for (let j = i + 1; j < slices.length; j++) {
      const graded = gradeWriteSetsConflict(
        judgeResolution.mode,
        slices[i].writes,
        slices[j].writes,
      );
      if (graded.blocking.length > 0) {
        console.warn(
          `  ⚠️  Write-set overlap: ${ids[i]} ↔ ${ids[j]}（阻塞路径: ${graded.blocking.join(', ')}；已由执行计划降级，不再整批 abort）`,
        );
      }
    }
  }
  for (const id of ids) {
    const ok = await checkBudget(id);
    if (!ok) {
      return { ...empty(), abortReason: `${id}: 预算耗尽`, aborted: true };
    }
  }

  // 重复 agent 守卫前移（Phase 1）：startRun 之前拒绝整批，不污染已 startRun 切片状态。
  for (const id of ids) {
    const verdict = await judgeDuplicateAgent(process.cwd(), id);
    if (verdict.decision === 'blocked') {
      console.error(`  ❌ ${id}: ${verdict.reason}`);
      return { ...empty(), abortReason: `${id}: ${verdict.reason}`, aborted: true };
    }
  }

  // ── Phase 2: 隔离 worktree + 写集预约守卫 ─────────────────────────
  //
  // dry-run：准入 / 冲突 / 预算都已检查通过，到此为止。
  // 不建 worktree、不 startRun（那会把切片推到 running）、不起 agent。
  if (options.dryRun) {
    console.log('');
    console.log(
      `✅ dry-run：${ids.length} 个切片通过准入与冲突检查，未开工（未建 worktree、未改状态、未起 agent）。`,
    );
    return { ...empty(), ok: true };
  }

  const { execSync } = await import('node:child_process');
  const adapterType = options.adapterType;
  const agentName =
    options.agentName ??
    resolveAgentCommand(adapterType ?? loadConfig().agent.adapter, undefined, loadConfig());

  // 每个切片一份运行时守卫（C9）：写集预约 + PreToolUse 钩子
  const guards = new Map<string, RuntimeGuard>();
  // 本轮已经 startRun（切片 → running）但**还没起 agent** 的切片。
  // 中止时它们要一起退回 frozen —— 见循环里的说明（D-64）。
  const startedThisRound: string[] = [];

  // 主仓有未提交改动时提醒：这些改动不会被带进 worktree
  try {
    const status = execSync('git status --porcelain', { encoding: 'utf-8', timeout: 5000 }).trim();
    if (status) {
      console.warn(
        `  ??  You have uncommitted changes in the main worktree. They are NOT copied into slice worktrees.`,
      );
      console.warn(`       Commit them first if the slices depend on them.`);
    }
  } catch {
    /* ignore */
  }

  // ADR-174 §2.2：准备阶段并行化。
  //
  // `startRun` 有状态迁移（frozen → running），保持串行；它之后的无状态准备
  // （约束包构建/写入、ensureWorktree、装守卫、run.started 事件）互不依赖，
  // 只读写各自切片自己的文件，并发执行（`runPrepareTasks` 按类型分队列）。
  //
  // 中止语义不变（D-64）：并发准备里任何一片失败，已 startRun 的整轮一起退回
  // frozen，已装好的守卫一并释放，**本轮新建的 worktree 一并清理**，
  // 状态回到批次开始前。
  const runStartedAts: string[] = new Array(ids.length).fill('');
  // 本轮**新建**的 worktree（复用的不算）—— 整批回退时只清理这些。
  // 复用的 worktree 在批次开始前就存在，删掉它是破坏而不是回退。
  const createdWorktrees = new Set<string>();

  const statefulTasks: PrepareTask[] = states.map((st, i) => ({
    id: st.id,
    kind: 'stateful',
    run: async (): Promise<void> => {
      // 有状态迁移：frozen → running（写切片文件 + 事件）
      await scheduler.startRun(st.id);
      // ADR-129：起跑时刻 —— 必须在 agent 起跑**之前**取（与单片 D-49 同理）
      runStartedAts[i] = new Date().toISOString();
      // 记下「这一轮已经 startRun 过」—— 中止时要把它连同后面几片一起退回 frozen。
      //
      // 为什么不能只退失败的那一片（D-64）：并行批次里，某片装守卫失败时，
      // 其它片已经被 startRun 推到 `running`、守卫也装了，但**agent 一次都没起**
      // （agent 在准备阶段全部完成之后才拉）。整批 abort 时，那些片同样卡在
      // running —— 而且它们的守卫会被 releaseGuards 摘掉，剩下一个
      // 「running 但没人管」的壳子。
      startedThisRound.push(st.id);
    },
  }));

  const statelessTasks: PrepareTask[] = states.map((st, i) => ({
    id: st.id,
    kind: 'stateless',
    run: async (): Promise<void> => {
      const slice = slices[i];

      // 约束包：规格路径 + 写集 + 保护域 + 相关策略规则 + 亲和上下文（只读建议）
      const affinityGroup = options.affinity?.get(st.id) ?? null;
      const affinityPrev = options.affinityPrevious?.get(st.id) ?? [];
      const affinityCtx =
        affinityGroup !== null
          ? await scheduler.buildAffinityContext(st.id, affinityGroup, affinityPrev)
          : null;
      const bundle = scheduler.buildConstraints(
        slice,
        affinityCtx,
        gateCommandsForSlice(slice),
        await scheduler.readFeedbackFor(st.id),
        await scheduler.readHumanFeedbackFor(st.id),
        gateScopeForSlice(slice) ?? undefined,
      );
      const bundlePath = join(ZELTO_DIR, `${st.id}-bundle.json`);
      writeFileSync(bundlePath, JSON.stringify(bundle, null, 2), 'utf-8');

      // 隔离 worktree —— 主仓分支全程不动
      // 不在 git 仓库里 → 无法隔离，退化为当前目录（与隔离功能出现之前的行为一致）
      let baseCommit: string | null = null;
      try {
        const existedBefore = worktreeManager().exists(st.id);
        const wt: WorktreeInfo | null = await ensureWorktree(st.id, {
          baseCommitOverride: options.baseCommitOverride ?? null,
        });
        if (wt) {
          st.worktreePath = wt.path;
          baseCommit = wt.baseCommit;
          if (!existedBefore) createdWorktrees.add(st.id);
          const wtBundleDir = join(wt.path, ZELTO_DIR);
          if (!existsSync(wtBundleDir)) mkdirSync(wtBundleDir, { recursive: true });
          writeFileSync(
            join(wtBundleDir, `${st.id}-bundle.json`),
            JSON.stringify(bundle, null, 2),
            'utf-8',
          );
        } else {
          console.warn(`  ⚠️  ${st.id}: 不在 git 仓库中，无法隔离 worktree，将在当前目录执行`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // 切片已经被 startRun 推到 `running` 了。先把**这一片**当场退回 frozen
        // （D-64）—— 并发准备阶段别的片还在跑，不能在这里整轮回退；
        // 整轮由 aggregate 统一收尾。这一片自己的退回是安全的：它只动自己的文件。
        await revertRunAbortedBeforeStart(st.id, {
          reason: `无法创建隔离 worktree: ${msg}`,
        });
        throw new Error(`${st.id}: 无法创建隔离 worktree: ${msg}`);
      }

      // 写集 × 策略预检（与单片入口同一道）：注定跑不起来的写集在起 agent 前拦下。
      const policyVerdict = await precheckWriteSetAgainstPolicy(st.id, slice.writes);
      if (!policyVerdict.ok) {
        throw new Error(`${st.id}: 写集与策略冲突 —— ${policyVerdict.details.join('; ')}`);
      }

      // 写集预约 + PreToolUse 钩子（C9）
      try {
        const g = await installRuntimeGuard({
          sliceId: st.id,
          writes: bundle.writes,
          worktree: st.worktreePath,
          projectRoot,
          baseCommit,
          managedPaths: zeltoOwnedPaths(st.worktreePath, slice),
          // ADR-106 §2：规格在写集里 → 不托管，但「冻结需求仍在」是硬约束。
          specIntegrity: buildSpecIntegrity(st.worktreePath, slice),
          // 装哪种 harness 的钩子（ADR-083）—— adapter 决定跑的是谁。
          harness: harnessForAdapter(options.adapterType),
          // ADR-133：C9 的主判定点。ACP 路线**不装钩子**。
          writeGuard: writeGuardForAdapter(options.adapterType),
        });
        guards.set(st.id, g);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // 同上：agent 还没起（拿不到预约就 fail closed）。先退回这一片（D-64），
        // 整轮由 aggregate 收尾。
        await revertRunAbortedBeforeStart(st.id, { reason: `无法取得写集预约: ${msg}` });
        throw new Error(`${st.id}: 无法取得写集预约: ${msg}`);
      }

      await events.append(st.id, 'run.started', 'zelto', {
        sliceId: st.id,
        agent: agentName,
        bundlePath,
        writes: slice.writes,
        worktree: st.worktreePath ? worktreeManager().relativePathFor(st.id) : null,
        affinityGroup,
        previousSlices: affinityPrev,
        // ADR-129 一：并行路径与单片用同一口径算 runId
        runId: makeRunId(st.id, runStartedAts[i], 0),
        // 分诊：这一轮是哪个构建跑起来的（见 run-identity.ts）
        ...runStartedIdentity(),
      });
    },
  }));

  const prep = await runPrepareTasks([...statefulTasks, ...statelessTasks]);
  const failedPrep = prep.failed[0];
  if (failedPrep) {
    const reason =
      failedPrep.reason instanceof Error ? failedPrep.reason.message : String(failedPrep.reason);
    console.error(`  ❌ ${reason}`);
    // 整批退回：已 startRun 但还没起 agent 的切片一起回 frozen（D-64），
    // 并发阶段已装好的守卫一并释放。
    await revertStartedRound(startedThisRound, reason);
    await releaseGuards(guards);
    // 本轮新建的 worktree 一并清理 —— 不让「准备失败」留下半个工作目录。
    // 清理失败不掩盖原始原因：只警告，主错误仍照常返回。
    for (const id of createdWorktrees) {
      try {
        await worktreeManager().remove(id, { force: true });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`  ⚠️  ${id}: 回退时清理 worktree 失败：${msg}`);
      }
    }
    return { ...empty(), abortReason: reason, aborted: true };
  }
  // ── Phase 3: 拉起 agent ────────────────────────────────────────────
  // 显式标注为接口类型（而不是让每个具体适配器各自推断）——
  // 调用点用的 `start({ runId })` / `continueSession(…, { runId })`（ADR-130）
  // 是接口上的可选参数，具体类上不一定有，不标注就会被推断成窄签名。
  const adapters: ExecutorAdapter[] = states.map((st, i) => {
    const timeout = slices[i]?.agentTimeout;
    return createExecutorAdapter(
      adapterType,
      agentName,
      timeout,
      st.worktreePath ?? process.cwd(),
      projectRoot,
    );
  });

  // ── D-66：每片一个进展探针 ──────────────────────────────────────────
  // agent 每调用一次工具，PreToolUse 钩子就往**切片自己的事件流**写一条。
  // 事件流变长了 = 它还在推进 → 告诉适配器「空转倒计时重新开始」。
  //
  // 没有这一条，并行路径上的 agent 会在整整 timeoutMs 那一刻被砍掉，
  // 哪怕它一分钟都没停过（实测 nimrtc-zelto v4-ai-teammate，2026-11-18）。
  const progressProbes = new Map<string, SliceProgressProbe>();
  for (const st of states) {
    progressProbes.set(st.id, new SliceProgressProbe(process.cwd(), st.id));
  }

  const startTime = Date.now();
  console.log(`\n${title} — starting ${ids.length} agents...`);

  // 安全点 ①：拉起之前先看有没有人喊停
  // 喊停了就不该再开新 agent —— 已跑起来的那个会在安全点 ② 收手。
  //
  // 用 `isBlockingNewWork`：**过期的请求不再拦新工作**（ZD-023）。
  // 「这块地方我一会儿再处理」本来就是临时状态；刹车踩下没人松，
  // 不该把后面大半个工作日都堵死。安全点 ②（停正在跑的活）不看过期。
  const haltBeforeStart = await haltStore.isBlockingNewWork(haltScope);
  if (haltBeforeStart) {
    haltReason = haltBeforeStart.reason;
    console.log(`⏸️  已拉闸（${haltBeforeStart.reason}）—— 本批次不再启动新的 agent`);
    await events.append(options.eventKey ?? haltScope, 'batch.halted', 'human', {
      scope: haltScope,
      reason: haltBeforeStart.reason,
      stage: 'before_start',
      slices: ids,
    });
  }

  // ── 并发上限（ADR-174 §2.3）──────────────────────────────────────
  //
  // 配置 `maxConcurrency: N` → 批次内最多 N 个 agent 同时跑，其余排队（显示「排队」）；
  // 未配置 = 不限（与现状一致）。
  //
  // agent 的拉起改到 Phase 5 的每片任务里、拿到许可之后再做 ——
  // 不再有独立的串行拉起循环。排队中的片不占许可、不响应过期拉闸，
  // 但响应新鲜拉闸（ZD-023：isBlockingNewWork）。
  const maxConcurrency = readPhaseConfig().maxConcurrency;
  const semaphore = Number.isFinite(maxConcurrency) ? new Semaphore(maxConcurrency) : null;

  // ── Phase 4: 进度显示（ADR-174 §2.7：渲染挂到共享轮询枢纽上）────────
  const statusLineCount = states.length + 2; // 表头 + N 个切片 + 空行

  function renderProgress(): void {
    const elapsed = Math.floor((Date.now() - startTime) / 1000);
    const lines: string[] = [];
    const running = states.filter((s) => s.status === 'running').length;
    const queued = states.filter((s) => s.status === 'queued').length;
    const done = states.filter((s) => s.status === 'completed' || s.status === 'failed').length;
    lines.push(`  ⏱️  ${elapsed}s elapsed — ${running} running, ${queued} queued, ${done} done`);
    for (const st of states) {
      const icon =
        st.status === 'completed'
          ? '✅'
          : st.status === 'failed'
            ? '❌'
            : st.status === 'running'
              ? '🔄'
              : '⏳';
      const elapsedStr =
        st.elapsedSec > 0
          ? `${st.elapsedSec}s`
          : st.status === 'queued'
            ? '排队'
            : st.status !== 'admitted'
              ? `${Math.floor((Date.now() - startTime) / 1000)}s`
              : '—';
      const exitStr = st.exitCode !== null ? ` exit=${st.exitCode}` : '';
      lines.push(`    ${icon} ${st.id.padEnd(22)} ${elapsedStr.padEnd(6)}${exitStr}`);
    }
    process.stdout.write(`\x1b[${statusLineCount}A${lines.join('\n')}\n`);
  }

  {
    const lines: string[] = [];
    lines.push(`  ⏱️  0s elapsed — ${states.length} starting...`);
    for (const st of states) {
      lines.push(`    ⏳ ${st.id.padEnd(22)} —`);
    }
    console.log(lines.join('\n'));
  }

  // 单一轮询定时器：每片的等待轮询 + 渲染合并成一个 tick（ADR-174 §2.7）。
  // 渲染按 2s 节流；渲染订阅不撤，批次结束由 Promise.allSettled 之后显式 stop。
  const pollHub = new PollHub(1000);
  let lastRender = 0;
  pollHub.subscribe(() => {
    const now = Date.now();
    if (now - lastRender < 2000) return;
    lastRender = now;
    renderProgress();
  });

  // ── Phase 5: 等待全部结束（逐片重试）──────────────────────────────
  const config = loadConfig();
  const maxRetries = config.agent.maxRetries ?? 2;

  // ZD-007：预算上限（美元）。`0` = 不限 → 没有闸门。
  //
  // 与单片路径**同一口径**（同一个 `BudgetCollector.getLimit`）——
  // 两处漂移的后果是「单片按 $1 拦、并行按 $100 拦」。
  const budgetLimitUsd = await readBudgetLimit();

  // ADR-163：并行路径此前**连告警都没有**（只有单片前台有），
  // 而并行恰恰是**烧钱最快**的场景（一批 agent 同时跑）。
  //
  // 诊断是闸门可用性的唯一判据（与单片路径同一套）。
  const budgetHasPricing = resolvePricePerKToken(config.llm?.model, config.llm?.pricing) !== null;
  const budgetStreamJson = config.agent.streamJson === true || adapterType !== 'claude-agent';
  // 批次预算可用性不能只看 adapters[0]：逐个适配器诊断，有一个可用即可用；
  // 全不可用才告警（原因取第一个）。适配器同类型时结论一致，混型时不漏判。
  const budgetAdapterForGate =
    adapters.find((a) => typeof (a as { getLiveUsage?: unknown }).getLiveUsage === 'function') ??
    adapters[0];
  const budgetAvailability =
    budgetLimitUsd !== null
      ? diagnoseRuntimeBudgetGate({
          adapter: budgetAdapterForGate,
          limitUsd: budgetLimitUsd,
          hasPricing: budgetHasPricing,
          streamJson: budgetStreamJson,
        })
      : null;

  if (
    budgetAvailability &&
    !budgetAvailability.available &&
    budgetAvailability.reason === 'not_measurable'
  ) {
    for (const line of budgetGateUnavailableMessage({
      sliceId: '(并行批次)',
      limitUsd: budgetLimitUsd as number,
      cause: budgetAvailability.cause,
      ...(adapterType ? { adapterType } : {}),
    })) {
      console.error(line);
    }
    console.error('');
  }

  // ── ADR-174 §3.4：批次级预算与起跑前配额预检 ─────────────────────────
  //
  // 与上面的「运行中闸门」告警分开：这里查的是**批次这一档**的上限与已用。
  // 片级 `checkBudget`（Phase 1）超支会整批 abort；批次预检**只告知、不阻断**
  // （退出码不受影响）。
  //
  // 判定链条（纯计算 / 只读文件，C3，ADR-174 §3.4）：
  //   1. 读批次上限 —— `batch.budget` 配了用它；没配 = 各片上限之和。
  //      读不到 → null → 不判定（测不到 ≠ 判为 0，也不当作无限）。
  //   2. 上限有限时，查「配额测不测得到」（与片级同一套 diagnoseBudgetGate）：
  //      - 测不到（无 pricing / 无 stream-json / 适配器无 live usage）
  //        → 显式告警**一次**：测不到 ≠ 判为 0（进程内布尔锁）。
  //      - 测得到 → 读各片已用、聚合；已用 ≥ 上限 → 打印「余额不足」，不阻断。
  const batchCapUsd = await readBatchBudgetLimit(ids);
  if (batchCapUsd !== null && Number.isFinite(batchCapUsd)) {
    const batchAvailability = diagnoseRuntimeBudgetGate({
      adapter: budgetAdapterForGate,
      limitUsd: batchCapUsd,
      hasPricing: budgetHasPricing,
      streamJson: budgetStreamJson,
    });
    if (!batchAvailability.available && batchAvailability.reason === 'not_measurable') {
      if (markBatchUnmeasurableWarned()) {
        for (const line of batchUnmeasurableMessage({
          capUsd: batchCapUsd,
          cause: batchAvailability.cause,
          ...(adapterType ? { adapterType } : {}),
        })) {
          console.error(line);
        }
        console.error('');
      }
    } else if (batchAvailability.available) {
      const collector = new BudgetCollector(events, ZELTO_DIR);
      const spends = await Promise.all(ids.map((id) => collector.getSpentDetail(id)));
      const verdict = evaluateBatchPreflight({
        capUsd: batchCapUsd,
        perSliceSpend: spends.map((s) => ({ spent: s.spent, measurement: s.measurement })),
      });
      if (verdict.insufficient) {
        for (const line of batchPreflightInsufficientMessage({
          capUsd: batchCapUsd,
          spentUsd: verdict.spentUsd,
          sliceCount: ids.length,
          reason: '累计已用达到/超过批次上限',
        })) {
          console.log(line);
        }
        console.log('');
      }
    }
  }

  // 每片一条完整流水线：等 agent → 写集审计 → 状态回写 → 门禁② → 签名请求。
  //
  // ADR-174 §2.1：门禁不再在批次末尾逐片串行执行，而是跟在同一片的等待之后并发跑。
  // 理由：门禁的输入是 agent 留下的现场，agent 一结束现场就定稿，不依赖别的片；
  // 每片在自己的 worktree 里跑门禁，构建锁也按 worktree 各自一份，互不抢锁。
  // 这样阶段墙钟从 max(agent) + Σ(gate) 压到约 max(agent + gate)。
  //
  // 收尾日志逐片缓冲、按原顺序集中打印，避免并发输出交错。
  const finishNotes = new Map<string, string[]>();
  const note = (id: string, line: string): void => {
    const lines = finishNotes.get(id) ?? [];
    lines.push(line);
    finishNotes.set(id, lines);
  };

  // 每片一条收尾流水线（拉闸 → 门禁 → 签名）。同一片只跑一次；
  // 不同片并发。拉闸判定用 `isHalted`（在跑的活不看过期）。
  const finishPipelines = createFinishPipelines({
    haltReasonFor: async (_sliceId) => {
      const req = await haltStore.isHalted(haltScope);
      return req ? (req.reason ?? '人工拉闸') : null;
    },
    runGate: async (sliceId) => {
      if (!autoGate) return null;
      await autoGateAfterRun(sliceId, { mode: 'parallel' });
      const after = await store.read(sliceId).catch(() => null);
      return after?.state === 'completed';
    },
    readState: async (sliceId) => (await store.read(sliceId).catch(() => null))?.state ?? null,
  });

  // 门禁与签名请求都写事件流与切片状态；事件追加本身有锁（ADR-149），
  // 但签名请求是「读切片状态再写」的动作，同一片的多个动作必须保序。
  const finishShared = async (st: SliceState): Promise<SliceOutcome> => {
    const idx = states.findIndex((s) => s.id === st.id);
    const adapter = idx >= 0 ? adapters[idx] : undefined;
    const sessionId = st.sessionId;

    // 提问回路：某个切片以问题收尾 → 只挂起该切片，批次里其它切片不受影响（ADR-013 §3.5）
    const question = adapter && sessionId ? await detectQuestion(st.id, adapter, sessionId) : null;
    if (question) {
      await suspendSliceForQuestion(st.id, question);
      note(st.id, `❓ ${st.id}: asked a question (${question.type}) — suspended`);
      note(st.id, `   ${question.question}`);
      note(st.id, `   Answer with: zelto answer ${question.id} "<your answer>"`);
      return {
        id: st.id,
        status: 'asked',
        exitCode: 0,
        elapsedSec: st.elapsedSec,
        gatePassed: null,
        signRequested: false,
        question: { id: question.id, question: question.question },
      };
    }

    // 写集审计（ADR-014 §5）—— 越界就不进 gate
    //
    // `enforceWriteSet` 已经把切片退回 frozen 并写了 `run.aborted` 事件，
    // 这里不再重复写事件（append-only 事件流里重复条目只会让人误以为发生了两次）。
    const verdict = await enforceWriteSet(st.id, guards.get(st.id) ?? null);
    if (!verdict.ok) {
      for (const line of writeSetOutcomeLines({ sliceId: st.id, compact: true }, verdict)) {
        note(st.id, line);
      }
      return {
        id: st.id,
        status: 'stalled',
        exitCode: 0,
        elapsedSec: st.elapsedSec,
        gatePassed: null,
        signRequested: false,
      };
    }

    await store.transit(st.id, 'RUN_FINISH');
    const finishedAffinity = options.affinity?.get(st.id) ?? null;
    // 花费结算（ADR-035）：先记账，再复判预算；超预算则该片不进 gate。
    const cost =
      adapter && sessionId
        ? await settleRunCost(st.id, adapter, sessionId)
        : { costUsd: null, exhausted: false, spent: 0, limit: Number.POSITIVE_INFINITY };
    await events.append(st.id, 'run.finished', 'zelto', {
      sliceId: st.id,
      exitCode: 0,
      costUsd: cost.costUsd,
      affinityGroup: finishedAffinity,
      // ADR-129：并行路径没有 CLI 层重试，attempt 恒为 0
      runId: makeRunId(st.id, runStartedAts[idx >= 0 ? idx : 0] ?? '', 0),
    });
    note(st.id, `✅ ${st.id}: completed (${st.elapsedSec}s)`);

    if (cost.exhausted) {
      // 超预算：停在 frozen 等人 —— 不进 gate、不发签字请求（ADR-035 §3.5）。
      for (const line of budgetExhaustedMessage(
        { sliceId: st.id, compact: true },
        cost.spent,
        cost.limit,
      )) {
        note(st.id, line);
      }
      return {
        id: st.id,
        status: 'stalled',
        exitCode: 0,
        elapsedSec: st.elapsedSec,
        gatePassed: null,
        signRequested: false,
      };
    }

    // 门禁② + 签名请求 —— 走与单测同一条收尾流水线（`createFinishPipelines`）：
    // 拉闸判定在门禁之前，agent 退出之后才到的拉闸请求同样拦得住。
    const finished = await finishPipelines.run(st.id);
    if (finished.halted) {
      haltedIds.add(st.id);
      if (finished.haltReason) haltReason = finished.haltReason;
      note(st.id, `⏸️  ${st.id}: 收尾前已拉闸（${finished.haltReason ?? '人工拉闸'}）—— 不进门禁`);
      return {
        id: st.id,
        status: 'halted',
        exitCode: null,
        elapsedSec: st.elapsedSec,
        gatePassed: null,
        signRequested: false,
      };
    }

    // 门禁红了不能报 completed/exit 0 —— 那会让批次汇总与退出码把失败吞掉。
    if (finished.gatePassed === false) {
      note(st.id, `❌ ${st.id}: 门禁未通过（gatePassed=false）`);
      return {
        id: st.id,
        status: 'failed',
        exitCode: 0,
        elapsedSec: st.elapsedSec,
        gatePassed: false,
        signRequested: finished.signRequested,
      };
    }
    return {
      id: st.id,
      status: 'completed',
      exitCode: 0,
      elapsedSec: st.elapsedSec,
      gatePassed: finished.gatePassed,
      signRequested: finished.signRequested,
    };
  };

  // 同一片的收尾动作串行（签名请求是「读状态再写」，不能与同片的门禁并发），
  // 不同片之间并行。
  const sharedBySlice = new Map<string, Promise<SliceOutcome>>();
  const finishSharedOnce = (st: SliceState): Promise<SliceOutcome> => {
    const pending = sharedBySlice.get(st.id);
    if (pending) return pending;
    const created = finishShared(st);
    sharedBySlice.set(st.id, created);
    return created;
  };

  const results = await Promise.allSettled(
    states.map(async (st, i) => {
      if (haltedIds.has(st.id)) {
        return { ...st, exitCode: null, status: 'halted' as const };
      }

      // 安全点 ①：批次拉起前就已拉闸 —— 直接收手，不排队、不起 agent
      if (haltBeforeStart) {
        st.status = 'failed';
        st.exitCode = null;
        haltedIds.add(st.id);
        return { ...st, exitCode: null, status: 'halted' as const };
      }

      // 并发上限（ADR-174 §2.3）：排队等许可；未配置 = 不限。
      // 许可只罩「agent 在跑」的时间段 —— agent 退出（无论成败）就释放，
      // 让排队中的片能尽快起跑。
      if (semaphore) {
        st.status = 'queued';
        await semaphore.acquire();
      }
      let permitHeld = semaphore !== null;
      const releasePermit = (): void => {
        if (permitHeld && semaphore) {
          permitHeld = false;
          semaphore.release();
        }
      };

      try {
        // 安全点 ①（逐片）：拿到许可后才看新鲜拉闸 —— 排队中的片不响应过期
        // 请求，但响应新鲜请求（ZD-023：isBlockingNewWork）。
        if (await haltStore.isBlockingNewWork(haltScope)) {
          st.status = 'failed';
          st.exitCode = null;
          haltedIds.add(st.id);
          return { ...st, exitCode: null, status: 'halted' as const };
        }

        // 起 agent（原 Phase 3 循环内联进本任务 —— 同一份隔离/守卫/门禁语义）
        if (st.sessionId === null) {
          const bundlePath = join(ZELTO_DIR, `${st.id}-bundle.json`);
          try {
            // `sessionId` 只被赋值一次 —— 用 `const`（不是 `let`）。
            const { sessionId } = await adapters[i].start({
              sliceId: st.id,
              prompt: bundlePath,
              // ADR-130：本轮 runId 进 agent 环境 —— hook 判定据此归属到这一轮
              runId: makeRunId(st.id, runStartedAts[i], 0),
            });
            st.sessionId = sessionId;
            st.status = 'running';
            // Issue 2：回填真 agentPid 到预约，回收判据认 agent 本人。
            await guards
              .get(st.id)
              ?.attachAgentForSession(sessionId)
              .catch(() => false);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            console.error(`  ❌ ${st.id}: failed to start agent: ${msg}`);
            st.status = 'failed';
          }
        }

        if (st.sessionId === null) return { ...st, exitCode: -1, status: 'failed' as const };

        for (let attempt = 0; attempt <= maxRetries; attempt++) {
          // 安全点 ②：等 agent 的时候也在听拉闸
          // 喊停 → 停掉这个 agent → 现场保留（worktree / 预约都还在）
          //
          // ZD-007：同一处也在听**预算闸门** —— 并行路径同样会烧钱，
          // 而且并行时烧得更快（一批 agent 同时跑）。
          //
          // ADR-163 决策 7：sessionId **现取** —— 重试会换会话，
          // 守卫读的是「这个会话累计花了多少」，跨会话读不到。
          const budgetGuard =
            budgetLimitUsd !== null && budgetAvailability?.available
              ? createRuntimeBudgetGuard({
                  adapter: adapters[i],
                  sessionId: st.sessionId,
                  limitUsd: budgetLimitUsd,
                  hasPricing: budgetHasPricing,
                  streamJson: budgetStreamJson,
                  currentSessionId: () => st.sessionId ?? '',
                  // ZD-068 软阈值：配置里配了就用，没配就用默认 0.8。
                  ...(config.budgetWarnThreshold !== undefined
                    ? { warnThreshold: config.budgetWarnThreshold }
                    : {}),
                })
              : null;
          const exitCode = await waitForExitOrHalt(
            adapters[i],
            st.sessionId,
            haltStore,
            haltScope,
            progressProbes.get(st.id),
            budgetGuard ?? undefined,
            // ADR-174 §2.7：等待轮询挂到共享枢纽
            pollHub,
          );
          st.exitCode = exitCode.exitCode;
          st.elapsedSec = Math.floor((Date.now() - startTime) / 1000);

          // 记账（ADR-041 §3.1 / ADR-092）：每次 agent 进程结束 = 一条运行记录。
          // 重试会另起一个 agent，所以重试一次就多一条 —— 记录的是「跑过几次」，
          // 不是「这一轮批次的最终结论」。口径与前台单片一致（ADR-092）。
          await store.recordRun(st.id, {
            ok: exitCode.exitCode === 0,
            exitCode: exitCode.exitCode,
            phase: 'parallel',
            attempt: attempt + 1,
          });

          if (exitCode.budgetExceeded) {
            // 与「拉闸」**分开**处理（ZD-007）：
            // 不是人喊停，是闸门拦下的 —— 记成 failed 会让人以为「跑砸了」，
            // 于是重跑 → 再烧一遍钱。
            st.status = 'failed';
            budgetExhaustedIds.add(st.id);
            budgetSpent.set(st.id, {
              spentUsd: exitCode.spentUsd ?? 0,
              limitUsd: exitCode.limitUsd ?? 0,
            });

            // ADR-163 决策 4/5：**记账** —— 与单片路径同一口径。
            // 被闸门叫停的那一轮花在账本上必须**认账**
            // （`settleRunCost` 不走这条路，而它是 `budget.spent` 的唯一入口）。
            await recordBudgetGateSpend(
              st.id,
              adapters[i],
              st.sessionId,
              exitCode.spentUsd ?? 0,
              exitCode.limitUsd ?? 0,
            );

            await events.append(st.id, 'run.aborted', 'zelto', {
              sliceId: st.id,
              exitCode: null,
              reason: 'budget_exhausted',
              budgetExceeded: true,
              spentUsd: exitCode.spentUsd,
              limitUsd: exitCode.limitUsd,
            });
            await events.append(st.id, 'stall.classified', 'zelto', {
              sliceId: st.id,
              class: 'budget_exhausted',
              spent: exitCode.spentUsd,
              limit: exitCode.limitUsd,
            });
            // agent 已停 —— 许可让给排队中的片
            releasePermit();
            return { ...st, exitCode: null, status: 'halted' as const };
          }

          if (exitCode.halted) {
            st.status = 'failed';
            haltedIds.add(st.id);
            haltReason = exitCode.reason ?? haltReason;
            await events.append(st.id, 'batch.halted', 'human', {
              scope: haltScope,
              reason: exitCode.reason ?? '',
              sliceId: st.id,
            });
            // agent 已停 —— 许可让给排队中的片
            releasePermit();
            return { ...st, exitCode: null, status: 'halted' as const };
          }

          if (exitCode.exitCode === 0) {
            // ADR-174 §2.1：成功的片立刻进入收尾流水线（审计 → 门禁 → 签名），
            // 与其它片的等待 / 收尾并发，而不是等批次末尾逐片串行。
            st.status = 'completed';
            // agent 正常退出 → 许可让给排队中的片，收尾并发跑（§2.1 + §2.3）
            releasePermit();
            return await finishSharedOnce(st);
          }

          // 失败 —— 按配置在 CLI 层自动重试
          let stalled = false;
          if (attempt < maxRetries) {
            await events.append(st.id, 'run.aborted', 'zelto', {
              sliceId: st.id,
              exitCode: exitCode.exitCode,
            });
            const result = await handleAgentFailure(st.id, exitCode.exitCode, {
              maxRetries,
              // 真实轮次：第二次同因失败要判成不可自愈（见 handleAgentFailure 的说明）。
              attempts: attempt,
              // ADR-142：把 agent 的输出给判定层 —— 配额耗尽只体现在输出里
              //（退出码说不了这件事）。不传就识别不了 = 配额错误照样被重试。
              agentOutput: safeGetOutput(adapters[i], st.sessionId),
            });
            if (result.action === 'retry') {
              const timeout = slices[i]?.agentTimeout;
              adapters[i] = createExecutorAdapter(
                adapterType,
                agentName,
                timeout,
                st.worktreePath ?? process.cwd(),
                // ADR-161：重试也要落回**同一个项目根**（与 Phase 3 首轮创建同值）。
                // 漏传时它缺省成 process.cwd() = worktree → 会话文件写进 worktree，
                // status / 看门狗 / doctor 在项目根下找不到它，worktree 清理时证据一起没了。
                projectRoot,
              );
              const bundlePath = join(ZELTO_DIR, `${st.id}-bundle.json`);
              // ADR-129 一 + ADR-130：重试是新的一轮 —— 与 run.aborted 写回的
              // `attempt+1` 同一个 runId，并交给适配器注入 agent 环境。
              const retryRunId = makeRunId(st.id, runStartedAts[i], attempt + 1);
              try {
                // 超时重试接着上一次跑，不从头再来（ADR-055）
                const previousSessionId: string | null = st.sessionId;
                let resumedSessionId: string | null = null;
                if (previousSessionId && typeof adapters[i].continueSession === 'function') {
                  try {
                    const resumed = await adapters[i].continueSession(
                      previousSessionId,
                      '继续完成这个切片。上一次运行超时被中止了，' +
                        '工作区里已经有你之前做出的改动 —— 先检查当前状态，' +
                        '补完没做完的部分，不要从头重做已经做完的事。',
                      { runId: retryRunId },
                    );
                    resumedSessionId = resumed.sessionId;
                  } catch {
                    resumedSessionId = null;
                  }
                }
                const sessionId: string =
                  resumedSessionId ??
                  (
                    await adapters[i].start({
                      sliceId: st.id,
                      prompt: bundlePath,
                      runId: retryRunId,
                    })
                  ).sessionId;
                st.sessionId = sessionId;
                st.status = 'running';
                continue; // 重试
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                console.error(`  ❌ ${st.id}: retry start failed: ${msg}`);
              }
            }
            // handleAgentFailure 返回 'stall' 时，它**已经**把切片停机了
            // （退 frozen + 写分类 + 留痕）—— 不再重复一遍。
            stalled = result.action === 'stall';
          }

          // 不再重试 —— 最终失败
          if (!stalled) {
            await events.append(st.id, 'run.aborted', 'zelto', {
              sliceId: st.id,
              runId: makeRunId(st.id, runStartedAts[i], attempt + 1),
              exitCode: exitCode.exitCode,
            });
            // 停机标记（ADR-047）：并行路径原本**完全不写停机** ——
            // 只有单片路径写。于是并行批次里失败的切片既没有停机分类，
            // 也没有退回 frozen：人看不见它卡住了，而它还占着写集，
            // 继续阻塞别的切片（准入只认 frozen / completed）。
            // 走「停机的唯一落点」：退 frozen + 写分类 + 留痕。
            await markSliceStalled(
              st.id,
              classifyStall({
                type: exitCode.exitCode === null ? 'build_failure' : 'test_failure',
                message: `Agent exited with code ${exitCode.exitCode ?? 'signal'}`,
                attempts: attempt + 1,
              }),
              {
                exitCode: exitCode.exitCode,
                reason: `agent failed: ${exitCode.exitCode ?? 'signal'}`,
              },
            );
          }
          st.status = 'failed';
          releasePermit();
          return st;
        }

        st.status = 'failed';
        releasePermit();
        return st;
      } finally {
        releasePermit();
      }
    }),
  );

  // 批次跑完：停掉共享轮询枢纽，清掉进度显示
  pollHub.stop();
  process.stdout.write(`\x1b[${statusLineCount}A${' '.repeat(80)}\n`);

  // ── Phase 6: 逐片收尾（写集审计 → 门禁 → 签名请求）─────────────────
  //
  // ADR-174 §2.1：成功的片已在上面并发跑完收尾；这里只处理其余结局
  // （预算/拉闸/失败/拒单），并按原顺序集中打印所有片的收尾日志。
  console.log('');
  const outcomes: SliceOutcome[] = [];

  // allSettled 的结果与 states 按下标一一对应 —— 拒单的片必须用它自己的 id，
  // 不能去 states 里找「第一个 failed」：那可能归因到别的片，找不到就成了 unknown。
  for (const [index, result] of results.entries()) {
    const sliceId = states[index]?.id ?? 'unknown';
    // 收尾日志（并发阶段缓冲的）按原顺序打印。
    const flushNotes = (id: string): void => {
      for (const line of finishNotes.get(id) ?? []) console.log(line);
    };

    if (result.status === 'rejected') {
      flushNotes(sliceId);
      const reason = result.reason instanceof Error ? result.reason.message : String(result.reason);
      console.error(`  ❌ ${sliceId}: 收尾异常：${reason}`);
      outcomes.push({
        id: sliceId,
        status: 'failed',
        exitCode: -1,
        elapsedSec: states[index]?.elapsedSec ?? 0,
        gatePassed: null,
        signRequested: false,
      });
      continue;
    }

    const st = result.value;

    // ── 被**预算闸门**拦下的切片（ZD-007）─────────────────────────────
    //
    // 与「被拉闸打断」**分开处置** —— 两者原因不同：
    // - 拉闸 = 人喊停 → `stall.class = human_halt`；
    // - 预算 = 闸门拦下 → `stall.class = budget_exhausted`。
    //
    // 混为一谈的后果：人看到「halted」会去 `zelto halt --clear` 找原因，
    // 而真相是「钱烧完了」—— 找错了地方，还以为闸门坏了。
    //
    // 共同点：**现场保留**（worktree / 预约都不动）——
    // 产物可能已经写好了，人要先看现场再决定是放行还是重来。
    if (budgetExhaustedIds.has(st.id)) {
      // 回退：running → frozen。准入只认 frozen/completed，
      // 不退回去切片会永远卡在 running（ADR-020 §3.2 同理）。
      let reverted = false;
      try {
        await store.transit(st.id, 'RUN_FINISH');
        reverted = true;
      } catch {
        // 状态被别处改过 —— 事件照样留
      }

      outcomes.push({
        id: st.id,
        status: 'failed',
        exitCode: null,
        elapsedSec: st.elapsedSec,
        gatePassed: null,
        signRequested: false,
      });
      const spent = budgetSpent.get(st.id);
      console.log(
        `⛔  ${st.id}: 预算闸门拦下（$${spent?.spentUsd.toFixed(4) ?? '?'} / ` +
          `上限 $${spent?.limitUsd.toFixed(4) ?? '?'}）—— 现场保留，等人处理`,
      );
      console.log(
        '   注意：这不是「agent 跑砸了」，是「闸门在运行中拦下的」。产物可能已经写好了 —— 先看现场，别直接重跑。',
      );
      if (reverted) {
        console.log(`   状态: → frozen（stall: budget_exhausted）`);
        console.log(`   继续: 调高 budgetLimitUsd 后 zelto resume ${st.id} → zelto run ${st.id}`);
      }
      continue;
    }

    // 被拉闸打断的切片：不进门禁、不发签名请求 —— 现场交回给人
    if (st.status === 'halted' || haltedIds.has(st.id)) {
      // 回退：running → frozen，并标记 stall.class='human_halt'。
      // 不做这一步，切片会永远卡在 running —— 准入只认 frozen/completed，
      // 于是「处理完继续」这条路直接断了（ADR-020 §3.2）。
      const rollback = await rollbackHaltedSlice(store, events, st.id, {
        reason: haltReason ?? '人工拉闸',
        scope: haltScope,
      });

      outcomes.push({
        id: st.id,
        status: 'halted',
        exitCode: null,
        elapsedSec: st.elapsedSec,
        gatePassed: null,
        signRequested: false,
      });
      console.log(`⏸️  ${st.id}: 已拉闸 —— 现场保留，等人处理（zelto halt --clear 后重跑）`);
      if (rollback.reverted) {
        console.log(`   状态: ${rollback.from} → ${rollback.to}（stall: human_halt）`);
        console.log(`   继续: zelto resume ${st.id} → zelto run ${st.id}`);
      }
      continue;
    }

    if (st.exitCode !== 0) {
      // agent 失败也要审计 —— 失败的那一轮同样可能写了越界的文件。
      // 不审计就等于并行路径上没有兜底：C9 的「运行后 git 审计兜底」在这里是空的。
      const failedVerdict = await enforceWriteSet(st.id, guards.get(st.id) ?? null);
      const failedLines = writeSetOutcomeLines({ sliceId: st.id, compact: true }, failedVerdict);
      if (failedLines.length > 0) {
        printOutcome(failedLines);
      }
      outcomes.push({
        id: st.id,
        status: 'failed',
        exitCode: st.exitCode,
        elapsedSec: st.elapsedSec,
        gatePassed: null,
        signRequested: false,
      });
      printOutcome(
        agentFailedMessage({ sliceId: st.id, compact: true }, st.exitCode, 1, st.elapsedSec ?? 0),
      );
      continue;
    }

    // 提问 / 审计 / 状态回写 / 门禁 / 签名（ADR-174 §2.1：与上面的等待并发执行，
    // 这里只取结论并打印缓冲的日志）。
    //
    // 走到这里的片一定是成功退出的 SliceState：它在上面的等待循环里
    // 已经进入过收尾流水线，`finishSharedOnce` 会复用同一个 promise，
    // 不会把同一片收尾两次。
    const outcome = await finishSharedOnce(st as SliceState);
    flushNotes(st.id);
    outcomes.push(outcome);
  }

  // 被拉闸的切片保留预约与钩子 —— 现场交回给人（ADR-020 §3.5）。
  // 释放预约会让仍在跑（或没死透）的 agent 失去写集约束（C9）。
  //
  // ZD-007：被**预算闸门**拦下的切片**同样保留** ——
  // agent 是被 stop() 叫停的，可能没死透（进程还在收尾），
  // 释放了预约它就失去写集约束了。
  const keptGuards: string[] = [];
  for (const [id, guard] of guards) {
    if (haltedIds.has(id) || budgetExhaustedIds.has(id)) {
      keptGuards.push(id);
      continue;
    }
    try {
      await guard.release();
    } catch {
      // 释放失败不阻断：残留的预约会被 reap 清理
    }
  }
  if (keptGuards.length > 0) {
    console.log(
      `⏸️  ${keptGuards.join(', ')}: 写集预约保留 —— 处理完用 zelto reservation release <id> 释放`,
    );
  }

  const completed = outcomes.filter((o) => o.status === 'completed').length;
  const asked = outcomes.filter((o) => o.status === 'asked').length;
  const failed = outcomes.filter((o) => o.status === 'failed').length;
  const stalled = outcomes.filter((o) => o.status === 'stalled').length;
  const halted = outcomes.filter((o) => o.status === 'halted').length;

  return {
    outcomes,
    completed,
    failed,
    stalled,
    asked,
    halted,
    haltScope,
    ok: failed === 0 && stalled === 0 && asked === 0 && halted === 0,
    aborted: false,
    abortReason: null,
    skipped: [],
  };
}

// ─── 分阶段执行（G-1 依赖分层 + G-2 写集冲突降级）────────────────────────

export interface PhasedExecutionOptions extends ParallelExecutionOptions {
  /**
   * 执行阶段：阶段内切片互不冲突可并行，阶段之间串行。
   * 由 core/sched/batch.ts 的 planExecutionPhases() 排出来。
   */
  phases: string[][];
  /** 事件归属键（版本级用 version-<label>，run --parallel 用 batch） */
  eventKey?: string;
  /**
   * 批次运行记录的 id（ADR-174 §3.1 / §3.2）。
   *
   * 给了就在每个阶段 / 每片状态变化时更新 `.zelto/batches/<id>.json`。
   * 不给就不写记录（老调用方与测试不受影响）。
   */
  batchId?: string;
  /**
   * 依赖图（sliceId → 依赖的切片列表，ADR-174 §2.4）。
   *
   * 给了 → 阶段失败时只跳过**失败片的下游闭包**，无关分支继续跑；
   * 不给 → 回退旧行为（阶段失败即整批停）。调用方应把
   * `buildExecutionPlan()` 返回的 `plan.deps` 原样传进来。
   */
  deps?: Map<string, string[]>;
}

/**
 * 按阶段顺序执行一批切片。
 *
 * 与 executeSlicesParallel 的关系：单个阶段的执行语义完全一样
 * （同一份隔离 worktree、写集预约守卫、门禁②、签名请求），
 * 区别只在于「阶段之间串行」——依赖要求后面的切片看到前面切片的产物，
 * 写集冲突要求同一批文件不能被两个 agent 同时改。
 *
 * 某个阶段没过（失败 / 停机 / 提问）怎么办（ADR-174 §2.4）：
 * - 传了 `options.deps` → 只跳过**失败片的下游闭包**（依赖它的切片），
 *   无关分支在后续阶段继续跑；
 * - 没传 `options.deps` → 回退旧行为：后续阶段一律不启动，控制权交回给人。
 */
export async function executeSlicesByPhase(
  options: PhasedExecutionOptions,
): Promise<ParallelExecutionResult> {
  const phases = options.phases.filter((p) => p.length > 0);

  const eventKey = options.eventKey ?? 'batch';
  const outcomes: SliceOutcome[] = [];
  const skipped: string[] = [];
  let ok = true;

  // 批次运行记录（ADR-174 §3.1 / §3.2）—— 只为「续跑」而写。
  // 记录是**事实快照**：阶段走到哪、每片结局。判定仍只看事件流与切片状态。
  const batchId = options.batchId;
  const markPhase = (index: number, status: BatchPhaseRecord['status']): void => {
    if (batchId) setPhaseStatus(batchId, index, status);
  };
  const markSlices = (ids: string[], status: BatchSliceStatus): void => {
    if (!batchId) return;
    for (const id of ids) setSliceStatus(batchId, id, status);
  };
  const markOutcomes = (list: SliceOutcome[]): void => {
    if (!batchId) return;
    for (const o of list) setSliceStatus(batchId, o.id, o.status);
  };

  // 阶段之间是安全点：人在这两阶段之间喊停，后面的阶段不再启动
  const haltStore = new HaltStore(ZELTO_DIR);
  const haltScope = options.haltScope ?? eventKey;

  if (phases.length === 0) {
    return {
      outcomes: [],
      completed: 0,
      failed: 0,
      stalled: 0,
      asked: 0,
      halted: 0,
      haltScope,
      ok: false,
      aborted: true,
      abortReason: '没有要执行的阶段',
      skipped: [],
    };
  }

  // ADR-174 §2.4：阶段失败只跳过**失败片的下游闭包**，无关分支继续跑。
  // 需要 deps 才算得出闭包；没传 deps 时回退旧行为（阶段失败即整批停）。
  const deps = options.deps;
  const skippedIds = new Set<string>();
  const recordSkipped = (ids: string[]): void => {
    for (const id of ids) {
      if (!skippedIds.has(id)) {
        skippedIds.add(id);
        skipped.push(id);
      }
    }
  };

  for (let p = 0; p < phases.length; p++) {
    const allPhaseIds = phases[p];
    const phaseIds = allPhaseIds.filter((id) => !skippedIds.has(id));

    if (phaseIds.length === 0) {
      markPhase(p, 'skipped');
      continue;
    }

    const parallel = phaseIds.length > 1 ? `（${phaseIds.length} 个并行）` : '';

    // 安全点 ③：阶段之间检查拉闸
    //
    // 这一条是「要不要开始新工作」→ 过期的请求不再拦（ZD-023）。
    if (p > 0) {
      const haltReq = await haltStore.isBlockingNewWork(haltScope);
      if (haltReq) {
        console.log('');
        console.log(`⏸️  已拉闸（${haltReq.reason}）—— 后续 ${phases.length - p} 个阶段不再启动`);
        await events.append(eventKey, 'batch.halted', 'human', {
          scope: haltScope,
          reason: haltReq.reason,
          stage: 'between_phases',
          phase: p,
          slices: phases.slice(p).flat(),
        });
        recordSkipped(phases.slice(p).flat());
        markSlices(phases.slice(p).flat(), 'skipped');
        ok = false;
        break;
      }
    }

    console.log('');
    console.log(`── 阶段 ${p + 1}/${phases.length}: ${phaseIds.join(', ')} ${parallel}`);
    markPhase(p, 'running');
    markSlices(phaseIds, 'running');

    const affinityRecord: Record<string, string | null> = {};
    for (const id of phaseIds) {
      affinityRecord[id] = options.affinity?.get(id) ?? null;
    }
    await events.append(eventKey, 'coord.phase_ready', 'zelto', {
      phase: p,
      slices: phaseIds,
      totalPhases: phases.length,
      affinity: affinityRecord,
    });

    const result = await executeSlicesParallel({
      ...options,
      ids: phaseIds,
      title: options.title ?? 'zelto run --parallel',
    });

    if (result.aborted) {
      await events.append(eventKey, 'coord.phase_complete', 'zelto', {
        phase: p,
        slices: phaseIds,
        ok: false,
        aborted: true,
        reason: result.abortReason,
      });
      outcomes.push(...result.outcomes);
      markOutcomes(result.outcomes);
      markPhase(p, 'failed');
      // 准入级中止：本阶段一片没跑 —— 后续阶段可能依赖本阶段产物，
      // 保守起见一律不启动（与 deps 无关）。
      recordSkipped(phases.slice(p + 1).flat());
      markSlices(phases.slice(p + 1).flat(), 'skipped');
      return {
        outcomes,
        completed: 0,
        failed: 0,
        stalled: 0,
        asked: 0,
        halted: outcomes.filter((o) => o.status === 'halted').length,
        haltScope,
        ok: false,
        aborted: true,
        abortReason: result.abortReason,
        skipped,
      };
    }

    outcomes.push(...result.outcomes);
    markOutcomes(result.outcomes);

    await events.append(eventKey, 'coord.phase_complete', 'zelto', {
      phase: p,
      slices: phaseIds,
      ok: result.ok,
    });
    markPhase(p, result.ok ? 'done' : 'failed');

    if (!result.ok) {
      ok = false;
      const failedIds = result.outcomes
        .filter(
          (o) =>
            o.status === 'failed' ||
            o.status === 'stalled' ||
            o.status === 'asked' ||
            o.status === 'halted',
        )
        .map((o) => o.id);
      // 有 deps → 只跳过失败片的下游闭包；没有 → 整批停（旧行为）
      const closure = deps ? downstreamClosure(deps, failedIds) : null;
      const toSkip = closure
        ? phases
            .slice(p + 1)
            .flat()
            .filter((id) => closure.has(id))
        : phases.slice(p + 1).flat();
      recordSkipped(toSkip);
      markSlices(toSkip, 'skipped');

      if (toSkip.length > 0) {
        console.log('');
        console.log(
          deps
            ? `⏸️  阶段 ${p + 1} 有失败 —— 跳过受影响的下游：${toSkip.join(', ')}（无关分支继续）`
            : `⏸️  阶段 ${p + 1} 未全部通过 —— 后续 ${phases.length - p - 1} 个阶段不再启动`,
        );
      }

      // 剩余阶段全部被跳过 → 不用再跑
      if (
        phases
          .slice(p + 1)
          .flat()
          .every((id) => skippedIds.has(id))
      )
        break;
    }
  }

  const completed = outcomes.filter((o) => o.status === 'completed').length;
  const asked = outcomes.filter((o) => o.status === 'asked').length;
  const failed = outcomes.filter((o) => o.status === 'failed').length;
  const stalled = outcomes.filter((o) => o.status === 'stalled').length;
  const halted = outcomes.filter((o) => o.status === 'halted').length;

  return {
    outcomes,
    completed,
    failed,
    stalled,
    asked,
    halted,
    haltScope,
    ok: ok && failed === 0 && stalled === 0 && asked === 0 && halted === 0,
    aborted: false,
    abortReason: null,
    skipped,
  };
}
