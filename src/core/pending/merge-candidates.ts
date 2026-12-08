// 待合并候选的判定 —— CLI 与 Web 驾驶舱共用
//
// 为什么从 `cli/commands/merge-runner.ts` 搬进 core：
//
// 「这片还合不合并」这个判据里藏着 **D-74 的整个教训**：
//
//   1. 判据是**事件 + git 事实双证**，不是「产物在不在目标上」
//      （ADR-071 那条判据一旦产物落地就永远成立 → 已交付的切片被反复列为「待合并」）；
//   2. 目标要**按切片自己的归属**比 —— 合进 `version/v1` ≠ 合进 `main`；
//   3. 「分支已合入但 worktree 还有未提交产物」→ 仍然**该合**
//      （产物在合并前才提交）。
//
// 这套判据复杂且易错 —— 留在 CLI 层，Web 驾驶舱要显示「待合并」时
// 只能再写一份，写歪了就会出现「CLI 说已合、驾驶舱说待合」。
//
// C3：只读文件与 git，不调模型、不触网。
// C2：core/ 内，不依赖 adapters/。

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { EventStream } from '../events/stream.js';
import {
  type BranchIndex,
  buildBranchIndex,
  git,
  isBranchMergedIntoRef,
  isMergedIntoRef,
  type RefTree,
  resolveBranchRef,
  verifyArtifactsWithTree,
  worktreeHasChangesAt,
} from '../git/facts.js';
import type { SliceStore } from '../slice/store.js';
import {
  planVersionTagName,
  readVersionPlans,
  resolveSliceOwnership,
  type SliceOwnership,
} from '../version/branch.js';

/** 一个待合并候选的切片信息。 */
export interface MergeCandidate {
  id: string;
  /** 分支名，通常为 `slice/<id>` */
  branch: string;
  /** 切片冻结时的基点 commit */
  baseCommit: string | null;
  /** 写集路径 */
  writes: string[];
  /** 是否是「产物已在目标分支」的空操作合并（ADR-071） */
  noop: boolean;
}

/**
 * 一个切片**真正该落的地方**（ADR-056 + 交付状态）。
 *
 * 为什么不能只按「切片归属哪个版本分支」判：
 *
 * 版本分支是**可变的**，交付之后会被删掉（`zelto version cleanup` 之后
 * 手工清理，或 `version ship` 之后无人再留）。而切片归属解析出来的
 * `version/vN` 在那时候**已经不存在了** —— 于是「产物在不在目标上」
 * 永远查不到（`git ls-tree refs/heads/version/vN` 直接失败），
 * 已经交付的切片被反复列为「待合并」。
 *
 * 落点必须**跟着交付状态走**：
 *
 * | 版本状态 | 落点 | 理由 |
 * |---|---|---|
 * | `delivered` | 主干（HEAD） | 这一版已经合入主干 —— 产物该在主干上 |
 * | `integrated` / `in_progress` | 版本分支 | 还没进主干，产物该在版本分支上 |
 * | 版本分支已删 | 该版本的 tag | tag 是这一版的**不可变锚点**（D6-C） |
 *
 * 判据全部来自 git 事实与版本计划文件 —— 不猜（C3）。
 */
export interface EffectiveTarget {
  /** 落点分支名；null = 主干 */
  branch: string | null;
  /**
   * 事件里 `target` 字段该比对的值。
   *
   * 这是「这次合并记到哪个目标上」—— 即**版本分支**（或无归属时的主干）。
   * 不是落点：合进 `version/v1` 的切片，事件里记的就是 `version/v1`，
   * 哪怕它后来随版本 ship 进了主干（合进版本分支 ≠ 合进主干，D-74）。
   */
  eventLabel: string;
  /** 主 ref —— 核实「产物在不在落点上」用这个 */
  ref: string;
  /** 全部相关 ref（可达性判定 + 产物核实用） */
  refs: string[];
  /**
   * 所属版本**已经交付**（已 ship 进主干）了吗？
   *
   * 已交付的切片**没有分支可合** —— 分支早随版本 ship 走了，
   * 产物也已经在主干上。「合并它」不是人能做的事。
   */
  delivered: boolean;
}

/** 收集待合并候选所需的依赖（注入 —— core/ 不认识全局单例）。 */
export interface MergeCandidateSource {
  store: SliceStore;
  events: EventStream;
  /** 仓库根（跑 git 用） */
  repoRoot: string;
  /** 切片的 worktree 绝对路径；没有则 null */
  worktreePath(sliceId: string): string | null;
  /** 切片分支名 */
  branchFor(sliceId: string): string;
  /** 版本计划目录（`.zelto/versions`）—— 归属解析用 */
  versionsDir: string;
  /** `.zelto` 根目录 —— 签字请求（locks）在这里 */
  zeltoDir: string;
}

/** 合并目标（ADR-056 §3.3）。缺省 = 主仓 HEAD。 */
export interface MergeTarget {
  /** 目标分支名；null = 主仓当前检出的分支 */
  branch: string | null;
  /** 目标工作目录 */
  dir: string;
}

/**
 * 收集所有「已签字但尚未合入目标分支」的切片。
 *
 * 判据（全部来自文件与 git，不含内存状态）：
 * - 存在已批准的签字请求（`.zelto/locks/sign-*.json`，status=approved）
 * - **没有合过**（事件流 + git 事实双证，见 `alreadyLandedIn`）
 * - 该分支尚未合入目标分支，**或者** worktree 里还有未提交的产物
 *
 * @param target 合并目标。缺省 = 主仓 HEAD —— 改造前的行为。
 */
export async function collectMergeCandidates(
  source: MergeCandidateSource,
  target?: MergeTarget,
  /** 预建好的分支索引 —— 复用同一轮里已问过的 git 事实，省一次往返 */
  branchIndex?: BranchIndex,
): Promise<MergeCandidate[]> {
  const approved = await listApprovedSignRequests(source);
  const candidates: MergeCandidate[] = [];

  // ── 一次性把 git 事实问清 ──────────────────────────────────────
  //
  // 真实仓库里有上百个已批准的签字请求。逐片问 git
  // （分支存不存在 / 合没合进目标 / 产物在不在树上）
  // = 几百次子进程启动 —— 实测 `zelto next` 要跑 60 多秒，
  // Web 驾驶舱的待办接口直接超时。
  //
  // 现在：**一次 `for-each-ref` + 每个 ref 一次 `branch --merged`
  // + 每个 ref 一次 `ls-tree`** 答完全部问题，
  // 之后全是内存查询。判据没变（仍然是 git 事实），只是问法批量化。
  const index = branchIndex ?? buildBranchIndex(source.repoRoot);
  const treeCache = new Map<string, RefTree>();
  const deletedCache = new Map<string, Set<string>>();
  const reachableCache = new Map<string, Set<string>>();

  for (const req of approved) {
    const branch = source.branchFor(req.sliceId);

    // ── D-74：合过的切片不再列为候选 ──────────────────────────
    //
    // 落点跟着**交付状态**走（已交付 → 主干；未交付 → 版本分支/它的 tag），
    // 否则已交付的切片会被反复列为「待合并」（实测 2026-11-30）。
    const effective = resolveEffectiveTargetFor(source, req.sliceId, target);
    if (
      await alreadyLandedIn(
        source,
        req.sliceId,
        effective,
        index,
        treeCache,
        deletedCache,
        reachableCache,
      )
    )
      continue;

    // ── 分支在哪儿？本地优先，没有就看远端跟踪分支 ────────────────────
    //
    // 病灶（实测 nimrtc，2026-12-04）：`origin/slice/r2-fec-ulpfec-flexfec`
    // 在远端存在，**本地分支已被删**。
    //
    // 原来这里只问 `index.branches.has(branch)` —— 那个集合**只有本地分支**。
    // 于是远端独有的切片走 ADR-071 的「没有分支」分支：
    //   产物不在落点上 → 不是候选；
    //   产物在落点上   → 空操作候选。
    // **两种都不是「该合」** —— 切片卡在「已签字、产物在远端、永远合不进主干」。
    //
    // 连带后果：合并执行器里「本地没有就从远端 fetch 下来再合」的那段
    // 是**死代码** —— 候选清单不放行，执行器根本没机会被叫起来。
    //
    // 所以这里问的是「**产物在哪儿**」（本地分支或远端跟踪分支），
    // 不是「有没有**本地**分支可合」。两件事分开：
    //   产物在哪儿   → 这里（本地+远端）
    //   能不能直接合 → 执行器（远端 ref 不可直接合，要先 fetch）
    const branchRef = resolveBranchRef(branch, index, source.repoRoot);

    // ADR-071：**没有分支的切片**也要纳入候选 —— 它可能是
    // 「产物已由人直接提交到目标分支」的切片，合并对它是空操作。
    if (!branchRef) {
      // ── 已交付的版本：它的切片**没有分支可合** ──────────────────
      //
      // 这一版已经 ship 进主干了（ADR-056 §3.5）：版本分支随 ship 走了，
      // 切片分支也早就合完删了。产物在主干上。
      //
      // 「合并它」不是人能做的事 —— 没有分支、产物已在主干。
      // 但只要**产物还在主干上**，判据就永远成立（ADR-071 的老形状），
      // 于是它被反复列为「待合并」，人照着敲只会得到
      // 「走空操作合并」或「产物不在目标分支」。
      //
      // 所以：**产物已在其落点上 → 不是待办**。
      // 这一条只对「已交付」生效 —— 未交付的版本即使产物在版本分支上，
      // 那也说明它合过了（alreadyLandedIn 会先挡掉），
      // 真的没合的切片不会被这里误伤（产物不在落点上）。
      if (effective.delivered) {
        const landed = await isNoopCandidate(
          source,
          req.sliceId,
          effective,
          treeCache,
          deletedCache,
        );
        if (landed) continue;
      }

      // 已经空操作合过一次的不再重复列 —— 否则每次 `zelto merge`
      // 都会把它列一遍（产物一直在目标分支上，判据永远成立）。
      if (await hasNoopMergeEvent(source, req.sliceId)) continue;

      // 空操作判据：**产物已经在这个切片的落点上**。
      //
      // 落点不是「本次收集的默认目标」而是**切片自己的落点** ——
      // 否则合进 `version/v1` 的切片会被按 `main` 判，
      // 在 main 上找不到产物（真的还没合），却被当成「主干的空操作」。
      const noop = await isNoopCandidate(source, req.sliceId, effective, treeCache, deletedCache);
      if (noop) {
        candidates.push({
          id: req.sliceId,
          branch,
          baseCommit: null,
          writes: noop.writes,
          noop: true,
        });
      }
      continue;
    }

    // 分支已合入目标 且 worktree 干净 —— 确实合完了。
    // 分支已合入但 worktree 还有改动 —— 产物没提交，得合。
    //
    // 「合没合入」走**批量索引**（`git branch --merged <ref>` 一次答完），
    // 不再是每片一次 `merge-base --is-ancestor`。
    //
    // 比的是**切片自己的落点**（effective.ref）—— 已交付的切片落点是主干，
    // 未交付的是版本分支。拿「本次收集的默认目标」比会两边都对不上。
    //
    // ⚠️ 远端独有的分支**不在批量索引里**（`branch --merged` 只列本地分支），
    // 所以那一支要单独问一次 `merge-base --is-ancestor`。
    const mergedAlready = effective.branch
      ? isBranchMergedIntoRef(index, branch, effective.ref, target?.dir ?? source.repoRoot) ||
        (branchRef !== branch &&
          isMergedIntoRef(branchRef, effective.ref, target?.dir ?? source.repoRoot))
      : index.mergedIntoHead.has(branch) ||
        (branchRef !== branch &&
          isMergedIntoRef(branchRef, 'HEAD', target?.dir ?? source.repoRoot));
    if (mergedAlready && !worktreeHasChangesAt(source.worktreePath(req.sliceId))) continue;

    let baseCommit: string | null = null;
    let writes: string[] = [];
    try {
      const slice = await source.store.read(req.sliceId);
      baseCommit = slice.baseCommit;
      writes = slice.writes;
    } catch {
      // 切片文件读不到时仍然合并 —— 分支已经带着产物
    }

    candidates.push({ id: req.sliceId, branch, baseCommit, writes, noop: false });
  }

  return candidates;
}

/**
 * 列出状态为 approved 的签字请求（真源是 `.zelto/locks/sign-*.json`）。
 *
 * **按切片去重** —— 一个切片可能有多条 approved 的签字请求
 * （重签、或历史上重复发起过）。逐文件收集会让同一个切片在待办里
 * 出现多次（实测 `v1-sign-review-cli` 出现两次），人点一次就够，
 * 出现两次是噪音。
 *
 * 去重按**签字请求 id 排序取第一条**，保证同一份输入给出同一个结果
 * （可复现 —— 排序不定的话，「取第一条」随目录读序而变）。
 */
/**
 * 读出「已批准的签字请求」对应的切片 id 集合。
 *
 * 直接读 locks 目录 —— core/gate/sign.ts 的 SignManager 需要 events/store，
 * 而这里只需要「已批准的签字请求」这一个事实。
 *
 * **导出**（ADR-147）：合并的签字门（ADR-018 §3.1）要问同一个事实。
 * 两处各读一遍 → 两处可能对不上（一边说签了、一边说没签）。
 */
export async function listApprovedSignRequests(
  source: MergeCandidateSource,
): Promise<Array<{ sliceId: string }>> {
  // 直接读 locks 目录 —— core/gate/sign.ts 的 SignManager 需要 events/store，
  // 而这里只需要「已批准的签字请求」这一个事实。
  const dir = join(source.zeltoDir, 'locks');
  if (!existsSync(dir)) return [];
  const bySlice = new Map<string, string>();
  for (const f of readdirSync(dir)) {
    if (!f.startsWith('sign-') || !f.endsWith('.json')) continue;
    try {
      const raw = readFileSync(join(dir, f), 'utf-8');
      const d = JSON.parse(raw.replace(/^\uFEFF/, '')) as {
        id?: string;
        status?: string;
        sliceId?: string;
      };
      if (d?.status !== 'approved') continue;
      if (typeof d.sliceId !== 'string' || !d.sliceId) continue;
      const id = typeof d.id === 'string' && d.id ? d.id : f;
      const seen = bySlice.get(d.sliceId);
      if (seen === undefined || id < seen) bySlice.set(d.sliceId, id);
    } catch {
      // 读不出就跳过（不猜）
    }
  }
  return [...bySlice.keys()].map((sliceId) => ({ sliceId }));
}

/**
 * 这个切片的**落点**（EffectiveTarget）—— 产物该在哪个 ref 上。
 *
 * ── 为什么落点要跟着**交付状态**走 ─────────────────────────────────
 *
 * 归属解析只回答「这片属于哪一版」，不回答「这一版现在到哪一步了」。
 * 而这两件事合起来才决定落点：
 *
 *   version/v1 还在 + 这一版还没合入主干 → 落点是 `version/v1`
 *   version/v1 还在 + 这一版已经合入主干 → 落点是**主干**（产物该在主干上）
 *   version/v1 删了 + 这一版还没合入主干 → 落点是**这一版的 tag**
 *     （tag 是这一版的不可变锚点，D6-C —— 分支可删，锚点不可删）
 *
 * 判据全部来自 git 事实与版本计划文件 —— 不猜（C3）。
 *
 * @param target 显式指定的目标（`--target`）—— 人的显式意图最高，直接用。
 */
export function resolveEffectiveTargetFor(
  source: MergeCandidateSource,
  sliceId: string,
  target?: MergeTarget,
): EffectiveTarget {
  const slice = storeSyncRead(source, sliceId);
  let ownership: SliceOwnership | null = null;
  try {
    ownership = resolveSliceOwnership(sliceId, {
      versionsDir: source.versionsDir,
      specPath: slice?.spec.path ?? null,
    });
  } catch {
    // 归属解析不出来 → 兜底主干（与历史事件里缺 `target` 的写法对齐）。
    ownership = null;
  }

  // 显式 `--target` → 按它判，不多问。
  if (target?.branch) {
    const branchRef = `refs/heads/${target.branch}`;
    return {
      branch: target.branch,
      eventLabel: target.branch,
      ref: branchRef,
      refs: [branchRef, ...tagRefsOf(source, ownership)],
      delivered: false,
    };
  }

  // 无版本归属 → 落点是主干当前分支。
  if (ownership?.kind !== 'version') {
    return {
      branch: null,
      eventLabel: 'main',
      ref: 'HEAD',
      refs: ['HEAD'],
      delivered: false,
    };
  }

  const versionBranch = ownership.branch;
  const branchRef = `refs/heads/${versionBranch}`;
  const tagRef = versionTagRefFor(source, ownership.planId, ownership.version);

  // 这一版已经合入主干了吗？按版本计划里的状态判 —— 那是交付状态的权威记录。
  const versionStatus = versionStatusOf(source, ownership.planId, ownership.version);

  // ── 已交付：这一版的产物已经在主干上了 ──────────────────────────
  //
  // 「合进版本分支」与「合进主干」是两件事（D-74）：
  // 切片合进 `version/v1` 时事件记的 `target` 是 `version/v1`，
  // 哪怕后来这一版 ship 进了主干 —— 事件说的是**那次合并**。
  //
  // 所以事件比对仍按 `version/v1` 比（D-74 不变），
  // 但**落点**（产物该在哪）是主干 —— 那一版已经 ship 过了。
  if (versionStatus === 'delivered') {
    return {
      branch: null,
      eventLabel: versionBranch,
      ref: 'HEAD',
      refs: ['HEAD', branchRef, ...(tagRef ? [tagRef] : [])],
      delivered: true,
    };
  }

  // 还没交付：落点是版本分支；分支若已不存在，退到这一版的 tag。
  if (refExists(branchRef, source.repoRoot)) {
    return {
      branch: versionBranch,
      eventLabel: versionBranch,
      ref: branchRef,
      refs: [branchRef, ...(tagRef ? [tagRef] : [])],
      delivered: false,
    };
  }

  // 版本分支没了 —— tag 是这一版的不可变锚点（D6-C）。
  if (tagRef && refExists(tagRef, source.repoRoot)) {
    return {
      branch: versionBranch,
      eventLabel: versionBranch,
      ref: tagRef,
      refs: [tagRef, branchRef],
      delivered: false,
    };
  }

  // 版本分支与 tag 都不在：无从判定落点 —— 按「还没进主干」处理，
  // 落点仍记版本分支（事件比对时用它）。
  return {
    branch: versionBranch,
    eventLabel: versionBranch,
    ref: branchRef,
    refs: [branchRef, ...(tagRef ? [tagRef] : [])],
    delivered: false,
  };
}

/** 这个版本的 tag ref（读不到归属或版本 → null）。 */
function tagRefsOf(source: MergeCandidateSource, ownership: SliceOwnership | null): string[] {
  if (ownership?.kind !== 'version') return [];
  const tagRef = versionTagRefFor(source, ownership.planId, ownership.version);
  return tagRef ? [tagRef] : [];
}

/** 这个版本在计划里的状态（读不到 → null = 不知道）。 */
function versionStatusOf(
  source: MergeCandidateSource,
  planId: string,
  version: string,
): string | null {
  try {
    const plan = readVersionPlans(source.versionsDir).find((p) => p.id === planId);
    return plan?.versions.find((v) => v.version === version)?.status ?? null;
  } catch {
    return null;
  }
}

/**
 * 这一版的 tag ref（ADR-110）。
 *
 * 优先用计划里**人显式钉的** `version.tag`，否则按 `plan-<planId>/v<n>` 派生。
 * 与 `zelto version ship` 的算法一致 —— 两处必须算出同一个名字，
 * 否则「交付锚点」与「待合并判据」对不上。
 */
function versionTagRefFor(
  source: MergeCandidateSource,
  planId: string,
  version: string,
): string | null {
  if (!planId || !version) return null;
  try {
    const plan = readVersionPlans(source.versionsDir).find((p) => p.id === planId);
    const v = plan?.versions.find((x) => x.version === version);
    if (!v) return null;
    return `refs/tags/${v.tag ?? planVersionTagName(planId, version)}`;
  } catch {
    return null;
  }
}

/** 这个 ref 存不存在。 */
function refExists(ref: string, repoRoot: string): boolean {
  return git(['rev-parse', '--verify', ref], repoRoot).ok;
}

/** 同步读一个切片（只拿规格路径）。读不到就返回 null。 */
function storeSyncRead(
  source: MergeCandidateSource,
  sliceId: string,
): { spec: { path: string } } | null {
  const path = join(source.store.slicesDir, `${sliceId}.json`);
  if (!existsSync(path)) return null;
  try {
    const raw = readFileSync(path, 'utf-8');
    return JSON.parse(raw.replace(/^\uFEFF/, '')) as { spec: { path: string } };
  } catch {
    return null;
  }
}

/**
 * 这个切片**合过没有**，且产物**确实落在**该落的地方。（D-74 判据）
 *
 * 判据是**事件流**（这个切片合过没有），不是「产物在不在目标上」。
 *
 * 目标要**按切片自己的落点**对齐 —— 合进 `version/v1` 不等于合进 `main`。
 * 事件里记了 `target`，用它比。
 *
 * ── 落点要**跟着交付状态走**（实测 2026-11-30）────────────────────────
 *
 * 原来落点只按「归属哪个版本分支」判。但版本分支是**可变的**：
 * 版本交付进主干之后，那条 `version/vN` 分支往往就被删了。
 * 于是落点解析出来的是一条**不存在的分支** ——
 *
 *   - 事件里的 `target: 'version/v1'` 比不上「版本分支」（标签一致，但分支没了）
 *   - `git ls-tree refs/heads/version/v1` 失败 → 写集核实永远判「缺」
 *
 * 结果：**已交付的切片被反复列为「待合并」**。实测 24 条待合并里
 * 绝大多数是这种 —— 产物早就进了主干，待办却还在叫人去合。
 *
 * 所以落点由 {@link resolveEffectiveTargetFor} 解析：已交付 → 主干；
 * 未交付 → 版本分支（分支没了则退到这一版的 tag）。
 *
 * C4：事件流是追溯的唯一证据载体，这里只读不算新判定。
 */
async function alreadyLandedIn(
  source: MergeCandidateSource,
  sliceId: string,
  effective: EffectiveTarget,
  branchIndex: BranchIndex,
  treeCache: Map<string, RefTree>,
  deletedCache: Map<string, Set<string>>,
  reachableCache: Map<string, Set<string>>,
): Promise<boolean> {
  const history = await mergeHistoryFor(source, sliceId);
  if (history.length === 0) return false; // 从没合过

  // 事件里记的 `target` 是**那次合并**的目标（D-74）：
  // 合进 `version/v1` 的切片记 `version/v1`，哪怕后来这一版 ship 进了主干。
  // 所以事件比对用 eventLabel，不是落点。
  //
  // ── ZD-077：三条判据是「或」关系，不是「短路」关系 ───────────────────
  //
  // 病灶（实测 nimrtc-zelto `r2r5r6r7-plan-status-flip`，2026-12-04）：
  //
  //   事件记的是 `target: 'version/v7'`，而归属解析算出的 `eventLabel`
  //   是 `'main'`（这片**没被登记进任何版本计划** → 落到第 4 级兜底
  //   「合入主干」）。
  //
  //   原来这里写成：
  //     if (h.target !== undefined) {
  //       if (h.target === label) return true;
  //       continue;                    // ← 这里
  //     }
  //     if (h.mergeCommit) { …祖先关系… }
  //
  //   `continue` 把**祖先关系兜底整个跳过了** ——
  //   而 `75ea719f` **就是 `main` 的祖先**，却判成「没合过」。
  //   于是驾驶舱上凭空多出一条假待办「已签字，等着合进目标」。
  //
  // 为什么这不是「偶然」：D-74 的设计**明确承认**
  // 「事件记的 target」与「算出的落点」**必然不等**
  // （合进 `version/v1` 的片，后来这一版 ship 进了主干）。
  // 而祖先关系是**唯一**能跨这个不等成立的判据 ——
  // `continue` 恰好让它永远跑不到。
  //
  // 所以：三条判据并列，都不成立才换下一条历史事件。
  // 祖先关系是**纯 git 事实**（`merge-base --is-ancestor` / `rev-list`），
  // 不猜、不靠写集推断 —— 符合 ADR-079「git 事实，不猜」。
  // 它只会让「已合」判得更准，**不会**把「没合」判成「已合」：
  // 祖先关系为真就意味着那个 commit **确实**在目标分支的历史里。
  const label = effective.eventLabel;
  for (const h of history) {
    // 判据一：事件记的落点与算出的落点一致。
    if (h.target !== undefined && h.target === label) return true;

    // 判据二：mergeCommit 是目标 ref 的祖先（git 事实，不猜）。
    //
    // **这一条必须在「事件记了落点」时也跑** ——
    // D-74 承认两者会不等，而祖先关系是唯一能跨这个不等成立的判据。
    if (h.mergeCommit) {
      if (isAncestorOfAnyRef(h.mergeCommit, effective.refs, source.repoRoot, reachableCache)) {
        return true;
      }
      // mergeCommit 不在目标上 —— 可能是历史重写/rebase 导致的孤儿 commit。
      //
      // 此时**才**用「产物是否在目标 ref 的树上」（写集核实）兜底 ——
      // 而且**只在事件没记落点时**才用：
      //
      // 写集核实是**弱证据**（文件在树上不代表这片合过去了 ——
      // 可能是别的提交带来的）。事件记了落点却对不上时，
      // 说「产物在树上」等于替 git 改判 —— 那正是本缺陷的另一种形态
      // （制造假的「已合」）。所以那种情况下**只**认祖先关系，
      // 判不成「已合」就如实说没合。
      if (h.target === undefined) {
        if (await artifactsPresentOn(source, sliceId, effective, treeCache, deletedCache)) {
          return true;
        }
      }
      continue;
    }

    // 又没落点又没 commit → 只剩空操作事件可作证
    if (h.target === undefined && h.mode === 'noop' && label === 'main') {
      return true;
    }
  }
  void branchIndex;
  return false;
}

/** 这个切片的合并历史（事件流里 `merge.completed` 的关键字段）。 */
async function mergeHistoryFor(
  source: MergeCandidateSource,
  sliceId: string,
): Promise<Array<{ target?: string; mode?: string; mergeCommit?: string }>> {
  const list = await source.events.read(sliceId);
  return list
    .filter((e) => e.type === 'merge.completed')
    .map((e) => ({
      target: typeof e.payload?.target === 'string' ? e.payload.target : undefined,
      mode: typeof e.payload?.mode === 'string' ? e.payload.mode : undefined,
      mergeCommit: typeof e.payload?.mergeCommit === 'string' ? e.payload.mergeCommit : undefined,
    }));
}

/**
 * 切片的写集产物是不是已经在落点的树上。
 *
 * 与 `isNoopCandidate` 同源，但判的是**自己的落点**，
 * 且不要求分支缺失 —— 它是「历史事件 + 孤儿 commit」的降级判据。
 */
async function artifactsPresentOn(
  source: MergeCandidateSource,
  sliceId: string,
  effective: EffectiveTarget,
  treeCache: Map<string, RefTree>,
  deletedCache: Map<string, Set<string>>,
): Promise<boolean> {
  let writes: string[] = [];
  try {
    const slice = await source.store.read(sliceId);
    writes = slice.writes;
  } catch {
    return false;
  }
  if (writes.length === 0) return false;

  const { missing } = verifyArtifactsWithTree(
    writes,
    effective.ref,
    source.repoRoot,
    treeCache,
    deletedCache,
  );
  return missing.length === 0;
}

/**
 * 一个 commit 是不是某些 ref 之一的祖先。
 *
 * ref 用完整 ref 名（`refs/heads/version/v1`、`refs/tags/plan-…/v1`、`HEAD`）。
 *
 * **批量**：用 `git rev-list <ref>` 一次拿到该 ref 能到达的**全部** commit，
 * 之后「是不是祖先」变成一次 Set 查询。
 *
 * 逐条 commit 一次 `merge-base --is-ancestor` 在几十片历史切片上
 * 就是几十次子进程启动（`zelto next` 实测这一项占 8 秒）。
 * 判据没变 —— `rev-list` 的可达性集合与 `merge-base --is-ancestor`
 * 问的是同一件事（C3）。
 *
 * 多个 ref 一起问（落点可能是「版本分支 + 它的 tag」）：缓存 key 用
 * 排序后的 ref 列表，同一组 ref 只查一次。
 */
function isAncestorOfAnyRef(
  commit: string,
  refs: string[],
  repoRoot: string,
  reachableCache: Map<string, Set<string>>,
): boolean {
  const key = refs.join('|');
  let reachable = reachableCache.get(key);
  if (!reachable) {
    reachable = new Set<string>();
    for (const target of refs) {
      const res = git(['-c', 'core.quotePath=false', 'rev-list', target], repoRoot);
      if (!res.ok) continue;
      for (const line of res.stdout.split('\n')) {
        const c = line.trim();
        if (c) reachable.add(c);
      }
    }
    reachableCache.set(key, reachable);
  }
  return reachable.has(commit);
}

/**
 * 这个切片是不是已经空操作合过一次（ADR-071）。
 *
 * 判据：事件流里有 `mode: 'noop'` 的 `merge.completed`。
 *
 * C4：事件流是追溯的唯一证据载体，这里只读不算新判定。
 */
async function hasNoopMergeEvent(source: MergeCandidateSource, sliceId: string): Promise<boolean> {
  const list = await source.events.read(sliceId);
  return list.some((e) => e.type === 'merge.completed' && e.payload?.mode === 'noop');
}

/**
 * 这个没有分支的切片是不是「产物已在落点」的空操作切片（ADR-071）。
 *
 * 判据与 `merge.ts` 的前置守卫同源：**按写集路径核实产物**。
 * 两处必须一致 —— 不一致会出现「不带 id 时列得出来、
 * 带上 id 时说合不了」的分裂。
 *
 * ── 落点按**交付状态**走，不是「本次收集的默认目标」────────────────
 *
 * 这一条是实测 2026-11-30 那批 24 条假待办的病根：
 * 合进 `version/v1` 的切片被按 `main` 核实 —— 在 main 上找不到它的产物
 * （真的还没合进 main），于是判「不是空操作」→ 列成「待合并」。
 * 人照着敲 `zelto merge <id>` → 报「既没有分支，产物也不在目标分支」。
 *
 * 落点必须是**切片自己的落点**：未交付 → 版本分支（分支没了则它的 tag）；
 * 已交付 → 主干。
 */
async function isNoopCandidate(
  source: MergeCandidateSource,
  sliceId: string,
  effective: EffectiveTarget,
  treeCache: Map<string, RefTree> = new Map(),
  deletedCache: Map<string, Set<string>> = new Map(),
): Promise<{ writes: string[] } | null> {
  let writes: string[] = [];
  try {
    const slice = await source.store.read(sliceId);
    writes = slice.writes;
  } catch {
    // 读不到切片 → 没有写集可核实 → 不算空操作
    return null;
  }
  if (writes.length === 0) return null;

  const { missing } = verifyArtifactsWithTree(
    writes,
    effective.ref,
    source.repoRoot,
    treeCache,
    deletedCache,
  );
  if (missing.length > 0) return null;
  return { writes };
}
