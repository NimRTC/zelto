// 批次监督进程（ADR-174 §3.1）—— `zelto run --parallel --detach` /
// `zelto version start --detach` 拉起的独立进程。
//
// 与单片监督（supervisor.ts）是同一类问题、同一类解法，但不是同一段代码：
//
//   单片监督：起 **一个** agent → 等它 → 收尾那一片。
//   批次监督：按阶段跑 **一批** agent → 每阶段结束判一次 → 写批次记录。
//
// 为什么必须独立成进程（与 D-50 同因）：主进程 `process.exit()` 会把同进程里
// 没 await 的 Promise 一起带走。批次更严重 —— 它要跑几十分钟，而人几乎总会
// 在它跑完之前关掉终端或让 IDE 重启。
//
// 为什么**不**复用 runSupervisor：单片监督的职责是「一个 agent 的一生」，
// 批次监督的职责是「一组阶段的一生」。硬塞进一个函数会让它既管一个又管一批，
// 每一处都得先判断「现在是什么模式」。
// **共用的是原语，不是流程**：日志（makeLogger）、存活确认（spawn 后查进程表）、
// 退出契约（收尾完成必须退，ADR-125）。
//
// C1: 状态只落在文件里（批次记录 + 事件流）
// C4: 每个动作写 append-only 事件
// C9: 写集预约与钩子由每片的执行器装/放（与前台批次完全同一条路径）

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isProcessAlive } from '../../core/sched/index.js';
import { type BatchRecord, loadBatchRecord, patchBatchRecord } from './batch-record.js';
import { makeLogger, readLogTail } from './supervisor.js';

/** 批次日志（相对项目根）—— 与单片监督日志同目录。 */
export function batchLogPath(projectRoot: string, batchId: string): string {
  return join(projectRoot, '.zelto', 'supervisor', `${batchId}.log`);
}

/** 批次监督进程的命令行参数。 */
export interface BatchSupervisorArgs {
  projectRoot: string;
  batchId: string;
  /** 日志文件（绝对路径）—— 主管自己往里写 */
  logFile?: string;
}

export type BatchSupervisorLaunch = { ok: true; pid: number } | { ok: false; reason: string };

/**
 * 批次监督进程的可执行入口（dist/cli/commands/batch-supervisor-entry.js）。
 *
 * 与 supervisorEntryPath 同一推导方式：从当前模块位置找，
 * 找不到退回 <cwd>/dist/...。
 */
export function batchSupervisorEntryPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, 'batch-supervisor-entry.js'),
    resolve(process.cwd(), 'dist', 'cli', 'commands', 'batch-supervisor-entry.js'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[candidates.length - 1];
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * 拉起批次监督进程（detached），并做**启动存活确认**。
 *
 * 存活确认与 spawnSupervisor 同一理由（D-53）：`spawn()` 成功只说明进程被
 * 创建了。参数解析失败是同步退出的，而主进程此刻已经打算打印
 * 「已在后台跑」—— 不确认就会得到一个「界面 running、实际没跑」的假象。
 */
export async function spawnBatchSupervisor(
  args: BatchSupervisorArgs,
): Promise<BatchSupervisorLaunch> {
  const entry = batchSupervisorEntryPath();
  if (!existsSync(entry)) {
    return { ok: false, reason: `批次监督进程入口不存在：${entry}` };
  }

  const projectRoot = resolve(args.projectRoot);
  const logPath = args.logFile ?? batchLogPath(projectRoot, args.batchId);
  // 日志目录要先建出来（与 spawnSupervisor 同一理由）：主管自己的
  // appendFileSync 不会建目录，写失败又是静默的 —— 结果是「启动了但没有日志」。
  mkdirSync(dirname(logPath), { recursive: true });
  const argv = [
    entry,
    '--project-root',
    projectRoot,
    '--batch-id',
    args.batchId,
    '--log-file',
    logPath,
  ];

  let childPid: number | null = null;
  try {
    const child = spawn(process.execPath, argv, {
      cwd: projectRoot,
      detached: true,
      windowsHide: true,
      // stdout/stderr 不用管道（理由同 supervisor.ts）：管道的一头在主进程
      // 身上，主进程退出后写入会 EPIPE，日志只剩半截。主管自己写日志文件。
      stdio: 'ignore',
      env: { ...process.env },
    });
    child.unref();
    childPid = child.pid ?? null;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: `批次监督进程启动失败：${message}` };
  }

  if (childPid === null) {
    return { ok: false, reason: '批次监督进程启动失败：拿不到 pid' };
  }

  await sleep(1200);
  if (!isProcessAlive(childPid)) {
    const tail = readLogTail(logPath, 12);
    return {
      ok: false,
      reason: tail
        ? `批次监督进程启动后立刻退出（pid ${childPid}）。日志：\n${tail}`
        : `批次监督进程启动后立刻退出（pid ${childPid}），且日志为空`,
    };
  }

  return { ok: true, pid: childPid };
}

/** 解析批次监督进程的参数。 */
export function parseBatchSupervisorArgs(argv: string[]): BatchSupervisorArgs | null {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i === -1 ? undefined : argv[i + 1];
  };
  const projectRoot = get('--project-root');
  const batchId = get('--batch-id');
  if (!projectRoot || !batchId) return null;
  return { projectRoot: resolve(projectRoot), batchId, logFile: get('--log-file') };
}

/**
 * 批次监督进程的主体：按记录里的参数把整批跑完，并维护记录。
 *
 * 记录不存在 / 已经是终态 → 什么都不做（幂等：重复拉起同一批不该重复跑）。
 *
 * @returns 进程退出码（0 = 整批 ok）
 */
export async function runBatchSupervisor(args: BatchSupervisorArgs): Promise<number> {
  const log = makeLogger(args.logFile);
  const record = loadBatchRecord(args.batchId);
  if (!record) {
    log(`批次记录不存在：${args.batchId} —— 退出`);
    return 2;
  }
  if (record.status !== 'running') {
    log(`批次 ${args.batchId} 已是 ${record.status} —— 不重复执行`);
    return 0;
  }

  log(`批次监督启动 pid=${process.pid} batch=${args.batchId} eventKey=${record.eventKey}`);

  // 延迟 import：入口进程只做一件事，拉整张命令表/执行器只在真要跑时发生。
  const { executeSlicesByPhase } = await import('./parallel-executor.js');
  const { buildExecutionPlan } = await import('./execution-plan.js');

  const plan = await buildExecutionPlan(record.params.ids);
  if (plan.cycle) {
    log(`依赖成环：${plan.cycle.join(' → ')} —— 中止`);
    patchBatchRecord(args.batchId, {
      status: 'aborted',
      reason: `依赖成环：${plan.cycle.join(' → ')}`,
      endedAt: new Date().toISOString(),
    });
    return 1;
  }

  // ADR-174 §2.4：依赖图交给执行器 —— 阶段失败只跳过下游闭包，无关分支继续。
  // 没有依赖数据时走既有保守路径（整批停），并在日志里明示。
  if (plan.deps.size === 0) {
    log('没有依赖数据 —— 阶段失败时按保守路径整批停下（不推测下游闭包）');
  }

  const result = await executeSlicesByPhase({
    ids: record.params.ids,
    phases: plan.phases,
    deps: plan.deps,
    agentName: record.params.agentName,
    adapterType: record.params.adapterType,
    title:
      record.source === 'version-start' ? `版本 ${record.version ?? ''}` : 'zelto run --parallel',
    eventKey: record.eventKey,
    affinity: plan.affinity,
    affinityPrevious: plan.affinityPrevious,
    batchId: args.batchId,
  });

  patchBatchRecord(args.batchId, {
    status: result.aborted ? 'aborted' : result.ok ? 'completed' : 'failed',
    ...(result.aborted && result.abortReason ? { reason: result.abortReason } : {}),
    endedAt: new Date().toISOString(),
  });

  log(
    `批次结束：${result.completed} 通过，${result.stalled} 停机，${result.asked} 待回答，` +
      `${result.halted} 拉闸${result.aborted ? `（未开始：${result.abortReason}）` : ''}`,
  );
  if (result.skipped.length > 0) {
    log(`因上游失败跳过的下游闭包：${result.skipped.join(', ')}`);
  }
  return result.ok ? 0 : 1;
}

/** 读批次记录的只读视图（给 `zelto batches` 用）。 */
export function summarizeBatch(record: BatchRecord): string {
  const done = Object.entries(record.slices).filter(([, s]) => s === 'completed').length;
  const total = Object.keys(record.slices).length;
  const phases = record.phases.filter((p) => p.status === 'done').length;
  const pid = record.supervisorPid ? ` pid=${record.supervisorPid}` : '';
  return (
    `${record.batchId}  ${record.status}${pid}  ` +
    `阶段 ${phases}/${record.phases.length} · 切片 ${done}/${total}`
  );
}

/** 续跑的判据（ADR-174 §3.2）：这批有没有留下「没跑完」的事实。 */
export function isResumable(record: BatchRecord): boolean {
  if (record.status === 'running') return true; // 主管可能已经死了，由人判断
  if (record.status === 'aborted') return false; // 准入就没过，重跑要人先修
  return Object.values(record.slices).some((s) => s === 'pending' || s === 'skipped');
}

/** 续跑时要执行的切片：记录里还没完成的那些（保持原计划顺序）。 */
export function slicesToResume(record: BatchRecord): string[] {
  const order = record.phases.flatMap((p) => p.slices);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of order) {
    if (seen.has(id)) continue;
    seen.add(id);
    const status = record.slices[id];
    if (status === 'completed') continue;
    out.push(id);
  }
  return out;
}
