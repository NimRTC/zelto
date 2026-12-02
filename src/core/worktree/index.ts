// Worktree isolation — 切片的执行目录 + 版本的集成目录
//
// C2/C6: core 不依赖 adapters/
// C3: 判定确定性，不调模型、不触网

export {
  type DependencyPlan,
  type DependencyResult,
  type DependencyStrategy,
  type LockfileState,
  lockfilesMatch,
  type PackageManager,
  type PrepareDependenciesOptions,
  planVersionDependencies,
  prepareVersionDependencies,
  readLockfileState,
  removeVersionNodeModules,
} from './dependencies.js';
export {
  type CreateWorktreeOptions,
  VERSION_WORKTREE_BASE_DIR,
  WORKTREE_BASE_DIR,
  WorktreeError,
  type WorktreeInfo,
  type WorktreeKind,
  WorktreeManager,
} from './manager.js';
