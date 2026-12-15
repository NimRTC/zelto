// core/decompose barrel export
export {
  confirmDecompositionDraft,
  createDecompositionDraft,
  type DecomposeContext,
  type DecomposeDraftInput,
  type DecomposeDraftOutcome,
  type DecomposeGenerationResult,
  decomposeDraftEventKey,
  discardDecompositionDraft,
  nextDecomposeDraftId,
} from './engine.js';
export { DecomposeDraftStore } from './store.js';
export type { DecomposeDraft, DecomposeSliceDraft, DecomposeStatus } from './types.js';
