// Project module barrel export

// ADR-114：分支可见性 —— 「完成」是在盘上完成，还是在版本分支里完成
export {
  type AsyncGitProbe,
  annotateBranchEvidence,
  annotateBranchEvidenceAsync,
  defaultAsyncGitProbe,
  defaultGitProbe,
  type GitProbe,
} from './branch-evidence.js';
// ADR-112：驾驶舱按「根」扫描 —— 仓库根 + 每个版本集成目录
export {
  type CockpitRoot,
  type CockpitScope,
  discoverCockpitRoots,
  isRootScope,
  VERSION_WORKTREES_REL,
  WORKTREES_REL,
} from './cockpit-roots.js';
export { initializeProject } from './initializer.js';
export { scanProject } from './scanner.js';
export type {
  ProjectInitOptions,
  ProjectMap,
  ProjectModule,
  ProjectStatus,
  ProjectType,
} from './types.js';
// 执行目录脉络：仓库根 / 版本集成目录 / 切片执行目录 / 额外工作区
export {
  discoverWorktrees,
  type GitWorktreeEntry,
  normalizeDir,
  readGitWorktrees,
  type WorktreeEntry,
  type WorktreeKind,
} from './worktree-map.js';
