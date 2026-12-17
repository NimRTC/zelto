// 验收测试 —— ADR-181 一期展示分组 + 真实数据进度仪表带
//
// 切片：adr181-ownership-cockpit-progress-band
// 规格：specs/slices/adr181-ownership-cockpit-progress-band.md
//
// 门禁②跑的是本文件，不是 tests/** 下的单测；这里把规格里可自动判定的
// 验收项落成真实断言。浏览器桌面/390px 检查由 agent 在 worktree 里执行，
// 结果写回切片说明；AC-06 的可点击定位在这里用结构断言覆盖。
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');

const ROOT = join(__dirname, '..', '..', '..');

function read(rel) {
  return readFileSync(join(ROOT, rel), 'utf8');
}

function sliceState() {
  return JSON.parse(read('.zelto/slices/adr181-ownership-cockpit-progress-band.json'));
}

test('AC-01 服务端归属元数据', () => {
  const api = read('src/adapters/web/api.ts');
  assert.match(api, /SliceSummary/);
  assert.match(api, /classifySliceOwnership/);
  assert.match(api, /\bgroup\??\s*:/, 'api.ts must add an additive group field');
  assert.match(api, /order\s*:/, 'group metadata must carry server order');
});

test('AC-02 服务端序位', () => {
  const api = read('src/adapters/web/api.ts');
  assert.match(api, /plan\.versions/);
  assert.match(api, /\.slices/);
  assert.doesNotMatch(
    api,
    /updatedAt[^;]*sort/,
    'server grouping order must not be derived from updatedAt',
  );
});

test('AC-03 前端不再猜归属', () => {
  const app = read('src/adapters/web/frontend/app.js');
  assert.doesNotMatch(app, /function\s+groupLabelOf/, 'groupLabelOf regex must be removed');
  assert.match(app, /\bgroup\b/, 'frontend must consume server group metadata');
});

test('AC-04 行动队列不重复', () => {
  const app = read('src/adapters/web/frontend/app.js');
  assert.match(app, /actionQueue|renderActionQueue|行动队列/);
  assert.match(app, /frozen/, 'frozen must remain a pending execution state');
  const first = app.indexOf('viewSlices');
  assert.ok(first >= 0);
  assert.ok(app.slice(first, first + 1600).includes('/api/slices'));
});

test('AC-05 仪表带位置与口径', () => {
  const app = read('src/adapters/web/frontend/app.js');
  const overview = app.indexOf('function viewOverview');
  const band = app.indexOf('renderProgressBand');
  const statusCard = app.indexOf('状态总览', overview);
  assert.ok(overview >= 0 && band > overview);
  assert.ok(statusCard > overview);
  assert.ok(band < statusCard, 'progress band must render before status cards');
  assert.match(app, /plan-coverage/);
  assert.match(app, /artifactOnBranch/);
  assert.doesNotMatch(app, /完成度\s*\d+(\.\d+)?\s*%/, 'no synthesized completion percentage');
});

test('AC-06 点击定位', () => {
  const app = read('src/adapters/web/frontend/app.js');
  assert.match(app, /group\s*=|\?group=|hash/, 'group filter must be encoded in URL/hash');
  assert.match(app, /location\.hash|window\.location/);
});

test('AC-07 轻量游戏化与降级', () => {
  const css = read('src/adapters/web/frontend/styles.css');
  for (const selector of [
    '.progress-band',
    '.progress-rail',
    '.rail-seg',
    '.milestone-pips',
    '.slice-ticket',
  ]) {
    assert.ok(css.includes(selector), `missing style ${selector}`);
  }
  assert.match(css, /prefers-reduced-motion/);
  const app = read('src/adapters/web/frontend/app.js');
  assert.doesNotMatch(app, /new\s+WebSocket|EventSource\(/);
});

test('AC-08 手机端', () => {
  const css = read('src/adapters/web/frontend/styles.css');
  const mobileAt = css.indexOf('@media (max-width: 720px)');
  assert.ok(mobileAt >= 0);
  assert.match(css.slice(mobileAt), /\.progress-band/);
  assert.match(css.slice(mobileAt), /44px/);
});

test('AC-09 性能不回退', () => {
  const app = read('src/adapters/web/frontend/app.js');
  const views = app.match(/fetchJSON\(['"]\/api\/slices['"]/g) || [];
  assert.equal(
    views.length,
    0,
    'view code should use the shared load/promise path, not extra fetchJSON',
  );
  const perfTest = read('tests/web-cockpit-perf.test.ts');
  assert.match(perfTest, /pending-actions/);
  assert.match(perfTest, /worktrees/);
});

test('AC-10 硬约束', () => {
  const state = sliceState();
  const expected = [
    'src/adapters/web/api.ts',
    'src/adapters/web/frontend/app.js',
    'src/adapters/web/frontend/styles.css',
    'tests/web-slices-cockpit.test.ts',
    'tests/web-overview-information-architecture.test.ts',
    'tests/web-cockpit-readability.test.ts',
    'tests/web-mobile-usability.test.ts',
    'docs/adr/adr-181-slice-ownership-governance-and-cockpit-grouping.md',
    'docs/zelto-下一步优化方向.md',
    'tests/acceptance/adr181-ownership-cockpit-progress-band/acceptance.test.cjs',
  ];
  for (const path of expected) assert.ok(state.writes.includes(path), `missing write: ${path}`);
  assert.ok(!state.writes.some((p) => p.startsWith('src/core/')));
  assert.ok(!state.writes.some((p) => p.startsWith('contracts/')));
  assert.ok(
    !state.writes.some(
      (p) => p.startsWith('tests/acceptance/') && p !== expected[expected.length - 1],
    ),
  );
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.dependencies?.react, undefined);
  assert.equal(pkg.dependencies?.vue, undefined);
});

test('AC-11 门禁与停止点', () => {
  const spec = read('specs/slices/adr181-ownership-cockpit-progress-band.md');
  assert.match(spec, /门禁通过后切片停在 `待签字`/);
  assert.match(spec, /不自动签字、不自动合并/);
});
