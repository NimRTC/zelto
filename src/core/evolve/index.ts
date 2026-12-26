// core/evolve 模块出口（ADR-187）
// C2: core/ 内不 import adapters/ / llm/

export type {
  ApprovedEntry,
  ApprovedStore,
  SpecHashMismatch,
} from './approved.js';
export {
  APPROVED_FILE,
  approveCandidate,
  BACKLOG_FILE,
  checkApprovedSpecHashes,
  DAILY_FILE_PREFIX,
  isSpecPathInsideRoot,
  readApproved,
  sha256Hex,
  writeApproved,
} from './approved.js';
export type {
  DailyPlan,
  DailyPlanItem,
  DailyProgress,
  DailySliceProgress,
  EvolveStep,
  SliceStateInput,
} from './planner.js';
export {
  DAILY_MAX_SLICES,
  EVOLVE_STEPS,
  isDailyComplete,
  isForbiddenEvolveEvent,
  planDaily,
  readDailyProgress,
} from './planner.js';
export type {
  EvolveCandidate,
  EvolveSource,
  ScanChecklistInfo,
  ScanInput,
  ScanResult,
} from './scan.js';
export { scanEvolveCandidates, sha256Hex as scanSha256Hex, stableStringify } from './scan.js';
