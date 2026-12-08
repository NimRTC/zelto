// 基线快照的**长期保存**（ADR-160 §7 开放问题 5）
//
// ── 为什么需要它 ────────────────────────────────────────────────────────
//
// ADR-160 §4.5 记的那条建议：
//
// > 「把基线快照**作为切片产物的一部分**保留下来（现在它只在事件流里，
// > 事件流可能被清理）。」
//
// 基线（D-29 预置脏快照）是**归属判据的唯一精确来源**。
// 它的生命周期问题：
//
//   1. 它现在只住在 `reservation.acquired` 事件的 payload 里 ——
//      **事件流可能被清理**（归档、压缩、清理旧切片）；
//   2. 事件流被清理后，归属判据从「精确档」掉到「弱档」——
//      而掉档**没人知道**，报告里只说「越界 8 条」，不说「判据很弱」。
//
// 所以：把基线**另存一份**到 `.zelto/artifacts/`（切片产物目录），
// 与事件流**双写**（ADR-144 的「单一真源」原则在产物侧的应用：
// 事件流是追溯链，产物目录是**可用性保障**）。
//
// 为什么是**双写**而不是「搬」：
//   - 事件流是 C4 的追溯载体，**不能删**（也不能只留一半）；
//   - 产物目录可能被清（`zelto clean`）—— 那时还有事件流兜底；
//   - 两个都不在了 → 判据掉到弱档，**仍然正确**（只是不够精确）。
//
// C1：状态只在文件里 —— 这里写的是 `.zelto/` 下的文件。
// C2：只用 Node 内置。
// C3：纯文件读写，无模型、无网络。

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * 基线快照的内容。
 *
 * 与事件流里的 payload 同形 —— 因为它是**同一份事实的第二个副本**，
 * 不是新事实。两边不一致时以**事件流**为准（事件流是 C4 的唯一载体）。
 */
export interface BaselineSnapshot {
  /** 切片 id */
  sliceId: string;
  /** 拍下时的脏路径列表（D-29 预置脏） */
  baselineChanged: string[];
  /** 拍下时 worktree 的 HEAD 提交（ADR-160 §7 开放问题 4）；读不到为 null */
  baselineHead: string | null;
  /** 拍下时的 worktree 路径 */
  worktree: string | null;
  /** 拍下的时刻（ISO 串） */
  capturedAt: string;
  /** 快照格式版本 —— 以后改结构时能认出来 */
  version: number;
}

/** 当前快照格式版本。 */
export const BASELINE_SNAPSHOT_VERSION = 1;

/**
 * 基线快照在产物目录里的文件名（相对 `artifacts/`）。
 *
 * 用 `<sliceId>.baseline.json` —— 一个切片一份基线
 * （重试会重拍基线，但那是**新一轮**的基线，
 *   归属判据要的是**开工那一刻**的那份 —— 第一次）。
 */
export function baselineSnapshotName(sliceId: string): string {
  return `${sliceId}.baseline.json`;
}

/**
 * 基线快照的绝对路径。
 *
 * @param artifactsDir `.zelto/artifacts/` 目录
 */
export function baselineSnapshotPath(artifactsDir: string, sliceId: string): string {
  return join(artifactsDir, baselineSnapshotName(sliceId));
}

/**
 * 写基线快照。
 *
 * **幂等**：已存在时不覆盖 —— 因为那是**第一次开工**的基线，
 * 而归属判据要的就是那一次。重试重拍的基线**不该**覆盖它
 * （覆盖 = 把「开工那一刻」换成了「重试那一刻」，越界判定会漂）。
 *
 * @param artifactsDir `.zelto/artifacts/` 目录
 */
export function writeBaselineSnapshot(
  artifactsDir: string,
  snapshot: BaselineSnapshot,
): { written: boolean; path: string } {
  const path = baselineSnapshotPath(artifactsDir, snapshot.sliceId);
  if (existsSync(path)) {
    // 已存在 → 不覆盖（见上面的「幂等」说明）
    return { written: false, path };
  }
  try {
    mkdirSync(artifactsDir, { recursive: true });
    writeFileSync(path, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf-8');
    return { written: true, path };
  } catch {
    // 写不进去**不阻断** —— 基线快照是「可用性保障」，
    // 不是判据本身（判据在事件流里）。写失败就退回到「只用事件流」。
    return { written: false, path };
  }
}

/**
 * 读基线快照。
 *
 * 读不到（不存在 / 损坏 / 版本不认识）→ 返回 null。
 * **null 与空数组必须能区分**：
 *   - `null` = 「没有快照」→ 判据退弱档；
 *   - `[]` = 「有快照，且当时确实干净」→ 判据精确。
 *
 * 压平这两者 = 「快照丢了」被当成「当时很干净」→ 假精确 → 假红灯。
 */
export function readBaselineSnapshot(
  artifactsDir: string,
  sliceId: string,
): BaselineSnapshot | null {
  const path = baselineSnapshotPath(artifactsDir, sliceId);
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as Partial<BaselineSnapshot>;
    if (raw.version !== BASELINE_SNAPSHOT_VERSION) return null;
    if (typeof raw.sliceId !== 'string') return null;
    if (!Array.isArray(raw.baselineChanged)) return null;
    return {
      sliceId: raw.sliceId,
      baselineChanged: raw.baselineChanged.filter((p): p is string => typeof p === 'string'),
      baselineHead:
        typeof raw.baselineHead === 'string' && /^[0-9a-f]{40}$/i.test(raw.baselineHead)
          ? raw.baselineHead
          : null,
      worktree: typeof raw.worktree === 'string' ? raw.worktree : null,
      capturedAt: typeof raw.capturedAt === 'string' ? raw.capturedAt : '',
      version: raw.version,
    };
  } catch {
    // 损坏 = 读不到 → null（不猜、不用半个文件）
    return null;
  }
}
