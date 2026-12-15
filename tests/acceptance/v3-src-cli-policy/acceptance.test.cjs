// 验收测试 —— slice: v3-src-cli-policy（ADR-174 §2.5 单一冲突判定）
// 跑的是 dist/ 真构建产物 —— 改完 src/ 必须先 npm run build。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..', '..', '..');
function findRepoRoot(start) {
  if (fs.existsSync(path.join(start, 'dist', 'cli', 'index.js'))) return start;
  const parent = path.dirname(start);
  if (parent === start) throw new Error(`找不到 dist/cli/index.js（从 ${start} 向上找）`);
  return findRepoRoot(parent);
}
const REPO = findRepoRoot(ROOT);
function importDist(...segs) {
  return import(pathToFileURL(path.join(REPO, 'dist', ...segs)).href);
}
function readSrc(rel) {
  return fs.readFileSync(path.join(REPO, rel), 'utf8');
}
const member = (id, writes) => ({ id, writes });

test('单一纯判定：gradeWriteSetsConflict/blocksParallel 为确定性纯函数；两文件都直接 import conflict-mode', async () => {
  const cm = await importDist('core', 'sched', 'conflict-mode.js');
  assert.equal(typeof cm.gradeWriteSetsConflict, 'function');
  assert.equal(typeof cm.blocksParallel, 'function');
  assert.equal(typeof cm.conflictDegradationPayloads, 'function');
  const fixtures = [
    ['contract-layer', ['src/types.ts'], ['src/types.ts']],
    ['contract-layer', ['src/shared.ts'], ['src/shared.ts']],
    ['path-level', ['src/shared.ts'], ['src/shared.ts']],
    ['path-level', ['src/a.ts'], ['src/b.ts']],
  ];
  for (const [mode, a, b] of fixtures) {
    const r1 = cm.gradeWriteSetsConflict(mode, a, b);
    const r2 = cm.gradeWriteSetsConflict(mode, a, b);
    assert.deepEqual(r1, r2, `${mode} ${a} vs ${b} 必须恒等`);
    assert.equal(cm.blocksParallel(mode, a, b), cm.blocksParallel(mode, a, b));
    assert.equal(cm.blocksParallel(mode, a, b), r1.blocking.length > 0);
  }
  // 三类 fixture 语义
  assert.equal(
    cm.blocksParallel('contract-layer', ['src/types.ts'], ['src/types.ts']),
    true,
    '契约层冲突应挡',
  );
  assert.equal(
    cm.blocksParallel('contract-layer', ['src/shared.ts'], ['src/shared.ts']),
    false,
    '契约层下普通代码重叠放行',
  );
  assert.equal(
    cm.blocksParallel('path-level', ['src/shared.ts'], ['src/shared.ts']),
    true,
    'path-level 下普通代码重叠挡',
  );
  assert.equal(cm.blocksParallel('path-level', ['src/a.ts'], ['src/b.ts']), false, '无冲突不挡');
  for (const rel of [
    'src/cli/commands/execution-plan.ts',
    'src/cli/commands/parallel-executor.ts',
  ]) {
    const src = readSrc(rel);
    assert.match(
      src,
      /from\s+['"][^'"]*core\/sched\/conflict-mode\.js['"]/,
      `${rel} 应直连 conflict-mode`,
    );
  }
});

test('阶段规划拥有冲突拆分：planExecutionPhases 产出 phases+downgrades；CLI 无贪心分批', async () => {
  const batch = await importDist('core', 'sched', 'batch.js');
  const plan = batch.planExecutionPhases(
    [member('a', ['src/types.ts']), member('b', ['src/types.ts']), member('c', ['src/other.ts'])],
    new Map(),
    'contract-layer',
  );
  assert.equal(plan.cycle, null);
  assert.equal(plan.phases.length, 2);
  const phaseOf = (id) => plan.phases.findIndex((p) => p.includes(id));
  assert.notEqual(phaseOf('a'), phaseOf('b'), '冲突两片应分属不同阶段');
  assert.equal(phaseOf('c'), phaseOf('a'), '无冲突片应与先行片同阶段');
  assert.equal(plan.downgrades.length, 1);
  assert.equal(plan.downgrades[0].sliceId, 'b');
  assert.deepEqual(plan.downgrades[0].conflictsWith, ['a']);
  assert.ok(
    Array.isArray(plan.downgrades[0].blockingPaths) && plan.downgrades[0].blockingPaths.length > 0,
  );
  for (const rel of [
    'src/cli/commands/execution-plan.ts',
    'src/cli/commands/parallel-executor.ts',
  ]) {
    const src = readSrc(rel);
    assert.ok(!src.includes('let placed'), `${rel} 不应含贪心分批实现`);
    assert.ok(!src.includes('groups[g].push'), `${rel} 不应含贪心分批实现`);
    assert.match(src, /planExecutionPhases|gradeWriteSetsConflict|conflictDegradationPayloads/);
  }
});

test('两条路径判定一致：blocksParallel 与 planExecutionPhases 拆分结论逐项一致（两模式）', async () => {
  const cm = await importDist('core', 'sched', 'conflict-mode.js');
  const batch = await importDist('core', 'sched', 'batch.js');
  const pairs = [
    [['src/types.ts'], ['src/types.ts']],
    [['src/shared.ts'], ['src/shared.ts']],
    [['src/a.ts'], ['src/b.ts']],
    [['src/core/'], ['src/core/types.ts']],
  ];
  for (const mode of ['contract-layer', 'path-level']) {
    for (const [a, b] of pairs) {
      const blocked = cm.blocksParallel(mode, a, b);
      const plan = batch.planExecutionPhases([member('a', a), member('b', b)], new Map(), mode);
      const split = plan.phases.length > 1 || plan.downgrades.length > 0;
      assert.equal(
        split,
        blocked,
        `${mode} ${a} vs ${b}: blocksParallel=${blocked} 但拆分=${split}`,
      );
    }
  }
});

test('降级必留痕：conflictDegradationPayloads 载荷完整 + EventStream 写读 + execution-plan 接线', async () => {
  const cm = await importDist('core', 'sched', 'conflict-mode.js');
  const normal = cm.conflictDegradationPayloads(
    [{ sliceId: 'b', conflictsWith: ['a'], blockingPaths: ['src/types.ts'] }],
    { mode: 'contract-layer', degraded: false, reason: null },
  );
  assert.equal(normal.length, 1);
  const p = normal[0];
  assert.equal(p.kind, 'conflict-degradation');
  assert.equal(p.sliceId, 'b');
  assert.deepEqual(p.conflictsWith, ['a']);
  assert.equal(p.fromMode, 'parallel');
  assert.equal(p.toMode, 'serial');
  assert.equal(p.judgeMode, 'contract-layer');
  assert.equal(p.degraded, false);
  assert.ok(typeof p.reason === 'string' && p.reason.length > 0);

  const degraded = cm.conflictDegradationPayloads(
    [{ sliceId: 'b', conflictsWith: ['a'], blockingPaths: ['src/shared.ts'] }],
    { mode: 'path-level', degraded: true, reason: 'git < 2.38 模式降级原因（测试）' },
  );
  assert.equal(degraded[0].kind, 'conflict-degradation');
  assert.equal(degraded[0].judgeMode, 'path-level');
  assert.equal(degraded[0].degraded, true);
  assert.ok(degraded[0].reason.includes('模式降级'));

  // EventStream 临时写入回读（复用既有事件类型 coord.phase_ready + kind 载荷）
  const { EventStream } = await importDist('core', 'events', 'stream.js');
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zelto-v3-events-'));
  try {
    const stream = new EventStream(baseDir);
    await stream.append('b', 'coord.phase_ready', 'zelto', degraded[0]);
    const events = await stream.read('b');
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'coord.phase_ready');
    assert.equal(events[0].payload.kind, 'conflict-degradation');
    assert.equal(events[0].payload.sliceId, 'b');
    assert.equal(events[0].payload.fromMode, 'parallel');
    assert.equal(events[0].payload.toMode, 'serial');
    assert.equal(events[0].payload.degraded, true);
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }

  const ep = readSrc('src/cli/commands/execution-plan.ts');
  assert.match(ep, /conflictDegradationPayloads\(/);
  assert.match(ep, /events\.append\(/);
  assert.match(ep, /conflict-degradation|coord\.phase_ready/);
});

test('ADR-174 记录三项决策：阶段规划拥有冲突拆分、两条路径共享同一纯判定、降级在事件中留痕', () => {
  const adr = readSrc('docs/adr/adr-174-parallel-and-long-run-throughput.md');
  assert.ok(adr.includes('阶段规划拥有冲突拆分'), 'ADR 应含「阶段规划拥有冲突拆分」');
  assert.ok(adr.includes('共享同一纯判定'), 'ADR 应含「共享同一纯判定」');
  assert.ok(adr.includes('降级在事件中留痕'), 'ADR 应含「降级在事件中留痕」');
  assert.ok(adr.includes('conflict-mode'), 'ADR 应提及 conflict-mode 真源');
});

test('无冲突不回归：全部同阶段、downgrades 为空、判定结论不变', async () => {
  const cm = await importDist('core', 'sched', 'conflict-mode.js');
  const batch = await importDist('core', 'sched', 'batch.js');
  for (const mode of ['contract-layer', 'path-level']) {
    assert.equal(cm.blocksParallel(mode, ['src/a.ts'], ['src/b.ts']), false);
    const plan = batch.planExecutionPhases(
      [member('a', ['src/a.ts']), member('b', ['src/b.ts']), member('c', ['src/c.ts'])],
      new Map(),
      mode,
    );
    assert.equal(plan.phases.length, 1, `${mode} 应全部同阶段`);
    assert.deepEqual([...plan.phases[0]].sort(), ['a', 'b', 'c']);
    assert.deepEqual(plan.downgrades, []);
  }
});
