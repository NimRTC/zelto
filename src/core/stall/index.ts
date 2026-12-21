export {
  classifyStall,
  isAutoResolvable,
  isSliceStalled,
} from './classifier.js';
export type { CriticalPath } from './diagnose.js';
export { diagnoseCriticalPath, formatCriticalPath } from './diagnose.js';
export {
  type StallDetail,
  type StallFacts,
  stallClassLabel,
  stallFacts,
} from './facts.js';
export { stallNextStep } from './next-step.js';
export type { DeadSlice, OrphanShell, ReapResult } from './reap.js';
export {
  classifyOrphanShell,
  findDeadSlices,
  findOrphanShells,
  reapDeadSlices,
} from './reap.js';
export type {
  StallClass,
  StallEvent,
  StallInfo,
  StallResolution,
} from './types.js';
export type { UsageLimitSignal } from './usage-limit.js';
export { detectUsageLimit } from './usage-limit.js';
