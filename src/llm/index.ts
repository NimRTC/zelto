// LLM barrel export

export type { AnnotatableSpec, Annotation, AnnotationContext } from './annotate.js';
export { annotateSpec } from './annotate.js';
export type { LlmClarifyQuestion } from './generators/clarify.js';
export { generateClarifyQuestions } from './generators/clarify.js';
export {
  buildDeterministicDecomposition,
  DECOMPOSE_RULES_TBD_NOTE,
  type DecomposeSliceDraft,
  generateDecomposition,
  parseDecompositionResponse,
} from './generators/decompose.js';
export { generateDesign, refineDesign } from './generators/design.js';
export { generateProjectDesign } from './generators/project-design.js';
export { generateRequirements, refineRequirements } from './generators/requirements.js';
export { generateSlicePlan, generateVersion } from './generators/slice-plan.js';
export { DECOMPOSE_PROMPT, DECOMPOSE_SYSTEM_PROMPT } from './prompts/decompose.js';
