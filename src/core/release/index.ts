// 发布证据的对外出口（core/release）
export type {
  ArtifactEvidence,
  ArtifactFile,
  ReleaseEvidence,
  StageEvidence,
  StageRun,
} from './evidence.js';
export {
  digestArtifacts,
  digestRuns,
  digestStage,
  digestStages,
  sha256Hex,
  withEvidence,
} from './evidence.js';
export type {
  ReleaseEvidenceCheckInput,
  ReleaseEvidenceCheckResult,
} from './verify.js';
export { verifyReleaseEvidence } from './verify.js';
