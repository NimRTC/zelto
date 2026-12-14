// 批次运行记录（ADR-174 §3.1 / §3.2）—— `.zelto/batches/<batchId>.json`
//
// 病灶：并行批次只有前台一种形态，终端一关整批就没了；事件流里虽有
// `coord.phase_ready` / `coord.phase_complete`，但没有一份「这批跑到哪了」
// 的记录，重启后只能靠人读事件流猜。
//
// 这份记录回答两个问题：
//   1. 谁在跑这批？（主管 pid、日志路径 —— 与单片的 TaskInfo 同一形态）
//   2. 跑到哪了？（阶段计划 + 每片状态 + 哪些阶段已经结束）
//
// 为什么是**文件**而不是内存：C1 —— 状态只落在文件里。主管退出后，
// 这份记录是唯一能回答「这批该不该续跑、从哪续」的东西。
//
// 与单片任务文件（task-store.ts）的关系：形态相同（JSON 快照、
// 读-改-写补丁），但粒度和语义不同 —— 一个任务是一轮运行，
// 一个批次是一组阶段。**不合并**：把阶段塞进 TaskInfo 会让那份类型
// 既描述「一个 agent」又描述「一批 agent」，读它的每一处都得先判断是哪一种。
//
// C1: 状态只落在文件里（`.zelto/batches/`）
// C3: 本模块只读写文件，不做任何判定
// C4: 批次的每个动作由调用方写事件；这里只管记录本身

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ZELTO_DIR } from './shared.js';

/** 单片在一个批次里的状态（比 SliceOutcomeStatus 更细：区分「排队中」与「跑过」）。 */
export type BatchSliceStatus =
  | 'pending' // 还没轮到
  | 'running' // agent 在跑
  | 'completed' // agent 成功退出，收尾已跑
  | 'failed'
  | 'stalled'
  | 'asked'
  | 'halted'
  | 'skipped'; // 前面的阶段没过，没启动

/** 一个执行阶段的状态。 */
export interface BatchPhaseRecord {
  index: number;
  slices: string[];
  status: 'pending' | 'running' | 'done' | 'failed' | 'skipped';
  startedAt?: string;
  endedAt?: string;
}

/**
 * 批次运行记录。
 *
 * 字段都刻意是「事实」而不是「判定」：`status` 只记跑过的结局，
 * 「这批算不算成功」由读它的人按同样的判据（outcomes）去判。
 */
export interface BatchRecord {
  batchId: string;
  /** 这一批的归属键（事件流的 eventKey：`batch` 或 `version-<label>`） */
  eventKey: string;
  /** 从哪儿发起的：`run --parallel` / `version start` */
  source: 'run-parallel' | 'version-start';
  /** 版本标签（version start 时才有） */
  version?: string;
  /** 阶段计划（排好之后写进来；续跑按它对照） */
  phases: BatchPhaseRecord[];
  /** 切片 id → 当前状态 */
  slices: Record<string, BatchSliceStatus>;
  /** 起跑参数（续跑要按同样的参数重跑） */
  params: {
    agentName?: string;
    adapterType?: string;
    ids: string[];
  };
  status: 'running' | 'completed' | 'failed' | 'aborted';
  startedAt: string;
  updatedAt: string;
  endedAt?: string;
  /** 主管进程 pid（detach 模式下由拉起的那个进程写） */
  supervisorPid?: number;
  /** 主管日志路径（相对项目根） */
  supervisorLog?: string;
  /** 中止/失败原因（人话） */
  reason?: string;
}

export function batchesDir(): string {
  return join(ZELTO_DIR, 'batches');
}

export function batchRecordPath(batchId: string): string {
  return join(batchesDir(), `${batchId}.json`);
}

/**
 * 批次 id：`batch-<eventKey 的安全形式>-<ISO 时间戳>`。
 *
 * 与 runId 同一思路（可 grep、可离线重算、不用随机 UUID）：
 * 从 id 就能看出「哪一批、什么时候起的」。
 */
export function makeBatchId(eventKey: string, startedAt: string): string {
  const safeKey = eventKey.replace(/[^a-zA-Z0-9._-]/g, '_');
  const stamp = startedAt.replace(/[:.]/g, '-').replace('Z', '');
  return `batch-${safeKey}-${stamp}`;
}

export function saveBatchRecord(record: BatchRecord): void {
  if (!existsSync(batchesDir())) mkdirSync(batchesDir(), { recursive: true });
  const stamped: BatchRecord = { ...record, updatedAt: new Date().toISOString() };
  writeFileSync(batchRecordPath(record.batchId), JSON.stringify(stamped, null, 2), 'utf-8');
}

export function loadBatchRecord(batchId: string): BatchRecord | null {
  const p = batchRecordPath(batchId);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, 'utf-8')) as BatchRecord;
  } catch {
    return null;
  }
}

/**
 * **补丁式**更新（与 task-store 的 patchTask 同一理由）：
 *
 * 批次记录同样有多个写者 —— 起跑进程写计划与 pid，主管写每片/每阶段状态。
 * 整份覆盖 = 后写的赢 = 对方刚写的字段随机丢失。
 */
export function patchBatchRecord(batchId: string, patch: Partial<BatchRecord>): BatchRecord | null {
  const current = loadBatchRecord(batchId);
  if (!current) return null;
  const merged: BatchRecord = { ...current, ...patch };
  saveBatchRecord(merged);
  return merged;
}

/** 更新单片状态（读-改-写，保留其它片）。 */
export function setSliceStatus(
  batchId: string,
  sliceId: string,
  status: BatchSliceStatus,
): BatchRecord | null {
  const current = loadBatchRecord(batchId);
  if (!current) return null;
  current.slices[sliceId] = status;
  saveBatchRecord(current);
  return current;
}

/** 更新某阶段状态（读-改-写）。 */
export function setPhaseStatus(
  batchId: string,
  index: number,
  status: BatchPhaseRecord['status'],
): BatchRecord | null {
  const current = loadBatchRecord(batchId);
  if (!current) return null;
  const phase = current.phases.find((p) => p.index === index);
  if (!phase) return current;
  phase.status = status;
  const now = new Date().toISOString();
  if (status === 'running' && !phase.startedAt) phase.startedAt = now;
  if (status === 'done' || status === 'failed' || status === 'skipped') phase.endedAt = now;
  saveBatchRecord(current);
  return current;
}

/** 列出所有批次记录（新到旧）。 */
export function listBatchRecords(): BatchRecord[] {
  if (!existsSync(batchesDir())) return [];
  const records: BatchRecord[] = [];
  for (const f of readdirSync(batchesDir()).filter((x) => x.endsWith('.json'))) {
    const r = loadBatchRecord(f.slice(0, -5));
    if (r) records.push(r);
  }
  records.sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1));
  return records;
}
