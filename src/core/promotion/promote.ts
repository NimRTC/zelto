// 「仅在盘上」完成片进版本分支 —— 策略核心（spec v3-promotion-strategy）
//
// 目的：完成片的写集在磁盘上、`.zelto/` 被 gitignore 时，仍能以可审计的
// 方式进入版本分支。
//
// 怎么做（对应 spec 的风险与设计上下文）：
//   1. 只推**完成片**（state === 'completed'，规格说的「完成片」）；
//   2. 落点按 merge/retro 同一口径解析（`resolveEffectiveTargetFor`，
//      ADR-079 —— 推广的落点与合并的落点必须是同一个，否则 D-11 的老形状）；
//   3. 写集按**磁盘存在 + 内容哈希**校验（风险 5，不依赖 git 跟踪）；
//   4. 先写 `promote.executed` 事件（链上追加，风险 2/3 的事件布局），
//      再用 commit-tree + 临时 index **无 checkout** 提交到目标分支，
//      提交信息嵌入事件引用与证据哈希（风险 4 —— `git show -s --format=%B`
//      可自测解析）。
//
// C1: 状态只在文件里 —— 事件落 events.jsonl，提交落 git，锁是临时协调物。
// C2/C6: core/ 内，只用 Node 内置，不 import adapters/。
// C3: 判定确定性 —— 只读文件 + git 事实，不调模型、不触网。

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendChainedEvent, type ChainEnvelope, eventFilePath } from '../events/chain.js';
import { git } from '../git/facts.js';
import { fail, type LifecycleOutcome, ok } from '../lifecycle/types.js';
import { pathInWriteSet } from '../pathspec/index.js';
import {
  type MergeCandidateSource,
  type MergeTarget,
  resolveEffectiveTargetFor,
} from '../pending/merge-candidates.js';
import type { SliceData } from '../slice/store.js';
import { buildPromoteMessage, eventRef } from './commit-message.js';
import { verifyPromoteEvidence } from './evidence.js';
import { gitIdentityEnv } from './git.js';
import type { PromoteContext, PromoteFacts, PromoteOptions } from './types.js';

/** 切片的隔离 worktree 目录（`.zelto/worktrees/<id>`，与仓库惯例一致）。 */
function worktreeDirOf(repoRoot: string, sliceId: string): string {
  return join(repoRoot, '.zelto', 'worktrees', sliceId);
}

/** 盘上源目录：切片的 worktree 优先，不存在则仓库根。 */
function resolveSourceDir(repoRoot: string, sliceId: string): string {
  const wt = worktreeDirOf(repoRoot, sliceId);
  return existsSync(wt) ? wt : repoRoot;
}

function mergeCandidateSource(ctx: PromoteContext): MergeCandidateSource {
  return {
    store: ctx.store,
    events: ctx.events,
    repoRoot: ctx.repoRoot,
    worktreePath: (sliceId: string) => {
      const p = worktreeDirOf(ctx.repoRoot, sliceId);
      return existsSync(p) ? p : null;
    },
    branchFor: (sliceId: string) => `slice/${sliceId}`,
    versionsDir: join(ctx.repoRoot, '.zelto', 'versions'),
    zeltoDir: join(ctx.repoRoot, '.zelto'),
  };
}

/** 目标分支的 tip commit；分支不存在 → null。 */
function branchTipOf(branch: string, repoRoot: string): string | null {
  const res = git(['rev-parse', '--verify', `refs/heads/${branch}`], repoRoot);
  if (!res.ok) return null;
  const commit = res.stdout.trim();
  return commit || null;
}

/**
 * 把盘上写集提交到目标分支 —— 无 checkout。
 *
 * 用 commit-tree + 临时 index（GIT_INDEX_FILE）：
 *   read-tree  从基点树填临时 index
 *   hash-object -w + update-index --cacheinfo  把盘上文件写进 index（gitignore 无关）
 *   ls-files + force-remove  移除「写集里、基点树里有、盘上已删」的文件
 *   write-tree → commit-tree -p <基点> → update-ref 推进目标分支
 *
 * 全程不碰工作树、不碰主 index —— 状态只落在 git 对象库与分支 ref。
 *
 * **update-ref 用比较交换（CAS）**：传 oldvalue 而不是三参数。三参数在目标分支
 * 被别的 promote 推进时会**静默覆盖**，把对方的提交变成孤儿（没有 ref 指向它，
 * 只能在 reflog 里捞）。CAS 失败说明有人在并发推进 → 重读 tip、重造提交再来。
 * 重试不重复写事件：`promote.executed` 在进入本函数前已经写过一次。
 */
function createPromoteCommit(input: {
  repoRoot: string;
  branch: string;
  base: string;
  sourceDir: string;
  artifacts: string[];
  writes: string[];
  message: string;
}): { ok: true; commit: string } | { ok: false; error: string } {
  const MAX_ATTEMPTS = 5;
  let base = input.base;
  let lastError = '';
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const res = createPromoteCommitOnce(input, base);
    if (res.ok) return res;
    if (!res.retryable) return { ok: false, error: res.error };
    lastError = res.error;
    // 分支被并发推进：重读最新 tip 作为新的基点。
    const tip = branchTipOf(input.branch, input.repoRoot);
    if (tip === null) return { ok: false, error: `目标分支 "${input.branch}" 在重试时消失了` };
    base = tip;
  }
  return {
    ok: false,
    error: `update-ref 连续 ${MAX_ATTEMPTS} 次因分支被并发推进而失败：${lastError}`,
  };
}

/** 一轮提交；retryable 表示 CAS 失败（分支被并发推进）可重来。 */
function createPromoteCommitOnce(
  input: {
    repoRoot: string;
    branch: string;
    sourceDir: string;
    artifacts: string[];
    writes: string[];
    message: string;
  },
  base: string,
): { ok: true; commit: string } | { ok: false; error: string; retryable?: boolean } {
  const tmpDir = mkdtempSync(join(tmpdir(), 'zelto-promote-'));
  const indexFile = join(tmpDir, 'index');
  const env = { ...process.env, ...gitIdentityEnv(), GIT_INDEX_FILE: indexFile };
  const run = (args: string[]): string => {
    const out = execFileSync('git', args, {
      cwd: input.repoRoot,
      env,
      encoding: 'utf8',
      timeout: 60_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return String(out).trim();
  };
  try {
    run(['read-tree', base]);
    for (const artifact of input.artifacts) {
      const blob = run(['hash-object', '-w', join(input.sourceDir, artifact)]);
      run(['update-index', '--add', '--cacheinfo', `100644,${blob},${artifact}`]);
    }
    removeDeletedWriteFiles(run, input);
    const tree = run(['write-tree']);
    const commit = run(['commit-tree', tree, '-p', base, '-m', input.message]);
    // CAS：分支仍是 base 才推进。三参数会静默覆盖并发推进（见上方注释）。
    run(['update-ref', `refs/heads/${input.branch}`, commit, base]);
    return { ok: true, commit };
  } catch (e) {
    const err = e as {
      stderr?: string | Buffer;
      message?: string;
    };
    const detail = err.stderr ? String(err.stderr).trim() : (err.message ?? 'git 失败');
    // 「期望值与现状不符」才是可重试的；其它错误（权限、坏 ref）重试也没用。
    const retryable = /is at .* but expected|cannot lock ref/i.test(detail);
    return retryable ? { ok: false, error: detail, retryable } : { ok: false, error: detail };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/** 移除「写集里、基点树里有、但盘上已删」的文件 —— 让推广如实反映最终写集。 */
function removeDeletedWriteFiles(
  run: (args: string[]) => string,
  input: { sourceDir: string; writes: string[] },
): void {
  const listed = run(['ls-files', '--cached'])
    .split('\n')
    .filter(Boolean)
    .map((entry) => entry.replace(/^"(.+)"$/, '$1'));
  for (const entry of listed) {
    if (!input.writes.some((w) => pathInWriteSet(entry, [w]))) continue;
    if (!existsSync(join(input.sourceDir, entry))) {
      run(['update-index', '--force-remove', entry]);
    }
  }
}

/**
 * 推广一片完成片进版本分支。
 *
 * @returns `LifecycleOutcome` —— ok 时 `facts` 是 {@link PromoteFacts}。
 */
export async function promoteSlice(
  ctx: PromoteContext,
  sliceId: string,
  options: PromoteOptions = {},
): Promise<LifecycleOutcome> {
  // 1. 切片存在
  let slice: SliceData;
  try {
    slice = await ctx.store.read(sliceId);
  } catch {
    return fail(`切片 "${sliceId}" 不存在`, [
      `${join(ctx.store.slicesDir, `${sliceId}.json`)} 读不到`,
    ]);
  }

  // 2. 只推完成片
  if (slice.state !== 'completed') {
    return fail(`切片 "${sliceId}" 不是完成片（当前状态 ${slice.state}）—— 只有 completed 可推广`, [
      `可推广状态是 completed（完成片）。当前是 ${slice.state}。`,
    ]);
  }

  // 3. 盘上源目录
  const sourceDir = options.sourceDir ?? resolveSourceDir(ctx.repoRoot, sliceId);

  // 4. 写集盘上校验 + 证据哈希（风险 5）
  const evidence = verifyPromoteEvidence(slice.writes, sourceDir);
  if (!evidence.ok) {
    return fail(
      `写集校验失败：${evidence.reason}`,
      evidence.missing.map((m) => `缺失：${m}`),
    );
  }
  const evidenceHash = evidence.evidenceHash as string;

  // 5. 落点解析（merge/retro 同一口径，ADR-079）
  const explicit = options.target?.trim();
  const target = resolveEffectiveTargetFor(
    mergeCandidateSource(ctx),
    sliceId,
    explicit ? ({ branch: explicit, dir: ctx.repoRoot } as MergeTarget) : undefined,
  );
  if (target.branch === null) {
    return fail(
      `切片 "${sliceId}" 没有可推广的版本分支落点`,
      explicit
        ? [`显式 --target ${explicit} 解析到了主干（main/HEAD）—— promote 是「进版本分支」的动作`]
        : target.delivered
          ? [`切片所属版本已交付（delivered），产物已在主干 —— 没有版本分支可推`]
          : [`切片不在任何版本计划里，也没有显式 --target —— 请用 --target version/<label> 指定`],
    );
  }

  // 6. 目标分支必须存在
  const tip = branchTipOf(target.branch, ctx.repoRoot);
  if (tip === null) {
    return fail(`目标分支 "${target.branch}" 不存在`, [
      '先确认版本分支存在（zelto version start 会创建它），或检查分支名拼写',
    ]);
  }

  // 7. 先写 promote.executed 事件（提交信息要引用它的序号）
  let envelope: ChainEnvelope;
  try {
    envelope = appendChainedEvent({
      eventFile: eventFilePath(ctx.eventsDir, sliceId),
      slice: sliceId,
      type: 'promote.executed',
      actor: ctx.actor,
      payload: {
        sliceId,
        target: target.eventLabel,
        branch: target.branch,
        evidenceHash,
        artifacts: evidence.artifacts,
        via: ctx.via,
      },
    });
  } catch (e) {
    return fail(`写 promote.executed 事件失败：${(e as Error).message}`);
  }
  const eventRefValue = eventRef(sliceId, envelope.runSeq);

  // 8. 无 checkout 提交到目标分支
  const commitRes = createPromoteCommit({
    repoRoot: ctx.repoRoot,
    branch: target.branch,
    base: tip,
    sourceDir,
    artifacts: evidence.artifacts,
    writes: slice.writes,
    message: buildPromoteMessage({ sliceId, eventRef: eventRefValue, evidenceHash }),
  });
  if (!commitRes.ok) {
    // 补偿事件：`promote.executed` 已经上链，而提交失败。
    //
    // 不补的话链上只有「已执行」没有「失败」—— 事后读事件流的人会以为
    // 这次推广成功了（或至少不知道它失败了），而分支上并没有对应提交。
    // 事件是追溯的唯一证据载体（C4），证据必须说完全部事实。
    //
    // 补偿写失败不覆盖原错误：真正的病因是提交失败，不是事件写不进去。
    try {
      appendChainedEvent({
        eventFile: eventFilePath(ctx.eventsDir, sliceId),
        slice: sliceId,
        type: 'promote.failed',
        actor: ctx.actor,
        payload: {
          sliceId,
          target: target.eventLabel,
          branch: target.branch,
          evidenceHash,
          executedEventRef: eventRefValue,
          reason: commitRes.error,
          via: ctx.via,
        },
      });
    } catch {
      // 见上：原错误更重要，事件写不进去只记在 details 里。
    }
    return fail(`提交到 ${target.branch} 失败`, [commitRes.error], [], {
      eventRef: eventRefValue,
      evidenceHash,
    });
  }

  const facts: PromoteFacts = {
    sliceId,
    commit: commitRes.commit,
    branch: target.branch,
    eventLabel: target.eventLabel,
    eventRef: eventRefValue,
    runSeq: envelope.runSeq,
    evidenceHash,
    artifacts: evidence.artifacts,
  };
  return ok(
    `切片 "${sliceId}" 已推广到 ${target.branch}（提交 ${commitRes.commit.slice(0, 12)}）`,
    facts,
  );
}
