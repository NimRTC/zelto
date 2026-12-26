// 取得 / 续期 / 释放 / 回收
//
// ## 取得：撞上车就不抢
//
// `acquireLease` 只在两种情况下写入：没人来过，或者盘上那份已经不算占用
// （`released` / `reclaimed` / `stale`）。其余一律拒绝，并把「谁占着、为什么」
// 原样带回去 —— 多窗口并行时，一条含糊的「拿不到」比一条清楚的「被 pid 1234 占着」坏得多。
//
// ## 回收：只回收「确死」的，其余交给人
//
// 回收是**删掉别人的占位**，是这套东西里唯一有副作用的动作，所以判据收得最紧：
//   - 只有 `stale`（pid 确死）默认可回收；
//   - `unprobeable`（跨机）永远不动；
//   - 心跳过期但 pid 还活着 → 只有 `force` 才动，且必须记进 `reclaimed.reason`。
//
// 回收**不删文件**，而是在租约里写下 `reclaimed`。理由：设备被谁在什么时候
// 收走过，是事后唯一能查的证据；删掉文件等于把证据一起删掉。
//
// C1：状态只落文件。C3：不调模型、不触网。

import { hostname as osHostname } from 'node:os';
import { isHeartbeatOverdue, type JudgeOptions, judgeLease } from './judge.js';
import type { LeaseStore } from './store.js';
import type { LeaseKind, LeaseStatus, ResourceLease } from './types.js';

export interface AcquireOptions extends JudgeOptions {
  key: string;
  kind?: LeaseKind;
  ttlSec?: number;
  label?: string;
  note?: string;
  /** 持有者 pid；缺省当前进程。 */
  pid?: number;
  agentPid?: number;
  /** 无视现有占用强行写入（人明确要抢）。 */
  force?: boolean;
  /** 写入者标签（事件里的 actor）。 */
  by?: string;
}

export interface AcquireResult {
  ok: boolean;
  lease: ResourceLease | null;
  /** 拿不到时：占着的是谁、为什么。 */
  conflict?: { key: string; status: LeaseStatus; reason: string };
  /** 写入前盘上那份是什么状态（`fresh` 表示之前没有）。 */
  replaced: LeaseStatus | 'fresh';
}

export function acquireLease(store: LeaseStore, options: AcquireOptions): AcquireResult {
  const now = options.now ?? new Date();
  const host = options.hostname ?? osHostname();
  const existing = store.get(options.key);

  let replaced: LeaseStatus | 'fresh' = 'fresh';
  if (existing) {
    const judged = judgeLease(existing, { now, hostname: host });
    replaced = judged.status;
    const occupied = !(
      judged.status === 'stale' ||
      judged.status === 'released' ||
      judged.status === 'reclaimed'
    );
    if (occupied && !options.force) {
      return {
        ok: false,
        lease: null,
        conflict: { key: judged.key, status: judged.status, reason: judged.reason },
        replaced,
      };
    }
  }

  const lease: ResourceLease = {
    version: 1,
    key: options.key,
    kind: options.kind && options.kind.length > 0 ? options.kind : 'custom',
    owner: {
      pid: options.pid ?? process.pid,
      agentPid: options.agentPid,
      hostname: host,
      label: options.label,
    },
    acquiredAt: now.toISOString(),
    heartbeatAt: now.toISOString(),
    ttlSec: options.ttlSec ?? 0,
    releasedAt: null,
    note: options.note,
  };
  store.put(lease);
  return { ok: true, lease, replaced };
}

/** 续期：只改心跳时间。租约已经不是自己那份（被回收/释放）时返回 null，不复活。 */
export function heartbeatLease(
  store: LeaseStore,
  key: string,
  options: JudgeOptions = {},
): ResourceLease | null {
  const now = options.now ?? new Date();
  const existing = store.get(key);
  if (!existing) return null;
  const judged = judgeLease(existing, { now, hostname: options.hostname });
  if (judged.status !== 'active') return null;
  const next: ResourceLease = { ...existing, heartbeatAt: now.toISOString() };
  store.put(next);
  return next;
}

/** 释放：写 `releasedAt`，不删文件（凭据要留着）。已经释放过就原样返回。 */
export function releaseLease(
  store: LeaseStore,
  key: string,
  now = new Date(),
): ResourceLease | null {
  const existing = store.get(key);
  if (!existing) return null;
  if (existing.releasedAt) return existing;
  const next: ResourceLease = { ...existing, releasedAt: now.toISOString() };
  store.put(next);
  return next;
}

export interface ReclaimEntry {
  key: string;
  kind: string;
  status: LeaseStatus;
  reason: string;
  action: 'reclaimed' | 'skipped';
}

export interface ReclaimOptions extends JudgeOptions {
  /** 回收者标签（写进 `reclaimed.by` 与事件）。 */
  by: string;
  dryRun?: boolean;
  /** 连「pid 还活但心跳过期」也收 —— 人明确要收。 */
  force?: boolean;
}

/**
 * 扫一遍租约目录，把确死的收回。
 *
 * 返回**每一条**的处理结果（含跳过的），因为「没动它」和「收掉了」
 * 报给用户的语气完全不同，混成一句「已清理」就是撒谎。
 */
export function reclaimLeases(store: LeaseStore, options: ReclaimOptions): ReclaimEntry[] {
  const now = options.now ?? new Date();
  const host = options.hostname ?? osHostname();
  const out: ReclaimEntry[] = [];

  for (const entry of store.readAll()) {
    if (!entry.lease) {
      out.push({
        key: entry.file,
        kind: 'unreadable',
        status: 'unreadable',
        reason: '读不出可用的键，未动',
        action: 'skipped',
      });
      continue;
    }
    const lease = entry.lease;
    const judged = judgeLease(lease, { now, hostname: host });
    const overdue = judged.status === 'active' && isHeartbeatOverdue(lease, now);
    const take = judged.reclaimable || (options.force === true && overdue);
    if (!take) {
      out.push({
        key: lease.key,
        kind: lease.kind,
        status: judged.status,
        reason: judged.reason,
        action: 'skipped',
      });
      continue;
    }
    const reason =
      options.force === true && overdue ? `${judged.reason}（--force 回收）` : judged.reason;
    if (!options.dryRun) {
      store.put({
        ...lease,
        reclaimed: { at: now.toISOString(), by: options.by, reason },
      });
    }
    out.push({
      key: lease.key,
      kind: lease.kind,
      status: judged.status,
      reason,
      action: 'reclaimed',
    });
  }
  return out;
}
