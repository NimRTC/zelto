// 「做成了什么」—— 失败现场的可追溯性
//
// 见 `report.ts` 顶部的完整说明。
// 这里是模块出口。

export {
  countAcceptanceCriteria,
  countAcceptanceTodos,
  listChangedFiles,
  listLineDeltas,
  runAcceptanceForProgress,
} from './collect.js';
export {
  type FileLineDelta,
  formatDeltaLine,
  isSuspiciousDelta,
  parseNumstat,
  parseNumstatLine,
  pickSuspiciousDeltas,
} from './line-delta.js';
export {
  buildProgressReport,
  type CaseResult,
  type CaseStatus,
  countTodoCases,
  formatProgressLines,
  type ProgressReport,
  parseCaseResults,
} from './report.js';
