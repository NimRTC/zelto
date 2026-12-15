// gate-baseline-attribution 验收（ADR-180 阶段一）
//
// 阶段一只做「失败集提取 + 事件记录」，不改门禁判定：
//   AC-01 失败时 gate.result 带 failedTests
//   AC-02 failedTests 与 results[].failures[].test 同源
//   AC-03 通过时不写 failedTests
//   AC-04 判定不变（passed 的结论不受聚合影响）
//   AC-05 确定性：纯函数聚合，无模型/网络
//   AC-06 驾驶舱对 failedTests 的展示
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..', '..');
function findRepoRoot(start) {
  let dir = start;
  for (let i = 0; i < 8; i++) {
    if (fs.existsSync(path.join(dir, 'dist-test', 'src'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return start;
}
const REPO = findRepoRoot(ROOT);

function loadExecutor() {
  const p = path.join(REPO, 'dist-test', 'src', 'core', 'gate', 'executor.js');
  assert.ok(fs.existsSync(p), 'dist-test 必须已构建（先 npm run build / pnpm test）');
  return require(p);
}
function loadStore() {
  return require(path.join(REPO, 'dist-test', 'src', 'core', 'slice', 'store.js'));
}
function loadEvents() {
  return require(path.join(REPO, 'dist-test', 'src', 'core', 'events', 'stream.js'));
}

async function withExecutor(config, fn) {
  const { GateExecutor } = loadExecutor();
  const { SliceStore } = loadStore();
  const { EventStream } = loadEvents();
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'zelto-acc-adr180-'));
  const slicesDir = path.join(base, 'slices');
  const eventsDir = path.join(base, 'events');
  fs.mkdirSync(slicesDir, { recursive: true });
  fs.mkdirSync(eventsDir, { recursive: true });
  try {
    const store = new SliceStore(slicesDir);
    const events = new EventStream(eventsDir);
    const executor = new GateExecutor(store, events, config, base);
    return await fn({ executor, store, events, base });
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

async function seedSlice(store, id) {
  const slice = store.create(id, `slice ${id}`);
  slice.state = 'frozen';
  slice.spec.frozenHash = 'abc123';
  slice.spec.frozenAt = new Date().toISOString();
  await store.write(slice);
}

async function lastGateResult(events, id) {
  const evts = await events.read(id);
  const rs = evts.filter((e) => e.type === 'gate.result');
  assert.ok(rs.length > 0, '应当有 gate.result');
  return rs[rs.length - 1];
}

test('AC-01 失败时 gate.result 带 failedTests', async () => {
  await withExecutor(
    {
      commands: [
        {
          name: 'test',
          run: `node -e "console.log('not ok 1 - alpha'); console.log('not ok 2 - beta'); process.exit(1)"`,
        },
      ],
      timeoutSec: 30,
      retry: { max: 0, budgetStepUsd: 0.05 },
    },
    async ({ executor, store, events }) => {
      await seedSlice(store, 'acc-fail');
      const report = await executor.execute('acc-fail');
      assert.equal(report.passed, false);
      const evt = await lastGateResult(events, 'acc-fail');
      assert.equal(evt.payload.passed, false);
      assert.ok(Array.isArray(evt.payload.failedTests));
      assert.ok(evt.payload.failedTests.length >= 1);
    },
  );
});

test('AC-02 failedTests 与 results[].failures[].test 同源', async () => {
  await withExecutor(
    {
      commands: [
        { name: 'test', run: `node -e "console.log('not ok 1 - gamma'); process.exit(1)"` },
      ],
      timeoutSec: 30,
      retry: { max: 0, budgetStepUsd: 0.05 },
    },
    async ({ executor, store, events }) => {
      await seedSlice(store, 'acc-same');
      await executor.execute('acc-same');
      const evt = await lastGateResult(events, 'acc-same');
      const known = new Set(
        (evt.payload.results || []).flatMap((r) => (r.failures || []).map((f) => f.test)),
      );
      for (const n of evt.payload.failedTests || []) assert.ok(known.has(n), `"${n}" 必须同源`);
    },
  );
});

test('AC-03 通过时不写 failedTests', async () => {
  await withExecutor(
    {
      commands: [{ name: 'echo', run: 'echo ok' }],
      timeoutSec: 30,
      retry: { max: 0, budgetStepUsd: 0.05 },
    },
    async ({ executor, store, events }) => {
      await seedSlice(store, 'acc-pass');
      const report = await executor.execute('acc-pass');
      assert.equal(report.passed, true);
      const evt = await lastGateResult(events, 'acc-pass');
      assert.equal(Object.hasOwn(evt.payload, 'failedTests'), false);
    },
  );
});

test('AC-04 判定不变：passed 的结论与聚合无关', async () => {
  await withExecutor(
    {
      commands: [{ name: 'echo', run: 'echo ok' }],
      timeoutSec: 30,
      retry: { max: 0, budgetStepUsd: 0.05 },
    },
    async ({ executor, store }) => {
      await seedSlice(store, 'acc-verdict-pass');
      const ok = await executor.execute('acc-verdict-pass');
      assert.equal(ok.passed, true);
    },
  );
  await withExecutor(
    {
      commands: [{ name: 'false', run: 'exit 1' }],
      timeoutSec: 30,
      retry: { max: 0, budgetStepUsd: 0.05 },
    },
    async ({ executor, store }) => {
      await seedSlice(store, 'acc-verdict-fail');
      const bad = await executor.execute('acc-verdict-fail');
      assert.equal(bad.passed, false);
    },
  );
});

test('AC-05 确定性：聚合是纯函数，无模型/网络', async () => {
  const { aggregateFailedTests } = loadExecutor();
  const input = [
    {
      failures: [
        { test: 'x', message: '' },
        { test: 'y', message: '' },
      ],
    },
    { failures: [{ test: 'x', message: '' }] },
  ];
  const a = aggregateFailedTests(input);
  const b = aggregateFailedTests(input);
  assert.deepEqual(a, ['x', 'y']);
  assert.deepEqual(a, b);
});

test('AC-06 驾驶舱展示 failedTests', () => {
  const app = fs.readFileSync(
    path.join(REPO, 'src', 'adapters', 'web', 'frontend', 'app.js'),
    'utf-8',
  );
  assert.match(app, /function gateResultCell\(/);
  assert.match(app, /failedTests/);
  assert.match(app, /e\.type === 'gate\.result' \? gateResultCell\(e\) : e\.type/);
});
