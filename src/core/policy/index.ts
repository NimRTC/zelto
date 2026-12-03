export {
  checkAnchor,
  evaluatePolicy,
  hashPolicy,
  isProtectedPath,
  matchPath,
  matchPathCaseInsensitive,
} from './engine.js';
export type {
  Anchor,
  ArchDeviationKind,
  ArchGuardRule,
  Decision,
  PolicyConfig,
  PolicyDecision,
  PolicyRule,
} from './types.js';
export type { ValidationError, ValidationResult } from './validator.js';
export {
  isValidAction,
  isValidGlobPattern,
  isValidOperation,
  validateArchGuardRule,
  validateMatch,
  validatePolicyConfig,
  validatePolicyYaml,
  validateRule,
  validateRuleResult,
} from './validator.js';
