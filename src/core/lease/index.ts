// 资源租约（ADR-188）—— core 出口
//
// 一句话：给「多窗口共用的一台设备 / 一个构建目录」发租约，并只回收**确死**的那些。
//
// 与写集预约（core/sched/reservation）的分工：
//   - 写集预约：键是切片，判据是路径，消费者是 hook（C9 写集强约束）；
//   - 资源租约：键是资源，判据是 pid/主机/心跳，消费者是人（`zelto lease`）与 doctor。
//
// C6：core 内，不依赖 adapters/；本模块不 import core/sched 之外的任何东西。

export {
  BUILD_READERS_DIR,
  type BuildReaderLease,
  type BuildReaderReclaimEntry,
  type BuildReaderStatus,
  reclaimBuildReaders,
  scanBuildReaders,
} from './build-readers.js';
export { isHeartbeatOverdue, type JudgeOptions, judgeLease, judgeStore } from './judge.js';
export {
  type AcquireOptions,
  type AcquireResult,
  acquireLease,
  heartbeatLease,
  type ReclaimEntry,
  type ReclaimOptions,
  reclaimLeases,
  releaseLease,
} from './reclaim.js';
export { LEASE_DIR, type LeaseFileEntry, LeaseStore, leaseFileName } from './store.js';
export {
  isLeaseKind,
  LEASE_KINDS,
  type LeaseJudgement,
  type LeaseKind,
  type LeaseOwner,
  type LeaseStatus,
  type ResourceLease,
} from './types.js';
