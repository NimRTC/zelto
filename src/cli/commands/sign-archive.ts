// 归档「已落地切片」的批准记录 —— `.zelto/locks/` 只增不减的那一半
//
// ── 病灶 ──────────────────────────────────────────────────────────────
//
// 一片签完字、合进主干之后，它的 `sign-<sliceId>-<ts>.json` **永远留着**
// 且状态永远是 `approved`：合并路径不删也不改它。实测（2026-12-17）
// 主仓 `.zelto/locks/` 里有 115 条 approved，其中 70 条对应的切片早已落地。
//
// 它们**不出错**（待合并判据是「approved + 未合入」双证，见
// `core/pending/merge-candidates.ts`），但目录只增不减：
// 人打开看一眼全是历史，而真正待办的那几条淹在里面。
//
// ── 为什么是「移动」不是「删除」 ───────────────────────────────────────
//
// ADR-021：签字记录是**证据**，删掉它等于把这段历史从链上抹掉。
// 所以只把它挪到 `.zelto/locks/archive/`，内容一个字节都不改。
// 追溯的主证据是事件流里的 `sign.approved`（C4），locks 文件是工作状态；
// 挪位置不改变任何一条已有事实。
//
// ── 为什么不写事件 ────────────────────────────────────────────────────
//
// 这是**文件整理**，不是领域动作：签字请求的状态、内容、切片状态全都没变，
// 变的只是它在磁盘上的位置。与事件归档（`core/archive/split.ts`）同类 ——
// 归档不产生事件，因为「发生过什么」已经写在事件流里了。
//
// ── 为什么默认 dry-run ────────────────────────────────────────────────
//
// 批量改文件必须显式（ADR-047 §6）：先看清楚要挪哪些，再 `--apply`。
//
// C1：状态只在文件里；C3：判据只读文件与 git，不调模型。

import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { rename } from 'node:fs/promises';
import { join } from 'node:path';
import type { SignRequest } from '../../core/gate/sign.js';
import { listLocalBranches, listMergedIntoHead } from './merge-executor.js';

/** 归档子目录（在 `.zelto/locks/` 下）。 */
export const ARCHIVE_DIR = 'archive';

export interface ArchiveEntry {
  sliceId: string;
  signId: string;
  /** 相对 `.zelto/locks/` 的原文件名 */
  file: string;
}

export interface ArchivePlan {
  /** 会（或已经）被挪走的 */
  archive: ArchiveEntry[];
  /** 留着不动的 —— 带着原因，人才能判断是不是判据错了 */
  keep: Array<ArchiveEntry & { reason: string }>;
}

interface PlanOptions {
  /** `.zelto/locks` 目录 */
  locksDir: string;
  /** 仓库根（跑 git 用） */
  repoRoot: string;
  /** 切片分支名（不存在时返回 null） */
  branchFor: (sliceId: string) => string | null;
  /** 切片状态文件里有没有这片（读不到 → null） */
  sliceStateOf: (sliceId: string) => string | null;
}

/**
 * 算出「哪些批准记录可以归档」。
 *
 * 判据是**产物已经落地**，不是「签字旧了」：
 * - 切片分支已合入 HEAD → 落地了；
 * - 切片分支不存在 → 合并后清理掉了（或本就是空操作合并）。
 *
 * 都不成立就留着并说明原因 —— 尤其是「分支还在但没合」，
 * 那片还等着人去合，挪走记录只会让它更难被处理。
 */
export function planArchive(options: PlanOptions): ArchivePlan {
  const { locksDir, repoRoot, branchFor, sliceStateOf } = options;
  const plan: ArchivePlan = { archive: [], keep: [] };
  if (!existsSync(locksDir)) return plan;

  const localBranches = listLocalBranches(repoRoot);
  const mergedIntoHead = listMergedIntoHead(repoRoot);

  for (const file of readdirSync(locksDir)) {
    // 只有签字请求文件参与（写集预约 `<sliceId>.json` 不碰）。
    if (!file.startsWith('sign-') || !file.endsWith('.json')) continue;
    let req: SignRequest;
    try {
      req = JSON.parse(readFileSync(join(locksDir, file), 'utf-8').replace(/^\uFEFF/, ''));
    } catch {
      continue; // 坏文件不猜
    }
    if (req.status !== 'approved') continue;

    const entry: ArchiveEntry = { sliceId: req.sliceId, signId: req.id ?? file, file };

    // 切片状态文件只是个**补充说明**，不是判据。
    //
    // 早先它是判据（读不到就留着不猜），实测发现 39 条永远留着 ——
    // 它们的切片状态文件在历史演进里早就不在了，于是「不猜」变成了
    // 「永远不清」。真正的判据是产物在不在：分支不在了、或已合入 HEAD。
    const state = sliceStateOf(req.sliceId);
    const stateNote = state === null ? '切片状态文件已不在' : `切片状态 ${state}`;

    const branch = branchFor(req.sliceId);
    const hasBranch = branch !== null && localBranches.has(branch);
    if (!hasBranch) {
      // 分支不在了 = 合并后清理过（或空操作合并，本来就没有分支）。
      plan.archive.push(entry);
      continue;
    }
    if (mergedIntoHead.has(branch)) {
      plan.archive.push(entry);
      continue;
    }
    plan.keep.push({
      ...entry,
      reason: `分支 ${branch} 还在且未合入 HEAD（这片还等着合；${stateNote}）`,
    });
  }

  // 排序：输出可复现（同输入同结果）。
  const byKey = (a: ArchiveEntry, b: ArchiveEntry) =>
    a.sliceId === b.sliceId ? a.file.localeCompare(b.file) : a.sliceId.localeCompare(b.sliceId);
  plan.archive.sort(byKey);
  plan.keep.sort(byKey);
  return plan;
}

/** 执行归档（把文件挪进 `.zelto/locks/archive/`）。返回真的挪成功的条目。 */
export async function applyArchive(
  locksDir: string,
  entries: ArchiveEntry[],
): Promise<ArchiveEntry[]> {
  if (entries.length === 0) return [];
  const dest = join(locksDir, ARCHIVE_DIR);
  mkdirSync(dest, { recursive: true });
  const moved: ArchiveEntry[] = [];
  for (const e of entries) {
    try {
      await rename(join(locksDir, e.file), join(dest, e.file));
      moved.push(e);
    } catch {
      // 挪不动就留在原处 —— 不让一条失败挡住整批（也绝不删）。
    }
  }
  return moved;
}
