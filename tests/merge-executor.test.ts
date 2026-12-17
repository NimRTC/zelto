import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { executeMergePlan, isOwnWorktreeRoot } from '../src/cli/commands/merge-executor.js';
import { EventStream } from '../src/core/events/stream.js';
import { gitSupportsMergeTree, gitVersion, resetGitVersionCache } from '../src/core/git/facts.js';
// ADR-147 决策一：合并计划构建搬进 core —— CLI 与 Web 驾驶舱共用同一份。
import { buildMergePlan } from '../src/core/sched/merge-plan.js';
import type { SliceData } from '../src/core/slice/store.js';

/**
 * Merge orchestration integration tests.
 *
 * See docs/adr-012-parallel-coordination.md section 3.4.
 *
 * Covers the three acceptance criteria of slice C:
 * 1. Two parallel slices merge into main one after another; the second one does
 *    not fail because of --ff-only.
 * 2. On a real conflict the merge stops, reports the conflicting files, and the
 *    main branch stays buildable.
 * 3. Every merge produces a merge.completed event carrying the slice id and
 *    the merge commit.
 */

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    timeout: 30_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/**
 * 本机 git 支不支持 `merge-tree --write-tree`（≥ 2.38）。
 *
 * ADR-157 的预演是**有前提的**：老 git 上根本没有 `--write-tree`，
 * 预演判「判不了」，冲突只能等真实合并失败才暴露。
 * 断言「冲突由预演发现」（`detectedBy: 'merge-tree'`）等于断言一个
 * 不存在的世界 —— 老 git 上应当**跳过并说清原因**，而不是红。
 *
 * 降级路径本身由 `tests/adr-157-degraded-mode.test.ts` 守着（注入版本，不靠真机）。
 */
function requireMergeTree(t: { skip: (reason: string) => void }): boolean {
  resetGitVersionCache();
  const repo = makeRepo();
  try {
    if (gitSupportsMergeTree(repo)) return true;
    const version = gitVersion(repo);
    t.skip(
      `本机 git ${version ? `${version.major}.${version.minor}` : '（版本判不出来）'} < 2.38` +
        ' —— merge-tree --write-tree 不可用，本用例跳过',
    );
    return false;
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

/** Create a throwaway repo with a single commit. */
function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'zelto-merge-'));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test']);
  writeFileSync(join(dir, 'README.md'), '# base\n');
  git(dir, ['add', 'README.md']);
  git(dir, ['commit', '-m', 'base']);
  return dir;
}

/** Create a branch off main that commits one file, then return to main. */
function makeBranch(repo: string, branch: string, file: string, content: string): string {
  git(repo, ['checkout', '-b', branch]);
  writeFileSync(join(repo, file), content);
  git(repo, ['add', file]);
  git(repo, ['commit', '-m', `commit ${file}`]);
  git(repo, ['checkout', 'main']);
  return branch;
}

function makeSlice(id: string, writes: string[]): SliceData {
  return {
    id,
    title: `Slice ${id}`,
    state: 'completed',
    spec: { path: `specs/slices/${id}.md`, frozenHash: 'abc', frozenAt: new Date().toISOString() },
    acceptance: { dir: `tests/acceptance/${id}/`, oracleSrc: null },
    baseCommit: null,
    drift: { detected: false, reason: null, at: null },
    trace: { requirements: [], contracts: [], tests: [] },
    traceWaiver: null,
    baseline: false,
    writes,
    runs: [],
    stall: { class: null, autoResolved: 0, gateRetries: 0 },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

function existsInRepo(repo: string, file: string): boolean {
  try {
    git(repo, ['cat-file', '-e', `HEAD:${file}`]);
    return true;
  } catch {
    return false;
  }
}

function readFile(repo: string, file: string): string {
  try {
    return readFileSync(join(repo, file), 'utf-8');
  } catch {
    return '';
  }
}

describe('merge orchestration — acceptance', () => {
  it('切片分支只在远端 → 从远端拉下来再合（远端独有的分支也要合得掉）', async () => {
    // 病灶（实测 nimrtc，2026-12-04）：`origin/slice/r2-fec-ulpfec-flexfec`
    // 在远端存在，**本地分支已被删**。
    //
    // 执行器的动作是「本地没有就从远端 fetch 出本地分支再合」——
    // 但这一段长期是**死代码**：候选清单那一关只认本地分支，
    // 远端独有的切片根本进不了候选清单，执行器不会被叫起来。
    // （候选清单那一侧的口径补全在 `tests/remote-only-slice-branch.test.ts`。）
    //
    // 这个用例钉住执行器这一侧：**分支只在远端时，合并要真的成功**。
    const repo = makeRepo();
    const bare = mkdtempSync(join(tmpdir(), 'zelto-merge-remote-bare-'));
    try {
      // 一个当远端用的空仓库
      git(bare, ['init', '--bare', '-b', 'main']);

      // 切片分支：推上远端，然后本地删掉 —— 只剩远端
      git(repo, ['checkout', '-b', 'slice/remote-only']);
      writeFileSync(join(repo, 'remote.txt'), 'remote work\n');
      git(repo, ['add', 'remote.txt']);
      git(repo, ['commit', '-m', 'remote slice work']);
      git(repo, ['remote', 'add', 'origin', bare]);
      git(repo, ['push', '-u', 'origin', 'slice/remote-only']);
      git(repo, ['checkout', 'main']);
      git(repo, ['branch', '-D', 'slice/remote-only']);

      const slices = new Map<string, SliceData>([
        ['remote-only', makeSlice('remote-only', ['remote.txt'])],
      ]);
      const plan = await buildMergePlan({
        ids: ['remote-only'],
        slices,
        specDir: join(repo, 'specs', 'slices'),
      });
      plan.strategy = 'sequential_ff';
      for (const phase of plan.phases) phase.strategy = 'sequential_ff';

      const events = new EventStream(mkdtempSync(join(tmpdir(), 'zelto-merge-ev-remote-')));
      const result = await executeMergePlan(
        plan,
        [{ id: 'remote-only', branch: 'slice/remote-only', baseCommit: null }],
        { events, repoRoot: repo },
      );

      assert.equal(result.aborted, false, '远端独有的分支不该导致中止');
      assert.deepEqual(result.merged, ['remote-only'], '远端独有的切片应当合进来');
      assert.ok(existsInRepo(repo, 'remote.txt'), '产物应当落到目标分支上');
      assert.equal(result.conflicts.length, 0, '不该报冲突');
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(bare, { recursive: true, force: true });
    }
  });

  it('criterion 1: two parallel slices merge in order, second does not fail on ff-only', async () => {
    const repo = makeRepo();
    try {
      const alpha = makeBranch(repo, 'slice/alpha', 'alpha.txt', 'alpha\n');
      const beta = makeBranch(repo, 'slice/beta', 'beta.txt', 'beta\n');

      const slices = new Map<string, SliceData>([
        ['alpha', makeSlice('alpha', ['alpha.txt'])],
        ['beta', makeSlice('beta', ['beta.txt'])],
      ]);

      const plan = await buildMergePlan({
        ids: ['alpha', 'beta'],
        slices,
        specDir: join(repo, 'specs', 'slices'),
      });

      // Force sequential_ff: the first slice fast-forwards, the second one has
      // to fall back to a merge commit.
      plan.strategy = 'sequential_ff';
      for (const phase of plan.phases) phase.strategy = 'sequential_ff';

      const events = new EventStream(mkdtempSync(join(tmpdir(), 'zelto-merge-ev1-')));
      const result = await executeMergePlan(
        plan,
        [
          { id: 'alpha', branch: alpha, baseCommit: null },
          { id: 'beta', branch: beta, baseCommit: null },
        ],
        { events, repoRoot: repo },
      );

      assert.equal(result.aborted, false, 'no conflict expected');
      assert.deepEqual(result.merged, ['alpha', 'beta'], 'both slices should merge');
      assert.ok(existsInRepo(repo, 'alpha.txt'));
      assert.ok(existsInRepo(repo, 'beta.txt'));

      // The second slice's history has diverged from main, so the degraded path
      // (merge commit) must be taken.
      const betaLog = await events.read('beta');
      const phaseDone = betaLog.find((e) => e.type === 'merge.phase_complete');
      assert.ok(phaseDone, 'beta should have a merge.phase_complete event');
      assert.equal(
        phaseDone!.payload.strategy,
        'merge_commit',
        'diverged history falls back to merge commit',
      );
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('criterion 2: on a real conflict the merge stops and main stays clean', async () => {
    const repo = makeRepo();
    try {
      const one = makeBranch(repo, 'slice/one', 'shared.txt', 'from one\n');
      const two = makeBranch(repo, 'slice/two', 'shared.txt', 'from two\n');

      const slices = new Map<string, SliceData>([
        ['one', makeSlice('one', ['shared.txt'])],
        ['two', makeSlice('two', ['shared.txt'])],
      ]);

      const plan = await buildMergePlan({
        ids: ['one', 'two'],
        slices,
        specDir: join(repo, 'specs', 'slices'),
      });

      // Overlapping write-sets normally yield the manual strategy (no automatic
      // execution). Force a merge commit here to exercise the conflict path.
      plan.strategy = 'merge_commit';
      for (const phase of plan.phases) phase.strategy = 'merge_commit';

      const events = new EventStream(mkdtempSync(join(tmpdir(), 'zelto-merge-ev2-')));
      const result = await executeMergePlan(
        plan,
        [
          { id: 'one', branch: one, baseCommit: null },
          { id: 'two', branch: two, baseCommit: null },
        ],
        { events, repoRoot: repo },
      );

      assert.equal(result.aborted, true, 'conflict should abort the merge');
      assert.ok(result.conflicts.length > 0);
      const reported = result.conflicts.flatMap((c) => c.files);
      assert.ok(
        reported.includes('shared.txt'),
        `conflicting file list should contain shared.txt, got ${JSON.stringify(reported)}`,
      );

      // main is not polluted by the conflict: the tree is clean and the file
      // holds the version that was merged before the conflict.
      assert.equal(git(repo, ['status', '--porcelain']).trim(), '', 'tree should stay clean');
      assert.equal(readFile(repo, 'shared.txt').trim(), 'from one');
      let mergeHead = '';
      try {
        mergeHead = git(repo, ['rev-parse', '--verify', 'MERGE_HEAD']).trim();
      } catch {
        mergeHead = '';
      }
      assert.equal(mergeHead, '', 'MERGE_HEAD should be cleared');

      // merge.conflict is recorded against the real slice id.
      const log = await events.read('two');
      const conflictEvent = log.find((e) => e.type === 'merge.conflict');
      assert.ok(conflictEvent, 'a merge.conflict event should exist');
      assert.equal(conflictEvent!.slice, 'two');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('criterion 3: merge.completed carries the slice id and the merge commit', async () => {
    const repo = makeRepo();
    try {
      const gamma = makeBranch(repo, 'slice/gamma', 'gamma.txt', 'gamma\n');
      const slices = new Map<string, SliceData>([['gamma', makeSlice('gamma', ['gamma.txt'])]]);

      const plan = await buildMergePlan({
        ids: ['gamma'],
        slices,
        specDir: join(repo, 'specs', 'slices'),
      });

      const events = new EventStream(mkdtempSync(join(tmpdir(), 'zelto-merge-ev3-')));
      const result = await executeMergePlan(
        plan,
        [{ id: 'gamma', branch: gamma, baseCommit: null }],
        { events, repoRoot: repo },
      );

      assert.deepEqual(result.merged, ['gamma']);

      const log = await events.read('gamma');
      const completed = log.find((e) => e.type === 'merge.completed');
      assert.ok(completed, 'a merge.completed event should exist');
      // The event must land on the real slice id, not a pseudo slice.
      assert.equal(completed!.slice, 'gamma');
      assert.equal(completed!.payload.sliceId, 'gamma');
      const mergeCommit = completed!.payload.mergeCommit as string;
      assert.ok(
        typeof mergeCommit === 'string' && mergeCommit.length > 0,
        'merge.completed should carry the merge commit',
      );
      assert.equal(mergeCommit, git(repo, ['rev-parse', 'HEAD']).trim());

      assert.ok(log.some((e) => e.type === 'merge.planned'));
      assert.ok(log.some((e) => e.type === 'merge.phase_complete'));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('uncommitted zelto-managed spec files do not block a merge (ADR-039 §3)', async () => {
    const repo = makeRepo();
    try {
      const epsilon = makeBranch(repo, 'slice/epsilon', 'epsilon.txt', 'epsilon\n');
      const slices = new Map<string, SliceData>([
        ['epsilon', makeSlice('epsilon', ['epsilon.txt'])],
      ]);
      const plan = await buildMergePlan({
        ids: ['epsilon'],
        slices,
        specDir: join(repo, 'specs', 'slices'),
      });
      plan.strategy = 'sequential_ff';
      for (const phase of plan.phases) phase.strategy = 'sequential_ff';

      // 规格文件未提交 —— 它是追溯链的出处，不是代码改动，合并不该被它挡住
      mkdirSync(join(repo, 'specs', 'slices'), { recursive: true });
      writeFileSync(join(repo, 'specs', 'slices', 'epsilon.md'), '# spec\n');

      const events = new EventStream(mkdtempSync(join(tmpdir(), 'zelto-merge-ev5-')));
      const logs: string[] = [];
      const result = await executeMergePlan(
        plan,
        [{ id: 'epsilon', branch: epsilon, baseCommit: null }],
        { events, repoRoot: repo, log: (m: string) => logs.push(m) },
      );

      assert.deepEqual(
        result.merged,
        ['epsilon'],
        'uncommitted spec files must not block the merge',
      );
      assert.ok(
        logs.some((l) => l.includes('zelto 管理的规格文件')),
        `应说明规格文件不影响合并，实际日志：${logs.join(' | ')}`,
      );
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('uncommitted source changes still block a merge', async () => {
    const repo = makeRepo();
    try {
      const zeta = makeBranch(repo, 'slice/zeta', 'zeta.txt', 'zeta\n');
      const slices = new Map<string, SliceData>([['zeta', makeSlice('zeta', ['zeta.txt'])]]);
      const plan = await buildMergePlan({
        ids: ['zeta'],
        slices,
        specDir: join(repo, 'specs', 'slices'),
      });
      plan.strategy = 'sequential_ff';
      for (const phase of plan.phases) phase.strategy = 'sequential_ff';

      // 人改了代码没提交 —— 这正是守卫要拦的
      writeFileSync(join(repo, 'README.md'), '# base, edited\n');

      const events = new EventStream(mkdtempSync(join(tmpdir(), 'zelto-merge-ev6-')));
      const logs: string[] = [];
      const result = await executeMergePlan(
        plan,
        [{ id: 'zeta', branch: zeta, baseCommit: null }],
        { events, repoRoot: repo, log: (m: string) => logs.push(m) },
      );

      assert.deepEqual(result.merged, [], 'uncommitted code changes must block the merge');
      assert.ok(
        logs.some((l) => l.includes('已跳过自动合并')),
        `应说明为什么跳过合并，实际日志：${logs.join(' | ')}`,
      );
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('records merge.stale_base and falls back to a merge commit when the base drifted', async () => {
    const repo = makeRepo();
    try {
      const base = git(repo, ['rev-parse', 'HEAD']).trim();
      const delta = makeBranch(repo, 'slice/delta', 'delta.txt', 'delta\n');
      // Move main forward so the slice base is no longer an ancestor of HEAD.
      writeFileSync(join(repo, 'main.txt'), 'main\n');
      git(repo, ['add', 'main.txt']);
      git(repo, ['commit', '-m', 'main moves on']);

      const slices = new Map<string, SliceData>([['delta', makeSlice('delta', ['delta.txt'])]]);
      const plan = await buildMergePlan({
        ids: ['delta'],
        slices,
        specDir: join(repo, 'specs', 'slices'),
      });
      plan.strategy = 'sequential_ff';
      for (const phase of plan.phases) phase.strategy = 'sequential_ff';

      const events = new EventStream(mkdtempSync(join(tmpdir(), 'zelto-merge-ev4-')));
      const result = await executeMergePlan(
        plan,
        [{ id: 'delta', branch: delta, baseCommit: base }],
        { events, repoRoot: repo },
      );

      assert.deepEqual(result.merged, ['delta']);
      assert.deepEqual(result.staleBase, ['delta']);

      const log = await events.read('delta');
      assert.ok(
        log.some((e) => e.type === 'merge.stale_base'),
        'a merge.stale_base event should exist',
      );
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

// ─── ADR-157：合并期真冲突预演（决策八）────────────────────────────────
//
// 这一组守的是**行为变更**，不是判据本身（判据在 merge-tree-preview.test.ts）：
//
// 1. 冲突在**真实合并动手之前**就被发现（`detectedBy: 'merge-tree'`），
//    目标分支保持合并前的可构建状态；
// 2. **冲突片跳过，同 phase 其它片继续合并**（决策八）——
//    这是与旧行为（一片冲突拖死整批）的区别；
// 3. `merge.conflict` 事件记清 `mergedSoFar`（已合入了哪些片）。
describe('ADR-157 — 合并期预演与批次处置', () => {
  it('冲突在真实合并之前被捕获，目标分支保持合并前状态', async (t) => {
    if (!requireMergeTree(t)) return;
    const repo = makeRepo();
    try {
      // 两片都改 shared.txt 的同一处 —— 真冲突
      git(repo, ['checkout', '-b', 'slice/one']);
      writeFileSync(join(repo, 'shared.txt'), 'from one\n');
      git(repo, ['add', 'shared.txt']);
      git(repo, ['commit', '-m', 'one']);
      git(repo, ['checkout', 'main']);

      git(repo, ['checkout', '-b', 'slice/two']);
      writeFileSync(join(repo, 'shared.txt'), 'from two\n');
      git(repo, ['add', 'shared.txt']);
      git(repo, ['commit', '-m', 'two']);
      git(repo, ['checkout', 'main']);

      // main 也改同一处 —— 于是 main 与 slice/two 撞上
      writeFileSync(join(repo, 'shared.txt'), 'from main\n');
      git(repo, ['add', 'shared.txt']);
      git(repo, ['commit', '-m', 'main moves on']);

      const slices = new Map<string, SliceData>([
        ['one', makeSlice('one', ['shared.txt'])],
        ['two', makeSlice('two', ['shared.txt'])],
      ]);
      const plan = await buildMergePlan({
        ids: ['one', 'two'],
        slices,
        specDir: join(repo, 'specs', 'slices'),
      });
      plan.strategy = 'merge_commit';
      for (const phase of plan.phases) phase.strategy = 'merge_commit';

      const events = new EventStream(mkdtempSync(join(tmpdir(), 'zelto-merge-adv157-')));
      const logs: string[] = [];
      const result = await executeMergePlan(
        plan,
        [
          { id: 'one', branch: 'slice/one', baseCommit: null },
          { id: 'two', branch: 'slice/two', baseCommit: null },
        ],
        { events, repoRoot: repo, log: (m: string) => logs.push(m) },
      );

      assert.ok(result.conflicts.length > 0, '应报告冲突');
      assert.ok(
        result.conflicts.flatMap((c) => c.files).includes('shared.txt'),
        '冲突清单应含 shared.txt',
      );

      // 目标工作区干净 —— 预演是只读的
      assert.equal(git(repo, ['status', '--porcelain']).trim(), '', '工作区应保持干净');
      // MERGE_HEAD 不该存在（预演没动过索引）
      let mergeHead = '';
      try {
        mergeHead = git(repo, ['rev-parse', '--verify', 'MERGE_HEAD']).trim();
      } catch {
        mergeHead = '';
      }
      assert.equal(mergeHead, '', 'MERGE_HEAD 不该存在');

      const log = await events.read('two');
      const conflictEvent = log.find((e) => e.type === 'merge.conflict');
      assert.ok(conflictEvent, '应有 merge.conflict 事件');
      assert.equal(
        conflictEvent!.payload.detectedBy,
        'merge-tree',
        '冲突应被标记为预演发现（真实合并还没动手）',
      );
      assert.ok(
        logs.some((l) => l.includes('合并预演发现冲突')),
        `日志应说明是预演发现的，实际：${logs.join(' | ')}`,
      );
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('决策八：冲突片跳过，同 phase 其它片继续合并', async (t) => {
    if (!requireMergeTree(t)) return;
    const repo = makeRepo();
    try {
      // 切片 id 决定同 phase 内的处理顺序（topologicalSort 按 sliceId 排序）：
      // `alpha` 排在 `zulu` 之前 —— 冲突发生时 `alpha` 已经合入了，
      // `mergedSoFar` 才真的记得到东西。
      //
      // good 片：独立文件，与谁都不撞
      git(repo, ['checkout', '-b', 'slice/alpha']);
      writeFileSync(join(repo, 'good.txt'), 'good\n');
      git(repo, ['add', 'good.txt']);
      git(repo, ['commit', '-m', 'good']);
      git(repo, ['checkout', 'main']);

      // bad 片：与 main 撞同一处
      git(repo, ['checkout', '-b', 'slice/zulu']);
      writeFileSync(join(repo, 'shared.txt'), 'from bad\n');
      git(repo, ['add', 'shared.txt']);
      git(repo, ['commit', '-m', 'bad']);
      git(repo, ['checkout', 'main']);

      writeFileSync(join(repo, 'shared.txt'), 'from main\n');
      git(repo, ['add', 'shared.txt']);
      git(repo, ['commit', '-m', 'main moves on']);

      const slices = new Map<string, SliceData>([
        ['alpha', makeSlice('alpha', ['good.txt'])],
        ['zulu', makeSlice('zulu', ['shared.txt'])],
      ]);
      const plan = await buildMergePlan({
        ids: ['alpha', 'zulu'],
        slices,
        specDir: join(repo, 'specs', 'slices'),
      });
      plan.strategy = 'merge_commit';
      for (const phase of plan.phases) phase.strategy = 'merge_commit';

      const events = new EventStream(mkdtempSync(join(tmpdir(), 'zelto-merge-adv157b-')));
      const result = await executeMergePlan(
        plan,
        [
          { id: 'alpha', branch: 'slice/alpha', baseCommit: null },
          { id: 'zulu', branch: 'slice/zulu', baseCommit: null },
        ],
        { events, repoRoot: repo },
      );

      assert.ok(
        result.merged.includes('alpha'),
        '不冲突的片应照样合并（决策八：一片冲突不拖死整批）',
      );
      assert.ok(!result.merged.includes('zulu'), '冲突的片不该算已合入');
      assert.ok(result.conflicts.length > 0, '冲突片应被报告');
      assert.ok(existsInRepo(repo, 'good.txt'), '不冲突的片的产物应真的在目标分支上');

      // mergedSoFar 记清「已合入了哪些片」
      const log = await events.read('zulu');
      const conflictEvent = log.find((e) => e.type === 'merge.conflict');
      assert.ok(conflictEvent, '应有 merge.conflict 事件');
      const mergedSoFar = conflictEvent!.payload.mergedSoFar as string[] | undefined;
      assert.ok(Array.isArray(mergedSoFar), 'mergedSoFar 应是数组');
      assert.ok(
        mergedSoFar!.includes('alpha'),
        `mergedSoFar 应记清已合入的片，实际：${JSON.stringify(mergedSoFar)}`,
      );
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('不冲突的片不被误报 —— 预演不产生 merge.conflict', async (t) => {
    if (!requireMergeTree(t)) return;
    const repo = makeRepo();
    try {
      const ok = makeBranch(repo, 'slice/ok', 'ok.txt', 'ok\n');
      const slices = new Map<string, SliceData>([['ok', makeSlice('ok', ['ok.txt'])]]);
      const plan = await buildMergePlan({
        ids: ['ok'],
        slices,
        specDir: join(repo, 'specs', 'slices'),
      });
      plan.strategy = 'merge_commit';
      for (const phase of plan.phases) phase.strategy = 'merge_commit';

      const events = new EventStream(mkdtempSync(join(tmpdir(), 'zelto-merge-adv157c-')));
      const result = await executeMergePlan(plan, [{ id: 'ok', branch: ok, baseCommit: null }], {
        events,
        repoRoot: repo,
      });

      assert.deepEqual(result.merged, ['ok']);
      assert.deepEqual(result.conflicts, [], '不冲突的片不该报冲突');
      const log = await events.read('ok');
      assert.ok(!log.some((e) => e.type === 'merge.conflict'), '不该产生 merge.conflict 事件');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('空壳 targetDir → target-not-worktree 中止，不误报 worktree-dirty（2026-12-10 v1-halt 回归）', async () => {
    const repo = makeRepo();
    try {
      const branch = makeBranch(repo, 'slice/ok2', 'ok2.txt', 'ok2\n');
      // 主仓造一个未跟踪文件——旧行为会把它算成目标工作区脏
      writeFileSync(join(repo, 'untracked.txt'), 'should not blame target\n');
      const shellDir = join(repo, '.zelto', 'version-worktrees', 'v1');
      mkdirSync(shellDir, { recursive: true });

      assert.equal(isOwnWorktreeRoot(shellDir), false, '空壳目录无 .git，不是自身工作区根');
      assert.equal(isOwnWorktreeRoot(repo), true, '主仓根是自身工作区根');

      const slices = new Map<string, SliceData>([['ok2', makeSlice('ok2', ['ok2.txt'])]]);
      const plan = await buildMergePlan({
        ids: ['ok2'],
        slices,
        specDir: join(repo, 'specs', 'slices'),
      });
      plan.strategy = 'sequential_ff';
      for (const phase of plan.phases) phase.strategy = 'sequential_ff';

      const events = new EventStream(mkdtempSync(join(tmpdir(), 'zelto-merge-shell-')));
      const logs: string[] = [];
      const result = await executeMergePlan(plan, [{ id: 'ok2', branch, baseCommit: null }], {
        events,
        repoRoot: repo,
        targetDir: shellDir,
        targetLabel: 'version/v1',
        log: (m) => logs.push(m),
      });

      assert.equal(result.aborted, true);
      assert.equal(
        result.abortCode,
        'target-not-worktree',
        `应为 target-not-worktree，实际 ${result.abortCode}`,
      );
      assert.deepEqual(result.merged, []);
      assert.ok(
        logs.some((l) => l.includes('不是有效的 git 工作区')),
        `日志应点明目标无效：${logs.join(' | ')}`,
      );
      assert.ok(!logs.join('\n').includes('untracked.txt'), '不应把主仓文件算到空壳目录头上');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
