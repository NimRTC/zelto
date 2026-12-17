// 孤儿运行收尾补写（监督进程死亡后，已完成工作台账失效的修复）
//
// 病灶：`zelto run --detach` 的监督进程死了之后，claude.exe 子进程仍继续
// 工作并自然退出，但没人跑 `finishRun` —— 缺 `run.finished`、门禁没跑、
// 写集预约没释放、切片永远卡在 `running`，随后被看门狗判 dead 或退回
// frozen，已完成的工作进不了签字/合并流程。
//
// 修法：收尾是可重放的派生动作。判据全部来自落盘事实（C1/C3）：
//   - 会话/任务文件说这一轮 agent 已经退出（status 已终态，或 pid 全灭）；
//   - 事件流里这一轮还没有结论（findRunConclusion 无命中）；
//   - 进程确实不在了（agentPid/pid/进程树任一活着 → 不补写，留给 resume）。
// 三条同时成立 → 用落盘事实重建 RuntimeGuard，然后原样跑 finishRun。
//
// 入口：`stall --reap`、`resume`、`status`、`run`（准入前）。永不抛。

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readBaselineSnapshot } from '../../core/audit/baseline-snapshot.js';
// ADR-170 / 提问回路：判「这一轮是不是在等人回答」的判据在 core（C3 纯计算）。
import { isRunAwaitingHumanAnswer, QuestionStore } from '../../core/question/index.js';
import {
  auditWorktreeWrites,
  findRunConclusion,
  hashFile,
  isProcessAlive,
  isProcessTreeAliveSync,
  ReservationStore,
  type WriteReservation,
} from '../../core/sched/index.js';
import { removeClaudeCodeHook, removeCodexHook, removeCursorHook } from './hook-install.js';
import { finishRun } from './run-finish.js';
import {
  buildSpecIntegrity,
  createExecutorAdapter,
  events,
  existingWorktreePath,
  harnessForAdapter,
  store,
  writeGuardForAdapter,
  ZELTO_DIR,
  zeltoOwnedPaths,
} from './shared.js';
import { patchTask } from './task-store.js';

export interface OrphanRecoveryOptions {
  sliceIds?: string[];
  write?: (line: string) => void;
}

export interface OrphanRecoveryResult {
  recovered: Array<{ sliceId: string; sessionId: string; state: string }>;
  scanned: number;
}

interface RawSession {
  sessionId: string;
  sliceId: string;
  status?: string;
  exitCode?: number | null;
  startedAt?: string;
  lastActivityAt?: string;
  pid?: number;
  agentPid?: number;
  agentSessionId?: string | null;
  agentCommand?: string;
  adapterName?: string | null;
  cwd?: string;
  runId?: string | null;
}

interface RawTask {
  taskId: string;
  sliceId: string;
  sessionId: string;
  status?: string;
  runId?: string | null;
  startedAt?: string;
  agentName?: string;
  supervisorPid?: number;
}

function readJsonDir(dir: string): Array<Record<string, unknown>> {
  if (!existsSync(dir)) return [];
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }
  const out: Array<Record<string, unknown>> = [];
  for (const f of files) {
    try {
      const parsed = JSON.parse(
        readFileSync(join(dir, f), 'utf-8').replace(/^\uFEFF/, ''),
      ) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object') out.push({ ...parsed, __file: f.slice(0, -5) });
    } catch {
      /* 单份损坏跳过 */
    }
  }
  return out;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}
function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function readSessions(projectRoot: string): RawSession[] {
  return readJsonDir(join(projectRoot, ZELTO_DIR, 'sessions')).flatMap((r) => {
    const sliceId = str(r.sliceId);
    const sessionId = str(r.sessionId) ?? str(r.__file);
    if (!sliceId || !sessionId) return [];
    return [
      {
        sessionId,
        sliceId,
        status: str(r.status),
        exitCode: typeof r.exitCode === 'number' ? r.exitCode : null,
        startedAt: str(r.startedAt),
        lastActivityAt: str(r.lastActivityAt),
        pid: num(r.pid),
        agentPid: num(r.agentPid),
        agentSessionId: str(r.agentSessionId) ?? null,
        agentCommand: str(r.agentCommand),
        adapterName: str(r.adapterName) ?? null,
        cwd: str(r.cwd),
        runId: str(r.runId) ?? null,
      },
    ];
  });
}

function readTasks(projectRoot: string): RawTask[] {
  return readJsonDir(join(projectRoot, ZELTO_DIR, 'tasks')).flatMap((r) => {
    const taskId = str(r.taskId) ?? str(r.__file);
    const sliceId = str(r.sliceId);
    const sessionId = str(r.sessionId);
    if (!taskId || !sliceId || !sessionId) return [];
    return [
      {
        taskId,
        sliceId,
        sessionId,
        status: str(r.status),
        runId: str(r.runId) ?? null,
        startedAt: str(r.startedAt),
        agentName: str(r.agentName),
        supervisorPid: num(r.supervisorPid),
      },
    ];
  });
}

function anyPidAlive(...pids: Array<number | undefined>): boolean {
  for (const pid of pids) {
    if (pid === undefined || pid <= 0) continue;
    if (isProcessAlive(pid) || isProcessTreeAliveSync(pid)) return true;
  }
  return false;
}

/**
 * 按落盘事实补跑已退出孤儿运行的收尾。永不抛。
 */
export async function recoverOrphanRuns(
  options: OrphanRecoveryOptions = {},
): Promise<OrphanRecoveryResult> {
  const write = options.write ?? ((line: string) => console.log(line));
  const result: OrphanRecoveryResult = { recovered: [], scanned: 0 };
  const projectRoot = process.cwd();
  const wanted = options.sliceIds ? new Set(options.sliceIds) : null;

  try {
    const sliceIds: string[] = [];
    for (const id of await store.list()) {
      if (wanted && !wanted.has(id)) continue;
      const s = await store.read(id).catch(() => null);
      if (s?.state === 'running') sliceIds.push(id);
    }
    if (sliceIds.length === 0) return result;

    const sessions = readSessions(projectRoot);
    const tasks = readTasks(projectRoot);

    for (const sliceId of sliceIds) {
      result.scanned++;
      try {
        const recovered = await recoverOne(projectRoot, sliceId, sessions, tasks, write);
        if (recovered) result.recovered.push(recovered);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        write(`⚠️  孤儿收尾补写失败（${sliceId}，入口继续）：${msg}`);
      }
    }
  } catch {
    /* 扫描整体失败不阻断入口 */
  }
  return result;
}

async function recoverOne(
  projectRoot: string,
  sliceId: string,
  sessions: RawSession[],
  tasks: RawTask[],
  write: (line: string) => void,
): Promise<{ sliceId: string; sessionId: string; state: string } | null> {
  const slice = await store.read(sliceId).catch(() => null);
  if (slice?.state !== 'running') return null;

  const sliceSessions = sessions.filter((s) => s.sliceId === sliceId);
  if (sliceSessions.length === 0) return null;
  sliceSessions.sort((a, b) => {
    const ta = Date.parse(a.startedAt ?? a.lastActivityAt ?? '') || 0;
    const tb = Date.parse(b.startedAt ?? b.lastActivityAt ?? '') || 0;
    return tb - ta;
  });
  const session = sliceSessions[0];
  const task = tasks.find((t) => t.sliceId === sliceId && t.sessionId === session.sessionId);
  const runId = session.runId ?? task?.runId ?? null;

  // 1) 这一轮已经有结论 → 已收尾，不重复补写（幂等判据）。
  const stream = await events.read(sliceId).catch(() => []);
  if (runId && findRunConclusion(stream, runId)) return null;

  // 1b) 这一轮在等回答 → **不是孤儿**，不许补写。
  //
  // 病灶（实测 adr181-a-server-ownership-metadata，2026-12-17）：提问挂起的那一轮
  // 按设计**不写** run.finished（ADR-130 的续跑归属靠「没有结论 + agent_question」）。
  // 只问「有没有结论」就会把挂起当成「没人收尾」，重放 finishRun →
  // 同一份 agent 输出被再解析一次 → 同一条问题登记第二遍 →
  // 驾驶舱报「有 2 个待答问题，无法确定回答哪一个」。
  //
  // 判据读的是落盘事实（问题队列 + 事件流 + 本轮起跑时刻），纯计算（C3）。
  const sliceQuestions = await new QuestionStore({
    baseDir: join(projectRoot, ZELTO_DIR, 'questions'),
  })
    .listBySlice(sliceId)
    .catch(() => []);
  const roundStartedAt =
    session.startedAt ??
    task?.startedAt ??
    stream.find((e) => e.type === 'run.started')?.ts ??
    null;
  if (isRunAwaitingHumanAnswer(sliceQuestions, stream, roundStartedAt)) return null;

  if (!runId) {
    const startedMs = session.startedAt ? Date.parse(session.startedAt) : Number.NaN;
    const legacy = stream.some(
      (e: { type: string; ts: string }) =>
        (e.type === 'run.finished' || e.type === 'run.aborted') &&
        (!Number.isFinite(startedMs) || Date.parse(e.ts) >= startedMs),
    );
    if (legacy) return null;
  }

  // 2) agent 必须确认已退出。进程还活着 → 不补写（留给 resume 再接管）。
  const finished = ['completed', 'failed', 'timeout', 'killed'].includes(session.status ?? '');
  const pidsAlive = anyPidAlive(session.agentPid, session.pid);
  const supervisorAlive = task?.supervisorPid ? isProcessAlive(task.supervisorPid) : false;
  if (pidsAlive || supervisorAlive) return null;
  if (!finished && session.agentPid === undefined && session.pid === undefined) return null;

  const exitCode: number | null = typeof session.exitCode === 'number' ? session.exitCode : null;
  const startedMs = session.startedAt ? Date.parse(session.startedAt) : Date.now();
  const endedMs = session.lastActivityAt ? Date.parse(session.lastActivityAt) : Date.now();
  const safeStarted = Number.isFinite(startedMs) ? startedMs : Date.now();
  const safeEnded = Number.isFinite(endedMs) ? endedMs : Date.now();
  const elapsedSec = Math.max(0, Math.floor((safeEnded - safeStarted) / 1000));

  // 3) 重建 guard（只读落盘事实）。
  const guard = await rebuildGuard(projectRoot, sliceId, session, write);
  const workDir = guard?.hookRoot ?? session.cwd ?? existingWorktreePath(sliceId) ?? projectRoot;
  const adapter = createExecutorAdapter(
    session.adapterName ?? undefined,
    session.agentCommand ?? task?.agentName,
    undefined,
    workDir,
    // ADR-161：会话文件跟着**项目根**走。这里 `workDir` 是 agent 的隔离目录，
    // 把它当项目根（漏传或缺省成 cwd）会让恢复扫到的会话与新写的会话分居两处。
    projectRoot,
  );

  const fin = await finishRun({
    sliceId,
    sessionId: session.sessionId,
    exitCode,
    elapsedSec,
    guard,
    adapter,
    isHotfix: false,
    outcomeUnknown: exitCode === null,
    runPhase: 'supervisor',
    runId,
    supervisorPid: task?.supervisorPid ?? null,
    write: (line) => write(`  [孤儿收尾 ${sliceId}] ${line}`),
  });

  // 4) 任务文件与预约收尾（finishRun 不碰这两处）。
  if (task) {
    patchTask(task.taskId, {
      status: exitCode === 0 ? 'completed' : 'failed',
      ...(exitCode !== null ? { exitCode } : {}),
      completedAt: new Date().toISOString(),
      lastActivityAt: new Date().toISOString(),
    });
  }
  if (guard) {
    await guard.release().catch(() => undefined);
  } else {
    await releaseReservationOnly(projectRoot, sliceId);
  }

  write(
    `✅ 已补写孤儿运行收尾：${sliceId}（session ${session.sessionId}，exitCode=${exitCode ?? '不明'}，状态=${fin.state}）`,
  );
  return { sliceId, sessionId: session.sessionId, state: fin.state };
}

async function releaseReservationOnly(projectRoot: string, sliceId: string): Promise<void> {
  try {
    const locksDir = join(projectRoot, ZELTO_DIR, 'locks');
    const rs = new ReservationStore(locksDir);
    const rel = await rs.read(sliceId);
    if (rel && !rel.releasedAt) {
      await rs.release(sliceId);
      await events.append(sliceId, 'reservation.released', 'zelto', {
        sliceId,
        writes: rel.writes,
        worktree: rel.worktree,
        recovered: true,
      });
    }
  } catch {
    /* 残留预约由 reservation reap 兜底 */
  }
}

/**
 * 从落盘事实重建 RuntimeGuard（供补写收尾时的写集审计用）。
 * 预约文件不存在 → 返回 null。
 */
async function rebuildGuard(
  projectRoot: string,
  sliceId: string,
  session: RawSession,
  write: (line: string) => void,
): Promise<import('./runtime-guard.js').RuntimeGuard | null> {
  const locksDir = join(projectRoot, ZELTO_DIR, 'locks');
  const rs = new ReservationStore(locksDir);
  const reservation: WriteReservation | null = await rs.read(sliceId).catch(() => null);
  if (!reservation || reservation.releasedAt) return null;

  const slice = await store.read(sliceId).catch(() => null);
  if (!slice) return null;

  const worktree = reservation.worktree ?? existingWorktreePath(sliceId);
  const hookRoot = worktree ?? projectRoot;

  let baselineChanged: string[] = [];
  let baselineHead: string | null = null;
  const snapshot = readBaselineSnapshot(join(projectRoot, ZELTO_DIR, 'artifacts'), sliceId);
  if (snapshot) {
    baselineChanged = snapshot.baselineChanged;
    baselineHead = snapshot.baselineHead;
  } else {
    const stream = await events.read(sliceId).catch(() => []);
    const acquired = [...stream]
      .reverse()
      .find((e: { type: string }) => e.type === 'reservation.acquired');
    const payload = ((acquired as { payload?: Record<string, unknown> } | undefined)?.payload ??
      {}) as Record<string, unknown>;
    if (Array.isArray(payload.baselineChanged)) {
      baselineChanged = payload.baselineChanged.filter((p): p is string => typeof p === 'string');
    }
    if (typeof payload.baselineHead === 'string') baselineHead = payload.baselineHead;
    write(
      `  [孤儿收尾 ${sliceId}] 基线快照缺失，退弱档（baselineChanged=${baselineChanged.length}）`,
    );
  }

  const managed: Array<{ path: string; hash: string }> = [];
  if (worktree) {
    for (const rel of zeltoOwnedPaths(worktree, slice)) {
      const hash = hashFile(join(worktree, rel));
      if (hash) managed.push({ path: rel.replace(/\\/g, '/'), hash });
    }
  }

  const harness = harnessForAdapter(session.adapterName ?? undefined);
  const specIntegrity = worktree ? buildSpecIntegrity(worktree, slice) : null;
  let released = false;

  return {
    sliceId,
    reservation,
    hookRoot,
    exec: { command: '', args: [] },
    managedPaths: managed.map((m) => m.path),
    baselineChanged,
    audit: () => {
      if (!worktree) return null;
      return auditWorktreeWrites(hookRoot, reservation.writes, {
        baseCommit: baselineHead ?? slice.baseCommit ?? null,
        managed,
        baselineChanged,
        specIntegrity,
        sliceId,
      });
    },
    setAgentPid: async () => false,
    attachAgentPid: async () => false,
    attachAgentForSession: async () => false,
    release: async () => {
      if (released) return;
      released = true;
      try {
        if (writeGuardForAdapter(session.adapterName ?? undefined) === 'hook') {
          if (harness === 'cursor') removeCursorHook(hookRoot);
          else if (harness === 'codex') removeCodexHook(hookRoot);
          else removeClaudeCodeHook(hookRoot);
        }
      } catch {
        /* 撤钩失败不阻断预约释放 */
      }
      await rs.release(sliceId).catch(() => false);
      await events
        .append(sliceId, 'reservation.released', 'zelto', {
          sliceId,
          writes: reservation.writes,
          worktree: reservation.worktree,
          recovered: true,
        })
        .catch(() => undefined);
    },
  };
}
