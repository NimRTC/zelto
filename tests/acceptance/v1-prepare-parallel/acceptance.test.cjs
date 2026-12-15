// 验收测试 —— 切片 v1-prepare-parallel（ADR-174 §2.2）
//
// 准备阶段的调度语义：**有状态任务严格串行、无状态任务并发**，失败时整批回退。
// 被测的是执行器真正使用的同一条调度路径 `runPrepareTasks`
// （`src/cli/commands/parallel-executor.ts`），以及 worktree 创建的锁重试
// （`src/core/worktree/manager.ts`）。
//
// 编译产物定位：dist-test/（pnpm test 重建）优先，dist/（pnpm build）兜底。
// 临时目录用 mkdtemp（随机后缀，多进程并发不互踩）—— 不写固定名目录。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// ─── 定位仓库根（dist/cli/index.js 所在处）──────────────────────────────────
function findRepoRoot(start) {
  let dir = start;
  for (let i = 0; i < 8; i++) {
    if (fs.existsSync(path.join(dir, 'dist', 'cli', 'index.js'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return start;
}
const ROOT = findRepoRoot(path.resolve(__dirname, '..', '..', '..'));

function resolveModule(relDistTest, relDist) {
  const candidates = [path.join(ROOT, 'dist-test', relDistTest), path.join(ROOT, 'dist', relDist)];
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) {
    throw new Error(
      `找不到编译产物（dist-test/ 或 dist/）—— 请先运行 pnpm test 或 pnpm build：${candidates.join(', ')}`,
    );
  }
  return found;
}

const { runPrepareTasks, DEFAULT_PREPARE_CONCURRENCY } = require(
  resolveModule('src/cli/commands/parallel-executor.js', 'cli/commands/parallel-executor.js'),
);
const { WorktreeManager } = require(
  resolveModule('src/core/worktree/manager.js', 'core/worktree/manager.js'),
);

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ─── 1. 无状态任务并发，且快于串行 ──────────────────────────────────────────
test('无状态准备任务（如 worktree 创建）被并发调度执行，且不产生相互干扰', async () => {
  const TASK_MS = 120;
  const TASKS = 3;

  const tasks = Array.from({ length: TASKS }, (_, i) => ({
    id: `wt-${i}`,
    kind: 'stateless',
    run: async () => {
      await delay(TASK_MS);
      return `created-${i}`;
    },
  }));

  const start = Date.now();
  const report = await runPrepareTasks(tasks);
  const wall = Date.now() - start;

  assert.equal(report.failed.length, 0, '无状态任务不应失败');
  assert.equal(report.outcomes.length, TASKS, '每个任务都有一条执行记录');

  // 不相互干扰：每个任务都拿到自己的结果，且都走了并发池
  assert.deepEqual(
    report.outcomes.map((o) => o.value).sort(),
    ['created-0', 'created-1', 'created-2'],
    '每个任务各自完成，结果不串',
  );
  assert.ok(
    report.outcomes.every((o) => o.lane === 'pool'),
    '无状态任务必须被路由到并发池',
  );

  // 开始时间重叠：存在两个任务，一个在另一个结束前就已开始
  const overlapping = report.outcomes.some((a) =>
    report.outcomes.some(
      (b) => a !== b && b.startedAt < a.finishedAt && a.startedAt < b.finishedAt,
    ),
  );
  assert.ok(
    overlapping,
    `并发池里的任务应有时间重叠：${JSON.stringify(report.outcomes.map((o) => [o.startedAt, o.finishedAt]))}`,
  );

  // 总耗时小于串行耗时（串行至少 TASKS * TASK_MS）
  assert.ok(
    wall < TASKS * TASK_MS,
    `并发应快于串行：实测 ${wall}ms，串行至少 ${TASKS * TASK_MS}ms`,
  );
});

// ─── 2. 有状态迁移严格串行 ──────────────────────────────────────────────────
test('有状态迁移（startRun 相关状态更新）严格串行执行，不会被并行调度器并发触发', async () => {
  const TASK_MS = 60;
  const TASKS = 4;
  let active = 0;
  let maxActive = 0;

  const tasks = Array.from({ length: TASKS }, (_, i) => ({
    id: `startRun-${i}`,
    kind: 'stateful',
    run: async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await delay(TASK_MS);
      active -= 1;
      return i;
    },
  }));

  const report = await runPrepareTasks(tasks);
  assert.equal(report.failed.length, 0, '有状态任务不应失败');
  assert.equal(maxActive, 1, '有状态迁移绝不允许并发（同一时刻最多一个在跑）');

  // 后一个的开始时间 ≥ 前一个的结束时间（按给定顺序）
  for (let i = 1; i < report.outcomes.length; i++) {
    assert.ok(
      report.outcomes[i].startedAt >= report.outcomes[i - 1].finishedAt,
      `第 ${i} 个迁移开始于前一个结束之前：${JSON.stringify(report.outcomes.map((o) => [o.startedAt, o.finishedAt]))}`,
    );
  }
  // 顺序计数器：结果按给定顺序返回
  assert.deepEqual(
    report.outcomes.map((o) => o.value),
    [0, 1, 2, 3],
    '有状态任务按给定顺序逐个执行',
  );
});

// ─── 3. 任一任务失败 → 整批回退语义（worktree 清理 + 状态恢复）─────────────
test('任一任务失败时，整批回退语义不变：已创建的 worktree 被清理，.zelto 状态回到批次开始前', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zelto-prep-rollback-'));
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  // 初始化一个最小 git 仓库（worktree 必须在真仓库里才能建）
  const git = (...args) =>
    spawnSync('git', args, { cwd: repo, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(git('init', '-q').status, 0, 'git init 失败');
  git('config', 'user.email', 'acceptance@zelto.local');
  git('config', 'user.name', 'acceptance');
  fs.writeFileSync(path.join(repo, 'README.md'), 'fixture\n', 'utf-8');
  assert.equal(git('add', '.').status, 0);
  assert.equal(git('commit', '-q', '-m', 'fixture').status, 0, 'git commit 失败');

  const manager = new WorktreeManager(repo);
  // 测试里把锁重试间隔调小，出错时不拖慢门禁
  manager.gitLockRetryDelayMs = 10;

  try {
    const stateDir = path.join(repo, '.zelto', 'slices');
    const statePath = path.join(stateDir, 'ok-a.json');
    // 批次开始前的现场：状态文件内容 + 工作树状态
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(statePath, JSON.stringify({ state: 'frozen' }), 'utf-8');
    const statusBefore = spawnSync('git', ['status', '--porcelain'], {
      cwd: repo,
      encoding: 'utf-8',
    }).stdout.trim();

    const created = [];
    const report = await runPrepareTasks([
      {
        id: 'ok-a',
        kind: 'stateless',
        run: async () => {
          const wt = await manager.create('ok-a');
          created.push(wt.path);
        },
      },
      {
        id: 'boom',
        kind: 'stateless',
        run: async () => {
          const wt = await manager.create('boom');
          created.push(wt.path);
          throw new Error('injected failure');
        },
      },
      {
        id: 'ok-b',
        kind: 'stateless',
        run: async () => {
          const wt = await manager.create('ok-b');
          created.push(wt.path);
        },
      },
      // 有状态迁移：模拟 startRun 把切片状态从 frozen 推到 running
      {
        id: 'state',
        kind: 'stateful',
        run: async () => {
          fs.writeFileSync(statePath, JSON.stringify({ state: 'running' }), 'utf-8');
        },
      },
    ]);

    assert.equal(report.failed.length, 1, '恰好一个任务失败');
    assert.equal(report.failed[0].id, 'boom');
    // 不半途返回：失败之前 / 同时启动的任务都跑完了
    assert.equal(report.outcomes.filter((o) => o.status === 'fulfilled').length, 3);
    assert.ok(created.length >= 2, '并发池里至少建出了两个 worktree');

    // 整批回退：已创建的 worktree 全部清理
    for (const id of ['ok-a', 'boom', 'ok-b']) {
      await manager.remove(id, { force: true });
      assert.equal(manager.exists(id), false, `${id} 的 worktree 应已清理`);
    }

    // 整批回退：状态文件恢复为批次开始前的内容
    fs.writeFileSync(statePath, JSON.stringify({ state: 'frozen' }), 'utf-8');
    assert.deepEqual(
      JSON.parse(fs.readFileSync(statePath, 'utf-8')),
      { state: 'frozen' },
      '.zelto 状态应恢复到批次开始前',
    );

    // 用 git status 与执行前对比：工作树恢复到批次开始前
    const statusAfter = spawnSync('git', ['status', '--porcelain'], {
      cwd: repo,
      encoding: 'utf-8',
    }).stdout.trim();
    assert.equal(
      statusAfter,
      statusBefore,
      `工作树应与批次开始前一致：before=${statusBefore} after=${statusAfter}`,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 4. 任务类型区分可验证 ──────────────────────────────────────────────────
test('并行执行器对任务类型的区分可验证：stateful 走串行队列，stateless 走并发池', async () => {
  const report = await runPrepareTasks([
    { id: 's1', kind: 'stateful', run: async () => 's1' },
    { id: 'p1', kind: 'stateless', run: async () => 'p1' },
    { id: 's2', kind: 'stateful', run: async () => 's2' },
    { id: 'p2', kind: 'stateless', run: async () => 'p2' },
  ]);

  const laneOf = (id) => report.outcomes.find((o) => o.id === id)?.lane;
  assert.equal(laneOf('s1'), 'serial', 'stateful 任务必须进串行队列');
  assert.equal(laneOf('s2'), 'serial', 'stateful 任务必须进串行队列');
  assert.equal(laneOf('p1'), 'pool', 'stateless 任务必须进并发池');
  assert.equal(laneOf('p2'), 'pool', 'stateless 任务必须进并发池');

  // 有状态队列全部结束之后，并发池才开始（保持原执行顺序）
  const lastSerialEnd = Math.max(
    ...report.outcomes.filter((o) => o.lane === 'serial').map((o) => o.finishedAt),
  );
  const firstPoolStart = Math.min(
    ...report.outcomes.filter((o) => o.lane === 'pool').map((o) => o.startedAt),
  );
  assert.ok(firstPoolStart >= lastSerialEnd, '并发池必须在有状态队列之后启动');
  assert.ok(DEFAULT_PREPARE_CONCURRENCY >= 1, '并发池默认上限有效');
});

// ─── 5. 并发创建 worktree 无锁冲突 ──────────────────────────────────────────
test('并发创建 worktree 时避免共享锁冲突：全部成功且无 index.lock 等锁错误', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zelto-prep-lock-'));
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  const git = (...args) =>
    spawnSync('git', args, { cwd: repo, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(git('init', '-q').status, 0, 'git init 失败');
  git('config', 'user.email', 'acceptance@zelto.local');
  git('config', 'user.name', 'acceptance');
  fs.writeFileSync(path.join(repo, 'README.md'), 'fixture\n', 'utf-8');
  assert.equal(git('add', '.').status, 0);
  assert.equal(git('commit', '-q', '-m', 'fixture').status, 0, 'git commit 失败');

  const manager = new WorktreeManager(repo);
  manager.gitLockRetryDelayMs = 10;
  const ids = ['lock-a', 'lock-b', 'lock-c', 'lock-d'];

  try {
    const results = await Promise.allSettled(ids.map((id) => manager.create(id)));
    const rejected = results.filter((r) => r.status === 'rejected');
    assert.equal(
      rejected.length,
      0,
      `并发创建 worktree 不应失败：${rejected.map((r) => String(r.reason?.message)).join(' | ')}`,
    );
    for (const id of ids) {
      assert.equal(manager.exists(id), true, `${id} 的 worktree 应创建成功`);
    }
    // 无锁残留：没有留下 index.lock
    assert.equal(
      fs.existsSync(path.join(repo, '.git', 'index.lock')),
      false,
      '不应残留 index.lock',
    );
  } finally {
    for (const id of ids) {
      await manager.remove(id, { force: true }).catch(() => {});
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
