// Spec engine — slice specification validation and analysis

export {
  DETERMINISTIC_CHECKS,
  EXPECTED_SECTIONS,
  validateDeterministic,
} from './deterministic/validator.js';
export type { SectionSpec } from './format.js';
export {
  extractSection,
  headingMatches,
  missingRequiredSections,
  REQUIRED_SECTIONS,
  SPEC_SECTIONS,
  sectionByConcept,
} from './format.js';
export { getEffectiveSpec } from './merge.js';
export { parseReferencedPaths } from './reference.js';
export {
  parseAcceptanceCriteria,
  parseMentionedPaths,
  parsePrerequisites,
  parseScopePaths,
} from './scope.js';
export { analyzeSemantic, SEMANTIC_CHECKS } from './semantic/analyzer.js';
export type {
  DeterministicCheck,
  EffectiveSpec,
  SemanticCheck,
  SpecAnalysis,
  SpecDocument,
  SpecIssue,
  SpecOverlay,
  SpecValidationResult,
} from './types.js';
export { SpecOverlayType } from './types.js';
export type {
  WriteSetCheckOptions,
  WriteSetCheckResult,
  WriteSetCoverageResult,
} from './write-set.js';
export {
  evaluateWriteSet,
  evaluateWriteSetCoverage,
  findUnproducedWriteSetPaths,
  isInWriteSet,
  writeSetCoversDir,
  writeSetEscapesRoot,
  writeSetHitsProtectedDomain,
} from './write-set.js';
