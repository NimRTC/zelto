// 快照的规范化与完整性摘要（v1-halt-snapshot-core）
//
// ── 为什么要摘要 ────────────────────────────────────────────────────────
// 快照是续跑的依据：从错误的位置恢复 = agent 在「以为已经做完」的地方接着跑。
// 写坏了 / 读错了 / 半截文件都必须能被认出来，所以每份快照带一个摘要，
// 读的时候重算并比对，对不上就整份不认。
//
// ── 它不是什么 ──────────────────────────────────────────────────────────
// 不是安全凭据：能改文件的人也能改摘要。它防的是**意外**（半截写、编码错、
// 手工改坏），不是**主动篡改**。说清楚这一点，免得有人拿它当签名。
//
// ── 为什么复用事件哈希链的规范化算法 ────────────────────────────────────
// `canonicalEventContent`（core/events/chain.ts）用 stableStringify：
// 键排序、确定性，同一个对象永远得到同一段文本。
// 快照摘要用同一套口径，项目里就只有**一种**「规范化后哈希」的做法，
// 不会出现两套对不上的摘要。
//
// C2: 只用 Node 内置
// C3: 纯计算，不调模型、不触网

import { sha256Hex, stableStringify } from '../events/chain.js';
import {
  type ExecutionPosition,
  HALT_SNAPSHOT_SCHEMA_VERSION,
  type HaltCause,
  type HaltSnapshot,
  type OutputTail,
} from './snapshot-types.js';

/** 参与摘要的内容（不含 digest 本身）。 */
type Digestible = Omit<HaltSnapshot, 'digest'>;

/**
 * 算一份快照的摘要。
 *
 * 口径：规范化（键排序）后取 SHA-256，前缀 `sha256:` 与项目其它摘要一致。
 */
export function computeSnapshotDigest(snapshot: Digestible): string {
  return `sha256:${sha256Hex(stableStringify(snapshot))}`;
}

/**
 * 造一份快照（带摘要）。
 *
 * 确定性：同一个输入永远得到同一份快照 —— `id` 完全由字段派生，
 * 不用随机数、不用当前时间（时间由调用方注入）。
 */
export function makeHaltSnapshot(input: {
  sliceId: string;
  capturedAt: string;
  cause: HaltCause;
  position: ExecutionPosition;
  stdout: OutputTail;
  stderr: OutputTail;
}): HaltSnapshot {
  const body: Digestible = {
    schemaVersion: HALT_SNAPSHOT_SCHEMA_VERSION,
    id: makeSnapshotId(input.sliceId, input.position.sessionId, input.capturedAt),
    sliceId: input.sliceId,
    capturedAt: input.capturedAt,
    cause: input.cause,
    position: input.position,
    stdout: input.stdout,
    stderr: input.stderr,
  };
  return { ...body, digest: computeSnapshotDigest(body) };
}

/**
 * 快照 id。
 *
 * 形状：`halt-<sliceId>@<会话或 none>@<时刻>`。
 * 与 `runId`（ADR-129）同理：**不用随机 UUID** ——
 * 随机 id 无法离线重算，审计时「这份快照对应哪次拉闸」就成了猜。
 */
export function makeSnapshotId(
  sliceId: string,
  sessionId: string | null,
  capturedAt: string,
): string {
  return `halt-${sliceId}@${sessionId ?? 'none'}@${capturedAt}`;
}

/** 校验一份读出来的快照：版本对、字段有形、摘要对。 */
export function verifyHaltSnapshot(raw: unknown): HaltSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const snap = raw as Partial<HaltSnapshot>;

  if (snap.schemaVersion !== HALT_SNAPSHOT_SCHEMA_VERSION) return null;
  if (typeof snap.sliceId !== 'string' || snap.sliceId.length === 0) return null;
  if (typeof snap.capturedAt !== 'string') return null;
  if (typeof snap.digest !== 'string') return null;
  if (!snap.position || typeof snap.position !== 'object') return null;
  if (!snap.cause || typeof snap.cause !== 'object') return null;
  if (!snap.stdout || !snap.stderr) return null;

  const { digest, ...body } = snap as HaltSnapshot;
  if (computeSnapshotDigest(body) !== digest) return null;

  return snap as HaltSnapshot;
}
