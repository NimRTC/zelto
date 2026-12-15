// 快照的采集与读取（v1-halt-snapshot-core）
//
// 拉闸时把现场落到文件里（C1：状态只在文件里），续跑时再读回来判定。
// 落点：`.zelto/halt-snapshots/<sliceId>.json`。
//
// ── 为什么一个切片一个文件 ──────────────────────────────────────────────
// 续跑要的是「这个切片**最近一次**拉闸的现场」。
// 按时间戳累积成多个文件，读的一方就得自己挑最新的 ——
// 挑错了就是从旧现场恢复，而它看起来完全正常。
// 一个切片一个文件 = 只有一个候选，不存在挑错。
//
// 历史不丢：每次拉闸都还会在事件流里留痕（append-only，C4），
// 快照文件只承载「当前可用的那份现场」。
//
// C1: 状态只落在文件里（.zelto/halt-snapshots/<id>.json）
// C2: 只用 Node 内置
// C3: 纯文件读写与摘要计算，不调模型、不触网

import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWriteJson } from '../io/atomic-write.js';
import { makeHaltSnapshot, verifyHaltSnapshot } from './snapshot-digest.js';
import {
  type CaptureHaltSnapshotOptions,
  type CaptureHaltSnapshotResult,
  HALT_SNAPSHOT_DIR,
  type HaltLiveRun,
  type HaltSnapshot,
} from './snapshot-types.js';
import { captureTail, joinOutputChunks } from './tails.js';

/** 快照文件路径。 */
export function haltSnapshotPath(zeltoDir: string, sliceId: string): string {
  return join(zeltoDir, HALT_SNAPSHOT_DIR, `${sliceId}.json`);
}

/**
 * 为一个正在运行的会话采集快照并落盘。
 *
 * 没有 `sessionId` 的现场照样采集（位置字段为 null）——
 * 「拉闸时它在跑，但会话信息拿不到」本身就是要在快照里留下的事实，
 * 它会让续跑判定回退全量重跑，而不是让人误以为没有现场。
 */
export async function captureHaltSnapshot(
  zeltoDir: string,
  run: HaltLiveRun,
  options: CaptureHaltSnapshotOptions,
): Promise<CaptureHaltSnapshotResult> {
  const capturedAt = options.now ?? new Date().toISOString();
  const stdoutText = joinOutputChunks(run.output);
  const stderrText = run.stderr ?? '';

  const snapshot = makeHaltSnapshot({
    sliceId: run.sliceId,
    capturedAt,
    cause: {
      reason: options.reason,
      scope: options.scope ?? null,
      requestedBy: options.requestedBy ?? 'human',
      haltId: options.haltId ?? null,
    },
    position: {
      sliceId: run.sliceId,
      runId: run.runId ?? null,
      sessionId: run.sessionId,
      agentSessionId: run.agentSessionId ?? null,
      cwd: run.cwd ?? null,
      startupPhase: run.startupPhase ?? null,
      lastActivityAt: run.lastActivityAt ?? null,
      lastOutputAt: run.lastOutputAt ?? null,
      outputChunks: run.output?.length ?? 0,
    },
    stdout: captureTail(stdoutText, options.tailMaxLines, options.tailMaxChars),
    stderr: captureTail(stderrText, options.tailMaxLines, options.tailMaxChars),
  });

  const path = haltSnapshotPath(zeltoDir, run.sliceId);
  await atomicWriteJson(path, snapshot);
  return { snapshot, path, reason: null };
}

/**
 * 读一个切片的快照。
 *
 * 四种「没有」都返回 null（调用方据此回退全量重跑）：
 * 文件不存在、读不出来、JSON 坏了、版本/摘要对不上。
 * **不猜测**：一份对不上的快照比没有更危险。
 */
export async function readHaltSnapshot(
  zeltoDir: string,
  sliceId: string,
): Promise<HaltSnapshot | null> {
  const path = haltSnapshotPath(zeltoDir, sliceId);
  if (!existsSync(path)) return null;
  try {
    const raw = await readFile(path, 'utf-8');
    return verifyHaltSnapshot(JSON.parse(raw.replace(/^\uFEFF/, '')));
  } catch {
    return null;
  }
}

/** 列出磁盘上现有的快照切片 id（按 id 排序，确定性）。 */
export async function listHaltSnapshots(zeltoDir: string): Promise<string[]> {
  const dir = join(zeltoDir, HALT_SNAPSHOT_DIR);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  return names
    .filter((n) => n.endsWith('.json'))
    .map((n) => n.slice(0, -'.json'.length))
    .sort();
}
