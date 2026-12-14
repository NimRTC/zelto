export {
  type AuditOptions,
  auditWorktreeWrites,
  hashFile,
  listChangedPaths,
  listFilesUnder,
  type ManagedFile,
  missingFrozenRequirements,
  parsePorcelainStatus,
  type SliceCommits,
  type SpecIntegrity,
  type WriteAuditResult,
} from './audit.js';
export {
  type AffinityPlan,
  affinityPrefixOf,
  affinityPreviousOf,
  type BatchIssue,
  type BatchMember,
  type BatchPhasePlan,
  type BatchReview,
  type ExecutionPhasePlan,
  type PhaseDowngrade,
  planAffinityGroups,
  splitPhaseByAffinity,
  type WriteSetMember,
} from './batch.js';
export {
  type CrossVersionConflict,
  detectCrossVersionConflicts,
  overlappingPaths,
  type VersionWriteSet,
  versionsOverlap,
} from './cross-version.js';
export { Scheduler } from './engine.js';
export {
  isAppendOnlyDocPath,
  pathInWriteSet,
  pathMatches,
  pathsOverlap,
  writeSetsConflict,
  writeSetsOverlap,
} from './paths.js';
export {
  findDescendants,
  findPidsByCmdline,
  findPidsByCmdlineSync,
  invalidateProcessTable,
  isProcessTreeAlive,
  isProcessTreeAliveSync,
  type ProcessRow,
  readProcessTable,
  readProcessTableSyncDirect,
} from './process-table.js';
export {
  type AcquireOptions,
  agentProcessAliveFor,
  isProcessAlive,
  LOCKS_DIR,
  ReservationStore,
  reapStaleReservations,
  type WriteReservation,
} from './reservation.js';
export { findRunConclusion, type RunConclusion } from './run-conclusion.js';
export { looksLikeRunId, makeRunId, runIdStamp, sliceIdFromRunId } from './run-id.js';
export type {
  AffinityContext,
  AffinitySummary,
  ConstraintBundle,
  SchedBlock,
  SchedDecision,
  SchedResult,
} from './types.js';
export {
  decideRunWatchdog,
  type RunWatchdogAction,
  type RunWatchdogInput,
  SPAWN_GRACE_MS,
  selectGenerationRecords,
  toWatchdogDecision,
} from './watchdog-policy.js';
