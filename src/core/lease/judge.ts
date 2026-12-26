// 租约判定 —— 「谁还占着」这件事只由三样证据决定：pid、主机名、心跳时间
//
// ## 判据顺序（改顺序会改变行为，不要随意调）
//
// 1. 已释放 / 已被回收 → 不占用（历史记录，留着当凭据）。
// 2. 主机名对不上 → `unprobeable`。**跨机不判活**：本机 `pid` 表里
//    有一个相同的数字，与「那台机器上的那个进程活着」毫无关系。
//    判不了就当作**占着**，宁可多留一条脏记录，也不去抢别人正在用的设备。
// 3. pid 已死 → `stale`，可回收。这是崩溃遗留的主要形状。
// 4. 心跳过期但 pid 还活着 → 仍然 `active`，但标出来。
//    进程活着不等于它还在用这份租约，也不等于它退得掉 —— 那一步要人来决定（`--force`）。
//
// ## 为什么要看 agentPid
//
// 与写集预约同一个坑：Windows 上 `pid` 是外层包装进程，agent 才是真正在干活的那个。
// 包装进程先退、agent 还活着时只看 `pid` 会把活着的租约判死。
// 所以两个 pid **任一活着**就算活着。
//
// C3：纯计算 + 本机 pid 探活，不调模型、不触网。

import { hostname as osHostname } from 'node:os';
import { isProcessAlive } from '../sched/reservation.js';
import type { LeaseJudgement, ResourceLease } from './types.js';

export interface JudgeOptions {
  /** 判定时刻（测试注入，避免 sleeps）。 */
  now?: Date;
  /** 本机主机名（缺省 `os.hostname()`）。 */
  hostname?: string;
}

/** 心跳是否已超过 ttl。`ttlSec === 0` 表示不按时间判。 */
export function isHeartbeatOverdue(lease: ResourceLease, now: Date): boolean {
  if (lease.ttlSec <= 0) return false;
  const beat = Date.parse(lease.heartbeatAt);
  if (Number.isNaN(beat)) return false;
  return now.getTime() - beat > lease.ttlSec * 1000;
}

/** 主机名比较按不区分大小写（Windows 上 `os.hostname()` 给 `Mac-1`、`COMPUTERNAME` 给 `MAC-1`）。 */
export function isSameHostname(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

export function judgeLease(lease: ResourceLease, options: JudgeOptions = {}): LeaseJudgement {
  const now = options.now ?? new Date();
  const host = options.hostname ?? osHostname();
  const base = { lease, key: lease.key };

  if (lease.reclaimed) {
    return {
      ...base,
      status: 'reclaimed',
      reason: `${lease.reclaimed.at} 被 ${lease.reclaimed.by} 回收：${lease.reclaimed.reason}`,
      reclaimable: false,
    };
  }
  if (lease.releasedAt) {
    return {
      ...base,
      status: 'released',
      reason: `已于 ${lease.releasedAt} 释放`,
      reclaimable: false,
    };
  }
  if (!isSameHostname(lease.owner.hostname, host)) {
    return {
      ...base,
      status: 'unprobeable',
      reason: `持有者在 ${lease.owner.hostname}，本机（${host}）判不了它的死活`,
      reclaimable: false,
    };
  }

  const pids = [lease.owner.pid, lease.owner.agentPid].filter(
    (p): p is number => typeof p === 'number',
  );
  const alive = pids.filter((pid) => isProcessAlive(pid));
  if (alive.length === 0) {
    return {
      ...base,
      status: 'stale',
      reason: `持有者 pid ${pids.join('/')} 已不在（崩溃或被杀留下的租约）`,
      reclaimable: true,
    };
  }
  if (isHeartbeatOverdue(lease, now)) {
    return {
      ...base,
      status: 'active',
      reason: `pid ${alive.join('/')} 仍活，但心跳已超过 ${lease.ttlSec}s（要收回请显式 --force）`,
      reclaimable: false,
    };
  }
  return { ...base, status: 'active', reason: `pid ${alive.join('/')} 持有中`, reclaimable: false };
}

/** 判定整份目录；读坏的文件也报出来（`unreadable`），不静默吞掉。 */
export function judgeStore(
  entries: { file: string; lease: ResourceLease | null }[],
  options: JudgeOptions = {},
): LeaseJudgement[] {
  return entries.map((entry) => {
    if (!entry.lease) {
      return {
        lease: null,
        key: entry.file,
        status: 'unreadable' as const,
        reason: '租约文件读不出可用的键（不自动删除，交给人看）',
        reclaimable: false,
      };
    }
    return judgeLease(entry.lease, options);
  });
}
