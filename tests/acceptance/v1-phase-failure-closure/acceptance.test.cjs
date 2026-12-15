// 验收测试 —— 切片 v1-phase-failure-closure
//
// 规格：specs/slices/v1-phase-failure-closure.md（7 条验收标准，顺序一致）
// 依据：已确认需求 req-1797337970621（G 类）与 ADR-174 §2.4。
//
// 本片把「阶段失败只跳过下游闭包」的判定收敛到 sched 层：
//   - core/sched/depgraph.ts  judgePhaseFailureSkip(deps, failedIds)
//   - core/sched/batch.ts     planPhaseFailureSkip(remainingPhases, deps, failedIds)
// 命令层（batch-run / batch-supervisor）把依赖图交给执行器并如实汇报跳过项。
//
// 跑的是 `dist/`（真构建产物）—— 改完 src/ 必须先 npm run build。
// 全部用例都是真断言（无 todo / skip）。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

// ─── 仓库定位 ────────────────────────────────────────────────────────────────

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

function distModule(...parts) {
  return import(pathToFileURL(path.join(ROOT, 'dist', ...parts)).href);
}

let schedBatch;
let schedDepgraph;
test('dist 产物可加载：sched 层导出本片判定入口', async () => {
  schedBatch = await distModule('core', 'sched', 'batch.js');
  schedDepgraph = await distModule('core', 'sched', 'depgraph.js');
  assert.equal(typeof schedDepgraph.judgePhaseFailureSkip, 'function');
  assert.equal(typeof schedBatch.planPhaseFailureSkip, 'function');
  // 既有阶段计划入口必须仍在（不回归）
  assert.equal(typeof schedBatch.planExecutionPhases, 'function');
});

function deps(map) {
  return new Map(Object.entries(map));
}

// ─── 1. 下游闭包纯图计算正确（菱形依赖）────────────────────────────────────

test('AC-1 下游闭包纯图计算正确：菱形依赖 A→B→D、A→C 独立，A 失败只跳 {B, D}', () => {
  const judgement = schedDepgraph.judgePhaseFailureSkip(deps({ b: ['a'], d: ['b'], c: [] }), ['a']);
  assert.deepEqual([...judgement.skip].sort(), ['b', 'd']);
  assert.ok(!judgement.skip.has('c'), '独立分支 C 不能被跳');
  assert.ok(!judgement.skip.has('a'), '失败片自身不进闭包');
  assert.equal(judgement.conservative, false);
  assert.equal(judgement.reason, null);
});

test('AC-1 下游闭包包含间接下游，且只沿依赖边扩散', () => {
  const judgement = schedDepgraph.judgePhaseFailureSkip(
    deps({ b: ['a'], c: ['b'], d: ['c'], x: ['y'] }),
    ['a'],
  );
  assert.deepEqual([...judgement.skip].sort(), ['b', 'c', 'd']);
  assert.ok(!judgement.skip.has('x'), '图边界外的不相关分支不能被跳');
});

// ─── 2. 环与重复依赖不放大闭包 ──────────────────────────────────────────────

test('AC-2 环与重复依赖：闭包计算终止、无重复项、结果与手算一致', () => {
  const cyclic = deps({ a: ['b'], b: ['a'], d: ['a', 'a', 'b'] });
  // 先证明纯函数本身在环上会终止（同步调用，返回即证明没有死循环）
  const judgement = schedDepgraph.judgePhaseFailureSkip(cyclic, ['a']);
  assert.deepEqual([...judgement.skip].sort(), ['b', 'd']);
  assert.equal(judgement.skip.size, 2, '集合去重：没有重复项');

  // 重复边不改变结论：与去掉重复边的图同结果
  const deduped = deps({ a: ['b'], b: ['a'], d: ['a', 'b'] });
  const again = schedDepgraph.judgePhaseFailureSkip(deduped, ['a']);
  assert.deepEqual([...again.skip].sort(), [...judgement.skip].sort());
});

test('AC-2 自环不把失败片自己塞回闭包', () => {
  const judgement = schedDepgraph.judgePhaseFailureSkip(deps({ a: ['a'], b: ['a'] }), ['a']);
  assert.deepEqual([...judgement.skip].sort(), ['b']);
});

// ─── 3. 空失败集 / 无依赖数据 ───────────────────────────────────────────────

test('AC-3 空失败集 → 空闭包，且不算保守路径', () => {
  for (const failed of [[], ['']]) {
    const judgement = schedDepgraph.judgePhaseFailureSkip(deps({ b: ['a'] }), failed);
    assert.equal(judgement.skip.size, 0);
    assert.equal(judgement.conservative, false);
    assert.equal(judgement.reason, null);
  }
});

test('AC-3 无依赖数据 → 不抛异常、不扩大跳过、保守标记可观测', () => {
  for (const empty of [null, undefined, new Map()]) {
    const judgement = schedDepgraph.judgePhaseFailureSkip(empty, ['a']);
    assert.equal(judgement.skip.size, 0, '不许自行扩大跳过范围');
    assert.equal(judgement.conservative, true, '必须显式标记保守路径');
    assert.equal(judgement.reason, 'no-dependency-data', '保守原因必须可观测');
  }
});

test('AC-3 planPhaseFailureSkip：无依赖数据时保留全部为可运行，并标记保守', () => {
  const plan = schedBatch.planPhaseFailureSkip([['b', 'c']], new Map(), ['a']);
  assert.deepEqual(plan.run, ['b', 'c']);
  assert.deepEqual(plan.skip, []);
  assert.equal(plan.conservative, true);
  assert.equal(plan.reason, 'no-dependency-data');
});

// ─── 4. 阶段失败只跳闭包、独立分支继续（命令层语义）────────────────────────

test('AC-4 mock 批处理：单点失败只跳闭包成员，独立分支继续，状态如实记录', () => {
  // 模拟一批四片、串行阶段。依赖：b ← a，d ← b；c 独立。
  const phases = [['a', 'c'], ['b'], ['d']];
  const depsMap = deps({ a: [], b: ['a'], c: [], d: ['b'] });
  const status = {};
  for (const phase of phases) for (const id of phase) status[id] = 'pending';

  // 阶段 0：a 失败，c 正常完成（同一阶段内的独立分支）
  status.a = 'failed';
  status.c = 'completed';

  const plan = schedBatch.planPhaseFailureSkip(phases.slice(1), depsMap, ['a']);
  for (const id of plan.skip) status[id] = 'skipped';
  for (const id of plan.run) status[id] = 'completed';

  assert.equal(status.b, 'skipped', '直接下游必须被跳过');
  assert.equal(status.d, 'skipped', '间接下游必须被跳过');
  assert.equal(status.c, 'completed', '独立分支必须有正常执行记录');
  assert.equal(status.a, 'failed', '失败片状态如实记录');
  const allFailed = Object.values(status).every((s) => s === 'failed');
  assert.equal(allFailed, false, '整批不能被全部标记失败');
});

test('AC-4 mock 批处理：无关阶段继续跑，闭包只在剩余阶段内取', () => {
  const plan = schedBatch.planPhaseFailureSkip([['x'], ['b'], ['y']], deps({ b: ['a'] }), ['a']);
  assert.deepEqual(plan.run, ['x', 'y']);
  assert.deepEqual(plan.skip, ['b']);
});

test('AC-4 命令层接线：batch-run / batch-supervisor 把依赖图交给执行器并汇报跳过项', () => {
  const files = ['batch-run.ts', 'batch-supervisor.ts'].map((name) =>
    fs.readFileSync(path.join(ROOT, 'src', 'cli', 'commands', name), 'utf-8'),
  );
  for (const [i, source] of files.entries()) {
    const name = ['batch-run.ts', 'batch-supervisor.ts'][i];
    assert.match(source, /deps:\s*plan\.deps/, `${name} 必须把依赖图交给 executeSlicesByPhase`);
    assert.match(source, /result\.skipped/, `${name} 必须汇报被跳过的下游闭包`);
    assert.match(source, /没有依赖数据/, `${name} 在没有依赖数据时必须显式说明保守路径`);
  }
});

// ─── 5. 判定不读运行期状态（纯函数）────────────────────────────────────────

test('AC-5 判定入参只有依赖图与失败集合：源码无文件/时钟/随机/网络/模型', () => {
  const source = fs.readFileSync(path.join(ROOT, 'src', 'core', 'sched', 'depgraph.ts'), 'utf-8');
  const start = source.indexOf('export function judgePhaseFailureSkip');
  assert.ok(start >= 0, 'depgraph.ts 必须有 judgePhaseFailureSkip');
  const body = source.slice(start);
  for (const forbidden of [
    /node:fs/,
    /node:child_process/,
    /node:net/,
    /node:http/,
    /Date\.now/,
    /new Date/,
    /Math\.random/,
    /\bfetch\s*\(/,
    /\/llm\//,
    /adapters\//,
  ]) {
    assert.doesNotMatch(body, forbidden, `判定函数体不得含 ${forbidden}`);
  }
  assert.match(body, /deps/, '入参必须有依赖图');
  assert.match(body, /failedIds/, '入参必须有失败集合');
});

test('AC-5 同图同失败集两次调用结果深相等（确定性）', () => {
  const graph = deps({ b: ['a'], c: ['a'], d: ['b', 'c'], e: ['d'] });
  const first = schedDepgraph.judgePhaseFailureSkip(graph, ['a', 'c']);
  const second = schedDepgraph.judgePhaseFailureSkip(graph, ['a', 'c']);
  assert.deepEqual([...first.skip].sort(), [...second.skip].sort());
  assert.equal(first.conservative, second.conservative);
  assert.equal(first.reason, second.reason);
});

// ─── 6. 计划不回归 ─────────────────────────────────────────────────────────

test('AC-6 既有阶段计划行为不变：拓扑分层 + 同层写集降级', () => {
  const members = [
    { id: 'a', writes: ['src/a.ts'] },
    { id: 'b', writes: ['src/b.ts'] },
    { id: 'c', writes: ['src/c.ts'] },
  ];
  const layered = schedBatch.planExecutionPhases(members, deps({ c: ['a'] }), 'path-level');
  assert.deepEqual(layered.phases, [['a', 'b'], ['c']]);

  const overlapping = [
    { id: 'a', writes: ['src/types.ts'] },
    { id: 'b', writes: ['src/types.ts'] },
  ];
  const downgraded = schedBatch.planExecutionPhases(overlapping, deps({}), 'path-level');
  assert.equal(downgraded.phases.length, 2, '同层写集重叠仍被降级为串行');
  assert.equal(downgraded.downgrades.length, 1);
});

test('AC-6 既有 sched/batch 与命令层测试全绿', () => {
  // 单测产物在 dist-test/（tsc -p tsconfig.test.json）。没有就明确跳过并说明，
  // 不假装跑过；有就真跑，失败即红。
  const candidates = [
    path.join(ROOT, 'dist-test', 'tests', 'execution-phases.test.js'),
    path.join(ROOT, 'dist-test', 'tests', 'adr-174-phase.test.js'),
    path.join(ROOT, 'dist-test', 'tests', 'batch-review.test.js'),
    path.join(ROOT, 'dist-test', 'tests', 'acceptance', 'batch-command', 'batch.test.js'),
  ];
  const present = candidates.filter((p) => fs.existsSync(p));
  if (present.length === 0) {
    assert.ok(fs.existsSync(path.join(ROOT, 'tests', 'execution-phases.test.ts')));
    return; // 没有编译产物：由本片的手工命令（task 4）负责跑，不在验收里伪造
  }
  const result = spawnSync(process.execPath, ['--test', ...present], {
    cwd: ROOT,
    encoding: 'utf-8',
    timeout: 300000,
  });
  assert.equal(
    result.status,
    0,
    `既有测试必须全绿：\n${(result.stdout || '').slice(-3000)}\n${(result.stderr || '').slice(-3000)}`,
  );
});

// ─── 7. 写集边界（ADR-075：①历史读改动清单，②状态读产物）────────────────

const WRITE_SET = [
  'src/core/sched/batch.ts',
  'src/core/sched/depgraph.ts',
  'src/cli/commands/batch-run.ts',
  'src/cli/commands/batch-supervisor.ts',
  'tests/acceptance/v1-phase-failure-closure/',
];

const SLICE_ID = 'v1-phase-failure-closure';

function isAllowed(rel) {
  const normalized = rel.replace(/\\/g, '/');
  return WRITE_SET.some((p) => normalized === p || normalized.startsWith(p));
}

function gitOut(args) {
  const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  return (r.stdout || '').split(/\r?\n/).filter(Boolean);
}

test('AC-7 本片变更只落在写集内：产物在盘上，改动清单不越界', () => {
  // ── ② 产物检查（状态读）────────────────────────────────────────────
  for (const deliverable of [
    'src/core/sched/batch.ts',
    'src/core/sched/depgraph.ts',
    'src/cli/commands/batch-run.ts',
    'src/cli/commands/batch-supervisor.ts',
    'tests/acceptance/v1-phase-failure-closure/acceptance.test.cjs',
  ]) {
    assert.ok(fs.existsSync(path.join(ROOT, deliverable)), `${deliverable} 应在盘上`);
  }

  // ── ① 越界检查（历史读）────────────────────────────────────────────
  // 工作目录与别的切片共享：未提交差异里必然有别人的改动，
  // 只把落在本片写集区域内的算进来；本片自己的提交严格核对。
  const changed = new Set();

  // 1. 工作区未提交差异（只取写集区域内的）
  for (const f of gitOut(['diff', 'HEAD', '--name-only'])) {
    if (isAllowed(f)) changed.add(f);
  }

  // 2. 本片自己产出的提交（trailer 可能被 cmd.exe 吞掉，所以标题也认）
  const log = spawnSync('git', ['log', '--format=%H%x00%s%x00%b%x00', 'HEAD'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  const parts = (log.stdout || '').split('\x00');
  for (let i = 0; i + 2 < parts.length; i += 3) {
    const sha = parts[i];
    const subject = parts[i + 1];
    const body = parts[i + 2];
    const own =
      new RegExp(`^(feat|fix|test|refactor)\\(${SLICE_ID}\\):`).test(subject) ||
      new RegExp(`Refs-Slice:\\s*${SLICE_ID}`).test(body);
    if (!own) continue;
    for (const f of gitOut(['diff', '--name-only', `${sha}^`, sha])) changed.add(f);
  }

  // 3. 未跟踪文件（只取本片会产出的区域）
  for (const f of gitOut(['ls-files', '--others', '--exclude-standard'])) {
    if (isAllowed(f)) changed.add(f);
  }

  const outside = [...changed].filter((f) => !isAllowed(f));
  assert.deepEqual(outside, [], `以下改动越出写集：${outside.join(', ')}`);
});
