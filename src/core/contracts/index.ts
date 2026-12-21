// Contract validation — JSON Schema registry and validation

export type { ContractBaseline } from './baseline.js';
export { ContractBaselineStore } from './baseline.js';
export { appendContractBreakingEvent } from './check-events.js';
export type { BreakingDirection, SchemaChange } from './evolution.js';
export {
  countBreaking,
  diffSchemas,
  hasBreaking,
  renderChanges,
} from './evolution.js';
export type { ContractImpact, ImpactSide, UpgradeGuide, UpgradeStep } from './impact.js';
export {
  buildUpgradeGuide,
  describeImpact,
  renderImpact,
  renderUpgradeGuide,
} from './impact.js';
export { ContractRegistry } from './registry.js';
export type { ContractSchema, ValidationError, ValidationResult } from './types.js';
