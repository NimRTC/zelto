// git 事实判定 —— CLI 与 Web 共用的一份
//
// 为什么单独收一份：
//
// 「分支存不存在」「合没合进目标」「产物在不在目标 ref 的树上」
// 「工作区脏不脏」这四类判据，以前散在
// `cli/commands/merge-executor.ts` 与 `cli/commands/merge-runner.ts` 里。
//
// Web 驾驶舱要自己算「待合并」时，只能再抄一份 —— 于是同一条判据
// 两处漂移。这正是 D-11 的老形状（合并的两条路径判据不一致，
// 症状离病因很远：一边说「已合」，另一边说「待合」）。
//
// **这里只放纯 git 事实**：只读、不调模型、不触网（C3），
// 不含任何 zelto 状态语义（状态语义在 `core/pending/`）。
//
// C2：core/ 内，不依赖 adapters/，只用 Node 内置。

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';

/** 一次 git 调用的结果。 */
export interface GitResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

/**
 * 执行 git 命令。退出码非 0 时**不抛异常**，返回 ok=false。
 *
 * `git merge-base --is-ancestor` 这类命令正是用退出码表达布尔结果，
 * 因此这里不能把非 0 当成异常。
 */
export function git(args: string[], cwd: string, timeoutMs = 60_000): GitResult {
  try {
    const stdout = execFileSync('git', args, {
      cwd,
      encoding: 'utf-8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe'],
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

/**
 * 执行 git 命令并**带回退出码**。
 *
 * 为什么需要单独一份：`git()` 把「非 0」压成 `ok: false`，
 * 但 ADR-157 的合并预演判据**恰恰是退出码本身** ——
 * `git merge-tree --write-tree` 的 0（干净）/ 1（冲突）/ 其它（判不了）
 * 三态必须分得开，压成布尔就丢了这个区分。
 *
 * 退出码取不到时返回 `null`（= 判不了），**不返回 0** ——
 * 「不知道」与「干净」必须分得开（ADR-033 的同一原则）。
 */
export function gitWithExitCode(
  args: string[],
  cwd: string,
  timeoutMs = 60_000,
): { exitCode: number | null; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync('git', args, {
      cwd,
      encoding: 'utf-8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { exitCode: 0, stdout, stderr: '' };
  } catch (err) {
    const e = err as {
      stdout?: string | Buffer;
      stderr?: string | Buffer;
      message?: string;
      status?: number;
      code?: string;
    };
    // `status` 是退出码；取不到时（如 ENOENT —— git 不存在）返回 null。
    const exitCode = typeof e.status === 'number' ? e.status : null;
    return {
      exitCode,
      stdout: e.stdout ? String(e.stdout) : '',
      stderr: e.stderr ? String(e.stderr) : (e.message ?? ''),
    };
  }
}

/** commit 是否存在于仓库中 */
export function commitExists(commit: string, repoRoot: string): boolean {
  return git(['rev-parse', '--verify', `${commit}^{commit}`], repoRoot).ok;
}

/**
 * 分支索引 —— **一次 git 调用**问清「有哪些分支」「哪些已合入某个 ref」。
 *
 * ── 为什么要有这个 ──────────────────────────────────────────────────────
 *
 * 「分支存不存在」「合没合进目标」这两个判据，原来是一条一个 git 调用。
 * 在真实仓库里（99 个已批准的签字请求）那是**几百次子进程启动** ——
 * 实测 `zelto next` 要跑 **60 多秒**，Web 驾驶舱的 `/api/pending-actions`
 * 直接超时，首屏永远停在「加载中…」。
 *
 * git 一次就能把全部分支列出来：
 *   - `git for-each-ref refs/heads/` → 所有分支
 *   - `git branch --merged <ref>`   → 已合入 `<ref>` 的所有分支
 *
 * 所以：**一次调用答完所有切片**，而不是每个切片问一次。
 *
 * ── 为什么仍然是确定性判定 ─────────────────────────────────────────────
 *
 * 判据没变 —— 仍然是「这个分支合没合进这个 ref」，
 * 只是**一次问完**而不是**一问一次**。同样的 git 事实，
 * 同样的结论（C3）。
 *
 * C2：core/ 内，不依赖 adapters/，只用 Node 内置。
 */
export interface BranchIndex {
  /** 所有本地分支名（不含 `refs/heads/` 前缀） */
  branches: Set<string>;
  /**
   * 所有**远端跟踪分支**名（不含 `refs/remotes/` 前缀）。
   *
   * 与 `branches` **分开存**，不混进同一个集合 ——
   * 合并判据看本地（远端 ref 不可直接合，且 `origin/slice/x` ≠ `slice/x`），
   * 而「这个分支存不存在」本地+远端都算。
   *
   * 病灶：仓库里 18 个远端分支对只查 `refs/heads/` 的查找一律不可见。
   */
  remoteBranches: Set<string>;
  /** 已合入 HEAD 的分支名 */
  mergedIntoHead: Set<string>;
  /** 按 ref 缓存的「已合入该 ref 的分支」 */
  mergedCache: Map<string, Set<string>>;
}

/**
 * 建一份分支索引 —— 三次 git 调用答完「有哪些分支」「哪些已合入 HEAD」。
 *
 * `git branch --merged HEAD` 与 `git merge-base --is-ancestor <branch> HEAD`
 * 是同一件事（前者是后者的批量形式）—— 所以判据没变，只是问法批量化。
 *
 * 「本地分支」与「远端跟踪分支」**分两个集合**（不混）：
 * 合并判据用本地，查存在性两个都看 —— 见 {@link BranchIndex}。
 */
export function buildBranchIndex(repoRoot: string): BranchIndex {
  const branches = new Set<string>();
  const res = git(
    ['-c', 'core.quotePath=false', 'for-each-ref', '--format=%(refname:short)', 'refs/heads/'],
    repoRoot,
  );
  if (res.ok) {
    for (const line of res.stdout.split('\n')) {
      const b = line.trim();
      if (b) branches.add(b);
    }
  }
  return {
    branches,
    remoteBranches: listRemoteBranches(repoRoot),
    mergedIntoHead: listBranchesMergedInto('HEAD', repoRoot),
    mergedCache: new Map(),
  };
}

/**
 * 当前 HEAD 指的是哪个 ref —— 一次 git 调用。
 *
 * 分离头指针（detached HEAD）时返回 null。
 */
export function headRefName(repoRoot: string): string | null {
  const res = git(['symbolic-ref', '--quiet', 'HEAD'], repoRoot);
  if (!res.ok) return null;
  const r = res.stdout.trim();
  return r || null;
}

/**
 * 当前 HEAD 指向的**提交哈希**（40 位十六进制）—— 一次 git 调用。
 *
 * 与 `headRefName` 的分工：
 * - `headRefName` 答「HEAD 指着哪个**分支**」—— 分离头指针时是 null；
 * - `headCommitHash` 答「HEAD 指着哪个**提交**」—— 分离头指针时**也有值**。
 *
 * 分离头指针（detached HEAD）在 worktree 场景很常见 ——
 * 切片分支建出来之后，worktree 的 HEAD 常常就是分离的。
 * 那时用 ref 名去比对「基线拍下时 HEAD 在哪」根本无从下手，
 * 只有提交哈希能用。
 *
 * 空仓（还没有任何提交）时返回 null —— 「没有 HEAD」与
 * 「HEAD 指向某个提交」必须能区分。
 */
export function headCommitHash(repoRoot: string): string | null {
  const res = git(['rev-parse', 'HEAD'], repoRoot);
  if (!res.ok) return null;
  const h = res.stdout.trim();
  // 空仓时 `git rev-parse HEAD` 会失败；部分版本会回显 "HEAD" 字样。
  if (!h || !/^[0-9a-f]{40}$/i.test(h)) return null;
  return h.toLowerCase();
}

/**
 * 这个分支合没合入某个 ref（走索引，不起子进程）。
 *
 * @param index 分支索引（同一个索引内结果缓存）
 */
export function isBranchMergedIntoRef(
  index: BranchIndex,
  branch: string,
  ref: string,
  repoRoot: string,
): boolean {
  let merged = index.mergedCache.get(ref);
  if (!merged) {
    merged = new Set<string>();
    const res = git(
      ['-c', 'core.quotePath=false', 'branch', '--merged', ref, '--format=%(refname:short)'],
      repoRoot,
    );
    if (res.ok) {
      for (const line of res.stdout.split('\n')) {
        const b = line.trim();
        if (b) merged.add(b);
      }
    }
    index.mergedCache.set(ref, merged);
  }
  return merged.has(branch);
}

/**
 * 某个 ref 的**完整文件树** —— 一次 `ls-tree` 答完所有路径存在性问题。
 *
 * ── 为什么要有这个 ──────────────────────────────────────────────────────
 *
 * 「产物在不在目标 ref 的树上」原来是一条路径一次 `git ls-tree`。
 * 一片切片有 5 条写集、99 片就是几百次调用。
 *
 * `git ls-tree -r --name-only <ref>` 一次给出全部路径 ——
 * 之后全是**内存里的 Set 查询**，零子进程。
 */
export interface RefTree {
  /** ref 上的全部文件路径 */
  files: Set<string>;
  /** ref 上的全部目录路径（带尾斜杠） */
  dirs: Set<string>;
}

/** 取某个 ref 的文件树（按 ref 缓存 —— 同一轮里同一 ref 只查一次）。 */
export function refTree(cache: Map<string, RefTree>, ref: string, repoRoot: string): RefTree {
  const hit = cache.get(ref);
  if (hit) return hit;

  const files = new Set<string>();
  const dirs = new Set<string>();
  const res = git(['-c', 'core.quotePath=false', 'ls-tree', '-r', '--name-only', ref], repoRoot);
  if (res.ok) {
    for (const raw of res.stdout.split('\n')) {
      const f = raw.trim();
      if (!f) continue;
      files.add(f);
      const parts = f.split('/');
      for (let i = 1; i < parts.length; i++) dirs.add(`${parts.slice(0, i).join('/')}/`);
    }
  }
  const tree: RefTree = { files, dirs };
  cache.set(ref, tree);
  return tree;
}

/**
 * 列出全部本地分支 —— **一次 git 调用**。
 *
 * 与 `listBranchesMergedInto` 配套：这两个调用答完全部切片的分支判据，
 * 不再是「一个分支一次 git」。
 */
export function listLocalBranches(repoRoot: string): Set<string> {
  const branches = new Set<string>();
  const res = git(
    ['-c', 'core.quotePath=false', 'for-each-ref', '--format=%(refname:short)', 'refs/heads/'],
    repoRoot,
  );
  if (res.ok) {
    for (const line of res.stdout.split('\n')) {
      const b = line.trim();
      if (b) branches.add(b);
    }
  }
  return branches;
}

/**
 * 列出已合入某个 ref 的所有本地分支 —— **一次 git 调用**。
 *
 * 与 `listLocalBranches` 配套：前一个答「有哪些分支」，
 * 这个答「哪些已合入 <ref>」。两个调用答完全部切片的分支判据。
 */
export function listBranchesMergedInto(ref: string, repoRoot: string): Set<string> {
  const merged = new Set<string>();
  const res = git(
    ['-c', 'core.quotePath=false', 'branch', '--merged', ref, '--format=%(refname:short)'],
    repoRoot,
  );
  if (res.ok) {
    for (const line of res.stdout.split('\n')) {
      const b = line.trim();
      if (b) merged.add(b);
    }
  }
  return merged;
}

/**
 * 列出全部**远端跟踪分支** —— **一次 git 调用**。
 *
 * ── 为什么需要它 ────────────────────────────────────────────────────────
 *
 * 病灶（实测 nimrtc，2026-12-04）：仓库里有 **11 个本地分支、18 个远端分支**。
 * 只查 `refs/heads/` 的查找对那 18 个远端分支**一律说「不存在」**：
 *
 * ```
 * refs/heads/origin/release/1.3        → 找不到
 * rev-parse --verify origin/release/1.3 → 找得到
 * ```
 *
 * 症状是驾驶舱上「分支上查不到」—— 人明明看见 `origin/slice/xxx`
 * 在远端，zelto 却说那个分支不存在。
 *
 * ── 为什么**不能**把它们混进 `branches` ─────────────────────────────────
 *
 * `BranchIndex.branches` 的语义是「**这个切片还有没有分支可合**」。
 * 切片分支恒为 `slice/<id>`（本地），而远端跟踪分支叫
 * `origin/slice/<id>` —— **两个不同的名字**。混进去不会让任何
 * `branches.has('slice/<id>')` 变真，只会多出一批永远匹配不上的名字，
 * 并让「合没合进目标」的判断语义变浑（远端 ref 不可直接合）。
 *
 * 所以：**合并判据看本地，查存在性看本地+远端**。两件事分开。
 */
export function listRemoteBranches(repoRoot: string): Set<string> {
  const branches = new Set<string>();
  const res = git(
    ['-c', 'core.quotePath=false', 'for-each-ref', '--format=%(refname:short)', 'refs/remotes/'],
    repoRoot,
  );
  if (res.ok) {
    for (const line of res.stdout.split('\n')) {
      const b = line.trim();
      if (b) branches.add(b);
    }
  }
  return branches;
}

/**
 * 分支是否存在 —— **本地或远端跟踪分支都算**。
 *
 * ── 为什么要改 ──────────────────────────────────────────────────────────
 *
 * 原来只查 `refs/heads/<branch>`，于是**远端跟踪分支一律查不到**：
 * `branchExists('origin/release/1.3')` 说「不存在」，而那条分支明明在。
 *
 * 判据口径：「这个分支名能不能在仓库里找到一个 ref 指向它」。
 * 用 `rev-parse --verify <name>` 而不是 `refs/heads/<name>` ——
 * 前者按 git 的 ref 解析规则找（`refs/heads/` → `refs/remotes/` → `refs/tags/`），
 * 后者只认本地分支。**两者对本地分支的结论一致**（同一个 ref），
 * 所以这不是放宽判据，是把判据补全。
 *
 * ⚠️ 但 `branch/<name>` 这种带斜杠的写法要小心 ——
 * `rev-parse --verify` 遇到无法解析的名字会**退化成「当作文件名」**并
 * 可能成功。所以这里额外要求它**解析成 commit**（`^{commit}`），
 * 拿不到 commit 就说「不存在」。
 *
 * ⚠️ **与 `cli/commands/merge-executor.ts` 里的同名函数口径不同，别混用**：
 * 那边的 `branchExists` **只查本地分支**，因为它判定的是
 * 「这个切片还有没有分支**可合**」—— 远端跟踪 ref（`origin/slice/x`）
 * 不可直接合，而且跟本地切片分支（`slice/x`）**是两个名字**。
 * 本函数判的是「这个分支存不存在」（给人看的 / 收集待办），
 * 那边远端也算。
 *
 * **两份的口径差是故意的**，不是漂移 —— 改任何一边之前先想清楚用途。
 */
export function branchExists(branch: string, repoRoot: string): boolean {
  if (!branch.trim()) return false;
  // 本地分支先查（绝大多数情况命中，省掉一次远端解析）
  if (git(['rev-parse', '--verify', `refs/heads/${branch}`], repoRoot).ok) return true;
  // 再查远端跟踪分支 —— `refs/remotes/<branch>`。
  // 注意这里**显式**加 `refs/remotes/` 前缀，而不是裸 `<branch>`：
  // 裸名字会让 rev-parse 退化到「当文件名试」，把「不存在」说成「存在」。
  return git(['rev-parse', '--verify', `refs/remotes/${branch}^{commit}`], repoRoot).ok;
}

/**
 * 分支是否已经合入当前 HEAD。
 *
 * 用来判断某个切片的产物是否已经被合并过 —— 已合并的切片不该再次参与合并。
 */
export function isMergedIntoHead(branch: string, repoRoot: string): boolean {
  return git(['merge-base', '--is-ancestor', branch, 'HEAD'], repoRoot).ok;
}

/**
 * 分支是否已经合入指定 ref（ADR-056 §3.3）。
 *
 * 合进版本分支时，判据不能是「合入 HEAD」—— HEAD 是**主仓当前检出的分支**，
 * 与版本分支无关。要判的是「这个切片的产物进了 version/<label> 没有」。
 *
 * ref 可以是分支名、tag 或 commit。
 */
export function isMergedIntoRef(branch: string, ref: string, repoRoot: string): boolean {
  return git(['merge-base', '--is-ancestor', branch, ref], repoRoot).ok;
}

/**
 * 切片分支的 ref 在哪儿 —— **本地优先，没有就找远端**。
 *
 * ── 为什么要有这个 ──────────────────────────────────────────────────────
 *
 * 病灶（实测 nimrtc，2026-12-04）：`origin/slice/r2-fec-ulpfec-flexfec`
 * 在远端存在，**本地分支已被删**。这时合并应该能把它拉下来合掉，
 * 但候选清单判的是「`index.branches` 里有没有这条分支」——
 * 那个集合**只有本地分支**，于是切片被判成「没有分支」，
 * 走 ADR-071 的空操作分支，永远进不了合并候选。
 *
 * 结果：合并执行器里「本地没有就从远端 fetch 下来再合」的那段代码
 * **是死代码** —— 候选清单不放行，执行器根本不会被叫起来。
 *
 * ── 口径 ──────────────────────────────────────────────────────────────
 *
 * 返回的 ref 是**可以直接喂给 git 判据**的名字（`slice/x` 或 `origin/slice/x`），
 * 不是 `refs/...` 全名 —— 因为「合没合进目标」这类判据要拿它去
 * `merge-base --is-ancestor` / `branch --merged`，那些命令认短名。
 *
 * ⚠️ **远端 ref 是只读快照** —— 它不能直接当「可合的分支」用。
 * 真正要合的时候必须先 fetch 出本地分支（见
 * `cli/commands/merge-executor.ts` 的 `fetchRemoteSliceBranch`），
 * 否则「基点漂移」「能否 fast-forward」这些安全判定会带上
 * 「远端可能领先」的歧义。本函数只回答「产物**在哪**」。
 *
 * @param branch 切片分支名（通常 `slice/<id>`）
 * @param index 分支索引（复用，避免重复问 git）
 * @param repoRoot 仓库根
 * @returns 可直接用的 ref 名；本地远端都没有则 null
 */
export function resolveBranchRef(
  branch: string,
  index: BranchIndex,
  repoRoot: string,
): string | null {
  // 本地优先 —— 本地分支才是「可合」的那个。
  if (index.branches.has(branch)) return branch;

  // 远端跟踪分支：名字是 `<remote>/<branch>`。
  // 仓库可能有多个远端（实测 nimrtc 有 `origin` 与 `https-origin`），
  // 所以不能写死 `origin/` —— 要在索引里找**任意远端**下的同名分支。
  for (const remote of index.remoteBranches) {
    const slash = remote.indexOf('/');
    if (slash < 0) continue;
    const remoteBranch = remote.slice(slash + 1);
    if (remoteBranch !== branch) continue;

    // 确认它真的解析成 commit —— 索引里可能有悬空条目。
    if (git(['rev-parse', '--verify', `refs/remotes/${remote}^{commit}`], repoRoot).ok) {
      return remote;
    }
  }
  return null;
}

/** 某路径在某个 ref 的树上存不存在。 */
export function pathExistsInRef(path: string, ref: string, repoRoot: string): boolean {
  const res = git(['ls-tree', '-r', '--name-only', ref, '--', path], repoRoot);
  if (!res.ok) return false;
  return res.stdout.split('\n').some((l) => l.trim().length > 0);
}

/**
 * 某个 ref 的历史上**被删除过的路径** —— 一次 git 调用答完全部。
 *
 * ── 为什么要有这个 ──────────────────────────────────────────────────────
 *
 * 「这条写集路径在目标 ref 上不在，是不是因为它被删掉了？」
 * 原来是一条路径一次 `git log --diff-filter=D -- <path>`。
 * 一片切片 5 条写集、几十片就是上百次调用 ——
 * 实测 `zelto next` 里这一项就占了 11 秒。
 *
 * `git log --diff-filter=D --name-only --format= <ref>` 一次给出
 * 该 ref 历史上被删过的全部路径 —— 之后全是内存里的 Set 查询。
 *
 * 判据没变（仍然是「这个路径是不是被删掉了」），只是问法批量化。
 */
export function deletedPathsInRef(
  cache: Map<string, Set<string>>,
  ref: string,
  repoRoot: string,
): Set<string> {
  const hit = cache.get(ref);
  if (hit) return hit;

  const paths = new Set<string>();
  const res = git(
    ['-c', 'core.quotePath=false', 'log', '--diff-filter=D', '--name-only', '--format=', ref],
    repoRoot,
  );
  if (res.ok) {
    for (const line of res.stdout.split('\n')) {
      const p = line.trim();
      if (p) paths.add(p);
    }
  }
  cache.set(ref, paths);
  return paths;
}

/**
 * 核实切片的产物是否已经在目标 ref 上（ADR-071 §3 D1）。
 *
 * 适用场景：**切片没有 `slice/<id>` 分支**，但产物由人直接提交到了
 * 目标分支。此时合并是空操作 —— 产物已经在那儿了。
 *
 * 判据是**写集路径**：切片自己声明的产物清单。
 * 这是「无分支」情形下唯一还在的证据（没有基点、没有分支、没有 diff）。
 *
 * 逐条路径核实：
 * - 路径在目标 ref 上**存在** → 该条已就位
 * - 路径在目标 ref 上**不存在**，但它在历史上**被删过** → 视为
 *   「该路径已被删除」，也算已就位（搬迁类切片）
 * - 路径在目标 ref 上**不存在**，历史上也没删过 → 缺失（未合入）
 *
 * @returns 缺失的路径清单。空数组 = 产物已全部就位。
 */
export function verifyArtifactsInRef(
  writes: string[],
  ref: string,
  repoRoot: string,
): { missing: string[]; satisfied: string[] } {
  return verifyArtifactsWithTree(writes, ref, repoRoot, new Map());
}

/**
 * 核实产物是否在目标 ref 上 —— **走缓存的 ref 树**（批量版）。
 *
 * ── 为什么要有这个 ──────────────────────────────────────────────────────
 *
 * 逐条路径一次 `git ls-tree` 在真实仓库里是几百次子进程启动
 * （99 片 × 5 条写集），`zelto next` 实测跑 **60 多秒**。
 *
 * 这里改成：**一次 `ls-tree` 拿到整个 ref 的文件树**，
 * 之后所有路径查询都是内存里的 Set 查找。
 *
 * @param treeCache 按 ref 缓存的文件树（同一轮里同一 ref 只查一次）
 */
export function verifyArtifactsWithTree(
  writes: string[],
  ref: string,
  repoRoot: string,
  treeCache: Map<string, RefTree>,
  deletedCache: Map<string, Set<string>> = new Map(),
): { missing: string[]; satisfied: string[] } {
  const missing: string[] = [];
  const satisfied: string[] = [];

  // glob 写集无法逐个核实 —— 保守地认为它「已就位」，
  // 否则所有带 glob 写集的切片都会卡在这里（而 glob 写集的
  // 实际内容由运行时守卫逐写判定管着，见 C9）。
  const concrete = writes
    .map((raw) => raw.trim())
    .filter((p) => p && !p.includes('*') && !p.includes('?'));

  if (concrete.length === 0) {
    for (const raw of writes) {
      const p = raw.trim();
      if (p) satisfied.push(p);
    }
    return { missing, satisfied };
  }

  const tree = refTree(treeCache, ref, repoRoot);
  const deleted = deletedPathsInRef(deletedCache, ref, repoRoot);

  for (const path of concrete) {
    if (tree.files.has(path)) {
      satisfied.push(path);
      continue;
    }
    // 目录写集：看这个目录在目标 ref 上有没有内容
    if (path.endsWith('/') && tree.dirs.has(path)) {
      satisfied.push(path);
      continue;
    }

    // 目标 ref 上没有 —— 该路径是不是「已经被删掉了」？
    // 判据：它在目标 ref 的历史上被删除过（批量查一次即可）。
    if (deleted.has(path)) {
      satisfied.push(path);
      continue;
    }

    missing.push(path);
  }

  return { missing, satisfied };
}

/**
 * 工作区里有没有未提交的改动。
 *
 * agent 的产物先落在 worktree 的工作区里，签字不提交它 —— 提交发生在合并前。
 * 所以「分支是否已合入 HEAD」这个判据不足以回答「该不该合」：
 *
 *   切片冻结在基点 C，agent 改完文件但还没提交 → 分支指针仍停在 C，
 *   而 C 通常就是 HEAD。`isMergedIntoHead` 于是说「已合入」，这个切片
 *   从待合并清单里消失 —— 人跑到 `zelto merge` 才看见「没有待合并的切片」。
 *
 * 判据是 git 的真实工作区状态（确定性，C3）。
 *
 * 读不到状态就当作**没有改动** —— 宁可漏报也不误报。
 */
export function worktreeHasChangesAt(worktreePath: string | null): boolean {
  if (!worktreePath) return false;
  if (!existsSync(worktreePath)) return false;
  try {
    const out = execFileSync('git', ['status', '--porcelain'], {
      cwd: worktreePath,
      encoding: 'utf-8',
      timeout: 10_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.trim().length > 0;
  } catch {
    // 读不到状态就不算有改动 —— 宁可漏报也不误报
    return false;
  }
}

// ─── ADR-157：合并期真冲突预演（`git merge-tree --write-tree`）────────────────

/**
 * `git merge-tree --write-tree` 需要 git ≥ 2.38。
 *
 * 2.38 之前只有 `--trivial-merge` 模式，而**那个模式遇到冲突时退出码仍是 0** ——
 * 不检查版本就调 `merge-tree` 的工具，在老 git 上拿到的不是「报错」，
 * 而是**一个自信的「合并是干净的」的错误答案**。
 *
 * 所以版本判据是**硬门槛**，不是「优化项」。
 */
export const MERGE_TREE_MIN_GIT_VERSION = { major: 2, minor: 38 };

/**
 * 解析 `git --version` 的输出，取版本号。
 *
 * 输出形如 `git version 2.49.0.windows.1` —— 取前两段（major.minor），
 * 后缀（`.windows.1`）不参与比较。
 */
function parseGitVersion(stdout: string): { major: number; minor: number } | null {
  const m = /git version (\d+)\.(\d+)/.exec(stdout);
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return null;
  return { major, minor };
}

/**
 * git 版本探测结果 —— **按进程缓存**（同一轮里问一次就够）。
 *
 * 不缓存的话，每次合并每片都要起一个 `git --version` 子进程；
 * 该文件已有 `BranchIndex` / `refTree` 的缓存先例，纪律一致。
 */
let cachedGitVersion: { major: number; minor: number } | null | undefined;

/**
 * **测试用**的版本覆盖 —— 模拟「本机 git 是老版本」。
 *
 * ── 为什么需要它 ──────────────────────────────────────────────────────
 *
 * ADR-157 §6.1 的降级纪律（git < 2.38 → 退回路径级硬拦）必须**可测**。
 * 但降级路径的真值判据是「本机 git 版本够不够」——
 * 开发机上装的 git 通常是**新版**（本机 2.49），于是降级路径
 * 在正常测试运行里**永远走不到**。
 *
 * 那怎么办？两条都不行：
 * - 「装个老 git 再测」—— CI 机器与开发机版本不可控，测试就成了环境彩票；
 * - 「不测降级路径」—— 那条路径就是**没有测试的代码**，
 *   而它恰好是 fail closed 的关键分支（判不了时不能判为安全）。
 *
 * 所以：**版本探测要能被注入**。这不是给生产代码开后门 ——
 * 注入点只在测试里调用，且被测的是「判定逻辑」而非「git 本身的行为」。
 *
 * ⚠️ **只影响版本探测，不影响 `mergeTreePreview` 的真实调用**：
 * 覆盖成老版本后 `gitSupportsMergeTree` 返回 false，
 * `mergeTreePreview` 会**判不了**（不调 merge-tree）——
 * 这正是降级路径要验证的那件事。
 */
let gitVersionOverride: { major: number; minor: number } | null | undefined;

/** 取 git 版本（按进程缓存）。取不到返回 null（= 判不了）。 */
export function gitVersion(repoRoot: string): { major: number; minor: number } | null {
  if (gitVersionOverride !== undefined) return gitVersionOverride;
  if (cachedGitVersion !== undefined) return cachedGitVersion;
  const res = git(['--version'], repoRoot);
  cachedGitVersion = res.ok ? parseGitVersion(res.stdout) : null;
  return cachedGitVersion;
}

/** 重置版本缓存 —— 只给测试用（同一进程里要测不同版本的行为）。 */
export function resetGitVersionCache(): void {
  cachedGitVersion = undefined;
  gitVersionOverride = undefined;
}

/**
 * 覆盖 git 版本探测结果 —— **只给测试用**。
 *
 * @param version 要模拟的版本；传 `null` 表示「模拟判不出来（git 不存在）」
 */
export function setGitVersionForTest(version: { major: number; minor: number } | null): void {
  gitVersionOverride = version;
  cachedGitVersion = undefined;
}

/**
 * 当前 git 是否支持 `merge-tree --write-tree`（≥ 2.38）。
 *
 * 判不出来（git 不存在 / 输出格式不认识）→ **false**。
 *
 * 「判不了」必须落在「不支持」这一侧（fail closed）——
 * ADR-157 §6.1 的降级纪律：判不了 ≠ 判为安全。
 */
export function gitSupportsMergeTree(repoRoot: string): boolean {
  const version = gitVersion(repoRoot);
  if (!version) return false;
  const { major, minor } = MERGE_TREE_MIN_GIT_VERSION;
  if (version.major !== major) return version.major > major;
  return version.minor >= minor;
}

/**
 * 合并预演的结果。
 *
 * 三态是**关键**：干净 / 有冲突 / 判不了。
 * 「判不了」必须与「干净」分开（ADR-033 的同一原则）——
 * 把判不了当成干净，等于把真冲突放行。
 */
export interface MergeTreePreview {
  /** 能不能判（false = git 版本不够 / 命令跑不动 / 退出码非 0、1） */
  determinable: boolean;
  /** 判得出来时：合并是否干净 */
  clean: boolean;
  /** 冲突文件清单（相对仓库根） */
  conflictFiles: string[];
  /** 合并结果的 tree OID（git 写进对象库的那个） */
  treeOid: string | null;
  /** 判不出来时的原因（人可读） */
  reason?: string;
}

/**
 * 合并预演 —— 用 `git merge-tree --write-tree --name-only` 问 git
 * 「这两个 ref 合到一起会不会撞」。
 *
 * **不碰**工作区、索引与 ref（只往对象库写一个不可达的 tree 对象），
 * 是纯只读预演（C3：确定性、不调模型、不触网）。
 *
 * 退出码语义：
 * - **0** → 干净，stdout 第一行是合并结果的 tree OID；
 * - **1** → 有冲突，stdout 第一行是 tree OID，其后每行是冲突文件名；
 * - **其它** → git 自己都跑不动（典型 128 = 无共同祖先）→ **判不了**。
 *
 * ⚠️ `--name-only` 与 `--write-tree` **同在 git 2.38 引入**（不是 2.40）——
 * 核对过 git 官方文档与 2.38 release notes。
 */
export function mergeTreePreview(
  targetTip: string,
  sliceTip: string,
  repoRoot: string,
): MergeTreePreview {
  if (!gitSupportsMergeTree(repoRoot)) {
    return {
      determinable: false,
      clean: false,
      conflictFiles: [],
      treeOid: null,
      reason:
        `git 版本低于 ${MERGE_TREE_MIN_GIT_VERSION.major}.${MERGE_TREE_MIN_GIT_VERSION.minor}，` +
        `merge-tree --write-tree 不可用（老版本只有 --trivial-merge，遇到冲突退出码仍是 0）`,
    };
  }

  // 两个 tip 必须都真实存在 —— 否则**判不了**。
  //
  // 为什么必须先查：`git merge-tree` 遇到一个**不存在**的对象时，
  // 退出码是 **1**（`not something we can merge`）——
  // 与「有冲突」的退出码**一模一样**。
  // 不先查就会把「ref 不存在」误判成「合出来会撞」，
  // 而 ADR-158 的 `merge-conflict` 码是**要人去解冲突**的 ——
  // 让人去解一个根本不存在的冲突，比误报更糟（ADR-157 §6.1 的 fail closed：
  // 判不了就不能落到「有冲突」这一侧）。
  if (!commitExists(targetTip, repoRoot) || !commitExists(sliceTip, repoRoot)) {
    return {
      determinable: false,
      clean: false,
      conflictFiles: [],
      treeOid: null,
      reason: 'merge-tree 的输入 ref 不存在（拿不到 tip）',
    };
  }

  const res = gitWithExitCode(
    [
      '-c',
      'core.quotePath=false',
      'merge-tree',
      '--write-tree',
      '--name-only',
      targetTip,
      sliceTip,
    ],
    repoRoot,
  );

  // 退出码取不到 → 判不了
  if (res.exitCode === null) {
    return {
      determinable: false,
      clean: false,
      conflictFiles: [],
      treeOid: null,
      reason: res.stderr.trim() || 'merge-tree 未能执行',
    };
  }

  if (res.exitCode !== 0 && res.exitCode !== 1) {
    // git 拒绝合并（无共同祖先等）—— 判不了，不是「干净」
    return {
      determinable: false,
      clean: false,
      conflictFiles: [],
      treeOid: null,
      reason: res.stderr.trim() || `merge-tree 退出码 ${res.exitCode}`,
    };
  }

  // 输出格式（ADR-157 §7.1）：
  //   第一行 = tree OID
  //   其后 = 冲突文件名（--name-only 形态，每行一个）
  // 末段可能还有信息行（`Auto-merging …` / `CONFLICT (content): …`）
  const lines = res.stdout.split('\n');
  const treeOid = lines[0]?.trim() || null;

  const conflictFiles: string[] = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    // 信息行不是文件名 —— 判据：信息行以 `Auto-merging ` / `CONFLICT ` 开头
    if (line.startsWith('Auto-merging ') || line.startsWith('CONFLICT ')) continue;
    conflictFiles.push(line);
  }

  return {
    determinable: true,
    clean: res.exitCode === 0,
    conflictFiles,
    treeOid,
  };
}

// ─── 归因：这个区间里这些路径被改过吗（ADR-173）──────────────────────────────

/**
 * 「版本分支相对主干**改没改过**某些路径」的三态结论。
 *
 * - `changed`：至少有一个路径在这个区间里被版本改过
 * - `untouched`：所有路径都判过，没有一个被版本改过
 * - `undeterminable`：锚点不可信 / git 查询失败 → **判不了**
 *
 * 三态而不是布尔（ADR-033 / ADR-156 / ADR-157 的同一原则）：
 * 「没改过」与「判不了」必须分得开。调用方一律把 `undeterminable` 当
 * `own`（拦）处理，绝不落到「放行」那一侧。
 */
export type RangeChangeVerdict = 'changed' | 'untouched' | 'undeterminable';

export interface RangeChangeResult {
  verdict: RangeChangeVerdict;
  /** 判定成立时，在这个区间里被改过的路径（verdict = changed 时非空） */
  changedPaths: string[];
  /** 判不了时的原因（给人看） */
  reason: string | null;
}

/**
 * 路径 `paths` 在 `<versionTip> ^<trunkTip>` 这个区间里**被改过吗**。
 *
 * ── 判据 ────────────────────────────────────────────────────────────────
 *
 * 一次 `git log --no-merges --name-only --format= -z --no-renames`：
 * 区间内的**非合并提交**改了哪些路径。命中任一 `paths` → `changed`。
 *
 * ── 为什么排除合并提交（实测 nimrtc-v14 v6，2026-12-11 复核）──────────────
 *
 * 不排除的话，`git rev-list a672607a ^866a26f5 -- src/core/src/plugin_registry.cpp`
 * 返回 1 个提交 —— 但那个提交是 `69865c1a`「Merge branch 'main' into version/v6」，
 * 它只是把**主干的 blob** 带进版本分支：该合并的这份文件与它的第二父（主干侧）
 * **完全相同**（blob 都是 `210652e0`）。
 *
 * 合并提交「碰过」一个文件不等于**这个版本改过**它。把它算成改过，
 * 主干继承来的偏离就永远判不成 `inherited` —— 本 ADR 的判据形同虚设。
 * 非合并提交是版本自己的工作；合并把它带来，那是「继承」的通道。
 *
 * ── 为什么不直接信锚点 ──────────────────────────────────────────────────
 *
 * `trunkTip` 必须是**交付/验收当时钉住**的主干 tip，事后重跑也用同一个钉值。
 * 拿移动的 `^main` 或现算的 `merge-base` 会 fail open：
 * 版本一旦并入主干，`merge-base` 就塌到版本 tip 自己，区间变空，
 * **所有偏离都被判成 inherited**（等于把门拆了）。
 *
 * 判据只依赖两个**提交 id**，与今天的 `main` 在哪无关。
 *
 * @param paths 要判的路径（仓库相对、posix 分隔）。空数组 → `undeterminable`
 *              （没有证据可判，不能当成「没改过」）。
 * @param dirtyPaths 工作树里**有未提交改动**的路径（可选）。
 *              归因比较的是两个提交；若这些文件还有未提交改动，
 *              「提交没改过它」不等于「这个版本没改过它」→ 判 `undeterminable`。
 */
export function rangeChangedPaths(
  versionTip: string,
  trunkTip: string,
  paths: string[],
  repoRoot: string,
  dirtyPaths?: ReadonlySet<string>,
): RangeChangeResult {
  if (paths.length === 0) {
    return {
      verdict: 'undeterminable',
      changedPaths: [],
      reason: '没有可判定的文件（偏离不带产生文件）',
    };
  }
  // 有未提交改动 → 提交区间回答不了「谁改的」，判不了（调用方按 own 处理）。
  const dirty = dirtyPaths ? paths.filter((p) => dirtyPaths.has(p)) : [];
  if (dirty.length > 0) {
    return {
      verdict: 'undeterminable',
      changedPaths: [],
      reason: `工作树里还有未提交改动（${dirty.slice(0, 3).join(', ')}${dirty.length > 3 ? ' …' : ''}）`,
    };
  }
  // 锚点必须都真实存在。否则 git 报 "bad revision"（退出码 128），
  // 而「判不了」不能与「没改过」混为一谈。
  if (!commitExists(versionTip, repoRoot) || !commitExists(trunkTip, repoRoot)) {
    return {
      verdict: 'undeterminable',
      changedPaths: [],
      reason: `锚点不可信：${!commitExists(versionTip, repoRoot) ? versionTip : trunkTip} 不是一个有效提交`,
    };
  }

  const res = git(
    [
      '-c',
      'core.quotePath=false',
      'log',
      '--no-merges',
      '--name-only',
      '--format=',
      '-z',
      '--no-renames',
      versionTip,
      `^${trunkTip}`,
      '--',
      ...paths.map((p) => `:(literal)${p}`),
    ],
    repoRoot,
  );
  if (!res.ok) {
    return {
      verdict: 'undeterminable',
      changedPaths: [],
      reason: res.stderr.trim() || 'git log 执行失败',
    };
  }

  const touched = new Set(res.stdout.split('\0').filter(Boolean));
  const changedPaths = paths.filter((p) => touched.has(p)).sort();
  return {
    verdict: changedPaths.length > 0 ? 'changed' : 'untouched',
    changedPaths,
    reason: null,
  };
}
