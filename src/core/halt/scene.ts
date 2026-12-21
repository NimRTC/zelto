// 拉闸现场的离线证据（优化 #2 / ADR-020）
//
// 问题：`zelto halt` 已经会采集并落盘 halt 快照，但 `run.aborted` 事件里
// 只有 pid / 会话 id —— 离线复盘（事件流导出到另一台机器）时看不到
// 「当时最后一条输出是什么」「卡在哪个阶段」。这层把快照里的尾部证据
// 与执行位置折叠成现有事件的载荷字段，**不新增事件类型**：
// C4 的追溯链不用动契约，老事件读起来也还是同一个形状。
//
// 只读 + 纯计算（C3）：输入是已经落盘的快照，不调模型、不触网。

import type { EventEnvelope } from '../events/stream.js';
import { haltSnapshotPath, readHaltSnapshot } from './snapshot.js';
import type { HaltSnapshot } from './snapshot-types.js';

/** 并进 `run.aborted` / `run.resumed` 的现场载荷（字段名带 halt/ 前缀）。 */
export interface HaltScenePayload {
  haltSnapshotId: string | null;
  haltSnapshotPath: string | null;
  haltPosition: {
    runId: string | null;
    sessionId: string | null;
    startupPhase: string | null;
    lastActivityAt: string | null;
    lastOutputAt: string | null;
  };
  haltStdoutTail: string[];
  haltStderrTail: string[];
  haltTailTruncated: boolean;
}

/** 把一份快照折叠成事件载荷；没采到快照返回 null（不伪造现场）。 */
export function haltSceneFromSnapshot(
  path: string | null,
  snapshot: HaltSnapshot | null,
): HaltScenePayload | null {
  if (snapshot === null) return null;
  const p = snapshot.position;
  return {
    haltSnapshotId: snapshot.id,
    haltSnapshotPath: path,
    haltPosition: {
      runId: p.runId,
      sessionId: p.sessionId,
      startupPhase: p.startupPhase,
      lastActivityAt: p.lastActivityAt,
      lastOutputAt: p.lastOutputAt,
    },
    haltStdoutTail: snapshot.stdout.lines.map((l) => l.text),
    haltStderrTail: snapshot.stderr.lines.map((l) => l.text),
    haltTailTruncated: snapshot.stdout.truncated || snapshot.stderr.truncated,
  };
}

/**
 * 从 `.zelto` 目录读回快照并折叠成事件载荷。
 *
 * 读不到 / 摘要对不上 → null：`readHaltSnapshot` 已判「这份现场不可用」，
 * 这里绝不能用事件里零碎的字段拼一个假的出来。
 */
export async function readHaltScene(
  zeltoDir: string,
  sliceId: string,
): Promise<HaltScenePayload | null> {
  const snapshot = await readHaltSnapshot(zeltoDir, sliceId).catch(() => null);
  const path = snapshot ? haltSnapshotPath(zeltoDir, sliceId) : null;
  return haltSceneFromSnapshot(path, snapshot);
}

/** 从一批事件里取最近一次拉闸现场（给人看，不参与判定）。 */
export function latestHaltScene(events: readonly EventEnvelope[]): HaltScenePayload | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const p = events[i].payload;
    if (typeof p?.haltSnapshotId === 'string') {
      return p as unknown as HaltScenePayload;
    }
  }
  return null;
}

/** 把现场载荷渲染成终端行（离线复现用：位置 + 最后几条输出）。 */
export function formatHaltScene(scene: HaltScenePayload | null): string[] {
  if (!scene) return ['拉闸现场：事件流里没有快照证据。'];
  const p = scene.haltPosition;
  const lines = [
    `拉闸现场：快照 ${scene.haltSnapshotId ?? '(无 id)'}${scene.haltSnapshotPath ? `（${scene.haltSnapshotPath}）` : ''}`,
    `  位置：会话 ${p.sessionId ?? '(未知)'}${p.runId ? ` · run ${p.runId}` : ''}${p.startupPhase ? ` · 阶段 ${p.startupPhase}` : ''}`,
  ];
  if (p.lastActivityAt) lines.push(`  最后活动：${p.lastActivityAt}`);
  if (p.lastOutputAt) lines.push(`  最后输出：${p.lastOutputAt}`);
  if (scene.haltStdoutTail.length > 0) {
    lines.push('  stdout 尾部：');
    for (const line of scene.haltStdoutTail.slice(-5)) lines.push(`    ${line}`);
  }
  if (scene.haltStderrTail.length > 0) {
    lines.push('  stderr 尾部：');
    for (const line of scene.haltStderrTail.slice(-5)) lines.push(`    ${line}`);
  }
  if (scene.haltTailTruncated) lines.push('  （输出已截断，上面不是全部）');
  return lines;
}
