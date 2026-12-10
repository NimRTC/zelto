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

import { readFileSync } from 'node:fs';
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

/** 一次写集同步核对的结果（ADR-171 决策四）。 */
export interface WriteSetSyncCheck {
  /** 三处（切片记录 / bundle / 预约）是否一致 */
  ok: boolean;
  /** 切片记录里的写集 */
  sliceWrites: string[];
  /** bundle 里的写集（bundle 不存在时为 null） */
  bundleWrites: string[] | null;
  /** 生效中预约里的写集（没有预约时为 null） */
  reservationWrites: string[] | null;
  /** 不一致的说明（给人与 agent 看） */
  issues: string[];
}

/** 写集规范化口径：正斜杠 + 去重 + 排序（顺序无意义）。 */
function normalizeWrites(writes: string[]): string[] {
  return Array.from(
    new Set(writes.map((w) => w.replace(/\\/g, '/').trim()).filter(Boolean)),
  ).sort();
}

/**
 * 核对切片记录、bundle、生效中预约三处的写集是否一致（ADR-171 决策四）。
 *
 * 为什么需要核对：预检漏检后，agent 提问 → 人 `zelto set --field writes`
 * 扩写集 → `answer`/resume 续跑。续跑前 `syncWriteSet` 会把新写集同步到
 * bundle 与预约；但如果哪一步没同步上，agent 会在续跑段反复撞同一道墙
 * —— 同一个问题卡两次。
 *
 * 只读核对（C1）：不改任何文件；同步由 `syncWriteSet` 做。
 * 缺预约**不算不一致**（那是 fail closed 的另一条路，不是写集漂移）——
 * 但会在 issues 里提示「没有生效预约，续跑前必须重新装守卫」。
 */
export async function checkWriteSetSync(sliceId: string): Promise<WriteSetSyncCheck> {
  const slice = await store.read(sliceId);
  const sliceWrites = normalizeWrites(slice.writes);

  const issues: string[] = [];

  const rootBundlePath = resolve(process.cwd(), ZELTO_DIR, `${sliceId}-bundle.json`);
  let bundleWrites: string[] | null = null;
  try {
    const parsed = JSON.parse(readFileSync(rootBundlePath, 'utf-8')) as { writes?: unknown };
    if (Array.isArray(parsed.writes)) {
      bundleWrites = normalizeWrites(
        parsed.writes.filter((w): w is string => typeof w === 'string'),
      );
    }
  } catch {
    bundleWrites = null;
  }

  const reservations = new ReservationStore(resolve(process.cwd(), LOCKS_DIR));
  const reservation = await reservations.read(sliceId);
  const reservationWrites =
    reservation && reservation.releasedAt === null ? normalizeWrites(reservation.writes) : null;

  if (bundleWrites === null) {
    issues.push(`约束包不存在或读不出：${rootBundlePath} —— 续跑前先 syncWriteSet`);
  } else if (JSON.stringify(bundleWrites) !== JSON.stringify(sliceWrites)) {
    issues.push(
      `约束包的写集与切片记录不一致：bundle=${bundleWrites.join(', ') || '(空)'}；` +
        `slice=${sliceWrites.join(', ') || '(空)'}`,
    );
  }

  if (reservationWrites === null) {
    issues.push('没有生效中的写集预约 —— C9 要求续跑前重新装守卫（缺预约 fail closed）');
  } else if (JSON.stringify(reservationWrites) !== JSON.stringify(sliceWrites)) {
    issues.push(
      `写集预约与切片记录不一致：reservation=${reservationWrites.join(', ') || '(空)'}；` +
        `slice=${sliceWrites.join(', ') || '(空)'}`,
    );
  }

  return {
    ok: issues.length === 0,
    sliceWrites,
    bundleWrites,
    reservationWrites,
    issues,
  };
}
