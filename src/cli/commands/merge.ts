// zelto merge — 显式合并：签字之后的唯一归并路径
//
// ADR-018：签字只改状态，合并必须显式执行。
// 这里承接原先住在签字路径里的全部合并职责——提交 worktree 产物、
// 生成合并计划、执行、清理 worktree 与分支、按需推送。
//
// ── ADR-147 决策十二：结构化输出 ─────────────────────────────────────
//
// 驾驶舱要能操作合并（ADR-147），而它走的是「拉起 CLI 进程」那条路
// （ADR-086 的 `run` 就是这么做的）。
//
// 但 ADR-086 那条路是**解析人话**（正则捞 task id）——
// 那是权宜之计，本文件不复制它：
//
// 人话是**给人看**的，改文案是常事。驾驶舱若靠正则捞
// 「✅ Merge complete (2 phases, 3 slices)」，CLI 改一次措辞它就瞎了 ——
// 而且是**静默**瞎了（捞不到就当没合，待办里那一条就永远在）。
//
// 所以本文件的 `--json` 给出**稳定的数据契约**：
//   · 结论放在具名字段里（`ok` / `merged` / `conflicts` / `targetBranch`）
//   · 人话收进 `messages` 数组（不丢信息）
//
// See docs/adr-012-parallel-coordination.md §3.7
// See docs/adr-018-no-auto-merge-on-sign.md
// C3: deterministic, no model calls, no network

import { join } from 'node:path';
import { SignManager } from '../../core/gate/sign.js';
import {
  type BranchIndex,
  buildBranchIndex,
  mergeTreePreview,
  resolveBranchRef,
} from '../../core/git/facts.js';
import { parseDependsOnArgs } from '../../core/sched/depgraph.js';
import type { MergePlan } from '../../core/sched/merge.js';
import { formatMergePlan } from '../../core/sched/merge.js';
// ADR-147 决策一：合并计划构建搬进 core —— CLI 与 Web 驾驶舱共用同一份。
// ADR-174 §3.6：合并序预演（纯计算在 core，git 接线在这里）。
import {
  buildMergePlan,
  buildRehearsalSummary,
  formatRehearsalPreview,
  type RehearsalPairResult,
  type RehearsalSummary,
  rehearsalPairsFor,
} from '../../core/sched/merge-plan.js';
// ADR-181 ownership routing
import { classifySliceOwnership } from '../../core/slice/ownership.js';
import {
  AmbiguousOwnershipError,
  branchOfVersion,
  readVersionFromSpec,
  readVersionPlans,
  resolveSliceOwnership,
  type SliceOwnership,
  UnresolvedOwnershipError,
} from '../../core/version/branch.js';
import { parseMergeArgs } from './merge-args.js';
import {
  executeMergePlan,
  type MergeSliceInfo,
  stashBlockingChanges,
  verifyArtifactsInRef,
} from './merge-executor.js';
import { createMergeOutput, type MergeResult, printMergeJson } from './merge-output.js';
import { createRefusalLedger } from './merge-refusals.js';
import {
  cleanupMergedSlices,
  collectMergeCandidates,
  commitPendingWorktrees,
  pushCurrentBranch,
} from './merge-runner.js';
import {
  events,
  inVersionContext,
  register,
  resolveSpecDir,
  store,
  validateVersionLabelArg,
  worktreeManager,
  ZELTO_DIR,
} from './shared.js';

/**
 * 从分支名反查它属于哪个版本。
 *
 * 显式 `--target version/v2` 时用得上 —— 归属解析会回填版本 label，
 * 但显式指定时没有这一步，这里按命名规则反查。
 */
function ownershipVersionOf(branch: string): string | null {
  if (!branch.startsWith('version/')) return null;
  return branch.slice('version/'.length) || null;
}

/**
 * 这个版本是否已经交付（`delivered`）。
 *
 * 为什么 merge 要问这件事：已交付的版本，它的分支与工作目录**已经清理掉了**。
 * 此时报「工作目录不存在，先跑 version start」是错的 —— `version start`
 * 对已交付的版本必然拒绝（`INVALID_STATE`）。判据只读版本计划文件（C3）。
 *
 * ── 为什么不能只看「有没有哪个计划说 v1 已交付」 ──────────────────────
 *
 * 版本号在**多份计划间复用**（实测：v1 在 plan-1796816917341 里是 delivered，
 * 在 plan-1797338362011 里是 integrated）。只要有任一计划说 delivered 就返回
 * true，会把「属于还在集成中的那份计划」的切片也判成熟。所以先按**切片归属**
 * 定位计划：哪份计划里这一版确实含这些切片，就以那份计划的状态为准。
 *
 * 定位不到（切片没登记进计划）才退回「任一计划里该版本已交付」。
 */
function versionIsDelivered(label: string, sliceIds: string[]): boolean {
  const plans = readVersionPlans(join(ZELTO_DIR, 'versions'));
  const wanted = new Set(sliceIds);
  const matching = plans
    .map((p) => p.versions.find((v) => v.version === label))
    .filter((v): v is NonNullable<typeof v> => v !== undefined);
  const owner = matching.find((v) => v.slices.some((s) => wanted.has(s.id)));
  if (owner) return owner.status === 'delivered';
  // 定位不到归属（没给切片 id、或它没登记进计划）→ 必须**保守**：
  // 只有所有同名版本都已交付才算交付。否则「v1 在 A 计划已交付、在 B 计划
  // 还在集成中」会被判成已交付，把真正该去版本分支的合并误导到主干。
  return matching.length > 0 && matching.every((v) => v.status === 'delivered');
}

/**
 * ADR-174 §3.6：合并序预演（只读，不合并任何东西）。
 *
 * 用 `git merge-tree --write-tree` 两两实测切片分支的冲突文件数，
 * 再按冲突升序稳定重排同一阶段内的切片（`buildRehearsalSummary`）。
 * 预演只读 git 对象库（写一个不可达 tree），不碰工作区、索引与 ref。
 *
 * 风险控制（spec）：只在 `merge plan` / `--dry-run` 显式预览时调用；
 * 对总数超过阈值时 `rehearsalPairsFor` 退回相邻对（部分预演）。
 */
async function rehearseMergePlan(
  plan: MergePlan,
  branchIndex: BranchIndex,
  repoRoot: string,
): Promise<RehearsalSummary> {
  const phases = plan.phases.map((p) => p.slices);
  const selection = rehearsalPairsFor(phases);
  const pairs: RehearsalPairResult[] = [];

  for (const [a, b] of selection.pairs) {
    const refA = resolveBranchRef(`slice/${a}`, branchIndex, repoRoot);
    const refB = resolveBranchRef(`slice/${b}`, branchIndex, repoRoot);
    if (!refA || !refB) {
      pairs.push({ a, b, conflictCount: 0, determinable: false, reason: '切片分支不存在' });
      continue;
    }
    const preview = mergeTreePreview(refA, refB, repoRoot);
    pairs.push({
      a,
      b,
      conflictCount: preview.determinable ? preview.conflictFiles.length : 0,
      determinable: preview.determinable,
      reason: preview.determinable ? undefined : preview.reason,
    });
  }

  return buildRehearsalSummary(phases, pairs, selection);
}

/**
 * zelto merge [<id1> <id2> ...] [--strategy <s>] [--target <branch>] [--plan <id>]
 *              [--plan-only] [--dry-run] [--push] [--json]
 * zelto merge plan <id1> [id2 ...] [--json]
 * zelto merge stash <id1> [id2 ...] [--json]
 *
 * Merge orchestration for completed parallel slices.
 *
 * Subcommands:
 *   plan     Show merge plan without executing
 *   stash    暂存挡路的改动（工作区脏时的一键修，ADR-158 决策五）
 *   (default) Execute the merge plan
 *
 * Usage:
 *   zelto merge plan slice-a slice-b
 *   zelto merge slice-a slice-b --strategy merge_commit
 *   zelto merge slice-a slice-b --dry-run
 *   zelto merge                       (合并全部已批准且尚未合入的切片)
 *   zelto merge slice-a --push        (合并后推送当前分支)
 *   zelto merge slice-a --target main (强制合进主干，不走版本分支)
 */
register('merge', async (args) => {
  // ── 参数解析（`merge-args.ts`）────────────────────────────────────
  //
  // 「什么算切片 id」这条判据只有一处，且**能单独测** ——
  // 此前它埋在 800 行闭包深处，改别处都不会注意到它。
  const {
    ids,
    isPlanOnly,
    isStashOnly,
    asJson,
    isDryRun,
    doPush,
    strategyOverride,
    targetOverride,
    planArg,
  } = parseMergeArgs(args);

  // ADR-147 决策十二：JSON 模式收走人话，结论进具名字段。
  const out = createMergeOutput(asJson);
  const say = (t: string) => out.say(t);

  // ── 拒绝记账与呈现（`merge-refusals.ts`）──────────────────────────
  //
  // ADR-158 决策十：**记账与呈现必须分开** ——
  // 记账（`refusals` 数组 + `merge.refused` 事件）**无条件**做；
  // 呈现（人话怎么写、`--json` 怎么打）由各调用点自己决定。
  //
  // 拆出来之后这条纪律是**结构上**的：记账只有 `refuse()` 一处，
  // 呈现只有 `present()` 一处 —— 不靠人记住 17 个拒绝点都写对了。
  //
  // （此前这里还有一个 `_fail()` 辅助函数 —— **被定义但从未调用**。
  //   那是「人话模式也要能记账」的半成品残留，留着会让下一个人
  //   以为有人话路径。）
  const ledger = createRefusalLedger(out, events, asJson);
  const refuse = ledger.refuse;
  const refuseAndPrint = ledger.refuseAndPrint;
  const printRefusals = ledger.render;

  // --depends-on parsing for dependency graph
  const cliDeps = parseDependsOnArgs(args);

  // ── 合并目标解析（ADR-056 §3.2）────────────────────────────────
  //
  // 目标要先算出来 —— 「不带 id 合并全部」的候选收集要用它判
  // 「已合入目标没有」（ADR-056 §3.3）。
  //
  // 四级回退：
  //   1. `--target` 显式指定
  //   2. 版本计划成员扫描
  //   3. 规格 frontmatter 的 `version:` 字段
  //   4. 兜底：合进主仓当前分支（= 改造前的行为，老项目无感）
  //
  // **版本上下文里第 4 条不生效**（ADR-121）：人在版本工作目录里跑 merge、
  // 版本分支明明存在，解析不出归属却静默合主干 —— 那会让
  // 「这一版做完了」变成一句谎话（实测 nimrtc-v14，2026-11-26：
  // 7 个 v1 的切片 + 6 个 v3 的切片就是这样绕过版本分支进的主干）。
  const manager = worktreeManager();

  const versionContext = inVersionContext();

  /**
   * 解析一个切片的归属。显式 `--target` 时直接用它。
   */
  const resolveOwnership = (id: string): SliceOwnership => {
    const slice = slices.get(id);
    return resolveSliceOwnership(id, {
      versionsDir: join(ZELTO_DIR, 'versions'),
      specPath: slice?.spec.path ?? null,
      planId: planArg,
      targetBranch: targetOverride,
      versionContext,
    });
  };

  /**
   * 由目标分支算出合并目标的工作目录与标识。
   */
  const resolveTarget = (
    branch: string | null,
    sliceIds: string[] = ids,
  ): { dir: string; label: string } => {
    if (!branch) return { dir: process.cwd(), label: 'main' };
    // 版本分支 → 版本工作目录
    const label = ownershipVersionOf(branch);
    if (!label) {
      console.error(`❌ 目标分支 "${branch}" 找不到对应的版本，无法定位版本工作目录。`);
      process.exit(1);
    }
    // label 是从**分支名反查**来的（`--target version/<label>`），
    // 不是从版本计划里读的真源 —— 所以它可能压根不是合法 label。
    // 不校验的话，`version/..` 这种目标分支会让工作目录指到 base 之外。
    if (!validateVersionLabelArg(label, { error: (_code, msg) => console.error(`❌ ${msg}`) })) {
      console.error(`   （来自目标分支 "${branch}"）`);
      process.exit(1);
    }
    if (!manager.versionExists(label)) {
      // ── 版本已交付：版本工作目录**本来就该不在了** ────────────────
      //
      // 实测（2026-12-17，adr181-a）：片属于 plan-1796816917341 的 v1，
      // 那一版已 `delivered`（已 ship 进主干），版本分支与工作目录都清理掉了。
      // 原来这里一律说「先跑 zelto version start v1」——
      // 而那条命令对已交付的版本必然报 `INVALID_STATE: already delivered`。
      // 人照着敲，只会撞一条注定失败的命令。
      //
      // 已交付 = 产物该在主干上。所以这里的正确目标是主干：
      // 显式说出来（不静默改主意），再按主干继续走 ——
      // 已合入的切片会在后面走空操作/已合入判据，不会重复合并。
      if (versionIsDelivered(label, sliceIds)) {
        console.error(
          `⚠️  版本 "${label}" 已交付（delivered）—— 它的工作目录与分支已随之清理，这是正常的。`,
        );
        console.error('   已交付的版本，产物该在主干上：合并目标按主干处理。');
        return { dir: process.cwd(), label: 'main' };
      }
      console.error(
        `❌ 版本 "${label}" 的工作目录不存在：${manager.versionRelativePathFor(label)}`,
      );
      console.error(`   先跑 zelto version start ${label} —— 它会建这个目录。`);
      // ZD-055：判不出「外层基准」时要说清前提，否则人以为自己没跑过 start。
      const hint = manager.versionLookupHint(label);
      if (hint) console.error(hint);
      process.exit(1);
    }
    return { dir: manager.versionPathFor(label), label: branch };
  };

  if (ids.length === 0 && !isPlanOnly) {
    // ADR-018 §3.1：不带 id 时合并全部「已批准且尚未合入」的切片。
    //
    // 有 `--target` 时按那个目标判「已合入」（ADR-056 §3.3）；
    // 没有时按主仓 HEAD 判 —— 与改造前一致。
    const explicitTarget = targetOverride && targetOverride !== 'main' && targetOverride !== 'HEAD';
    let candidates: MergeSliceInfo[];

    if (explicitTarget) {
      const target = resolveTarget(targetOverride);
      candidates = await collectMergeCandidates({ branch: targetOverride, dir: target.dir });
    } else {
      candidates = await collectMergeCandidates();
    }

    if (candidates.length === 0) {
      // ADR-158：两种模式都记账（`refusals` + `merge.refused` 事件）。
      out.result.error = '没有待合并的切片（已批准且尚未合入主分支的都合并完了）。';
      return refuseAndPrint('nothing-to-merge', {}, {}, [
        '没有待合并的切片（已批准且尚未合入主分支的都合并完了）。',
        '用法：zelto merge <slice-id> [slice-id ...] [--strategy <s>] [--dry-run] [--push] [--json]',
        '      zelto merge plan <slice-id-1> [slice-id-2 ...] [--json]',
        '      zelto merge stash <slice-id-1> [slice-id-2 ...] [--json]',
      ]);
    }
    say(`待合并的已批准切片：${candidates.map((c) => c.id).join(', ')}`);
    for (const c of candidates) {
      ids.push(c.id);
    }
  }

  if (ids.length === 0) {
    // ADR-158：两种模式都记账。
    out.result.error = '没有要合并的切片。';
    return refuseAndPrint('nothing-to-merge', {}, {}, [
      'Usage: zelto merge plan <slice-id-1> [slice-id-2 ...] [--json]',
      '       zelto merge <slice-id-1> [slice-id-2 ...] [--strategy <s>] [--dry-run] [--push] [--json]',
      '       zelto merge stash <slice-id-1> [slice-id-2 ...] [--json]',
      '',
      'Subcommands:',
      '  plan     Show merge plan without executing',
      '  stash    暂存挡路的改动（工作区脏时的一键修，ADR-158 决策五）',
      '',
      'Strategies: sequential_ff, merge_commit, rebase_onto, manual',
    ]);
  }

  // Read slice data
  const slices = new Map<string, import('../../core/slice/store.js').SliceData>();
  const mergeInfos: MergeSliceInfo[] = [];
  const notFound: string[] = [];

  for (const id of ids) {
    try {
      const slice = await store.read(id);
      slices.set(id, slice);
      mergeInfos.push({
        id,
        branch: `slice/${id}`,
        baseCommit: slice.baseCommit,
        writes: slice.writes,
      });
    } catch {
      notFound.push(id);
    }
  }

  if (notFound.length > 0) {
    // ADR-158：逐片一个码 —— 同一批里每片各自一个码。
    // 两种模式都记账（C4：人话模式也得留痕）。
    for (const id of notFound) {
      await refuse('slice-not-found', { sliceId: id });
    }
    out.result.error = `Slice(s) not found: ${notFound.join(', ')}`;
    if (asJson) {
      printMergeJson(out.result);
    } else {
      printRefusals([`Slice(s) not found: ${notFound.join(', ')}`]);
    }
    return 1;
  }

  // ── `zelto merge stash` —— 工作区脏时的一键修（ADR-158 决策五）────
  //
  // **为什么单独一个子命令而不是 `zelto merge --stash`**：
  // 暂存是**独立的动作**，与「合并」无关 —— 暂存完不一定要马上合。
  // 挂在 `--stash` 上会让人以为「合并时顺便暂存」——
  // 那就变成**自动**改动人的工作区了，走出「显式」这条底线。
  //
  // **为什么放在签字门之前**：暂存**不合并任何东西** ——
  // 它只是把挡路的改动挪开。签字门管的是「能不能合」，
  // 与「能不能挪」无关。把两个不相关的门串在一起，
  // 会让人以为「没签字就不许暂存」—— 而暂存恰恰是**为签字前清场**用的。
  //
  // 驾驶舱的一键修调的就是这个子命令（`/api/merge/stash`）。
  if (isStashOnly) {
    // 目标解析与合并路径**同一份**（`resolveOwnership` + `resolveTarget`）——
    // 不能另写一套：两套解析会算出两个不同的目录，
    // 暂存了 A 目录而合并在 B 目录发生 = 挡路还在，白忙一场。
    let stashBranch: string | null = targetOverride ?? null;
    if (!stashBranch) {
      try {
        stashBranch = resolveOwnership(ids[0]).branch;
      } catch (err) {
        // 解析不出归属 → **停下**（ADR-121 的同一条纪律）。
        //
        // 为什么不静默退回主干：`resolveTarget(null)` 取 `dir = process.cwd()` ——
        // 在版本工作目录里那就是**版本目录**本身。于是「暂存主干」
        // 实际暂存了版本目录 = 暂存了错的地方，人还以为是主仓。
        //
        // 暂存**不合并**任何东西，所以错一步没有「合错分支」那么严重 ——
        // 但它会把人的改动挪到一个不该挪的仓库里。
        // 那还是要停。
        const msg = err instanceof Error ? err.message : String(err);
        out.result.error = msg;
        out.result.ok = false;
        if (asJson) {
          out.err(`❌ ${msg}`);
          printMergeJson(out.result);
        } else {
          console.error(`❌ ${msg}`);
          console.error('   指定目标：zelto merge stash <id> --target <branch>');
        }
        return 1;
      }
    }
    const stashTarget = resolveTarget(stashBranch);
    const targetRef = stashTarget.label === 'main' ? 'HEAD' : `refs/heads/${stashTarget.label}`;
    const candidateRefs = mergeInfos
      .filter((info) => info.noop !== true)
      .map((info) => `refs/heads/${info.branch}`);

    out.result.targetBranch = stashBranch;
    out.result.targetLabel = stashTarget.label;

    const res = stashBlockingChanges({
      targetDir: stashTarget.dir,
      repoRoot: stashTarget.dir,
      targetRef,
      candidateRefs,
    });

    out.result.stashed = res.stashed;
    out.result.leftUntracked = res.leftUntracked;

    if (res.error) {
      out.result.error = res.error;
      out.result.ok = false;
      if (asJson) {
        out.err(`❌ ${res.error}`);
        printMergeJson(out.result);
      } else {
        console.error(`❌ ${res.error}`);
      }
      return 1;
    }

    if (res.stashed.length === 0) {
      out.result.ok = true;
      out.result.reason =
        res.leftUntracked.length > 0
          ? '没有可暂存的改动 —— 挡路的是未跟踪文件，需要人自己处理。'
          : '工作区是干净的，没有要暂存的改动。';
      if (asJson) {
        printMergeJson(out.result);
      } else {
        console.log(out.result.reason);
        if (res.leftUntracked.length > 0) {
          console.log('未跟踪文件（未暂存 —— 它们不挡合并，但可能挡 git 的覆盖检查）：');
          for (const p of res.leftUntracked.slice(0, 10)) console.log(`   - ${p}`);
        }
      }
      return 0;
    }

    out.result.ok = true;
    out.result.reason = `已暂存 ${res.stashed.length} 项挡路的改动。`;
    if (asJson) {
      printMergeJson(out.result);
    } else {
      console.log(`✅ 已暂存 ${res.stashed.length} 项挡路的改动：`);
      for (const p of res.stashed) console.log(`   - ${p}`);
      console.log('   撤销：git stash pop');
      if (res.leftUntracked.length > 0) {
        console.log('未跟踪文件（未暂存）：');
        for (const p of res.leftUntracked.slice(0, 10)) console.log(`   - ${p}`);
      }
    }
    return 0;
  }

  // ── ADR-018 §3.1：签字门 ───────────────────────────────────────────
  //
  // 合并的前提是「这片签过字」。不带 id 的路径靠
  // `collectMergeCandidates` 过滤（它只收 approved 的签字请求），
  // 但**显式给 id 的路径是直连**——只要 id 存在就直接往下走。
  //
  // 实测缺陷 D-6：`zelto merge <id> --plan <plan-id>` 在切片尚未签字时
  // 直接提交并合并了。`--plan` 只是「归属消歧」的透传参数（ADR-056 §3.2），
  // 却被当成了「这条路径已验证过」的信号。
  //
  // 所以这里无条件校验：没有任何一片有 approved 的签字请求 → 拒绝合并。
  // 判据只读 `.zelto/locks/sign-*.json`（文件状态，C1），不调模型（C3）。
  const signManager = new SignManager(ZELTO_DIR, events, store);
  const approvedSigns = await signManager.list('approved');
  const approvedSliceIds = new Set(approvedSigns.map((r) => r.sliceId));

  // ADR-158：把**待签**的签字请求 id 找出来 ——
  // 驾驶舱的「一键解决」要调签字端点，而端点认的是 `signId` 不是 sliceId。
  // 没有待签请求时（片还没发起签字），一键修就**没有对象可指** ——
  // 那时只给命令（`zelto sign <id> --approve`），不给按钮。
  const pendingSigns = await signManager.list('pending');
  const pendingSignIdBySlice = new Map<string, string>();
  for (const r of pendingSigns) {
    if (!pendingSignIdBySlice.has(r.sliceId)) pendingSignIdBySlice.set(r.sliceId, r.id);
  }

  const unapproved = ids.filter((id) => !approvedSliceIds.has(id));
  if (unapproved.length > 0) {
    const lines = [
      '❌ 以下切片没有已批准的签字，不能合并（ADR-018：签字与合并必须分开执行）：',
      ...unapproved.map((id) => `   - ${id}（状态：${slices.get(id)?.state ?? '未知'}）`),
      '',
      '   先签字：zelto sign <id> --approve',
      '   再合并：zelto merge <id>',
    ];
    out.result.slices = ids;
    // ADR-158：**逐片**一个码 —— 同一批里每片各自一个码。
    // 两种模式都记账（C4：人话模式也得留痕）。
    for (const id of unapproved) {
      await refuse('not-signed', { sliceId: id, signId: pendingSignIdBySlice.get(id) });
    }
    out.result.error = '以下切片没有已批准的签字，不能合并。';
    if (asJson) {
      for (const l of lines) out.err(l);
      printMergeJson(out.result);
    } else {
      // ADR-158 决策七：按码渲染（`not-signed` + 逐片）。
      // 上面那组行是**补充上下文**（每片的状态）—— 不取代按码渲染。
      printRefusals(lines);
    }
    return 1;
  }

  // Validate strategy after sign check, before ownership (ADR-158 order: not-signed wins)
  if (strategyOverride) {
    const validStrategies = ['sequential_ff', 'merge_commit', 'rebase_onto', 'manual'];
    if (!validStrategies.includes(strategyOverride)) {
      const msg = `Invalid strategy: "${strategyOverride}". Valid: ${validStrategies.join(', ')}`;
      await refuse('invalid-strategy', { sliceId: ids[0], strategy: strategyOverride });
      out.result.error = msg;
      if (asJson) {
        out.err(msg);
        printMergeJson(out.result);
      } else {
        printRefusals([msg]);
      }
      return 1;
    }
  }

  // ── 合并目标解析（ADR-056 §3.2）────────────────────────────────
  //
  // 每个切片要合进哪里？四级回退：
  //   1. `--target` 显式指定
  //   2. 版本计划成员扫描
  //   3. 规格 frontmatter 的 `version:` 字段
  //   4. 兜底：合进主仓当前分支（= 改造前的行为，老项目无感）
  //
  // 同一个批次里的切片必须合进同一个地方 —— 合到两个分支去，
  // 「版本分支」就名存实亡了。所以这里取**第一个切片的归属**作为
  // 整批的目标，并检查其余切片是否一致。
  const ownerships: SliceOwnership[] = [];
  for (const id of ids) {
    let ownership: SliceOwnership;
    try {
      ownership = resolveOwnership(id);
    } catch (err) {
      if (err instanceof AmbiguousOwnershipError) {
        // ADR-158：两种模式都记账（C4）。
        await refuse('ownership-ambiguous', { sliceId: id });
        out.result.error = err.message;
        if (asJson) {
          out.err(`❌ ${err.message}`);
          printMergeJson(out.result);
        } else {
          // ADR-158 决策七：按码渲染（`ownership-ambiguous`）。
          printRefusals([`❌ ${err.message}`]);
        }
        return 1;
      }
      if (err instanceof UnresolvedOwnershipError) {
        // 版本上下文里解析不出归属 —— **停下**（ADR-121）。
        //
        // 旧行为是兜底合主干：解析不出归属时 `kind='main'`，
        // 而 `resolveTarget(null)` 取 `dir = process.cwd()` ——
        // 在版本工作目录里那就是版本分支本身。
        //
        // 所以**落点碰巧没错**（实测 nimrtc-v14：12 个切片的产物全在
        // `version/v3` 上），**错的是归属**：
        //   - 事件流写 `target=main`，而实际分支是 `version/v3` —— 追溯链说谎
        //   - 计划里 v1 的 7 个切片落在 `version/v3` 上 —— 版本归属被跳过
        //   - 版本状态同步被跳过 —— `version/v1` 上一个 Merge slice 都没有
        //
        // 兜底让这三件事同时「看起来正常」。停下才能让人把归属说清楚。
        const lines = [
          `❌ ${err.message}`,
          '',
          '   这是 ADR-121 的 fail closed：版本上下文里解析不出归属就停下，',
          '   不再静默兜底（那会让「这版做完了」与分支事实对不上）。',
        ];
        // ADR-158：两种模式都记账（C4）。
        await refuse('ownership-unresolved', { sliceId: id });
        out.result.error = err.message;
        if (asJson) {
          for (const l of lines) out.err(l);
          printMergeJson(out.result);
        } else {
          // ADR-158 决策七：按码渲染（`ownership-unresolved`）。
          printRefusals(lines);
        }
        return 1;
      }
      throw err;
    }
    // ADR-181 §4.5: unassigned non-terminal slices must not merge by silent fallback.
    // Explicit --target main is the human-confirmed path for legacy-terminal slices.
    if (!targetOverride) {
      const sl = slices.get(id);
      if (sl) {
        let evts: import('../../core/events/stream.js').EventEnvelope[] | null = null;
        try {
          evts = await events.read(id);
        } catch {
          evts = null;
        }
        const cls = classifySliceOwnership({
          slice: { id: sl.id, state: sl.state, baseline: sl.baseline, delivery: sl.delivery },
          events: evts,
          plans: readVersionPlans(join(ZELTO_DIR, 'versions')),
          specVersion: sl.spec.path ? readVersionFromSpec(join(process.cwd(), sl.spec.path)) : null,
          branchOfVersionFn: branchOfVersion,
        });
        const terminal = sl.state === 'completed' || sl.state === 'abandoned';
        if (cls.category === 'unassigned' && !terminal) {
          const msg = `切片 "${id}" 尚未声明归属（${cls.reason ?? 'unassigned'}），拒绝合并。三条出路：登记计划 / 转 hotfix / 转 standalone，或显式 zelto merge ${id} --target main（仅终态存量）。`;
          await refuse('ownership-unresolved', { sliceId: id });
          out.result.error = msg;
          if (asJson) {
            out.err(`❌ ${msg}`);
            printMergeJson(out.result);
          } else {
            printRefusals([`❌ ${msg}`]);
          }
          return 1;
        }
        if (
          (cls.category === 'hotfix' || cls.category === 'standalone') &&
          cls.branch &&
          cls.branch !== 'main'
        ) {
          ownership = {
            kind: 'version',
            version: cls.branch.replace(/^version\//, ''),
            planId: '',
            branch: cls.branch,
          } as SliceOwnership;
        } else if (
          (cls.category === 'hotfix' || cls.category === 'standalone') &&
          cls.branch === 'main'
        ) {
          ownership = { kind: 'main', branch: null } as SliceOwnership;
        }
      }
    }
    ownerships.push(ownership);
  }

  const firstOwnership = ownerships[0];
  const divergent = ownerships.filter((o) => o.branch !== firstOwnership.branch);
  if (divergent.length > 0) {
    const lines = [
      '❌ 这批切片归属不同的合并目标，不能一次合：',
      ...ids.map((id, i) => `   - ${id} → ${ownerships[i].branch ?? 'main（主干）'}`),
      '',
      '   分开跑：zelto merge <id> --target <branch>',
    ];
    // ADR-158：两种模式都记账（C4）。
    await refuse('target-divergent', { sliceId: ids[0] });
    out.result.error = '这批切片归属不同的合并目标，不能一次合。';
    if (asJson) {
      for (const l of lines) out.err(l);
      printMergeJson(out.result);
    } else {
      // ADR-158 决策七：按码渲染（`target-divergent`）。
      printRefusals(lines);
    }
    return 1;
  }

  const targetBranch = firstOwnership.branch;
  const target = resolveTarget(targetBranch);
  const targetDir = target.dir;
  const targetLabel = target.label;

  out.result.targetBranch = targetBranch;
  out.result.targetLabel = targetLabel;
  out.result.slices = ids;

  // 说出来的必须是**实际**目标：已交付的版本会退回主干（见 resolveTarget），
  // 这时还说「合并目标：version/v1」就是在骗人。
  if (targetLabel !== 'main') {
    const versionLabel = ownershipVersionOf(targetLabel);
    say(
      `合并目标：${targetLabel}（工作目录 ${manager.versionRelativePathFor(versionLabel ?? '')}）`,
    );
  } else if (targetBranch) {
    say(`合并目标：主干（${targetBranch} 已交付，产物已在主干上）`);
  }

  // ── 两条路径的判据对齐（D-11 / ADR-059 §6）────────────────────
  //
  // 不带 id 的路径（`collectMergeCandidates`）会跳过「分支不存在」的切片。
  // 带 id 的路径原先不查 —— 于是同一个切片，两条路径的处置不一致。
  //
  // 而且分支不存在时合并根本无从下手：计划会列出来，
  // 执行阶段才发现合不了 —— 到那时已经跑了 `commitPendingWorktrees`（有副作用）。
  //
  // 所以在这里就拒掉，并说清楚是哪个切片缺分支。
  //
  // ── ADR-071：判据从「分支存在」改成「产物是否已在目标分支」──
  //
  // 有一类切片**天然没有** `slice/<id>` 分支：产物由人直接提交到
  // 目标分支的切片（人自己改了代码、写集撞保护域时 agent 本来也过不了门禁①）。
  //
  // 对这类切片，合并是**空操作** —— 产物已经在目标分支里。
  // 拒绝它等于让人去手工改状态，追溯链断在这里（实测缺陷 D-32）。
  //
  // 但也不能一律放行：「分支不存在就跳过」会让真正合不了的切片
  // 悄悄通过（产物既不在目标分支、又没分支 = 什么都没做）——
  // D-11 刚把「假成功」当严重缺陷修过一轮。
  //
  // 所以：**按写集路径核实产物是否已在目标 ref 上**。
  // 全部就位 → 空操作合并；有任何缺失 → 仍然拒绝。
  const targetRef = targetLabel === 'main' ? 'HEAD' : `refs/heads/${targetLabel}`;
  const noopSlices = new Set<string>();
  // 「分支在哪儿」：本地**或远端跟踪分支**都算（ADR-126 口径）。
  //
  // 病灶（实测 nimrtc，2026-12-04）：`origin/slice/r2-fec-ulpfec-flexfec`
  // 在远端存在、本地分支已被删。原来这里只问本地分支，
  // 于是远端独有的切片被判成「既没有对应分支，产物也不在目标分支」——
  // 直接拒绝。而它的产物明明还在（就在远端 ref 上），
  // 执行器里「从远端拉下来再合」的逻辑根本走不到。
  //
  // 远端 ref **不可直接合**（不可改、merge-base 判定带歧义），
  // 所以真正的动作仍是执行器里的 fetch —— 这里只是**别把它误判成没分支**。
  const branchIndex = buildBranchIndex(process.cwd());
  const missingBranchIds = ids.filter(
    (id) => resolveBranchRef(`slice/${id}`, branchIndex, process.cwd()) === null,
  );

  if (missingBranchIds.length > 0) {
    const unverifiable: Array<{ id: string; missing: string[] }> = [];

    for (const id of missingBranchIds) {
      const slice = slices.get(id);
      const writes = slice?.writes ?? [];
      const { missing } = verifyArtifactsInRef(writes, targetRef, target.dir);
      if (missing.length === 0) {
        noopSlices.add(id);
      } else {
        unverifiable.push({ id, missing });
      }
    }

    if (unverifiable.length > 0) {
      const lines = [
        '❌ 以下切片既没有对应分支，产物也不在目标分支，无法合并：',
        ...unverifiable.map(
          ({ id, missing }) =>
            `   - ${id}（缺分支 slice/${id}，且这些产物尚未合入：${missing.join('、')}）`,
        ),
        '',
        '   分支通常在 `zelto run` 成功后创建。若切片已跑过，',
        '   先确认 worktree 还在：zelto slices',
        '',
        '   若产物已由人工直接提交到目标分支，合并会走空操作路径 ——',
        '   请确认上面的「尚未合入」清单为空（写集路径与目标分支对不上）。',
      ];
      // ADR-158：逐片一个码 —— 每片各自说明缺哪些产物。
      // 两种模式都记账（C4）。
      for (const { id, missing } of unverifiable) {
        await refuse('artifacts-missing', { sliceId: id }, { files: missing });
      }
      out.result.error = '以下切片既没有对应分支，产物也不在目标分支，无法合并。';
      if (asJson) {
        for (const l of lines) out.err(l);
        printMergeJson(out.result);
      } else {
        // ADR-158 决策七：按码渲染（`artifacts-missing`，逐片带缺失产物清单）。
        printRefusals(lines);
      }
      return 1;
    }

    for (const id of missingBranchIds) {
      say(`  ℹ️  ${id}: 无 slice 分支，但产物已在 ${targetLabel} 上 —— 走空操作合并`);
    }
  }

  out.result.noopSlices = [...noopSlices];

  // 空操作切片：标记到 mergeInfos 上，执行阶段跳过 git merge
  for (const info of mergeInfos) {
    if (noopSlices.has(info.id)) info.noop = true;
  }

  // ADR-018 §3.2：分支必须先带上产物，否则合并进来的是空分支。
  //
  // ADR-147 决策二：提交是**副作用** —— 预览（`merge plan` / `--dry-run`）
  // 不能做这件事。所以提交挪到**执行前**，不在预览路径里。

  // Generate merge plan — dependencies come from the spec's "前置切片" section,
  // overridable with --depends-on.
  let plan: MergePlan;
  try {
    plan = await buildMergePlan({
      ids,
      slices,
      specDir: resolveSpecDir(),
      cliDeps,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // ADR-158：两种模式都记账（C4）。
    await refuse('plan-build-failed');
    out.result.error = msg;
    if (asJson) {
      out.err(`❌ ${msg}`);
      printMergeJson(out.result);
    } else {
      // ADR-158 决策七：按码渲染（`plan-build-failed`）。
      printRefusals([`❌ ${msg}`]);
    }
    return 1;
  }

  out.result.strategy = plan.strategy;
  out.result.phases = plan.phases.length;

  // Apply strategy override if specified
  if (strategyOverride) {
    const validStrategies = ['sequential_ff', 'merge_commit', 'rebase_onto', 'manual'];
    if (!validStrategies.includes(strategyOverride)) {
      const msg = `Invalid strategy: "${strategyOverride}". Valid: ${validStrategies.join(', ')}`;
      // ADR-158：两种模式都记账（C4）。
      await refuse('invalid-strategy', { sliceId: ids[0], strategy: strategyOverride });
      out.result.error = msg;
      if (asJson) {
        out.err(msg);
        printMergeJson(out.result);
      } else {
        // ADR-158 决策七：按码渲染（`invalid-strategy`）。
        printRefusals([msg]);
      }
      return 1;
    }
    plan.strategy = strategyOverride as typeof plan.strategy;
    for (const phase of plan.phases) {
      phase.strategy = strategyOverride as typeof phase.strategy;
    }
    // Clear estimated conflicts if strategy overridden to merge_commit
    if (strategyOverride === 'merge_commit' || strategyOverride === 'sequential_ff') {
      plan.estimatedConflicts = [];
    }
  }

  // ── 计划（ADR-147 决策十二：JSON 模式给**结构化**的计划）────────────
  //
  // 驾驶舱的「合并预览」要展示：哪些片、合到哪、策略、阶段、冲突预估。
  // 这些**全部**是结构化字段 —— 不该让前端去解析人话表格。
  //
  // 预览 vs 执行（ADR-147 决策二）：
  //   · `zelto merge plan ... --json` 或 `--dry-run --json` → **预览**，不执行
  //   · `zelto merge ... --json` → **执行**，执行完给结构化结论
  //
  // 之前 JSON 模式一律提前返回 —— 于是驾驶舱连「执行」都做不了。
  const previewOnly = isPlanOnly || isDryRun;

  // ── ADR-174 §3.6：合并序预演（merge-tree，只读，不合并）────────────
  //
  // 只在预览路径（`merge plan` / `--dry-run`）且有多片待合并时做：
  // 两两预演冲突文件数 → 按冲突升序稳定重排同阶段切片 →
  // 预演结果写进 `merge.planned` 事件（C4：每个动作都留痕）。
  //
  // 风险控制（spec）：O(n²) 的 git 调用只在显式预览时做，
  // 默认计划路径不跑；超过对上限时只预演相邻对并注明「部分预演」。
  let rehearsal: RehearsalSummary | null = null;
  if (previewOnly && plan.slices.length >= 2 && plan.phases.length > 0) {
    rehearsal = await rehearseMergePlan(plan, branchIndex, process.cwd());
    if (rehearsal) {
      for (let i = 0; i < plan.phases.length; i++) {
        plan.phases[i].slices = rehearsal.optimizedPhases[i];
      }
      const phaseSummary = plan.phases.map((p) => ({
        phase: p.phase,
        slices: p.slices,
        strategy: p.strategy,
      }));
      for (const id of plan.slices) {
        await events.append(id, 'merge.planned', 'zelto', {
          slices: plan.slices,
          strategy: plan.strategy,
          phases: phaseSummary,
          target: targetLabel,
          rehearsal: {
            mode: rehearsal.mode,
            pairs: rehearsal.pairs,
            note: rehearsal.note,
          },
        });
      }
    }
  }

  if (asJson && previewOnly) {
    // 写集边界：MergeResult 在 merge-output.ts（本切片写集外），
    // `rehearsal` 预览载荷用类型扩展接上 —— 只加字段，不改事件类型。
    const previewResult = out.result as MergeResult & { rehearsal?: RehearsalSummary };
    previewResult.plan = plan;
    if (rehearsal) previewResult.rehearsal = rehearsal;
    previewResult.ok = true;
    previewResult.preview = true;
    printMergeJson(previewResult);
    return 0;
  }

  if (isPlanOnly) {
    console.log(formatMergePlan(plan));
    if (rehearsal) {
      console.log('');
      for (const line of formatRehearsalPreview(rehearsal)) console.log(line);
    }
    return 0;
  }

  if (!asJson) {
    console.log(formatMergePlan(plan));
    if (rehearsal) {
      console.log('');
      for (const line of formatRehearsalPreview(rehearsal)) console.log(line);
    }
  }

  if (plan.strategy === 'manual') {
    if (!asJson) {
      console.log('');
      console.log('⚠️  Manual intervention required:');
      if (plan.estimatedConflicts.length > 0) {
        console.log(`   Write-set conflicts detected:`);
        for (const f of plan.estimatedConflicts) {
          console.log(`     - ${f}`);
        }
      }
      console.log('');
      console.log('   To resolve:');
      console.log('   1. Manually merge the conflicting files');
      console.log('   2. Create a merge commit');
      console.log('   3. Run zelto merge with --strategy merge_commit after resolution');
    }
    if (asJson) {
      out.result.error =
        'Manual intervention required: write-set conflicts detected. ' +
        'Resolve manually, create a merge commit, then run with --strategy merge_commit.';
      printMergeJson(out.result);
    }
    return 1;
  }

  if (isDryRun) {
    console.log('');
    console.log('🔍 Dry-run — no changes made.');
    console.log(`   Run without --dry-run to execute the merge.`);
    return 0;
  }

  // ADR-147 决策十二：JSON 模式下执行阶段的人话一律收进 messages，
  // 不准打进 stdout —— 否则驾驶舱的 JSON.parse 必失败（实测 2026-12-16：
  // 预览正常、点确认后报「CLI 的输出不是预期的 JSON」，合并已执行却报失败）。
  // commit / cleanup / push 三处原先直接 console.log，全部接这个口。
  const execLog = (m: string) => (asJson ? out.say(m) : console.log(m));

  // ADR-147 决策二：执行前才提交 worktree —— 预览路径不碰 git 状态。
  await commitPendingWorktrees(ids, execLog);

  if (!asJson) {
    console.log('');
    console.log(`Executing merge (strategy: ${plan.strategy})...`);
  }

  const result = await executeMergePlan(plan, mergeInfos, {
    events,
    repoRoot: process.cwd(),
    targetDir,
    targetLabel,
    // ADR-147 决策十二：JSON 模式下执行器的人话**不能**打进 stdout ——
    // 那会污染 JSON 解析。收进 `messages`（前端能显示，但不碍解析）。
    log: execLog,
  });

  // ADR-147 决策十二：JSON 模式**不打人话**，只给结论。
  //
  // 注意执行器那边的 log 回调也会打人话 —— JSON 模式下那些话
  // 混进 stdout 会污染 JSON 解析。所以 JSON 模式要把 log 收走。
  if (result.aborted) {
    // D-11：中止原因分两类 —— 冲突与「工作区脏」。排查方向完全不同，
    // 而且「工作区脏」这条曾经被报成「✅ Merge complete」，是**假成功**。
    const reason = result.abortReason
      ? `Merge aborted — ${result.abortReason}. The target branch was not modified.`
      : `Merge aborted — ${result.conflicts.length} slice(s) conflicted. The target branch was not modified.`;
    // ADR-158：中止要分类 —— 「工作区脏」与「真冲突」排查方向完全不同
    // （前者只要提交，后者要解冲突）。执行器现在给出结构化 abortCode：
    // worktree-dirty（要提交/暂存）与 target-not-worktree（目标目录虚设，
    // 要重建工作区）分开记账，不能再靠自由文本猜成 worktree-dirty。
    // 两种模式都记账（C4）。
    if (result.abortCode) {
      await refuse(result.abortCode, { target: targetLabel, targetDir });
    } else if (result.abortReason) {
      await refuse('worktree-dirty', { target: targetLabel, targetDir });
    } else {
      for (const c of result.conflicts) {
        await refuse('merge-conflict', { sliceId: c.sliceId }, { files: c.files });
      }
    }
    out.result.error = reason;
    if (asJson) {
      out.result.ok = false;
      out.result.abortReason = result.abortReason ?? '冲突';
      out.result.conflicts = result.conflicts.map((c) => ({
        sliceId: c.sliceId,
        files: c.files,
        message: c.message,
      }));
      out.err(reason);
      printMergeJson(out.result);
    } else {
      // ADR-158 决策七：按码渲染（`worktree-dirty` 或逐片 `merge-conflict`）。
      console.log('');
      printRefusals([`❌ ${reason}`]);
    }
    return 1;
  }

  // 合并成功的切片：清理 worktree 与分支
  await cleanupMergedSlices(result.merged, targetBranch, targetDir, execLog);

  if (result.merged.length === 0) {
    // 计划里有切片，但一个都没合进去 —— 这不是成功。
    // 「✅ Merge complete (0 slices)」是假成功的话术（D-11）。
    const msg = `Merge finished but no slice was merged (${plan.phases.length} phases, 0 slices). The target branch was not modified.`;
    // ADR-158：一片都没合进去 —— 这不是成功（D-11 修过的「假成功」）。
    // 它是**汇总性**结论，不是单一卡点 —— 归 `system`，
    // 驾驶舱不该把它显示成可一键修的按钮项（要看每片为什么）。
    // 两种模式都记账（C4）。
    await refuse('no-slices-merged');
    out.result.error = msg;
    if (asJson) {
      out.result.ok = false;
      out.err(msg);
      printMergeJson(out.result);
    } else {
      // ADR-158 决策七：按码渲染（`no-slices-merged`）。
      console.log('');
      printRefusals([`⚠️  ${msg}`]);
    }
    return 1;
  }

  if (asJson) {
    if (doPush) {
      await pushCurrentBranch(execLog);
    }
    out.result.ok = true;
    out.result.merged = result.merged;
    out.result.conflicts = result.conflicts.map((c) => ({
      sliceId: c.sliceId,
      files: c.files,
      message: c.message,
    }));
    out.result.plan = plan;
    printMergeJson(out.result);
    return 0;
  }

  console.log('');
  console.log(`✅ Merge complete (${plan.phases.length} phases, ${result.merged.length} slices)`);

  // ADR-018 §3.3：推送发生在合并之后，推的是合并结果。
  if (doPush) {
    await pushCurrentBranch();
  }

  return 0;
});
