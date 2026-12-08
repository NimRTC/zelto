// ADR-126：分支上的「产物证据」—— 「这片做完了」能不能在版本分支上查证
//
// 病灶（实测 nimrtc-v14，2026-11-26）：
//
//   ADR-114 给计划对照加了 `onBranch` 一列（切片**状态文件**是否已提交进
//   所属分支）。但 `.zelto/` 整体在 `.gitignore` 里 —— 状态文件**永远不会**
//   进版本分支。于是这列**恒为 0**：v1/v2/v3/v4 全部是 0，
//   没有信息量，却占着一个看起来很权威的位置。
//
//   更糟的是它给出的是一个**误导性**的结论：
//   「分支上完成 0 / 盘上完成 10」读起来像「这版什么都没做完」，
//   而真相是「这版的产物**就在**分支上，只是状态文件没进 git」。
//
// 判据（ADR-126）：
//
//   **产物证据** = 该切片 id 出现在版本分支的提交历史里，
//   以 `Refs-Slice: <id>` trailer 标记（AGENTS.md 规定的提交约定）。
//
//   为什么用 trailer 而不是「提交里改了哪些文件」：
//   - trailer 是**显式**的 —— 「这个提交属于哪一片」由提交者声明，
//     不靠猜文件路径（写集之外的改动会污染文件推断）；
//   - 一个片可能有多个提交（实现 + 测试 + 文档）—— trailer 全部相同，
//     「这一片在分支上」= 分支历史里出现过这个 trailer；
//   - 它**不依赖 `.zelto/` 是否进 git** —— 正好绕开上面那个死结。
//
// 口径（三态，与 ADR-114 同形）：
//   - `true`  = 这一片在**所属版本的分支**上出现过 trailer
//   - `false` = 分支上查不到（片还没合进去 / 合错了分支 / 没合）
//   - `null`  = 拿不到证据（不是 git 仓库 / 读分支失败）
//
// 「所属版本的分支」从版本计划算（ADR-121 的归属解析）——
// 不是「当前 HEAD」，也不是「哪个分支上有就在哪」：
// 归属错了要暴露出来，不能靠「哪儿有算哪儿」把错位藏起来。
//
// C1: 状态只落在文件里（这里只读 git）
// C2: core 零第三方依赖（只用 node:child_process）
// C3: 判定确定性（只读 git，纯计算）

import { spawn } from 'node:child_process';

// ZD-076：产物证据的判据必须是**一份**，不是两份。
//
// 病灶（实测 nimrtc-zelto `version/v7` / `version/v8`，2026-12-04）：
//   驾驶舱上几乎所有切片都显示「⚠ 仅在盘上 / 尚未合并」——
//   **6/6 是假阴性**：产物全都在分支上、且已经是 `main` 的祖先。
//
// 根因：产物证据只扫 `Refs-Slice:` trailer，而 trailer 在**提交那一刻**
// 就可能已经丢了 ——
//
//   - `feat(r5-ladder-split): slice approved`  ← zelto 的提交约定（标题）
//   - `v2: SVT-AV1 -> dav1d round trip + …`    ← 人工提交的收尾提交
//
// 两者都**没有** trailer。写集审计（`core/sched/audit.ts`）认这两种形态
// （`declaredSliceIds()`），产物证据却不认 —— 于是同一个事实，
// 两个模块各有一份判据，方向是「审计放行 / 证据否定」。
//
// 修法：**收敛成一份** —— 直接复用 `declaredSliceIds()`。
// 它是纯函数、不碰 git、不落状态，符合 core/ 的 C1/C2/C3。
import { declaredSliceIds } from '../sched/audit.js';

/**
 * 「分支上查不到」的**原因**。
 *
 * ── 为什么要有这个 ──────────────────────────────────────────────────────
 *
 * 病灶（实测 nimrtc，2026-12-04）：驾驶舱上三片 v8 切片
 * （`v4-production-readiness` / `v3-dav1d-default-posture` /
 * `v2-svt-av1-roundtrip`）的产物证据一律显示「⚠ 分支上查不到」。
 *
 * 但这三个「查不到」是**三种不同的事**，扁平成一个 false 就把人引向
 * 错误的行动：
 *
 * | 原因 | 事实 | 人该做什么 |
 * |---|---|---|
 * | `not-merged-yet` | 切片还没合并，产物确实不在分支上 | **什么都不用做** —— 正常推进 |
 * | `branch-missing` | 所属版本分支根本不存在 | 要**先建分支** —— 不然产物没地方落 |
 * | `misplaced` | 产物在别的分支上（归属错位） | 要**查归属** —— 产物可能已经做完 |
 *
 * 第一种是常态（切片在跑，还没合），把它报成告警，会让人以为出了问题。
 * 第三种是真正要查的病，把它混在第一种里，就会一直没人管。
 *
 * 与 ADR-114/ADR-126 的口径一致：**拿不到证据说「未知」，不说「没有」**。
 */
export type ArtifactMissReason =
  /** 切片还没合并进所属分支 —— 产物确实还不在分支上（正常） */
  | 'not-merged-yet'
  /** 所属版本分支不存在 —— 产物没有落点 */
  | 'branch-missing'
  /** 分支在，但这一片的产物提交查不到，且祖先分支上也没有 */
  | 'misplaced'
  /** 拿不到证据（不是 git 仓库 / git 失败） */
  | 'unknown';

/** 一个切片在分支上的产物证据。 */
export interface SliceArtifactEvidence {
  /** 这一片在所属分支上有没有产物（null = 不知道） */
  onBranch: boolean | null;
  /** 命中的提交（短哈希）—— 没有则 null */
  commit: string | null;
  /** 命中提交的信息首行 —— 没有则 null */
  subject: string | null;
  /**
   * 这一片的产物是不是在**所属分支的祖先**上（null = 不知道）。
   *
   * 「不在所属分支上、但在它的祖先上」= 这一片**已经**随祖先版本进入了本版，
   * 只是本版没有自己的 trailer 提交。栈式版本里绝大多数片都是这种形态 ——
   * `onBranch=false` 单独读会得出「这版没做」的假结论，必须并排展示。
   */
  ancestorOnBranch: boolean | null;
  /** 祖先分支上的命中提交（短哈希）—— 没有则 null */
  ancestorCommit: string | null;
  /**
   * 查不到时的**原因**（`onBranch === true` 时为 null）。
   *
   * 这是 Fix 2 的核心：把一个扁平的 false 拆成三种可行动的事实。
   * 判定顺序（先判「更基本的」）：
   *
   * 1. `branch-missing` —— 所属版本分支不存在 → 产物没有落点
   * 2. `not-merged-yet` —— 分支在，但这一片还没合并（切片分支也没有）
   *    → 正常推进，不需要人管
   * 3. `misplaced` —— 分支在、这一片也在别的分支上（切片分支存在，
   *    但产物没落到所属分支）→ 归属错位，要查
   */
  missReason: ArtifactMissReason | null;
}

/** 探针（注入以便测试）。 */
export interface ArtifactEvidenceProbe {
  /**
   * 这个分支上，带 `Refs-Slice: <sliceId>` trailer 的提交。
   * 读不到（不是 git 仓库 / git 失败）返回 null。
   */
  findSliceCommits(
    dir: string,
    branch: string,
    sliceIds: string[],
    memo?: ArtifactGitMemo,
  ): Promise<Map<string, { hash: string; subject: string }> | null>;
  /**
   * **别的**分支上，带 trailer 的提交（用于判定 `misplaced` 归属错位）。
   *
   * 范围：**其它版本分支 + 主干**（不含本分支、不含本分支的祖先分支、
   * 不含 `slice/*` 切片分支）。
   *
   * 不含 `slice/*` 是刻意的 —— 切片分支上有产物是**正常**的
   * 「还没合并」（`not-merged-yet`），不是归属错位。
   *
   * 读不到返回 null（= 不知道）。
   */
  findSliceCommitsOnOtherBranches?(
    dir: string,
    branch: string,
    sliceIds: string[],
    memo?: ArtifactGitMemo,
  ): Promise<Map<string, { hash: string; subject: string; fromBranch: string }> | null>;
  /**
   * 这个分支的**祖先分支**上（不含它自己），带 trailer 的提交。
   * 「祖先分支」= 本地 `version/*` 中是本分支祖先、且不是本分支的那些。
   * 读不到返回 null。
   */
  findSliceCommitsOnAncestors(
    dir: string,
    branch: string,
    sliceIds: string[],
    memo?: ArtifactGitMemo,
  ): Promise<Map<string, { hash: string; subject: string; fromBranch: string }> | null>;
  /**
   * 这个分支**存不存在**（null = 不知道）。
   *
   * Fix 2 新增：用来区分「所属版本分支根本不存在」（`branch-missing`）
   * 与「分支在、但这一片还没合并」（`not-merged-yet`）。
   *
   * **可选** —— 不实现时按 `null`（不知道）处理，判定退回旧行为。
   * 这样已有测试的假探针不必跟着改。
   */
  branchExists?(dir: string, branch: string, memo?: ArtifactGitMemo): Promise<boolean | null>;
}

const GIT_TIMEOUT_MS = 8000;

/**
 * git 调用备忘 —— **一轮判定里问过的 git 事实不再问第二次**。
 *
 * 病灶（实测本仓库 2026-11-27）：`/api/plan-coverage` 一次要 spawn
 * **63 个 git 进程**、耗时 **68 秒**（机器满载时更久）。拆开看：
 *
 *   25 × `rev-parse --is-inside-work-tree`   ← 全是**同一个目录**
 *   10 × `rev-parse --verify version/v2^{commit}`
 *    7 × `for-each-ref refs/heads/version/`  ← 全是**同一个目录**
 *    6 × `log <branch> --format=…trailers`
 *
 * 为什么重复这么多：`planCoverage` 对**每个版本的每个版本**分别问一次
 * 「这个分支在不在」「哪些分支是它的祖先」「祖先上有哪些 trailer」——
 * 而答案**只取决于目录和分支名**，跟「问的是第几片」毫无关系。
 *
 * 于是同一轮的 4 个版本把同样的问题问了 4 遍（`findSliceCommits` 与
 * `findSliceCommitsOnAncestors` 又各问一遍）。
 *
 * 这个备忘**只在一轮判定内有效**（由调用方创建、传进来）：
 * 跨轮复用会让「分支状态变了」看不到 —— 那就是拿过期事实说新话。
 *
 * 判据没变：git 事实还是 git 事实，只是**同一轮里问一次**。
 */
export class ArtifactGitMemo {
  private readonly seen = new Map<string, Promise<{ ok: boolean; stdout: string }>>();

  /**
   * 跑一条 git 命令；同一轮里 `(cwd, args)` 相同就复用上一次的结果。
   *
   * 并发也复用 —— 两个调用同时问同一件事时，**共用同一个进程**
   * （否则会同时抢 index.lock —— 那会把「读」变成偶发的失败）。
   */
  run(
    cwd: string,
    args: string[],
    budgetMs: number = GIT_TIMEOUT_MS,
  ): Promise<{ ok: boolean; stdout: string }> {
    const key = `${cwd}\0${args.join('\0')}`;
    const hit = this.seen.get(key);
    if (hit) return hit;
    const p = execAsync(args, cwd, budgetMs);
    this.seen.set(key, p);
    return p;
  }
}

const execAsync = (
  args: string[],
  cwd: string,
  budgetMs: number,
): Promise<{ ok: boolean; stdout: string }> =>
  new Promise((resolve) => {
    let out = '';
    let settled = false;
    let child: ReturnType<typeof spawn> | null = null;
    const timer = setTimeout(() => {
      try {
        child?.kill();
      } catch {
        /* 已经退了 */
      }
      if (!settled) {
        settled = true;
        resolve({ ok: false, stdout: '' });
      }
    }, budgetMs);
    timer.unref?.();
    const done = (r: { ok: boolean; stdout: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    try {
      child = spawn('git', args, {
        cwd,
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      });
      child.stdout?.setEncoding('utf-8');
      child.stdout?.on('data', (chunk: string) => {
        out += chunk;
      });
      child.on('error', () => done({ ok: false, stdout: '' }));
      child.on('close', (code) => done({ ok: code === 0, stdout: out }));
    } catch {
      done({ ok: false, stdout: '' });
    }
  });

/**
 * 默认探针 —— 一次 `git log` 拿全部分支历史里的**切片提交**。
 *
 * 为什么要**一次**拿全量而不是逐片问：
 *   `git log --grep` 逐片问 = N 次进程（实测 nimrtc-v14 一次 30–200ms，
 *   25 片就是几秒）。一次 `git log` + 格式化输出
 *   一次读全量，几十毫秒。
 *
 * ── ZD-076：格式串从「只取 trailer」改成「取整个提交信息」─────────────
 *
 * 原来：`--format=%H%x00%s%x00%(trailers:key=Refs-Slice,valueonly)`
 *   → 只拿 trailer 的**值**。人/agent 手动提交的提交没有 trailer
 *     → 产物证据把它判成「这片没做」（假阴性）。
 *
 * 现在：`--format=%x1e%H%x00%B`
 *   → `%B` 是**整个提交信息**（标题 + 正文 + trailer），
 *     交给 `declaredSliceIds()` 判 —— 它认 trailer，也认
 *     `feat(<id>): slice approved` / `Merge slice <id>` 标题约定。
 *
 * **记录分隔符为什么是 `\x1e`（RS）**：
 *   `%B` 是**多行**的。按行拆会碎掉（一条提交的第一行与第二行
 *   会被当成两条记录）。`\x1e`（ASCII Record Separator）在提交信息里
 *   不会出现，且 git 的 `%x1e` 能安全地嵌进 `--format`。
 *   字段分隔用 `\x00`（NUL）—— 与 `core/sched/audit.ts` 的
 *   `sliceCommits()` 同一套约定（`%H%x00%B%x00%x00`）。
 */
const parseSliceCommits = (
  stdout: string,
  wanted: Set<string>,
  found: Map<string, { hash: string; subject: string }> = new Map(),
): Map<string, { hash: string; subject: string }> => {
  for (const record of stdout.split('\x1e')) {
    if (!record.trim()) continue;
    const sep = record.indexOf('\0');
    if (sep < 0) continue;
    const hash = record.slice(0, sep).trim();
    const body = record.slice(sep + 1);
    if (!hash) continue;
    // 判据只有一份：`declaredSliceIds()` —— trailer **或** 标题约定。
    // 精确匹配：`v1-a` 不会命中 `v1-ab`。
    for (const id of declaredSliceIds(body)) {
      if (!wanted.has(id)) continue;
      // 取**最新**的那个提交（git log 是新→旧，第一次命中就是最新的）
      if (!found.has(id)) {
        found.set(id, { hash: hash.slice(0, 8), subject: body.split('\n', 1)[0].trim() });
      }
    }
  }
  return found;
};

/**
 * `git log` 的格式串 —— 一次全量读出所有切片提交。
 *
 * `%x1e` 记录分隔（一条提交一整段）· `%H` 完整哈希 · `%x00` 字段分隔 ·
 * `%B` 整个提交信息。
 */
const SLICE_COMMIT_LOG_FORMAT = '--format=%x1e%H%x00%B';

/**
 * 这些 id 的命中提交里，哪些**已经在 `branch` 的祖先版本分支上**。
 *
 * 判定方式与 `findSliceCommitsOnAncestors` 相同（本地 `version/*` 中
 * 是 `branch` 祖先的分支），但按**提交**判而不是按分支 tip 判 ——
 * 祖先分支上较新的提交（`--not` 能排除）与较旧的提交（只能这样排除）都要对上。
 * 读不到返回 null。
 */
const ancestorsContaining = async (
  dir: string,
  branch: string,
  sliceIds: string[],
  memo?: ArtifactGitMemo,
): Promise<Set<string> | null> => {
  const run = memo
    ? (args: string[], budgetMs: number) => memo.run(dir, args, budgetMs)
    : (args: string[], budgetMs: number) => execAsync(args, dir, budgetMs);
  const refs = await run(
    ['for-each-ref', '--format=%(refname:short)', 'refs/heads/version/'],
    GIT_TIMEOUT_MS,
  );
  if (!refs.ok) return null;
  const ancestors: string[] = [];
  for (const ref of refs.stdout
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)) {
    if (ref === branch) continue;
    const a = await run(['merge-base', '--is-ancestor', ref, branch], GIT_TIMEOUT_MS);
    if (a.ok) ancestors.push(ref);
  }
  if (ancestors.length === 0) return new Set();
  const log = await run(['log', ...ancestors, SLICE_COMMIT_LOG_FORMAT], GIT_TIMEOUT_MS * 3);
  if (!log.ok) return null;
  return new Set(parseSliceCommits(log.stdout, new Set(sliceIds)).keys());
};

/**
 * 默认探针 —— 一次 `git log` 拿全部分支历史里的 trailer。
 *
 * 为什么要**一次**拿全量而不是逐片问：
 *   `git log --grep` 逐片问 = N 次进程（实测 nimrtc-v14 一次 30–200ms，
 *   25 片就是几秒）。一次 `git log` + 格式化成 `%H%x00%s%x00%(trailers…)`
 *   一次读全量，几十毫秒。
 */
export const defaultArtifactProbe: ArtifactEvidenceProbe = {
  /**
   * 这个分支存不存在。
   *
   * Fix 2：用来区分「分支根本不存在」（`branch-missing`）与
   * 「分支在、但这一片还没合并」（`not-merged-yet`）。
   *
   * 查**本地与远端**（`refs/heads/` + `refs/remotes/`）——
   * 只查本地会把「分支只存在于远端」误判成「分支不存在」。
   * 那是 Fix 1 修的同一个病灶。
   */
  async branchExists(dir, branch, memo) {
    const run = memo
      ? (args: string[], budgetMs: number) => memo.run(dir, args, budgetMs)
      : (args: string[], budgetMs: number) => execAsync(args, dir, budgetMs);
    const inside = await run(['rev-parse', '--is-inside-work-tree'], GIT_TIMEOUT_MS);
    if (!inside.ok || inside.stdout.trim() !== 'true') return null;
    const local = await run(
      ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`],
      GIT_TIMEOUT_MS,
    );
    if (local.ok) return true;
    const remote = await run(
      ['rev-parse', '--verify', `refs/remotes/${branch}^{commit}`],
      GIT_TIMEOUT_MS,
    );
    if (remote.ok) return true;
    // 显式加 `refs/remotes/` 前缀查不到时，再试裸名字 ——
    // 裸名字能解析到 tag 或别的命名空间（如 `refs/tags/`）。
    // 但要要求它解析成 **commit**，否则 rev-parse 会退化成「当文件名试」。
    const bare = await run(['rev-parse', '--verify', `${branch}^{commit}`], GIT_TIMEOUT_MS);
    return bare.ok;
  },

  async findSliceCommits(dir, branch, sliceIds, memo) {
    if (sliceIds.length === 0) return new Map();
    const run = memo
      ? (args: string[], budgetMs: number) => memo.run(dir, args, budgetMs)
      : (args: string[], budgetMs: number) => execAsync(args, dir, budgetMs);
    const inside = await run(['rev-parse', '--is-inside-work-tree'], GIT_TIMEOUT_MS);
    if (!inside.ok || inside.stdout.trim() !== 'true') return null;

    // 分支不存在（还没建 / 已删）→ 拿不到证据，不说「不在」
    const branchExists = await run(['rev-parse', '--verify', `${branch}^{commit}`], GIT_TIMEOUT_MS);
    if (!branchExists.ok) return null;

    const log = await run(['log', branch, SLICE_COMMIT_LOG_FORMAT], GIT_TIMEOUT_MS * 3);
    if (!log.ok) return null;

    // 先解析全量，再看每个 id 的**首个**提交是不是本版自己的（祖先带来的不算）——
    // 用 `--not <ancestors>` 会让同一 id 的「本版提交比祖先提交旧」时落到祖先去，
    // 判错归属。这里逐 id 判定：首个命中提交若已在本分支祖先上，就不算本版产物。
    const all = parseSliceCommits(log.stdout, new Set(sliceIds));
    if (all.size === 0) return new Map();
    const ancHas = await ancestorsContaining(dir, branch, [...all.keys()], memo);
    const found = new Map<string, { hash: string; subject: string }>();
    for (const [id, hit] of all) {
      if (ancHas === null) return null;
      if (!ancHas.has(id)) found.set(id, { hash: hit.hash, subject: hit.subject });
    }
    return found;
  },

  /**
   * **别的**分支上的产物提交 —— 用来判定 `misplaced`（归属错位）。
   *
   * 范围：**其它版本分支 + 主干**。
   *
   * 刻意**不含**：
   * - 本分支自己（那是 `onBranch` 的事）；
   * - 本分支的祖先分支（那是 `ancestorOnBranch` 的事 —— 属正常形态）；
   * - `slice/*` 切片分支（切片分支上有产物 = 还没合并，是**正常**的，
   *   报成 `misplaced` 会把常态说成病）。
   *
   * 读不到返回 null（= 不知道，不猜）。
   */
  async findSliceCommitsOnOtherBranches(dir, branch, sliceIds, memo) {
    if (sliceIds.length === 0) return new Map();
    const run = memo
      ? (args: string[], budgetMs: number) => memo.run(dir, args, budgetMs)
      : (args: string[], budgetMs: number) => execAsync(args, dir, budgetMs);
    const inside = await run(['rev-parse', '--is-inside-work-tree'], GIT_TIMEOUT_MS);
    if (!inside.ok || inside.stdout.trim() !== 'true') return null;

    // 本分支的祖先分支要排除掉 —— 它们属于「随祖先并入」，不是错位。
    const ancRefs = await run(
      ['for-each-ref', '--format=%(refname:short)', 'refs/heads/version/'],
      GIT_TIMEOUT_MS,
    );
    const ancestorBranches = new Set<string>();
    if (ancRefs.ok) {
      for (const ref of ancRefs.stdout
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean)) {
        if (ref === branch) continue;
        const a = await run(['merge-base', '--is-ancestor', ref, branch], GIT_TIMEOUT_MS);
        if (a.ok) ancestorBranches.add(ref);
      }
    }

    // 候选：其它版本分支 + 主干
    const candidates: string[] = [];
    if (ancRefs.ok) {
      for (const ref of ancRefs.stdout
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean)) {
        if (ref === branch) continue;
        if (ancestorBranches.has(ref)) continue;
        candidates.push(ref);
      }
    }
    const mainRef = await run(
      ['rev-parse', '--verify', 'refs/heads/main^{commit}'],
      GIT_TIMEOUT_MS,
    );
    if (mainRef.ok && mainRef.stdout.trim() && !candidates.includes('main')) {
      // 主干若是本分支的祖先 → 它上面的产物属于「随祖先并入」，
      // 不是错位 —— 排除掉。
      const mainIsAncestor = await run(
        ['merge-base', '--is-ancestor', 'main', branch],
        GIT_TIMEOUT_MS,
      );
      if (!mainIsAncestor.ok) candidates.push('main');
    }
    if (candidates.length === 0) return new Map();

    const log = await run(['log', ...candidates, SLICE_COMMIT_LOG_FORMAT], GIT_TIMEOUT_MS * 3);
    if (!log.ok) return null;

    const found = new Map<string, { hash: string; subject: string; fromBranch: string }>();
    // `git log A B` 交错输出 —— 同一个提交可能命中多个分支，
    // 取**第一个**（最新）的即可，来源分支名用候选里最短的那个（稳定）。
    const fromBranch = [...candidates].sort((a, b) => a.length - b.length)[0];
    for (const [id, hit] of parseSliceCommits(log.stdout, new Set(sliceIds))) {
      found.set(id, { ...hit, fromBranch });
    }
    return found;
  },

  async findSliceCommitsOnAncestors(dir, branch, sliceIds, memo) {
    if (sliceIds.length === 0) return new Map();
    const run = memo
      ? (args: string[], budgetMs: number) => memo.run(dir, args, budgetMs)
      : (args: string[], budgetMs: number) => execAsync(args, dir, budgetMs);
    const inside = await run(['rev-parse', '--is-inside-work-tree'], GIT_TIMEOUT_MS);
    if (!inside.ok || inside.stdout.trim() !== 'true') return null;
    const branchExists = await run(['rev-parse', '--verify', `${branch}^{commit}`], GIT_TIMEOUT_MS);
    if (!branchExists.ok) return null;

    // 本地 version/* 分支里，是本分支祖先且不是本分支本身的那些
    const refs = await run(
      ['for-each-ref', '--format=%(refname:short)', 'refs/heads/version/'],
      GIT_TIMEOUT_MS,
    );
    if (!refs.ok) return null;
    const ancestors: string[] = [];
    for (const ref of refs.stdout
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean)) {
      if (ref === branch) continue;
      const a = await run(['merge-base', '--is-ancestor', ref, branch], GIT_TIMEOUT_MS);
      if (a.ok) ancestors.push(ref);
    }
    if (ancestors.length === 0) return new Map();

    const log = await run(['log', branch, SLICE_COMMIT_LOG_FORMAT], GIT_TIMEOUT_MS * 3);
    if (!log.ok) return null;
    // `--not <ancestors>`：只看「本分支有、祖先没有」的提交 —— 一个 trailer
    // 若只在祖先分支上，它就不是本版自己的产物，交给 ancestorOnBranch 那列。
    const hits = parseSliceCommits(log.stdout, new Set(sliceIds));
    // 同一提交可能同时挂在多个祖先分支上 —— 取分支名最短的那个（version/v1 < version/v10 的边界情况）
    const fromBranch = [...ancestors].sort((a, b) => a.length - b.length)[0];
    const found = new Map<string, { hash: string; subject: string; fromBranch: string }>();
    for (const [id, hit] of hits) found.set(id, { ...hit, fromBranch });
    return found;
  },
};

/**
 * 给一批切片行补上「产物证据」。
 *
 * @param dir 问 git 的目录（仓库根）
 * @param branch 所属版本的分支名（如 `version/v1`）
 * @param rows 要标注的行（每行带 `id`）
 */
export async function annotateArtifactEvidence<T extends { id: string }>(
  dir: string,
  branch: string,
  rows: T[],
  probe: ArtifactEvidenceProbe = defaultArtifactProbe,
): Promise<Array<T & SliceArtifactEvidence>> {
  const ids = rows.map((r) => r.id);
  const found = await probe.findSliceCommits(dir, branch, ids);
  if (found === null) {
    return rows.map((row) => ({
      ...row,
      onBranch: null,
      commit: null,
      subject: null,
      ancestorOnBranch: null,
      ancestorCommit: null,
      missReason: 'unknown',
    }));
  }
  const missing = ids.filter((id) => !found.has(id));
  let onAncestors: Map<string, { hash: string; subject: string }> | null = new Map();
  if (missing.length > 0) {
    onAncestors = (await probe.findSliceCommitsOnAncestors(dir, branch, missing)) ?? null;
  }

  // ── Fix 2：查不到时，说清「为什么查不到」 ────────────────────────────
  //
  // 所属版本分支存不存在，只问一次（不是每片一次）。
  // 探针没实现 `branchExists` 时按「不知道」处理 —— 判定退回旧行为。
  const branchPresent = probe.branchExists ? await probe.branchExists(dir, branch) : null;

  // ── `misplaced` 判定：产物在**别的分支**上吗 ─────────────────────────
  //
  // 只有「查不到」的那些片才需要问（问一次，覆盖整批）。
  // 探针没实现这一项 → `undefined`（**没查**，不是「查了没查到」）。
  let onOtherBranch: Set<string> | null | undefined;
  if (missing.length > 0 && probe.findSliceCommitsOnOtherBranches) {
    const others = await probe.findSliceCommitsOnOtherBranches(dir, branch, missing);
    onOtherBranch = others === null ? null : new Set(others.keys());
  }

  return rows.map((row) => {
    const hit = found.get(row.id);
    const anc = hit ? undefined : onAncestors?.get(row.id);
    const onBranch = hit !== undefined;
    const onAncestor = onAncestors === null ? null : anc !== undefined;
    const commitHash = hit?.hash ?? null;
    const commitSubject = hit?.subject ?? null;
    const ancestorHash = anc?.hash ?? null;
    // 有产物（或在祖先上）→ 不是「查不到」这回事
    if (onBranch || onAncestor) {
      return {
        ...row,
        onBranch,
        commit: commitHash,
        subject: commitSubject,
        ancestorOnBranch: onAncestor,
        ancestorCommit: ancestorHash,
        missReason: null,
      };
    }
    return {
      ...row,
      onBranch,
      commit: commitHash,
      subject: commitSubject,
      ancestorOnBranch: onAncestor,
      ancestorCommit: ancestorHash,
      missReason: artifactMissReason({
        artifactOnBranch: false,
        artifactOnAncestor: false,
        branchPresent,
        ancKnown: onAncestors !== null,
        onOtherBranch:
          onOtherBranch === undefined
            ? undefined
            : onOtherBranch === null
              ? null
              : onOtherBranch.has(row.id),
      }),
    };
  });
}

/**
 * 「查不到」的原因 —— **全仓唯一真源**（Fix 2 收口，2026-12-08）。
 *
 * ── 为什么收口 ────────────────────────────────────────────────────────
 *
 * 这套判据此前有**两份实现**：
 *
 * | 位置 | 形状 |
 * |---|---|
 * | `core/project/artifact-evidence.ts` 的 `missReasonFor` | `(branchPresent, onAncestors)` |
 * | `adapters/web/api.ts` 的 `artifactMissReasonFor` | `({artifactOnBranch, artifactOnAncestor, branchPresent, ancKnown})` |
 *
 * 两份**判据漂移**：对 `{artifactOnBranch: null, branchPresent: false}`，
 * core 判 `branch-missing`（先判分支），web 判 `unknown`（先判 null）。
 * 同一个仓库、同一个切片、同一时刻，**两个界面给出两个不同的结论**。
 *
 * 这正是 ADR-126 §「拿不到证据说「未知」，不说「没有」」的纪律被
 * 两份实现各自解释的结果 —— 纪律是对的，**副本**是错的。
 *
 * **修法**：判定只留**一份**（本函数），CLI 与 Web 都调它（C3）。
 *
 * ── 判定顺序 ──────────────────────────────────────────────────────────
 *
 * 顺序本身就是语义：**先判「更基本的」**。
 *
 * 1. 产物在所属分支上 / 在祖先分支上 → **不是「查不到」**（`null`）
 * 2. 所属版本分支**根本不存在** → `branch-missing`（产物没有落点，要先建分支）
 * 3. 祖先分支的证据**拿不到** → `unknown`（连祖先都查不了）
 * 4. 分支存不存在**都不知道** → `unknown`（不敢断言「还没合并」——
 *    拿不知道的事实说话，违反 ADR-081 的口径）
 * 5. 产物在**别的分支**上 → `misplaced`（归属错位，要查）
 * 6. 其余 → `not-merged-yet`（还没合并，正常推进，不用管）
 */
export interface ArtifactMissReasonInput {
  /** 产物在所属分支上吗（null = 不知道） */
  artifactOnBranch: boolean | null;
  /** 产物在祖先分支上吗（null = 不知道） */
  artifactOnAncestor: boolean | null;
  /** 所属版本分支存不存在（null = 不知道） */
  branchPresent: boolean | null;
  /** 祖先分支上的证据拿没拿到（false = 拿不到） */
  ancKnown: boolean;
  /**
   * 产物在**别的分支**上吗。
   *
   * - `true` → `misplaced`（归属错位）。
   * - `false` → 产物确实不在任何别的分支上 → `not-merged-yet`。
   * - `null` → **查了但查不到** → 退回报 `unknown`（不猜）。
   * - `undefined` → **没查**（调用方不具备这个探针）→ 跳过这条判定，
   *   落回 `not-merged-yet`。
   *
   * `null` 与 `undefined` 的区别很重要：前者是「查了、拿不到证据」
   * （此时断言「还没合并」是拿不知道的事实说话），后者是「压根没查这项」
   * （此时不该凭空把结论降级成 `unknown` —— 那是**能力缺失**，
   * 不是**证据缺失**，把它报成 `unknown` 会让整个界面变成一片未知）。
   */
  onOtherBranch?: boolean | null;
}

export function artifactMissReason(input: ArtifactMissReasonInput): ArtifactMissReason | null {
  // 有产物（或在祖先上）→ 没有「查不到」这回事
  if (input.artifactOnBranch === true) return null;
  if (input.artifactOnAncestor === true) return null;
  // 所属版本分支根本不存在 → 产物没有落点（要先建分支）
  //
  // **这一条要排在「拿不到证据」之前** —— 分支不存在是**更基本**的
  // 事实：连落点都没有，「产物在不在」这个问题就没有意义。
  //
  // （旧的两份实现在这里分叉过 —— core 排前面、web 排后面，
  //   于是 `{artifactOnBranch: null, branchPresent: false}`
  //   在两个界面上给出两个不同的码。）
  if (input.branchPresent === false) return 'branch-missing';
  // 拿不到证据 → 说「未知」，不说「没有」（ADR-081 的口径）
  if (input.artifactOnBranch === null) return 'unknown';
  // 祖先分支的证据拿不到 → 连祖先都查不了，不知道
  if (!input.ancKnown) return 'unknown';
  // 分支存不存在都不知道 → 不敢断言「还没合并」（拿不知道的事实说话）
  if (input.branchPresent === null) return 'unknown';
  // 产物在别的分支上 → 归属错位（要查产物实际落在哪）
  if (input.onOtherBranch === true) return 'misplaced';
  // 别的分支**查了但查不到证据** → 不知道（不敢断言「还在别的分支上」，
  // 也不敢断言「没合」—— 两头都不能肯定，就只能说不知道）
  //
  // `undefined`（压根没查这一项）**不**落到这里 —— 那是能力缺失，
  // 不是证据缺失，断言「unknown」会把结论凭空降级。
  if (input.onOtherBranch === null) return 'unknown';
  // 分支在、祖先上也没有、别的分支上也没有 → 产物确实还不在所属分支上（正常推进）
  return 'not-merged-yet';
}

/** 同步版 —— 测试用（不做真 I/O 时用假探针）。 */
export function annotateArtifactEvidenceSync<T extends { id: string }>(
  rows: T[],
  found: Map<string, { hash: string; subject: string }> | null,
  onAncestors: Map<string, { hash: string; subject: string }> | null = new Map(),
  branchPresent: boolean | null = null,
  onOtherBranch: Set<string> | null | undefined = undefined,
): Array<T & SliceArtifactEvidence> {
  return rows.map((row) => {
    if (found === null) {
      return {
        ...row,
        onBranch: null,
        commit: null,
        subject: null,
        ancestorOnBranch: null,
        ancestorCommit: null,
        missReason: 'unknown',
      };
    }
    const hit = found.get(row.id);
    const anc = hit ? undefined : onAncestors?.get(row.id);
    const onBranch = hit !== undefined;
    const onAncestor = onAncestors === null ? null : anc !== undefined;
    const commitHash = hit?.hash ?? null;
    const commitSubject = hit?.subject ?? null;
    const ancestorHash = anc?.hash ?? null;
    if (onBranch || onAncestor) {
      return {
        ...row,
        onBranch,
        commit: commitHash,
        subject: commitSubject,
        ancestorOnBranch: onAncestor,
        ancestorCommit: ancestorHash,
        missReason: null,
      };
    }
    return {
      ...row,
      onBranch,
      commit: commitHash,
      subject: commitSubject,
      ancestorOnBranch: onAncestor,
      ancestorCommit: ancestorHash,
      missReason: artifactMissReason({
        artifactOnBranch: false,
        artifactOnAncestor: false,
        branchPresent,
        ancKnown: onAncestors !== null,
        onOtherBranch:
          onOtherBranch === undefined
            ? undefined
            : onOtherBranch === null
              ? null
              : onOtherBranch.has(row.id),
      }),
    };
  });
}

/** 给「命中提交」拼一句人话 —— 给界面用。 */
export function describeArtifactHit(
  hit: { commit: string | null; subject: string | null } | null,
): string {
  if (!hit?.commit) return '查不到产物提交';
  return hit.subject ? `${hit.commit} ${hit.subject}` : hit.commit;
}
