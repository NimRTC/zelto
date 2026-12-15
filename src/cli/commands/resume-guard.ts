// 提问回路续跑段的运行时守卫（ADR-139）
//
// ## 这个模块解决什么
//
// `zelto answer` 的续跑段必须**重新装**运行时守卫（C9 的主防线 ——
// PreToolUse 钩子逐写判定）。
//
// `zelto run` 的守卫在它自己的 `finally` 里释放了 —— 提问挂起时
// `zelto run` 正常退出，`finally` 跑掉，钩子被撤掉、预约被释放。
// `zelto answer` 是**另一个进程**，它不装守卫就等于
// **在没有任何运行时写集强制的情况下运行 agent**（C9 的主防线消失）。
//
// 实测证据（探针切片 `probe-claude-smoke`，2026-11-28）：
// `reservation.released`（00:33:18）**早于** `run.resumed`（00:33:30）——
// 守卫在续跑开始前就没了，续跑段一条 `policy.decision` 都没有。
//
// ## 为什么单独一个模块
//
// 装守卫这件事本身只有几行，但它要的输入很杂（写集、worktree 路径与基点、
// 托管文件清单、规格完整性锚、harness 与写集强制方式）。
//
// 更要紧的是**导入环**：`zeltoOwnedPaths` 原先住在 `parallel-executor.ts`，
// 而那个文件 import 了 `question.ts`（并行路径要检测提问）。
// 于是 `question.ts` → `parallel-executor.ts` → `question.ts` 成环，
// `question.ts` 拿不到托管文件清单。
//
// 解法是**把 `zeltoOwnedPaths` 挪到 `shared.ts`** ——
// 它不 import 任何 CLI 命令文件（只 import `core/` 与 `adapters/`），
// 所以谁都能 import 它。环被打断，判定仍然只有**一份**。
//
// 本模块只负责「装守卫」这一层；释放由调用方在 `finally` 里做
// （释放的时机有讲究 —— 见 `question.ts` 里的注释）。

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfigAt } from '../../core/config/loader.js';
import { EventStream } from '../../core/events/stream.js';
import type { SessionContinuation } from '../../core/halt/safe-resume.js';
import { planResume, type ResumePlan } from '../../core/lifecycle/resume.js';
import { agentProcessAliveFor, isProcessAlive, ReservationStore } from '../../core/sched/index.js';
import { SliceStore } from '../../core/slice/store.js';
import { installRuntimeGuard, type RuntimeGuard } from './runtime-guard.js';
import {
  buildSpecIntegrity,
  createExecutorAdapter,
  harnessForAdapter,
  store,
  worktreeManager,
  writeGuardForAdapter,
  zeltoOwnedPaths,
} from './shared.js';

/** 续跑守卫的装法选项。 */
export interface ResumeGuardOptions {
  /** 切片 id */
  sliceId: string;
  /** adapter 类型（决定 harness 与写集强制方式） */
  adapterType: string | undefined;
  /** 仓库根（预约与策略的落点） */
  projectRoot: string;
}

/**
 * 给提问回路的续跑段装上运行时守卫。
 *
 * **写集从切片记录取，不从 bundle 取**（ADR-139 决策四）：
 * bundle 是起跑进程的快照；续跑是另一个进程，读 bundle 会引入
 * 「快照与当前记录不一致」的可能。切片记录里的 `writes` 是冻结时钉住的，
 * 才是「这片允许写什么」的权威。
 *
 * **基线快照自然重拍**：`installRuntimeGuard` 每次调用都重拍 D-29 基线
 * （此刻 worktree 已经脏的路径）。续跑时调用它，就自然是「续跑开始时的脏文件」
 * —— 首轮的产出不会被误当成「预置脏」排除掉，续跑段真正越界写的东西
 * 反而不会被放过。
 *
 * @throws 拿不到写集预约时抛错 —— 调用方据此**拒绝续跑**（C9 的 fail closed）。
 */
export async function installResumeGuard(options: ResumeGuardOptions): Promise<RuntimeGuard> {
  const slice = await store.read(options.sliceId);

  // worktree：切片有隔离目录就装在隔离目录里，没有就装在项目根。
  //
  // 基点取 worktree 的 baseCommit（与 `zelto run` 同口径）——
  // 审计要回答「本片 agent 改了什么」，基点错了会把别的提交算成本片的。
  const manager = worktreeManager();
  const worktree = manager.exists(options.sliceId) ? manager.pathFor(options.sliceId) : null;
  const baseCommit = worktree
    ? ((await manager.list()).find((w) => w.path === worktree)?.baseCommit ?? null)
    : null;

  return installRuntimeGuard({
    sliceId: options.sliceId,
    writes: slice.writes,
    worktree,
    projectRoot: options.projectRoot,
    baseCommit,
    // 托管文件清单：zelto 自己写进 worktree 的文件（规格副本、约束包等）——
    // 审计时不能算成 agent 的越界写入（D-60）。
    managedPaths: zeltoOwnedPaths(worktree, slice),
    // ADR-106 §2：规格在写集里 → 不托管，但「冻结需求仍在」是硬约束。
    specIntegrity: buildSpecIntegrity(worktree, slice),
    // 装哪种 harness 的钩子 —— adapter 决定跑的是谁（ADR-083）。
    harness: harnessForAdapter(options.adapterType),
    // ADR-133：C9 的主判定点。ACP 路线**不装钩子**（判定在 permission 回调里）。
    writeGuard: writeGuardForAdapter(options.adapterType),
  });
}

// ─── 续跑规划（v2-halt-resume-cli）────────────────────────────────────────
//
// `planResume`（core/lifecycle）做的是**判定**：有快照且安全就续，否则全量重跑。
// 它需要的全是**事实**（进程死活、会话能否真续、工作目录在不在），
// 而事实只能在 CLI 层读出来（进程表、适配器能力声明、文件系统）。
//
// 这个函数就是「读事实 → 交给 core 判」的那一层，**只读**：
// 不启动 agent、不改切片状态、不写事件。
//
// ── 不可证的事实一律按「未知」传，让判定 fail closed ──────────────────
//
// `judgeResume` 对 `processAlive: undefined` / `sessionContinuation: 'unknown'`
// 的默认结论是**全量重跑**。所以这里宁可传「不知道」，也不猜一个乐观值：
// 猜错的代价是从错误位置续跑，与活着的 agent 抢同一个工作目录。

/** 规划续跑的入参。 */
export interface PlanResumeForSliceOptions extends PlanResumeFactsOverride {
  /** 切片 id */
  sliceId: string;
  /** `.zelto` 目录（相对仓库根或绝对） */
  zeltoDir?: string;
  /** 仓库根（默认进程 cwd） */
  projectRoot?: string;
}

/**
 * 可注入的事实（测试 / 上层已经知道时直接给）。
 *
 * **给什么用什么**，不给的才去读盘 / 进程表：
 * 上层若已经从自己的运行上下文里知道「进程已死」，就不该让这里
 * 再猜一次（两次判定不一致时，人看到的结论会自相矛盾）。
 */
export interface PlanResumeFactsOverride {
  /** agent 进程是否还活着；`undefined` = 不知道 */
  processAlive?: boolean;
  /** 会话续接能力；缺省按适配器能力声明读，读不到就是 'unknown' */
  sessionContinuation?: SessionContinuation;
  /** 快照里的工作目录是否存在 */
  worktreeExists?: boolean;
}

/**
 * 只读地规划一次续跑：从快照续，还是全量重跑（含逐条理由）。
 *
 * 事实的收集方式（全部只读）：
 * - **进程死活**：切片有写集预约时按预约持有者判（`agentProcessAliveFor`，
 *   与预约回收同一判据）；没有预约时退回该片最近的 running 会话记录。
 *   两处都没有 pid 可查 → `undefined`（不知道）；
 * - **会话续接能力**：适配器的静态能力声明（`metadata.capabilities`）。
 *   建不出适配器 → `'unknown'`；
 * - **工作目录**：交给 `planResume` 按快照里的 cwd 判（`existsSync`）。
 */
export async function planResumeForSlice(options: PlanResumeForSliceOptions): Promise<ResumePlan> {
  const projectRoot = options.projectRoot ?? process.cwd();
  const zeltoDir = options.zeltoDir ?? join(projectRoot, '.zelto');

  const sliceStore = new SliceStore(join(zeltoDir, 'slices'));
  const eventStream = new EventStream(join(zeltoDir, 'events'));

  const processAlive =
    options.processAlive ?? (await collectProcessAlive(projectRoot, options.sliceId));
  const sessionContinuation =
    options.sessionContinuation ?? collectSessionContinuation(projectRoot);

  return planResume(options.sliceId, {
    zeltoDir,
    store: sliceStore,
    events: eventStream,
    ...(processAlive !== undefined ? { processAlive } : {}),
    sessionContinuation,
    ...(options.worktreeExists !== undefined ? { worktreeExists: options.worktreeExists } : {}),
  });
}

/**
 * agent 进程是否还活着 —— 只读，查不到就返回 `undefined`（不猜）。
 *
 * 判据顺序：
 * 1. 写集预约（`.zelto/locks/<id>.json`）的持有者 —— 与预约回收同一判据；
 * 2. 该片最近的 `running` 会话 / 任务记录里的 `agentPid ?? pid`；
 * 3. 都没有 → `undefined`。
 */
export async function collectProcessAlive(
  projectRoot: string,
  sliceId: string,
): Promise<boolean | undefined> {
  try {
    const reservations = new ReservationStore(join(projectRoot, '.zelto', 'locks'));
    const active = await reservations.active();
    const held = active.find((r) => r.sliceId === sliceId);
    if (held) {
      const alive = agentProcessAliveFor(held, isProcessAlive, projectRoot);
      if (alive !== undefined) return alive;
    }
  } catch {
    // 预约读不出来 → 继续看会话记录（仍然只读）
  }

  const pid = latestRunningPid(projectRoot, sliceId);
  if (pid === null) return undefined;
  return isProcessAlive(pid);
}

/** 在 `.zelto/sessions|tasks` 里找该片最近一条 running 记录的 `agentPid ?? pid`。 */
function latestRunningPid(projectRoot: string, sliceId: string): number | null {
  let best: { pid: number; at: number } | null = null;
  for (const dirRel of ['sessions', 'tasks']) {
    const dir = join(projectRoot, '.zelto', dirRel);
    if (!existsSync(dir)) continue;
    let files: string[];
    try {
      files = readdirSync(dir);
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      try {
        const rec = JSON.parse(
          readFileSync(join(dir, f), 'utf-8').replace(/^\uFEFF/, ''),
        ) as Record<string, unknown>;
        if (rec.sliceId !== sliceId) continue;
        if (rec.status !== undefined && rec.status !== 'running') continue;
        const pid =
          typeof rec.agentPid === 'number'
            ? rec.agentPid
            : typeof rec.pid === 'number'
              ? rec.pid
              : null;
        if (pid === null) continue;
        const at = Date.parse(typeof rec.lastActivityAt === 'string' ? rec.lastActivityAt : '');
        const ts = Number.isFinite(at) ? at : 0;
        if (best === null || ts >= best.at) best = { pid, at: ts };
      } catch {
        // 单份坏文件不影响其它候选
      }
    }
  }
  return best?.pid ?? null;
}

/**
 * 会话续接能力 —— 读适配器的**静态**能力声明。
 *
 * 建不出适配器（没配置、依赖缺失…）就返回 `'unknown'`：
 * 「不知道」会让判定回退全量重跑，而猜 `'load-resume'` 可能静默丢上下文。
 */
export function collectSessionContinuation(projectRoot: string): SessionContinuation {
  try {
    const cfg = loadConfigAt(projectRoot);
    const adapter = createExecutorAdapter(
      cfg.agent.adapter,
      undefined,
      undefined,
      projectRoot,
      projectRoot,
    );
    return adapter.metadata.capabilities.sessionContinuation;
  } catch {
    return 'unknown';
  }
}
