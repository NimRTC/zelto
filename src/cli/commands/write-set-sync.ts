// 写集变更的原子同步（P0-3）
//
// 病灶：人批准扩写集（`zelto set --field writes` 改切片记录、或回答提问放行）
// 之后，只改了切片文件里的 `writes`，但正在跑的 agent 读的是另外两份东西：
//   1. 约束包 bundle（`.zelto/<id>-bundle.json`，worktree 里还有一份镜像）
//   2. 写集预约（`.zelto/locks/<id>.json`，PreToolUse 钩子逐写判定的判据）
// 两份不跟着改，agent 第二次写同一路径时又被钩子拒绝 —— 同一个问题卡两次
// （实测 S1）。所以写集一变，这三处必须在同一次动作里一起更新。
//
// 这里只做「同步」这一件事：重建 bundle → 原子写主仓与 worktree 镜像 →
// 同步进既有预约。判定仍归 Scheduler / ReservationStore，本模块不另立判据（C3）。

import { resolve } from 'node:path';
import { atomicWriteJson } from '../../core/io/atomic-write.js';
import { Scheduler } from '../../core/sched/engine.js';
import { LOCKS_DIR, ReservationStore } from '../../core/sched/reservation.js';
import type { SliceData } from '../../core/slice/store.js';
import { events, existingWorktreePath, loadPolicyConfig, store, ZELTO_DIR } from './shared.js';

/**
 * 把切片当前的 `writes` 原子同步到 bundle（主仓 + worktree 镜像）与生效中的预约。
 *
 * @returns 预约是否被同步（false = 当前没有生效中的预约，不是错误）
 */
export async function syncWriteSet(sliceId: string, slice?: SliceData): Promise<boolean> {
  const current = slice ?? (await store.read(sliceId));

  // bundle 重建用 Scheduler 同一份组装逻辑（与 `run` 起跑时同源，不另立格式）。
  const scheduler = new Scheduler(store, events, loadPolicyConfig());
  const bundle = scheduler.buildConstraints(current);

  const rootBundlePath = resolve(process.cwd(), ZELTO_DIR, `${sliceId}-bundle.json`);
  await atomicWriteJson(rootBundlePath, bundle);

  // worktree 在 = 镜像同步过去（agent 的 cwd 在 worktree，它读的是那一份）。
  const worktree = existingWorktreePath(sliceId);
  if (worktree) {
    await atomicWriteJson(resolve(worktree, ZELTO_DIR, `${sliceId}-bundle.json`), bundle);
  }

  // 钩子判据的真源是预约 —— 同步进去，正在跑的 agent 立刻能写新放行的路径。
  const reservations = new ReservationStore(resolve(process.cwd(), LOCKS_DIR));
  return reservations.updateWrites(sliceId, current.writes);
}
