// Merge executor — 把 MergePlan 落到 git 上
//
// C3: 策略选择来自 core/sched/merge.ts 的 MergePlanner（确定性），此处只执行、不判定
// C4: 每个动作写 append-only 事件，且事件按**真实切片 id** 落盘，保证审计可追溯
// C6: core/ 不 import adapters/（本文件在 cli/ 层，不涉及 core 依赖方向）
//
// 见 docs/adr-012-parallel-coordination.md §3.4

import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { EventStream } from '../../core/events/stream.js';
import { type MergeTreePreview, mergeTreePreview } from '../../core/git/facts.js';
import { isUntouchedAcceptanceSkeleton } from '../../core/project/managed-acceptance.js';
import { isZeltoManagedSpecPath, isZeltoStatePath } from '../../core/project/managed-paths.js';
import { clearUntrackedManagedSpecs } from '../../core/project/untracked-specs.js';
import {
  isSubmoduleOnlyDirty,
  isSubmodulePointerMismatch,
  parsePorcelainStatus,
} from '../../core/sched/audit.js';
import type { MergePhase, MergePlan } from '../../core/sched/merge.js';
import { SliceStore } from '../../core/slice/store.js';
import {
  branchOfVersion,
  readVersionPlans,
  resolveSliceOwnership,
} from '../../core/version/branch.js';
import { VersionStore } from '../../core/version/store.js';
import { pathDiffersFromAnyRef } from './version-runtime.js';

/** 参与合并的切片信息 */
export interface MergeSliceInfo {
  id: string;
  /** 分支名，通常为 `slice/<id>` */
  branch: string;
  /** 切片冻结时的基点 commit —— 用于判定 base 是否已漂移 */
  baseCommit: string | null;
  /**
   * 这个切片的写集路径（ADR-071 §3 D1）。
   *
   * **只有**「没有分支」的切片才需要它 —— 用来核实产物是否
   * 已经在目标分支上（空操作合并的判据）。
   */
  writes?: string[];
  /**
   * 是否是「产物已在目标分支」的空操作合并（ADR-071）。
   *
   * 为 true 时不执行 `git merge`（没什么可合的），
   * 但仍记 `merge.completed` 事件（mode: 'noop'）——
   * 追溯链不因为「这次没搬东西」而断。
   */
  noop?: boolean;
}

export interface MergeExecutorOptions {
  events: EventStream;
  /** 主仓库根目录 */
  repoRoot?: string;
  /**
   * 合并目标工作目录（ADR-056 §3.3）。
   *
   * 缺省 = repoRoot，也就是「合进主仓当前检出的分支」——
   * 改造前的行为，老调用方零改动。
   *
   * 合进版本分支时传版本工作目录；合进主干时传主仓。
   */
  targetDir?: string;
  /**
   * 合并目标的标识（写进事件 payload，便于审计）。
   *
   * 缺省 = 'main'。
   */
  targetLabel?: string;
  /** 输出回调 */
  log?: (message: string) => void;
}

export interface MergeConflictReport {
  sliceId: string;
  files: string[];
  message: string;
}

export interface MergeExecutionResult {
  /** 成功合入的切片 id */
  merged: string[];
  /** 冲突详情 */
  conflicts: MergeConflictReport[];
  /** base 已漂移、因而改用合并提交的切片 id */
  staleBase: string[];
  /**
   * 是否因冲突而中止
   *
   * **不只冲突**。工作区脏（未提交改动挡着）也是一种中止 ——
   * 见 `abortReason`。早期版本这里只表示「冲突」，而工作区脏的守卫
   * 返回 `aborted: false`，于是上层打印「✅ Merge complete (0 slices)」
   * 并退出 0 —— **合并根本没发生，工具却说成功了**（实测缺陷 D-11）。
   */
  aborted: boolean;
  /**
   * 中止原因（`aborted` 为 true 时有值）。
   *
   * 区分「冲突」与「工作区脏」：两者的排查方向完全不同 ——
   * 前者要解冲突，后者要先提交或暂存。
   */
  abortReason?: string;
  /**
   * 中止的拒绝码（`aborted` 为 true 时有值，与 `core/merge/refusal.ts` 同源）。
   *
   * 区分「目标目录根本不是工作区」（`target-not-worktree`：空壳目录、
   * 无 `.git`、git 向上找到父仓）与「工作区脏」（`worktree-dirty`）：
   * 前者要先建真正的版本工作区，后者只要提交/暂存。以前只有自由文本
   * `abortReason`，上层只能靠「`abortReason` 非空」猜成 `worktree-dirty`，
   * 于是空壳目录被判成「目标工作区脏」、修法还指向错的目录。
   */
  abortCode?: 'worktree-dirty' | 'target-not-worktree';
}

interface GitResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

/**
 * 执行 git 命令。退出码非 0 时不抛异常，返回 ok=false。
 *
 * `git merge-base --is-ancestor` 这类命令正是用退出码表达布尔结果，
 * 因此这里不能把非 0 当成异常。
 */
function git(args: string[], cwd: string): GitResult {
  try {
    const stdout = execFileSync('git', args, {
      cwd,
      encoding: 'utf-8',
      timeout: 60_000,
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

function normalizeForCompare(path: string): string {
  const slashed = path.replace(/\\/g, '/').replace(/\/+$/, '');
  try {
    return realpathSync.native(path).replace(/\\/g, '/').replace(/\/+$/, '');
  } catch {
    return slashed;
  }
}

/**
 * targetDir 是不是它自己的 git 工作区根。
 *
 * 守卫要在跑 `git status` **之前**问这件事：空壳目录（无 `.git`）里跑
 * git 会向上找到父仓，父仓的脏就被误判成「目标工作区脏」——拒绝信息
 * 还指向根本不存在的工作区。实测 2026-12-10 `zelto merge v1-halt`：
 * `.zelto/version-worktrees/v1` 是空壳，`git -C` 在里面把主仓未跟踪的
 * `docs/adr/*.md` 报成目标工作区改动。
 *
 * 判据两层（与 `WorktreeManager.versionExists` 同口径的 git 事实）：
 * 1. 目录存在且有 `.git`（文件=worktree指针，目录=主仓）
 * 2. `git rev-parse --show-toplevel` 等于目录本身（解析真实路径后比，
 *    挡 8.3 短名/长名差异）
 * 问不到（不在仓库）→ false，明确中止而不是借父仓作答。
 */
export function isOwnWorktreeRoot(dir: string): boolean {
  if (!existsSync(dir)) return false;
  if (!existsSync(join(dir, '.git'))) return false;
  const top = git(['rev-parse', '--show-toplevel'], dir);
  if (!top.ok || !top.stdout.trim()) return false;
  return normalizeForCompare(top.stdout.trim()) === normalizeForCompare(dir);
}

/** commit 是否存在于仓库中 */
export function commitExists(commit: string, repoRoot: string): boolean {
  return git(['rev-parse', '--verify', `${commit}^{commit}`], repoRoot).ok;
}

/**
 * 分支是否存在 —— **只查本地分支**（`refs/heads/`）。
 *
 * ⚠️ **与 `core/git/facts.ts` 里的同名函数口径不同，别混用**：
 *
 * | | 本函数 | `core/git/facts.ts` 的 `branchExists` |
 * |---|---|---|
 * | 查本地分支 | ✅ | ✅ |
 * | 查远端跟踪分支 | ❌ | ✅（2026-12-04 加的） |
 * | 用在哪 | **合并安全判定** | 展示 / 待办收集 |
 *
 * 为什么合并这一处**必须**只看本地：
 * 「这个切片还有没有分支可合」问的是**能不能从本地 ref 合**。
 * 远端跟踪 ref（`origin/slice/x`）**不可直接合**，
 * 而且它跟本地切片分支（`slice/x`）**是两个名字** ——
 * 把它算成「分支存在」会让合并走上一条它其实没有分支的路径。
 *
 * 「这个分支存不存在」（给人看的）则是另一件事，那边远端也算 ——
 * 见 `core/git/facts.ts`。
 *
 * 两份实现的**口径差是故意的**，不是漂移 —— 改任何一边之前先想清楚用途。
 */
export function branchExists(branch: string, repoRoot: string): boolean {
  return git(['rev-parse', '--verify', `refs/heads/${branch}`], repoRoot).ok;
}

/**
 * 分支是否已经合入当前 HEAD。
 *
 * 用来判断某个切片的产物是否已经被合并过——已合并的切片不该再次参与合并。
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
 * 一次性列出仓库里所有本地分支。
 *
 * 为什么要批量版：逐个分支跑 `git rev-parse` 是 N 次子进程调用，
 * 切片一多（几十个完成切片）光审计就要几秒。`for-each-ref` 一次拿全。
 */
export function listLocalBranches(repoRoot: string): Set<string> {
  const res = git(['for-each-ref', '--format=%(refname:short)', 'refs/heads/'], repoRoot);
  if (!res.ok) return new Set();
  return new Set(
    res.stdout
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean),
  );
}

/**
 * 一次性列出已经合入当前 HEAD 的本地分支。
 *
 * 与逐个跑 `git merge-base --is-ancestor <branch> HEAD` 等价
 * （`--merged=HEAD` 筛的就是「tip 是 HEAD 的祖先」的引用），
 * 但只需要一次子进程调用。
 */
export function listMergedIntoHead(repoRoot: string): Set<string> {
  const res = git(
    ['for-each-ref', '--merged=HEAD', '--format=%(refname:short)', 'refs/heads/'],
    repoRoot,
  );
  if (!res.ok) return new Set();
  return new Set(
    res.stdout
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean),
  );
}

/**
 * 基点是否已漂移：切片冻结之后目标分支已经前进。
 *
 * 判据是「基点是否仍等于目标 ref 的 commit」——目标分支前进后两者不再相同，
 * 此时切片分支不再包含目标分支的新提交，fast-forward 不再可能，必须走合并提交。
 *
 * 注意不能用「base 是否还是目标 ref 的祖先」来判：分支正常前进时 base 永远是
 * 祖先，那样判据永远为假，`merge.stale_base` 就永远不会触发。
 *
 * **这是提示，不是失败**：基点漂移是正常的（别的切片先合入了），
 * 合并会改用 `--no-ff`。事件措辞必须说清这一点 ——
 * 实测（nimrtc v1.4.x，12-05 ~ 12-10）13 次 stale_base 全部合并成功，
 * 而旧措辞「fast-forward 不可用」读起来像拦下，人于是反复去查一个不存在的问题。
 * 假警报会把真警报一起训练成噪声。
 *
 * @param baseCommit 切片基点
 * @param repoRoot 仓库根
 * @param targetRef 目标 ref（缺省 HEAD —— 主仓当前分支）
 */
export function isStaleBase(
  baseCommit: string | null,
  repoRoot: string,
  targetRef: string = 'HEAD',
): boolean {
  if (!baseCommit) return false;
  if (!commitExists(baseCommit, repoRoot)) return false;
  const head = refCommit(repoRoot, targetRef);
  if (!head) return false;
  return head !== baseCommit;
}

/**
 * 是否可以 fast-forward：目标 ref 是不是该分支的祖先。
 *
 * ref 是分支的祖先 → 分支可以快进；否则两条历史已分叉。
 */
export function canFastForward(
  branch: string,
  repoRoot: string,
  targetRef: string = 'HEAD',
): boolean {
  return git(['merge-base', '--is-ancestor', targetRef, branch], repoRoot).ok;
}

/** 列出当前处于冲突中的文件 */
function conflictedFiles(repoRoot: string): string[] {
  const res = git(['diff', '--name-only', '--diff-filter=U'], repoRoot);
  if (!res.ok) return [];
  return res.stdout
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

/** 当前 HEAD 的 commit 号 */
function headCommit(repoRoot: string): string | null {
  const res = git(['rev-parse', 'HEAD'], repoRoot);
  return res.ok ? res.stdout.trim() : null;
}

/**
 * 指定 ref 的 commit 号（ADR-056 §3.3）。
 *
 * 缺省查 HEAD —— 与 `headCommit` 等价，但合并到版本分支时要查
 * `refs/heads/version/<label>`。
 */
function refCommit(repoRoot: string, ref: string): string | null {
  const res = git(['rev-parse', '--verify', `${ref}^{commit}`], repoRoot);
  return res.ok ? res.stdout.trim() : null;
}

/**
 * 某个路径在指定 ref 上是否存在（ADR-071 §3 D2）。
 *
 * 判据是「路径在**目标 ref 的树里**」，不是「文件在磁盘上」——
 * 后者会把未提交的本地改动算成已合入。
 *
 * 用 `git ls-tree` 而不是 `git cat-file`：`ls-tree` 对目录路径也返回条目
 * （带 `tree` 类型），所以写集里的目录形态（`src/**`）也能核实。
 */
function pathExistsInRef(path: string, ref: string, repoRoot: string): boolean {
  const res = git(['ls-tree', '-r', '--name-only', ref, '--', path], repoRoot);
  if (!res.ok) return false;
  return res.stdout.split('\n').some((l) => l.trim().length > 0);
}

/**
 * 合并前真冲突预演（ADR-157 §3.1）。
 *
 * 问 git「这条切片分支合到目标 ref 上会不会撞」——
 * 用 `git merge-tree --write-tree --name-only` 做**只读**三方合并，
 * 不碰工作区、索引与 ref。
 *
 * 返回 null 表示**判不了**（git 版本不够 / 拿不到 tip），
 * 调用方据此走真实合并，让真实合并的失败来暴露冲突 ——
 * **判不了 ≠ 判为安全**（ADR-157 §6.1 的 fail closed 纪律）。
 */
function previewMergeConflict(
  branch: string,
  repoRoot: string,
  targetRef: string,
): MergeTreePreview | null {
  const targetTip = refCommit(repoRoot, targetRef);
  const sliceTip = refCommit(repoRoot, branch);
  if (!targetTip || !sliceTip) return null;

  const preview = mergeTreePreview(targetTip, sliceTip, repoRoot);
  return preview.determinable ? preview : null;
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
 * - 路径在目标 ref 上**不存在**，但它在工作区里也不存在 → 视为
 *   「该路径已被删除」，也算已就位（搬迁类切片）
 * - 路径在目标 ref 上**不存在**，但工作区里有 → 缺失（未合入）
 *
 * @returns 缺失的路径清单。空数组 = 产物已全部就位。
 */
export function verifyArtifactsInRef(
  writes: string[],
  ref: string,
  repoRoot: string,
): { missing: string[]; satisfied: string[] } {
  const missing: string[] = [];
  const satisfied: string[] = [];

  for (const raw of writes) {
    const path = raw.trim();
    if (!path) continue;

    // glob 写集无法逐个核实 —— 保守地认为它「已就位」，
    // 否则所有带 glob 写集的切片都会卡在这里（而 glob 写集的
    // 实际内容由运行时守卫逐写判定管着，见 C9）。
    if (path.includes('*') || path.includes('?')) {
      satisfied.push(path);
      continue;
    }

    if (pathExistsInRef(path, ref, repoRoot)) {
      satisfied.push(path);
      continue;
    }

    // 目标 ref 上没有 —— 该路径是不是「已经被删掉了」？
    // 判据：工作区里也没有，且它在目标 ref 的**上一次提交**里曾经存在。
    // 后者用 `git log --diff-filter=D` 查（该路径被删除过）。
    const deleted = git(
      ['log', '--diff-filter=D', '--name-only', '--format=%H', '-1', ref, '--', path],
      repoRoot,
    );
    if (deleted.ok && deleted.stdout.split('\n').some((l) => l.trim() === path)) {
      satisfied.push(path);
      continue;
    }

    missing.push(path);
  }

  return { missing, satisfied };
}

/**
 * 执行一个合并计划。
 *
 * 每个 phase 的执行策略：
 * - `sequential_ff`：逐个 `git merge --ff-only`。若基点已漂移或历史已分叉
 *   （其它切片先合入），fast-forward 不再可能，自动降级为 `--no-ff` 合并提交，
 *   并写 `merge.stale_base`。
 * - `merge_commit`：逐个 `git merge --no-ff`，每个分支一个合并提交。
 * - `manual` / `rebase_onto`：不自动执行，交由人工处理。
 *
 * 冲突时立即 `git merge --abort`，主分支回到合并前的可构建状态，
 * 并输出冲突文件清单——不删分支、不吞异常。
 */
export async function executeMergePlan(
  plan: MergePlan,
  slices: MergeSliceInfo[],
  options: MergeExecutorOptions,
): Promise<MergeExecutionResult> {
  const repoRoot = options.repoRoot ?? process.cwd();
  const log = options.log ?? (() => {});
  const byId = new Map(slices.map((s) => [s.id, s]));

  // 合并目标目录与目标 ref（ADR-056 §3.3）
  // 缺省 = 主仓 + HEAD —— 与改造前完全一致。
  const targetDir = options.targetDir ?? repoRoot;
  const targetLabel = options.targetLabel ?? 'main';
  // 目标 ref：合版本分支时是那个分支，合主干时是 HEAD（主仓当前检出）
  const targetRef = targetLabel === 'main' ? 'HEAD' : `refs/heads/${targetLabel}`;

  const merged: string[] = [];
  const conflicts: MergeConflictReport[] = [];
  const staleBase: string[] = [];

  // ── 前置守卫：目标工作区必须干净，否则合并会污染未提交改动 ──
  //
  // 例外：zelto 自己管理的规格文件（`specs/slices/**`）与**验收骨架**
  // （`tests/acceptance/**` 里还全是 `test.todo` 的文件）。
  // 守卫要拦的是「人改了代码还没提交」—— 合并会把分支上的改动带进主干，
  // 未提交的本地改动会被盖掉。规格文件不是代码：合并不会碰它，
  // 它是追溯链的出处，该入库但不该挡路。接管既有项目时基线规格是新建文件，
  // 人还没来得及提交 —— 把它算成「工作区不干净」，合并就永远过不去。
  //
  // 验收骨架同理（ADR-056 真实项目验证）：`zelto version start` 会给每个
  // 切片生成骨架 → 主仓多出未跟踪的 `tests/acceptance/<id>/` →
  // 之后每次 merge 都被这个守卫拦下。骨架是规格的可执行投影，不是代码。
  //
  // 但**只豁免还全是 todo 的骨架** —— agent 把 todo 改成真断言之后，
  // 那份文件就是代码了（进了写集、参与门禁②），必须挡住。
  //
  // ── 先验目标目录本身是不是工作区 ──────────────────────────────
  // 空壳目录（无 `.git`）里跑 git 会向上找到父仓：父仓的脏会被误判成
  // 「目标工作区脏」，拒绝修法还指向不存在的工作区（2026-12-10 实测
  // `zelto merge v1-halt`）。判不出来就明确以 target-not-worktree 中止，
  // 不借父仓作答。
  if (!isOwnWorktreeRoot(targetDir)) {
    log('  ⚠️  合并目标目录不是有效的 git 工作区，已跳过自动合并。');
    log(`     目标目录：${targetDir}`);
    log(
      '     该目录不存在、无 .git，或 git 从它向上找到的是另一个仓库 —— 它不是本次合并要写入的工作区。',
    );
    log(
      '     若是版本工作目录已损坏：先删掉这个空壳目录，再跑 zelto version start <label> 重建，然后重新跑 zelto merge。',
    );
    log('     签字已经过了，不用重新签。');
    return {
      merged,
      conflicts,
      staleBase,
      aborted: true,
      abortReason: `合并目标目录不是有效的 git 工作区（${targetDir}），已跳过合并`,
      abortCode: 'target-not-worktree',
    };
  }

  const status = git(['status', '--porcelain'], targetDir);
  if (status.ok && status.stdout.trim().length > 0) {
    // ⚠️ 路径解析必须用 parsePorcelainStatus —— 它先切掉状态码再 trim。
    // 自己写 `line.trim().slice(3)` 会把**行首的那个空格**吃掉、整行左移一位，
    // 于是路径的首字符丢失（` M .zelto/x.json` → `zelto/x.json`），
    // 结果是所有路径豁免在「**已修改的文件**」上全部失效
    // （未跟踪文件 `?? path` 没有行首空格，所以这个 bug 一直没被发现）。
    const entries = status.stdout
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    const paths = parsePorcelainStatus(status.stdout);

    const dirty: string[] = [];
    const managedSpecs: string[] = [];
    const managedSkeletons: string[] = [];
    const managedState: string[] = [];
    const submoduleDirtyOnly: string[] = [];
    const submodulePointerMismatch: string[] = [];
    // 待合分支（合并会碰到的来源）—— 用来判断 zelto 状态文件会不会被覆盖
    //
    // ADR-071：**空操作切片没有分支** —— 它的产物本来就在目标分支上，
    // 合并不会碰任何东西。所以它不能进 candidateRefs：
    // `pathDiffersFromAnyRef` 对不存在的 ref 会保守返回 true
    //（「判定不出来 → 当作变了」），那会让所有 zelto 状态文件都失去豁免，
    // 把空操作合并也拦下来 —— 而它压根不会碰这些文件。
    const candidateRefs = plan.slices
      .map((id) => byId.get(id))
      .filter((info): info is MergeSliceInfo => info !== undefined && info.noop !== true)
      .map((info) => `refs/heads/${info.branch}`);
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      const path = paths[i] ?? '';
      if (isZeltoManagedSpecPath(path)) {
        managedSpecs.push(entry);
      } else if (isUntouchedAcceptanceSkeleton(path, targetDir)) {
        managedSkeletons.push(entry);
      } else if (
        isZeltoStatePath(path) &&
        // 只有「待合分支都没动这个路径」才豁免 —— 动了就会真冲突，必须拦
        !pathDiffersFromAnyRef(path, targetRef, candidateRefs, repoRoot)
      ) {
        managedState.push(entry);
      } else if (isSubmoduleOnlyDirty(targetDir, path)) {
        // submodule 只有 `-dirty` 标记（指针没变）→ 合并碰不到它，不算脏。
        //
        // 实测（nimrtc-zelto，2026-11-17）：msquic 的嵌套 submodule 被 CRLF
        // 弄脏，主仓 gitlink 指针一模一样 —— 守卫判成「工作区不干净」→
        // **每一片都合不进去**。这不是「人改了代码还没提交」，不该拦。
        submoduleDirtyOnly.push(entry);
      } else if (isSubmodulePointerMismatch(targetDir, path)) {
        // submodule 的**指针**与 index 记录不一致（ZD-021）→ 也不算脏。
        //
        // 实测（nimrtc-v14 v1-audio-p2 合并，2026-11-21）：
        //   版本工作目录里 11 个 submodule 全报「未提交改动」，合并被拦下。
        //   但那 11 条是**主仓工作区里 submodule 被切过 commit** 继承下来的状态，
        //   而这次合并**根本不碰 `src/third_party`**（待合分支没改那些路径）。
        //
        // 拦住它 = 「因为仓库里有一处与本次无关的不一致，把这次合并也拦下」。
        submodulePointerMismatch.push(entry);
      } else {
        dirty.push(entry);
      }
    }

    if (managedSpecs.length > 0) {
      log(`  ℹ️  ${managedSpecs.length} 个 zelto 管理的规格文件未提交（不影响合并）：`);
      for (const m of managedSpecs.slice(0, 5)) log(`     ${m}`);
      if (managedSpecs.length > 5) log('     …');
    }

    if (managedSkeletons.length > 0) {
      log(`  ℹ️  ${managedSkeletons.length} 个验收骨架未提交（不影响合并）：`);
      for (const m of managedSkeletons.slice(0, 5)) log(`     ${m}`);
      if (managedSkeletons.length > 5) log('     …');
    }

    if (managedState.length > 0) {
      log(`  ℹ️  ${managedState.length} 个 zelto 运行时状态未提交（不影响合并）：`);
      for (const m of managedState.slice(0, 5)) log(`     ${m}`);
      if (managedState.length > 5) log('     …');
    }

    if (submoduleDirtyOnly.length > 0) {
      log(
        `  ℹ️  ${submoduleDirtyOnly.length} 个 submodule 只有内部脏标记（指针未变，不影响合并）：`,
      );
      for (const m of submoduleDirtyOnly.slice(0, 5)) log(`     ${m}`);
      if (submoduleDirtyOnly.length > 5) log('     …');
    }

    if (submodulePointerMismatch.length > 0) {
      log(
        `  ℹ️  ${submodulePointerMismatch.length} 个 submodule 的指针与 index 记录不一致（与本次合并无关，不影响合并）：`,
      );
      for (const m of submodulePointerMismatch.slice(0, 5)) log(`     ${m}`);
      if (submodulePointerMismatch.length > 5) log('     …');
    }

    if (dirty.length > 0) {
      // 列出具体是什么挡着 —— 只说「有未提交改动」的话，人得自己去找。
      const shown = dirty.slice(0, 10);
      log('  ⚠️  目标工作区有未提交改动，已跳过自动合并。');
      for (const d of shown) log(`     ${d}`);
      if (dirty.length > 10) log('     …（只列前 10 条）');
      log('     先提交（git commit）或暂存（git stash）这些改动，再重新跑 zelto merge。');
      log('     签字已经过了，不用重新签。');
      // D-11：这里必须算**中止**，不能返回 `aborted: false`。
      //
      // 合并一步都没做，但上层看到 aborted=false 就打印
      // 「✅ Merge complete (0 slices)」并退出 0 —— 工具报告成功，
      // 而产物根本没进目标分支。人会以为合完了，把时间花在下游上，
      // 真正的问题（工作区脏）被一句「✅」盖住了。
      //
      // 更糟的是 `--push` 也会跟着跑 —— 推的是一条没变的分支。
      return {
        merged,
        conflicts,
        staleBase,
        aborted: true,
        abortReason: `目标工作区有未提交改动（${dirty.length} 项），已跳过合并`,
        abortCode: 'worktree-dirty',
      };
    }
  }

  // ── D-62：清掉「未跟踪的 zelto 规格文件副本」 ────────────────────────
  //
  // 上面那个守卫把 `specs/slices/**` 豁免了（报「不影响合并」），
  // 但 **git 自己不认这个豁免** —— 未跟踪文件会被合并覆盖时，
  // git 直接拒绝合并：
  //
  //     error: The following untracked working tree files would be overwritten by merge:
  //             specs/slices/v3-chrome-waterfall.md
  //
  // 于是「守卫放行 → git 硬拦」—— 失败信息还是 git 的原话，
  // 人看不到到底是谁挡的路。
  //
  // 这些副本是 zelto 自己写的产物；待合 ref 上有它们的正式版本。
  // 内容一致（只差行尾）就删掉工作区这份，让合并把 ref 上的版本落下来。
  // 内容不一致 → 不删，报出来让人看（保守方向：误删一份不一样的规格
  // 比合并失败一次贵得多）。
  const refsForSpecCleanup = plan.slices
    .map((id) => byId.get(id))
    .filter((info): info is MergeSliceInfo => info !== undefined && info.noop !== true)
    .map((info) => `refs/heads/${info.branch}`);
  for (const ref of refsForSpecCleanup) {
    const cleanup = clearUntrackedManagedSpecs(targetDir, ref);
    if (cleanup.removed.length > 0) {
      const same = cleanup.removed.length - cleanup.backups.length;
      if (same > 0) {
        log(`  ℹ️  清理了 ${same} 个未跟踪的规格文件副本（与 ${ref} 上的一致）：`);
        for (const p of cleanup.removed.slice(0, 5)) log(`     ${p}`);
        if (cleanup.removed.length > 5) log('     …');
      }
      if (cleanup.backups.length > 0) {
        // ZD-056：内容不一致时「保留工作区副本」让 git merge 必然失败 ——
        // 工作区那份是更早的冻结版，分支版才是本切片的产物。先备份再让位。
        log(
          `  ℹ️  ${cleanup.backups.length} 个规格文件副本与 ${ref} 不同（工作区是更早的冻结版），已备份后以分支版为准：`,
        );
        for (const b of cleanup.backups.slice(0, 5)) log(`     ${b.path}`);
        if (cleanup.backups.length > 5) log('     …');
      }
    }
    for (const note of cleanup.notes) log(`  ⚠️  ${note}`);
    if (cleanup.conflicts.length > 0) {
      log(`  ⚠️  ${cleanup.conflicts.length} 个规格文件副本处理不了，已保留（合并可能被 git 拦）：`);
      for (const p of cleanup.conflicts.slice(0, 5)) log(`     ${p}`);
    }
  }

  // ── 记录计划 ──
  const phaseSummary = plan.phases.map((p) => ({
    phase: p.phase,
    slices: p.slices,
    strategy: p.strategy,
  }));
  for (const id of plan.slices) {
    await options.events.append(id, 'merge.planned', 'zelto', {
      slices: plan.slices,
      strategy: plan.strategy,
      phases: phaseSummary,
      target: targetLabel,
    });
  }

  for (const phase of plan.phases) {
    if (phase.strategy === 'manual' || phase.strategy === 'rebase_onto') {
      log(`  ⏭️  Phase ${phase.phase}: 策略 "${phase.strategy}" 不自动执行，需人工处理。`);
      log(
        `     手动合并：git merge ${phase.slices.map((id) => byId.get(id)?.branch ?? id).join(' ')}`,
      );
      continue;
    }
    await executePhase(
      phase,
      byId,
      targetDir,
      targetRef,
      targetLabel,
      log,
      options,
      merged,
      conflicts,
      staleBase,
    );
  }

  // ── 记录完成 ──
  const commit = refCommit(targetDir, targetRef) ?? headCommit(targetDir);
  for (const id of merged) {
    // ADR-071 §3 D3：空操作合并也记事件 —— 追溯链不因为
    // 「这次没搬东西」而断。mode 字段区分两种合并。
    const info = byId.get(id);
    const noop = info?.noop === true;
    await options.events.append(id, 'merge.completed', 'zelto', {
      sliceId: id,
      slices: merged,
      strategy: plan.strategy,
      phases: plan.phases.length,
      mergeCommit: commit,
      mode: noop ? 'noop' : 'merged',
      // D-74：合并到**哪个**目标 —— 必须记。
      //
      // 判据「这个切片合过没有」要按目标对齐：
      // 合进 `version/v1` 不等于合进 `main`。
      // 缺了这个字段，D-74 的判据只能按「合过任意目标」算，
      // 就会把「合进版本分支、还没进主干」的切片误判成「已合完」。
      target: targetLabel,
      ...(noop
        ? {
            reason: '产物已在目标分支（无 slice 分支，按写集路径核实）',
            artifacts: info?.writes ?? [],
          }
        : {}),
    });
  }

  // ── 同步版本计划状态 ──
  // 切片合入的是版本分支 → 版本计划要跟着走，否则 `version status` 会一直
  // 报 in_progress，下游版本（dependsOn）永远被挡：人找不到"还要做什么"。
  if (merged.length > 0) {
    await syncVersionPlanAfterMerge({ merged, targetLabel, targetRef, options, log });
  }

  return { merged, conflicts, staleBase, aborted: conflicts.length > 0 };
}

/**
 * 这个版本的切片是不是**全都真的做完了**（D-57）。
 *
 * 判据是**切片状态文件**（`.zelto/slices/<id>.json`）：每一片都得走到 `completed`。
 *
 * 为什么不用「分支是否存在 / 是否已并入」：
 *   - 切片从没跑过 → 压根没有 `slice/<id>` 分支；
 *   - 旧的判法把「分支不存在」当「已合入」→ 于是一片都没做的版本
 *     被判成 integrated（实测 nimrtc-zelto v3，2026-11-18）。
 *
 * 分支已并入目标 ref 只能证明「它的产物进去了」，
 * 证明不了「这个版本做完了」—— 因为可能有一片根本没跑。
 *
 * 状态文件读不出来（文件不在 / 坏了）→ 当作**没做完**。
 * 「不知道」不等于「做完了」（ADR-033 的同一原则）。
 */
export async function allSlicesCompleted(
  slices: readonly { id: string }[],
  repoRoot: string,
): Promise<boolean> {
  const store = new SliceStore(join(repoRoot, '.zelto', 'slices'));
  for (const s of slices) {
    let state: string | undefined;
    try {
      const slice = await store.read(s.id);
      state = slice.state;
    } catch {
      return false;
    }
    if (state !== 'completed') return false;
  }
  return true;
}

/**
 * 合并后同步版本计划：本版本的切片全部合入版本分支 → `in_progress → integrated`。
 *
 * 判据是**事实**（每个切片分支是否已并入版本分支），不是「刚合了几片」——
 * 只合了 v1 的一半，v1 就还是 in_progress。
 *
 * 不碰 `planned`（还没开工的版本）与 `delivered`（已经交付的版本）；
 * 已经是 `integrated` 的不重复写。
 */
async function syncVersionPlanAfterMerge(ctx: {
  merged: string[];
  targetLabel: string;
  targetRef: string;
  options: MergeExecutorOptions;
  log: (message: string) => void;
}): Promise<void> {
  const repoRoot = ctx.options.repoRoot ?? process.cwd();
  const versionsDir = join(repoRoot, '.zelto', 'versions');
  const plans = readVersionPlans(versionsDir);
  if (plans.length === 0) return;

  // 只处理「刚合的切片真的属于这个版本」的情形 —— 归属解析不出来
  //（切片不在任何计划里 / 归属歧义 / 显式合主干）就不替人做决定。
  const mergedSet = new Set(ctx.merged);
  const ownedPlans = new Set<string>();
  for (const id of ctx.merged) {
    try {
      const owner = resolveSliceOwnership(id, { versionsDir });
      if (owner.kind === 'version') ownedPlans.add(owner.planId);
    } catch {
      return;
    }
  }

  for (const plan of plans) {
    if (!ownedPlans.has(plan.id)) continue;
    const version = plan.versions.find(
      (v) => v.status === 'in_progress' && branchOfVersion(v) === ctx.targetLabel,
    );
    if (!version) continue;

    // 每个切片：分支已并入目标 ref → 算已合入。
    //
    // **分支不存在不等于已合入**（D-57，实测 nimrtc-zelto v3，2026-11-18）：
    //   切片从没跑过 → 压根没有 `slice/<id>` 分支。
    //   旧写法把「分支不存在」当「已合入」→ 于是一片都没做的版本
    //   被判成 integrated，`version status` 显示「✅ integrated」，
    //   而实际上有一片还冻着、一次都没跑。
    //
    //   人看到的是「这版做完了」，实际是「这版没做完但被算成做完了」——
    //   比报错更坏：报错会让人停下，假完成会让人往前走。
    //
    // 判据改成**切片状态文件**：切片必须已经走到 completed，
    // 才算「这片真的做完了」。状态文件是切片自己的真源（C1：状态只在文件里）。
    const allIn = await allSlicesCompleted(version.slices, repoRoot);
    if (!allIn) continue;

    version.status = 'integrated';
    await new VersionStore(join(repoRoot, '.zelto')).updateVersionStatus(
      plan.id,
      version.version,
      'integrated',
    );
    ctx.log(`  ℹ️  版本 ${version.version} 的切片已全部合入 ${ctx.targetLabel} → 状态 integrated`);

    try {
      await ctx.options.events.append(`version-${version.version}`, 'version.integrated', 'zelto', {
        plan: plan.id,
        version: version.version,
        target: ctx.targetLabel,
        slices: version.slices.map((s) => s.id),
        mergedThisRound: [...mergedSet],
      });
    } catch {
      // 事件写失败不阻塞合并结果 —— 计划状态已经落盘
    }
  }
}

/**
 * 本地没有这条切片分支时，从远端把它拉成一条**本地分支**。
 *
 * ── 为什么需要 ──────────────────────────────────────────────────────────
 *
 * 病灶（实测 nimrtc，2026-12-04）：`origin/slice/r2-fec-ulpfec-flexfec`
 * 在远端存在，**本地分支已被删**（worktree 清理时删的）。
 * 合并于是报「分支不存在」—— 而产物明明还在远端 ref 上。
 *
 * 人看到这句话只能自己去查「产物是不是已经合过了」，
 * 而答案是「在远端，拉下来就能合」。
 *
 * ── 动作 ────────────────────────────────────────────────────────────────
 *
 * `git fetch <remote> <branch>:refs/heads/<branch>` —— 把远端分支**拉成
 * 同名的本地分支**。之后合并走的还是本地 ref，**安全判定一概不变**
 * （基点漂移、能否 fast-forward 都是问本地 ref 的关系）。
 *
 * ⚠️ 为什么用 `fetch` 而不是直接合 `origin/slice/x`：
 * 远端跟踪 ref 是**只读快照**，且 merge-base 判定会带上「远端可能领先」
 * 的歧义。拉成本地分支后，合并的判据与合并本地分支完全一致 ——
 * 没有第二条代码路径要维护。
 *
 * @returns 拉取成功返回远端 ref 名（用于日志）；失败返回 null
 */
function fetchRemoteSliceBranch(branch: string, repoRoot: string): string | null {
  // 远端名从 remote-tracking ref 里找 —— 不写死 'origin'：
  // 仓库可能有多个远端（实测 nimrtc 有 `origin` 与 `https-origin`）。
  const remotes = git(['remote'], repoRoot);
  if (!remotes.ok) return null;
  const remoteNames = remotes.stdout
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  for (const remote of remoteNames) {
    // 先看这个远端有没有这条分支（`ls-remote` 问远端，不动本地状态）
    const listed = git(['ls-remote', '--heads', remote, `refs/heads/${branch}`], repoRoot);
    if (!listed.ok) continue;
    const hasRemoteBranch = listed.stdout.split('\n').some((l) => l.trim().length > 0);
    if (!hasRemoteBranch) continue;

    // 拉成本地分支
    const fetched = git(
      ['fetch', '--no-tags', remote, `refs/heads/${branch}:refs/heads/${branch}`],
      repoRoot,
    );
    if (!fetched.ok) continue;

    // 确认本地分支真的出来了
    const verify = git(['rev-parse', '--verify', `refs/heads/${branch}`], repoRoot);
    if (verify.ok) return `${remote}/${branch}`;
  }
  return null;
}

async function executePhase(
  phase: MergePhase,
  byId: Map<string, MergeSliceInfo>,
  targetDir: string,
  targetRef: string,
  targetLabel: string,
  log: (message: string) => void,
  options: MergeExecutorOptions,
  merged: string[],
  conflicts: MergeConflictReport[],
  staleBase: string[],
): Promise<void> {
  for (const id of phase.slices) {
    const info = byId.get(id);
    if (!info) {
      log(`  ❌ Phase ${phase.phase}: 切片 "${id}" 没有分支信息，已跳过。`);
      continue;
    }

    // ADR-071：空操作合并 —— 产物已在目标分支，没什么可合的。
    //
    // 这条路径**不执行 git merge**，但仍算「已合入」：
    // 走完流程后切片的状态与审计链才是完整的。
    if (info.noop === true) {
      merged.push(id);
      await options.events.append(id, 'merge.phase_complete', 'zelto', {
        phase: phase.phase,
        sliceId: id,
        slices: [id],
        strategy: 'noop',
        branch: info.branch,
        mergeCommit: refCommit(targetDir, targetRef) ?? headCommit(targetDir),
        target: targetLabel,
      });
      log(`  ✅ ${id} 产物已在目标分支，无需合并（空操作）`);
      continue;
    }

    const branchExists = git(['rev-parse', '--verify', `refs/heads/${info.branch}`], targetDir).ok;
    if (!branchExists) {
      // ── Fix 3：本地分支不在，但远端有 —— 先拉下来再合 ──────────────
      //
      // 病灶（实测 nimrtc，2026-12-04）：`origin/slice/r2-fec-ulpfec-flexfec`
      // 在远端存在，**本地分支已被删**。这时合并直接报「分支不存在」——
      // 而产物明明还在（就在远端 ref 上）。
      //
      // 为什么这里**可以**认远端（而 `branchExists` 那边刻意只看本地）：
      // 那边问的是「有没有分支**可合**」（安全判定 —— 远端 ref 不可直接合）；
      // 这里问的是「产物**在哪**」—— 远端 ref 上有产物，那就是产物。
      // 关键动作是**先 fetch 出本地分支**，之后走的还是本地 ref，
      // 合并的安全判定（基点漂移、能否 fast-forward）一概不变。
      const remoteRef = fetchRemoteSliceBranch(info.branch, targetDir);
      if (!remoteRef) {
        log(`  ❌ ${id}: 分支 "${info.branch}" 不存在，无法合并。`);
        conflicts.push({ sliceId: id, files: [], message: `分支 "${info.branch}" 不存在` });
        await options.events.append(id, 'merge.conflict', 'zelto', {
          phase: phase.phase,
          sliceId: id,
          files: [],
          resolution: 'failed',
          message: `分支 "${info.branch}" 不存在`,
          target: targetLabel,
          // ADR-157 §7：不是冲突，是「找不到分支」—— 显式区分
          detectedBy: 'merge',
          mergedSoFar: [...merged],
        });
        continue;
      }
      log(`  ℹ️  ${id}: 本地无 "${info.branch}"，已从远端拉取（${remoteRef}）。`);
    }

    // 基点漂移检测：base 不再等于目标 ref → 目标分支已前进（ADR-056 §3.3）
    const stale = isStaleBase(info.baseCommit, targetDir, targetRef);
    const ff =
      phase.strategy === 'sequential_ff' &&
      !stale &&
      canFastForward(info.branch, targetDir, targetRef);
    const useMergeCommit = phase.strategy === 'merge_commit' || !ff;

    if (stale) {
      staleBase.push(id);
      await options.events.append(id, 'merge.stale_base', 'zelto', {
        sliceId: id,
        branch: info.branch,
        baseCommit: info.baseCommit,
        reason: '切片基点已不是目标分支的最新提交，fast-forward 不可用（改用合并提交）',
        target: targetLabel,
      });
      log(`  ℹ️  ${id}: 基点已漂移，改用合并提交（--no-ff）。`);
    } else if (!ff && phase.strategy === 'sequential_ff') {
      log(`  ℹ️  ${id}: 历史已分叉，改用合并提交（--no-ff）。`);
    }

    const args = useMergeCommit
      ? ['merge', '--no-ff', info.branch, '-m', `Merge slice ${id}\n\nRefs-Slice: ${id}`]
      : ['merge', '--ff-only', info.branch];

    // ── ADR-157 §3.1：合并前先做真冲突预演 ──────────────────────────
    //
    // 为什么在**合并前**而不是合并后：
    // 预演用 `git merge-tree --write-tree` 做一次只读三方合并，
    // 不碰工作区、索引与 ref。冲突能在**动手之前**被看见，
    // 目标分支保持合并前的可构建状态（决策八）。
    //
    // 为什么这不替代 C9：写集预约管的是「每片能写哪些文件」，
    // 预演管的是「两片能不能合到一起」—— 两个独立的边界（§6.4）。
    //
    // 判不了（git 版本不够 / 无共同祖先）→ **不预演**，走真实合并，
    // 由真实合并的失败来暴露冲突（fail closed：判不了 ≠ 判为安全）。
    const preview = previewMergeConflict(info.branch, targetDir, targetRef);

    if (preview?.determinable && !preview.clean) {
      const message =
        `合并预演发现冲突（${preview.conflictFiles.length} 个文件）：` +
        (preview.conflictFiles.length > 0
          ? preview.conflictFiles.slice(0, 5).join(', ')
          : '（未列出文件名）');
      await options.events.append(id, 'merge.conflict', 'zelto', {
        phase: phase.phase,
        sliceId: id,
        files: preview.conflictFiles,
        resolution: 'conflict',
        message,
        target: targetLabel,
        // ADR-157 §7：新增字段（事件类型不变）
        detectedBy: 'merge-tree',
        // 决策八：记清「已合入了哪些片」—— 否则事后看到「一半合一半没合」
        // 不知道分界在哪
        mergedSoFar: [...merged],
      });
      conflicts.push({ sliceId: id, files: preview.conflictFiles, message });
      log(`  ❌ ${id}: 合并预演发现冲突，已跳过该片（目标分支未改动）。`);
      log(`     ${message}`);
      if (preview.conflictFiles.length > 0) {
        log('     冲突文件：');
        for (const f of preview.conflictFiles.slice(0, 10)) log(`       - ${f}`);
        if (preview.conflictFiles.length > 10) {
          log(`       …（共 ${preview.conflictFiles.length} 个）`);
        }
      }
      log(`     产物仍留在 worktree，可手工解决后重跑。`);
      // 决策八：**继续下片** —— 冲突是这一片的问题，不是整批的问题。
      continue;
    }

    const res = git(args, targetDir);
    if (!res.ok) {
      const files = conflictedFiles(targetDir);
      // 合并失败：先把目标工作区恢复到合并前的状态
      git(['merge', '--abort'], targetDir);

      const message = res.stderr.trim() || res.stdout.trim() || '合并失败';
      await options.events.append(id, 'merge.conflict', 'zelto', {
        phase: phase.phase,
        sliceId: id,
        files,
        resolution: files.length > 0 ? 'conflict' : 'failed',
        message,
        target: targetLabel,
        // ADR-157 §7：冲突是在**真实合并**里发现的（不是预演）
        detectedBy: 'merge',
        // 决策八：记清「已合入了哪些片」
        mergedSoFar: [...merged],
      });
      conflicts.push({ sliceId: id, files, message });
      log(`  ❌ ${id}: 合并失败，目标分支已恢复原状。`);
      log(`     ${message.split('\n')[0]}`);
      if (files.length > 0) {
        log('     冲突文件：');
        for (const f of files) log(`       - ${f}`);
      }
      // ZD-056：未跟踪文件挡住的失败，给**可执行**的修法，而不是让人手工 `git merge`
      // （那会绕过 zelto 的合并路径 —— 不写 merge.completed、不同步版本状态、不清 worktree）。
      if (/would be overwritten by merge/i.test(message)) {
        const blocked = message
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => /^specs\/slices\/.+\.md$/.test(l));
        if (blocked.length > 0) {
          log('     被未跟踪的规格文件副本挡住（ZD-056）。两种修法，任选其一后重跑本命令：');
          log(`       1) 删除副本（zelto 管理的规格，分支上的版本才是正式产物）：`);
          log(`          git -C "${targetDir}" clean -f -- ${blocked.slice(0, 5).join(' ')}`);
          log(`       2) 保留副本内容（先手工备份），再删除：`);
          log(
            `          cp "${blocked[0]}" /tmp/ && git -C "${targetDir}" clean -f -- ${blocked[0]}`,
          );
          // ADR-157 决策八：这是**工作区脏**类阻塞（不是冲突），
          // 目标分支状态与合并无关 —— 继续下片是对的。
          continue;
        }
      }
      log(`     手动解决：git merge ${info.branch}`);
      // ADR-157 决策八：冲突是**这一片**的问题，同 phase 其它片与它无关 ——
      // 继续下片，不因一片冲突拖死整批。
      // 已合入的片**不回滚**（`git merge --abort` 只回滚那一次失败的合并）。
      continue;
    }

    merged.push(id);
    await options.events.append(id, 'merge.phase_complete', 'zelto', {
      phase: phase.phase,
      sliceId: id,
      slices: [id],
      strategy: useMergeCommit ? 'merge_commit' : 'sequential_ff',
      branch: info.branch,
      mergeCommit: refCommit(targetDir, targetRef) ?? headCommit(targetDir),
      target: targetLabel,
    });
    log(
      `  ✅ ${id} 已合入${targetLabel === 'main' ? '' : ` ${targetLabel}`}（${useMergeCommit ? '合并提交' : 'fast-forward'}）`,
    );
  }
}

/**
 * 暂存挡路的改动 —— ADR-158 决策五的一键修（`worktree-dirty`）。
 *
 * ── 为什么不是「`git stash` 一下」────────────────────────────────────
 *
 * 合并守卫（`executeMergePlan` 里的前置守卫）**豁免**了一批路径：
 * zelto 自己管理的规格副本（`specs/slices/**`）、还全是 todo 的验收骨架、
 * 以及待合分支没动过的 zelto 状态文件。
 *
 * 而裸 `git stash`（不带 pathspec）会把**这些也一起暂存** ——
 * 规格副本没了（追溯链的出处！）、状态文件没了（运行时的账没了）。
 * 那不是「解开卡点」，是**制造新的损坏**。
 *
 * 所以这里**逐路径**暂存：只暂存真正挡路的那几条，
 * 判据与守卫**逐条一致**（同一批 predicate、同一批豁免）。
 *
 * ── 为什么 stash 而不是 commit ───────────────────────────────────────
 *
 * **自动 commit = 替人签字** —— zelto 的立身之本是「不替你签字」，
 * 自动提交同理（ADR-018 的精神延伸）。
 * `git stash` 是**可逆**的（`git stash pop` 能完整撤销），
 * 所以它不触发二次确认（ADR-158 决策五：按可逆性分）。
 *
 * ── 未跟踪文件怎么办 ─────────────────────────────────────────────────
 *
 * `git stash` 默认**不管**未跟踪文件（`--include-untracked` 才管）。
 * 但未跟踪文件也能挡路（git 拒绝覆盖它们）。
 *
 * 对未跟踪文件**不暂存** —— 暂存它等于删掉一份人写的东西（虽然在 stash 里，
 * 但 `git stash pop` 之前工作区里没有它，人会以为文件丢了）。
 * 这里**只报告、不动它**，让人自己决定（删 / 提交 / 改名）。
 *
 * @param options.targetDir 目标工作目录（版本集成目录或主仓）
 * @param options.repoRoot 仓库根（判 submodule 用）
 * @param options.targetRef 目标 ref
 * @param options.candidateRefs 待合分支的 ref（判 zelto 状态文件会不会被覆盖）
 * @returns 暂存了哪些路径、留下了哪些（未跟踪）、以及错误
 */
export function stashBlockingChanges(options: {
  targetDir: string;
  repoRoot: string;
  targetRef: string;
  candidateRefs: string[];
}): { stashed: string[]; leftUntracked: string[]; error?: string } {
  const { targetDir, repoRoot, targetRef, candidateRefs } = options;
  const status = git(['status', '--porcelain'], targetDir);
  if (!status.ok) {
    return { stashed: [], leftUntracked: [], error: status.stderr || '读不到工作区状态。' };
  }
  if (status.stdout.trim().length === 0) {
    return { stashed: [], leftUntracked: [] };
  }

  const entries = status.stdout
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  // ⚠️ 必须用 parsePorcelainStatus —— 它先切掉状态码再 trim。
  // 自己写 `line.trim().slice(3)` 会把行首空格吃掉、整行左移一位，路径首字符丢失。
  const paths = parsePorcelainStatus(status.stdout);

  const trackedBlocking: string[] = [];
  const leftUntracked: string[] = [];

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    const path = paths[i] ?? '';
    if (!path) continue;

    // 未跟踪文件 —— **不暂存**（见上面的理由），只报告。
    if (entry.startsWith('??')) {
      leftUntracked.push(path);
      continue;
    }

    // 豁免：与合并守卫**同一批** predicate。
    if (isZeltoManagedSpecPath(path)) continue;
    if (isUntouchedAcceptanceSkeleton(path, targetDir)) continue;
    if (
      isZeltoStatePath(path) &&
      !pathDiffersFromAnyRef(path, targetRef, candidateRefs, repoRoot)
    ) {
      continue;
    }
    if (isSubmoduleOnlyDirty(targetDir, path)) continue;
    if (isSubmodulePointerMismatch(targetDir, path)) continue;

    trackedBlocking.push(path);
  }

  if (trackedBlocking.length === 0) {
    return { stashed: [], leftUntracked };
  }

  // 逐路径 stash —— `git stash push -- <path>...`
  //
  // 为什么不一次全 stash：那样会把豁免路径也卷进去（见函数头）。
  // 为什么不循环单条 stash：那样会留下多个 stash 条目，pop 时容易搞混。
  //
  // ── 为什么每个路径加 `:(literal)` ────────────────────────────────
  //
  // git 的 pathspec **默认是 glob**：`**`、`?`、`[` 都有特殊含义。
  // 所以 `git stash push -- "f[1].txt"` 实际会命中 **`f1.txt`** ——
  // 把一个**没挡路**的文件也暂存了。
  //
  // 那不是小毛病：暂存会把人写的改动从工作区拿走。
  // 静默暂存了不该暂存的文件 = 人以为改动还在，实际不在。
  //
  // `:(literal)` 是 git 的 pathspec magic —— **关闭**通配，
  // 路径按字面匹配。（实测：加 `:(literal)` 后只暂存 `f[1].txt`，
  // `f1.txt` 留在工作区。）
  const literalPaths = trackedBlocking.map((p) => `:(literal)${p}`);
  const res = git(['stash', 'push', '--', ...literalPaths], targetDir);
  if (!res.ok) {
    return {
      stashed: [],
      leftUntracked,
      error: res.stderr || res.stdout || 'git stash 失败。',
    };
  }

  return { stashed: trackedBlocking, leftUntracked };
}
