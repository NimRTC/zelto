// promote 的 git 原语（spec: v3-promotion-strategy，risk 4 / risk 5）
//
// ## 为什么用 commit-tree + 临时 index，而不是 checkout / git add / git commit
//
// promote 要把**磁盘上**的写集文件提交进版本分支。常规做法是
// `git checkout <branch>` → `git add` → `git commit` —— 但它要求
// 切换工作区（污染当前检出、动 HEAD、动工作树），而且 `git add` 会
// 尊重 .gitignore：写集产物一旦落在被忽略路径（`.zelto/` 下的东西），
// 常规流程根本加不进去（risk 5：gitignore 无关）。
//
// plumbing 路径一次都不碰工作区与 HEAD：
//   `read-tree <branch tip 或 --empty>`   把目标分支的树读进临时 index
//   `update-index --add`                 把磁盘文件加进临时 index（**不查 .gitignore**）
//   `write-tree`                         把临时 index 固化成 tree 对象
//   `commit-tree`                        造提交（继承 branch tip 为父提交）
//   `update-ref`                         把分支指针移到新提交
//
// 全程只在对象库和 refs/ 里写 —— 当前检出的分支、工作区一概不动。
//
// C3: 判定确定性 —— git 子进程是本地纯函数（不触网、不调模型）。
// C2: core/ 内，只用 Node 内置。

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** 一次 git 调用的结果。 */
export interface GitResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

/**
 * commit-tree 等造提交命令需要 author/committer 身份。
 * 调用方环境或仓库配置没给时（如干净 CI runner），git 直接失败。
 * 只在缺失时补缺省身份，已配置的（env / git config）一律不覆盖。
 */
export function gitIdentityEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const missing: Record<string, string> = {};
  if (!env.GIT_AUTHOR_NAME) missing.GIT_AUTHOR_NAME = 'Zelto';
  if (!env.GIT_AUTHOR_EMAIL) missing.GIT_AUTHOR_EMAIL = 'zelto@localhost';
  if (!env.GIT_COMMITTER_NAME) missing.GIT_COMMITTER_NAME = env.GIT_AUTHOR_NAME ?? 'Zelto';
  if (!env.GIT_COMMITTER_EMAIL)
    missing.GIT_COMMITTER_EMAIL = env.GIT_AUTHOR_EMAIL ?? 'zelto@localhost';
  return missing;
}

/** 执行 git 命令。退出码非 0 时不抛异常，返回 ok=false。 */
export function git(args: string[], cwd: string, env: Record<string, string> = {}): GitResult {
  try {
    const stdout = execFileSync('git', args, {
      cwd,
      encoding: 'utf-8',
      timeout: 60_000,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...gitIdentityEnv(), ...env },
    });
    return { ok: true, stdout, stderr: '' };
  } catch (err) {
    const e = err as { stdout?: string | Buffer; stderr?: string | Buffer; message?: string };
    return {
      ok: false,
      stdout: e.stdout ? String(e.stdout) : '',
      stderr: e.stderr ? String(e.stderr) : (e.message ?? ''),
    };
  }
}

/** 当前检出的分支名；分离头指针时返回 null。 */
export function currentBranchName(repoRoot: string): string | null {
  const res = git(['symbolic-ref', '--quiet', '--short', 'HEAD'], repoRoot);
  if (!res.ok) return null;
  const name = res.stdout.trim();
  return name || null;
}

/** 读一个提交的完整 message（`git show -s --format=%B`）；读不到返回 null。 */
export function showCommitMessage(repoRoot: string, commit: string): string | null {
  const res = git(['show', '-s', '--format=%B', commit], repoRoot);
  if (!res.ok) return null;
  return res.stdout;
}

/** 全零 OID —— git 约定：作为 update-ref 的 oldvalue 表示「该 ref 必须不存在」。 */
const ZERO_OID = '0000000000000000000000000000000000000000';

/** 提交到分支的入参。 */
export interface CommitOnBranchInput {
  repoRoot: string;
  /** 目标分支名（不带 `refs/heads/` 前缀） */
  branch: string;
  /** 要写进提交的文件（相对仓库根，正斜杠） */
  files: string[];
  /** commit message */
  message: string;
}

/** 提交到分支的结果。 */
export interface CommitOnBranchResult {
  ok: boolean;
  /** 新提交的 commit 号；失败为 null */
  commit: string | null;
  stderr: string;
}

/**
 * 把一组磁盘文件提交进目标分支（不 checkout，risk 5 的 gitignore 无关）。
 *
 * 分支不存在时从空树起步（第一个提交，无父提交）；存在时继承分支 tip
 * 为父提交。提交成功后 `refs/heads/<branch>` 指向新提交。
 */
export function commitTreeOnBranch(input: CommitOnBranchInput): CommitOnBranchResult {
  const { repoRoot, branch, files, message } = input;
  const indexDir = mkdtempSync(join(tmpdir(), 'zelto-promote-'));
  const indexFile = join(indexDir, 'index');

  try {
    // CAS 重试：分支 tip 在「读 base → 写 ref」之间被别的 promote 推进时，
    // 三参数 update-ref 会**静默覆盖**掉别人的提交（对方的提交变成孤儿）。
    // 所以 update-ref 传 oldvalue 做比较交换，失败就重读 tip 重来。
    // 每次重试都从分支最新 tip 重新 read-tree / commit-tree。
    const MAX_ATTEMPTS = 5;
    let lastStderr = '';
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      const res = commitTreeOnce({ repoRoot, branch, files, message, indexFile });
      if (res.ok || !res.retryable) return res.result;
      lastStderr = res.result.stderr;
    }
    return {
      ok: false,
      commit: null,
      stderr: `update-ref 连续 ${MAX_ATTEMPTS} 次因分支被并发推进而失败：${lastStderr}`,
    };
  } finally {
    try {
      rmSync(indexDir, { recursive: true, force: true });
    } catch {
      // 清理失败不阻断结果
    }
  }
}

/** 一轮「读 base → 造提交 → CAS 写 ref」；retryable 表示 CAS 失败可重来。 */
function commitTreeOnce(input: {
  repoRoot: string;
  branch: string;
  files: string[];
  message: string;
  indexFile: string;
}):
  | { ok: true; result: CommitOnBranchResult }
  | { ok: false; retryable: boolean; result: CommitOnBranchResult } {
  const { repoRoot, branch, files, message, indexFile } = input;
  const failWith = (stderr: string, retryable = false) =>
    ({ ok: false, retryable, result: { ok: false, commit: null, stderr } }) as const;

  const base = git(['rev-parse', '--verify', `refs/heads/${branch}`], repoRoot);
  // CAS 的期望旧值：分支存在时是 tip，不存在时是全零 OID（git 约定「必须不存在」）。
  const oldValue = base.ok ? base.stdout.trim() : ZERO_OID;
  if (base.ok && !oldValue) return failWith('读分支 tip 失败：输出为空');

  if (base.ok) {
    const readTree = git(['read-tree', oldValue], repoRoot, { GIT_INDEX_FILE: indexFile });
    if (!readTree.ok) return failWith(`read-tree 失败：${readTree.stderr.trim()}`);
  } else {
    const readEmpty = git(['read-tree', '--empty'], repoRoot, { GIT_INDEX_FILE: indexFile });
    if (!readEmpty.ok) return failWith(`read-tree --empty 失败：${readEmpty.stderr.trim()}`);
  }

  const update = git(['update-index', '--add', '--', ...files], repoRoot, {
    GIT_INDEX_FILE: indexFile,
  });
  if (!update.ok) return failWith(`update-index 失败：${update.stderr.trim()}`);

  const writeTree = git(['write-tree'], repoRoot, { GIT_INDEX_FILE: indexFile });
  if (!writeTree.ok) return failWith(`write-tree 失败：${writeTree.stderr.trim()}`);
  const tree = writeTree.stdout.trim();

  const commitArgs = base.ok
    ? ['commit-tree', tree, '-p', oldValue, '-m', message]
    : ['commit-tree', tree, '-m', message];
  const commit = git(commitArgs, repoRoot, { GIT_INDEX_FILE: indexFile });
  if (!commit.ok) return failWith(`commit-tree 失败：${commit.stderr.trim()}`);
  const sha = commit.stdout.trim();

  // 比较交换：分支仍是 oldValue 才推进，否则失败 → 调用方重试。
  // 三参数形式会静默覆盖并发推进，把别人的提交变成孤儿（无 ref 指向）。
  const updateRef = git(['update-ref', `refs/heads/${branch}`, sha, oldValue], repoRoot);
  if (!updateRef.ok) {
    const stderr = updateRef.stderr.trim();
    // 「期望值与现状不符」才是可重试的；其它错误（权限、坏 ref）重试也没用。
    const retryable = /is at .* but expected|cannot lock ref/i.test(stderr);
    return failWith(`update-ref 失败：${stderr}`, retryable);
  }

  return { ok: true, result: { ok: true, commit: sha, stderr: '' } };
}
