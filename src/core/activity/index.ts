// 活性模块的出口 —— 心跳判定（liveness）+ 看门狗处置（watchdog）
// C6: core/ 内，不依赖 adapters/

export type { LivenessInfo, LivenessRecord, LivenessState } from './liveness.js';
export {
  classifyLiveness,
  classifyLivenessAsync,
  claudeSessionLogPath,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_STALE_THRESHOLD_MS,
  formatIdle,
  hasPidOf,
  lastActivityOf,
  lastOutputLine,
  readEventProgress,
  readSessionLiveness,
  readSliceLivenessRecord,
  readSliceLivenessRecords,
  readTaskLiveness,
  SESSIONS_DIR_REL,
  TASKS_DIR_REL,
  withExternalActivity,
} from './liveness.js';
export type { RecoveryRecord, StuckSliceInfo, WatchdogDecision } from './watchdog.js';
export {
  decideRecovery,
  MAX_AUTO_RECOVERIES,
  RECOVERIES_DIR_REL,
  readRecoveries,
  recordEscalation,
  recordRecovery,
} from './watchdog.js';
