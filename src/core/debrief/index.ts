// 复盘结论回流（ADR-175）—— 模块出口
//
// C2: core/ 内，不 import adapters/
// C3: 判定与渲染都是纯函数；读文件在 lifecycle 编排层

export type { BuildDebriefInput, SliceOwner } from './build.js';
export { buildDebrief, reportId } from './build.js';

export type {
  DebriefFacts,
  GateCommandRun,
  GateRun,
  SignLoopFact,
  StallFact,
  ViolationFact,
  WriteFact,
} from './facts.js';
export { collectFacts, commandDurationHistory, durationHistoryKey, percentile90 } from './facts.js';

export type { InsightInput, InsightResult, SliceSideFacts } from './insights.js';
export {
  annotateVersionTarget,
  CHURN_MIN_WRITES,
  computeInsights,
  GATE_FLAKY_MIN_FLIPS,
  GATE_SLOW_MIN_SAMPLES,
  GATE_SLOW_P90_FACTOR,
  insightId,
  REPEAT_MIN_STALLS,
  REVIEW_MIN_ROUNDS,
} from './insights.js';
export { describeScope, KIND_LABELS, renderMarkdown } from './render.js';
export type { DebriefHint } from './store.js';
export {
  DEBRIEF_ROOT,
  DebriefStore,
  ensureDir,
  factsDigest,
  HINTS_FILE,
  SNIPPETS_DIR,
  stableJson,
} from './store.js';
export type {
  DebriefPaths,
  DebriefReport,
  DebriefScope,
  EvidenceRef,
  Insight,
  InsightDecision,
  InsightKind,
  InsightTarget,
} from './types.js';
export { INSIGHT_TARGETS, scopeEventKey, scopeSlug } from './types.js';
