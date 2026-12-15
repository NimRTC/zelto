// 规格快照捕获（v1-slice-state）
//
// 「切片开始时对规格做快照」：把规格文件的完整内容、哈希与时刻持久化进
// 切片状态（`spec.snapshot`），成为执行完成后对比的基准。
//
// C1: 状态只落在文件里（切片状态文件）
// C2: core/ 内只用 Node 内置 + 其它 core 模块
// C3: 判定确定性 —— 只读文件、纯计算

import { readFileSync } from 'node:fs';
import { hashContent } from '../io/atomic-write.js';
import { resolveSpecPath } from '../lifecycle/freeze.js';
import { resolveRepoRoot } from '../project/repo-root.js';
import type { SliceStore, SpecSnapshotRecord } from '../slice/store.js';
import type { CaptureSnapshotOptions } from './types.js';

/**
 * 读规格文件内容（相对路径按仓库根解析，读不到返回 null）。
 *
 * 为什么不抛错：规格文件缺失是**常态**（还没写、路径写错），
 * 调用方需要「读不到」这个事实来决定怎么办，而不是被异常打断。
 */
export function readSpecContent(repoRoot: string, specPath: string): string | null {
  try {
    return readFileSync(resolveSpecPath(repoRoot, specPath), 'utf-8');
  } catch {
    return null;
  }
}

/**
 * 切片开始时对规格做快照，持久化进切片状态文件。
 *
 * @param store  切片状态存储
 * @param sliceId 切片 id
 * @param opts.repoRoot 仓库根（缺省 `resolveRepoRoot()`，测试必须显式传）
 * @param opts.actor 快照的 actor（缺省 'system'）
 * @returns 快照记录；规格文件读不到时返回 `null` 且不写快照
 *          （没有基准可比，如实说「没有」，不编一个空的）
 */
export async function captureSpecSnapshot(
  store: SliceStore,
  sliceId: string,
  opts: CaptureSnapshotOptions = {},
): Promise<SpecSnapshotRecord | null> {
  const slice = await store.read(sliceId);
  const repoRoot = opts.repoRoot ?? resolveRepoRoot();
  const content = readSpecContent(repoRoot, slice.spec.path);
  if (content === null) return null;

  const record: SpecSnapshotRecord = {
    content,
    hash: hashContent(content),
    capturedAt: new Date().toISOString(),
    capturedBy: opts.actor ?? 'system',
    path: slice.spec.path,
  };
  slice.spec.snapshot = record;
  await store.write(slice);
  return record;
}
