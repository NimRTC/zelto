// 验收测试 —— 切片 adr181-c-slice-page-from-server-group：切片页消费服务端分组
//
// 对应 specs/slices/adr181-c-slice-page-from-server-group.md 的 AC-01 ～ AC-04。
// 全部用例是真断言，无 todo / skip —— 门禁②会识别「没有一条用例真正跑起来」
// 的验收文件并判 failed。
//
// 本片是前端行为（浏览器 DOM），本仓无浏览器自动化依赖 —— 验收断言走
// **源码形状**（与 tests/web-slices-cockpit.test.ts 同口径）：读 worktree 里的
// app.js 与结构守卫测试，断言「切片页只消费服务端 group」这条契约。
// 门禁在 worktree 里跑，`__dirname` 三上即仓库根（与其它 .cjs 验收同规则）。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const APP = fs.readFileSync(
  path.join(ROOT, 'src', 'adapters', 'web', 'frontend', 'app.js'),
  'utf8',
);
const COCKPIT_TEST = fs.readFileSync(
  path.join(ROOT, 'tests', 'web-slices-cockpit.test.ts'),
  'utf8',
);

// ─── AC-01 不再猜归属 ─────────────────────────────────────────────────────

test('**AC-01 不再猜归属**：切片页默认按服务端 `group` 分组；源码中不存在按 id 正则推版本的逻辑（`groupLabelOf` 删除）；物理根信息降为行内徽标。', () => {
  // 分组键取服务端 group.key，组间序位取 group.order.group —— 前端不自算归属。
  assert.match(APP, /r\.group\?\.key/, '分组键必须来自服务端 group.key');
  assert.match(APP, /group\.order\.group/, '组间序位必须来自服务端 group.order.group');
  // 组内行序不重排：服务端已按 group.order 排好（计划内 = 计划文件序位，与 updatedAt 无关）。
  assert.match(APP, /if \(list\[0\]\?\.group\) return list;/, '拿得到 group 时不重排行序');
  // 不再按 id 正则猜版本：groupLabelOf 已删除。
  assert.ok(!APP.includes('groupLabelOf'), '源码不得存在 groupLabelOf');
  // 物理根信息降为行内徽标（随切片 id 展示）。
  assert.match(APP, /const idBox = el\('span', 'slice-id-root'\);/, '物理根必须降为行内徽标');
});

// ─── AC-02 行动队列不重复 ─────────────────────────────────────────────────

test('**AC-02 行动队列不重复**：`frozen` 留在所属组的待执行行；「需要我处理」行动队列最多 8 条；行动项在工作地图里不重复成完整表格；`completed/abandoned` 才进归档。', () => {
  // 需要我行动队列最多 8 条（ADR-181 一期 AC-02）。
  assert.match(APP, /needs\.slice\(0, 8\)/, '行动队列必须封顶 8 条');
  assert.match(APP, /其余 \$\{needs\.length - 8\} 片在下方分组中。/, '封顶之外必须说清去向');
  // 行动项在工作地图里是紧凑行，不是又一张 COCKPIT 完整表格。
  assert.match(APP, /function attentionRow\(s\)/, '必须有 attentionRow 紧凑行动项');
  assert.match(
    APP,
    /for \(const s of needs\.slice\(0, 8\)\) needsFold\.foldBody\.appendChild\(attentionRow\(s\)\)/,
    '行动队列必须逐行 append 紧凑项',
  );
  assert.ok(!/needsFold\.foldBody\.appendChild\(table/.test(APP), '需要我层不得渲染完整表格');
  // frozen 留在所属组的待执行行：组内「进行中」判定含 frozen（未终态）。
  assert.match(
    APP,
    /x\.state !== 'completed' && x\.state !== 'abandoned'/,
    'frozen 视为进行中，留在所属组待执行行',
  );
  // 归档只收终态：completed / abandoned 才进来。
  assert.match(
    APP,
    /x\.state === 'completed' \|\| x\.state === 'abandoned'/,
    '归档只收 completed/abandoned',
  );
});

// ─── AC-03 点击定位 ───────────────────────────────────────────────────────

test('**AC-03 点击定位**：版本里程碑点击跳切片页并预置 `group` 过滤；过滤状态写入 hash。', () => {
  // 过滤状态写入 URL hash：group 参数读、写。
  assert.match(APP, /p2\.set\('group'/, '过滤状态必须写进 URL hash');
  assert.match(APP, /sliceFilter\.group = p\.get\('group'\)/, '过滤状态必须从 URL hash 读回');
  // 版本里程碑点击预置该版本 group 过滤并跳切片页（与 /api/slices 的
  // group.key 同口径：planId + version，ADR-181 §5.2）。
  assert.match(
    APP,
    /sliceFilter\.group = `\$\{plan\.id\}\/\$\{v\.version\}`/,
    '里程碑点击必须预置 planId/version 的 group 过滤',
  );
  assert.match(APP, /render\('slices'\)/, '点击后必须渲染切片页');
});

// ─── AC-04 结构守卫覆盖 ───────────────────────────────────────────────────

test('**AC-04 测试**：`tests/web-slices-cockpit.test.ts` 结构断言覆盖上述行为。', () => {
  // 守卫里的断言是正则字面量，源文本带反斜杠转义 —— 用 includes 匹配字面片段。
  // 分组键来自服务端 group.key（/r\.group\?\.key/）。
  assert.ok(COCKPIT_TEST.includes('r\\.group\\?\\.key'), '守卫必须断言分组键来自服务端 group.key');
  // 不再猜归属：groupLabelOf 已删除。
  assert.ok(
    COCKPIT_TEST.includes("!APP.includes('groupLabelOf')"),
    '守卫必须断言 groupLabelOf 已删除',
  );
  // 行动队列封顶 8 条且不重复成完整表格。
  assert.ok(COCKPIT_TEST.includes('needs\\.slice\\(0, 8\\)'), '守卫必须断言行动队列封顶 8 条');
  assert.ok(COCKPIT_TEST.includes('function attentionRow\\(s\\)'), '守卫必须断言行动项为紧凑行');
  // 归档口径：completed / abandoned 才进归档，frozen 留在待执行行。
  assert.ok(
    COCKPIT_TEST.includes("x\\.state === 'completed' \\|\\| x\\.state === 'abandoned'"),
    '守卫必须断言归档口径',
  );
  // 过滤状态写入 hash：group 参数读、写。
  assert.ok(
    COCKPIT_TEST.includes("sliceFilter\\.group = p\\.get\\('group'\\)"),
    '守卫必须断言 group 过滤写入 hash',
  );
});
