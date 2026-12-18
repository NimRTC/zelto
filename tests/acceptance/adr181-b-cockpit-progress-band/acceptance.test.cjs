// 验收测试 —— ADR-181 一期 B：总览进度仪表带（已于 2026-12-18 整条删除）
//
// 切片：adr181-b-cockpit-progress-band
// 规格：specs/slices/adr181-b-cockpit-progress-band.md
//
// 进度带曾经是总览顶部、状态卡之前的三层真实计数（项目 / 版本 / 切片）。
// 人看过实际效果后判定它与其他信息重复（状态卡、待办栏、版本计划清单都在讲同一批计数），
// 决定整条删除。本文件现在守的是：**删干净了，且不留死代码**。
//
// 断言读的是**组装文件**（frontend/app.js、frontend/styles.css）——
// 它们是模块按序拼接的产物（ADR-182），与模块逐字等价由
// tests/web-frontend-syntax.test.ts 守着；这里验最终形态。
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');

const ROOT = join(__dirname, '..', '..', '..');

function read(rel) {
  return readFileSync(join(ROOT, rel), 'utf8');
}

const APP = read('src/adapters/web/frontend/app.js');
const CSS = read('src/adapters/web/frontend/styles.css');

// 2026-12-18 变更：人（owner）在驾驶舱里看过实际效果后决定**整条删除**进度带
// （「进度条去掉吧，和其他信息重复了」）。下面的 AC 改成守「已删除且不留死代码」，
// 保留 AC 编号是因为门禁会核对规格里每个编号都在断言名里出现。
// 备份的历史版本：本文件在 git 历史里（删除前的 976464e 及之前）。

test('AC-01 位置与口径：总览不再渲染进度带；状态卡仍保留（计数只出现一次）', () => {
  const overview = APP.indexOf('function viewOverview');
  const statusCards = APP.indexOf('状态总览', overview);
  assert.ok(overview >= 0, 'app.js 必须有 viewOverview');
  assert.ok(statusCards > overview, '总览必须有「状态总览」节');
  assert.equal(APP.indexOf('function renderProgressBand'), -1, 'renderProgressBand 必须已删除');
  assert.equal(APP.indexOf('renderProgressBand('), -1, '不得再有任何 renderProgressBand 调用');
  assert.equal(APP.indexOf('progress-band'), -1, '不得再有进度带容器');
});

test('AC-02 轻量游戏化与降级：进度带的样式随功能一起删掉，不留无主 CSS', () => {
  for (const selector of [
    '.progress-band',
    '.progress-rail',
    '.rail-seg',
    '.status-dots',
    '.milestone-pips',
    '.slice-ticket',
  ]) {
    assert.ok(!CSS.includes(selector), `无主样式必须删掉：${selector}`);
  }
});

test('AC-03 手机端：窄屏断点里也不留进度带的死样式', () => {
  const mobileAt = CSS.indexOf('@media (max-width: 720px)');
  assert.ok(mobileAt >= 0, '必须有 720px 断点');
  const mobile = CSS.slice(mobileAt);
  for (const selector of ['.progress-band', '.progress-rail', '.rail-seg', '.milestone-pip']) {
    assert.ok(!mobile.includes(selector), `窄屏断点里不得残留 ${selector}`);
  }
});

test('AC-04 性能不回退：进度带删除后，总览不再为它保留异步补位', () => {
  const overview = APP.slice(APP.indexOf('function viewOverview'));
  const body = overview.slice(0, overview.indexOf('function ', 10));
  assert.doesNotMatch(body, /paintBand/, '不得残留进度带的补位函数');
  assert.doesNotMatch(body, /bandCoverage|bandPending/, '不得残留进度带的中间变量');
});

test('AC-05 测试：删除后的守卫断言落在 web-overview-information-architecture / web-cockpit-readability / web-mobile-usability 中', () => {
  const overview = read('tests/web-overview-information-architecture.test.ts');
  const readability = read('tests/web-cockpit-readability.test.ts');
  const mobile = read('tests/web-mobile-usability.test.ts');
  assert.match(overview, /总览不重复计数/, '信息架构测试必须有「进度带已删」的守卫断言');
  assert.match(readability, /总览不重复计数/, '可读性测试必须有「进度带已删」的守卫断言');
  assert.match(mobile, /总览不重复计数/, '移动端测试必须有「进度带已删」的守卫断言');
});

// ─── 验收编号（ZD-053 / ADR-166）──────────────────────────────────────────
// 规格的验收标准条目若带编号（`AC-01 …`），保留它作为用例名的前缀：
//   test('AC-01 …', () => { … })
// 门禁会核对「规格里的每个编号都在断言名里出现」，缺一个就判失败。
// 非测试可表达的条目在规格里写 `验证方：gate` / `checker` / `human`。

// ─── 写集边界断言（ADR-075）────────────────────────────────────────────────
//
// 写集边界在问**两个**问题。它们性质不同，**读法也必须不同**：
//
//   ① 本片改了哪些文件？有没有跑到写集外？  → **历史事件** → 读**改动清单**
//   ② 本片该有的产物在不在？                  → **状态**     → 读**状态**
//
// 旧写法把 ① 和 ② 都塞进「`git diff --name-only` 非空」这一条里 ——
// 于是 ② 也被绑上了历史：**合并策略一变，② 的判定就翻转**。
// 实测：切片被 squash 合并进主干后，工作区差异为空 → 干净已提交树上必红。
//
// ── ② 产物检查：用状态读 ────────────────────────────────────────────────
//
//   错（绑在历史上）：
//     const changed = gitDiff('--name-only');
//     assert.ok(changed.length >= 1, '写集内必须存在已追踪文件的改动');
//     assert.ok(changed.includes('xxx'), '本片必须改 xxx');
//   → 门禁在 worktree 里跑时绿；切片合并、worktree 清理后，主干复跑变红。
//
//   对（任何状态都成立）：
//     const tracked = new Set(gitLsFiles());
//     assert.ok(tracked.has('xxx'), 'xxx 必须在树上');
//
// squash 合并不影响它。rebase 不影响它。merge commit 不影响它。
// 顺带：产物检查**不依赖基点** —— 基点算错也就不会误报。
//
// ── ① 越界检查：用历史读 ────────────────────────────────────────────────
//
// 改动清单有三个来源，并起来判：
//
//   1. 工作区未提交差异：  git diff HEAD --name-only
//   2. 本片自己产出的提交： 逐个算 git diff --name-only <commit>^..<commit>
//   3. 未跟踪文件：        git ls-files --others --exclude-standard
//
// 「本片自己产出的提交」怎么找 —— **两个判据，任一命中即算**：
//   · `Refs-Slice: <id>` trailer（精确声明，但**会丢** —— Windows 上
//     cmd.exe 吞掉提交信息里的换行，trailer 被静默吞掉）
//   · `feat(<id>): slice approved` 标题（zelto 自己的提交约定，
//     标题就是第一行，**不会被 cmd 吃掉**）
//
// 只用一条 = 越界 fail open（trailer 一丢 → 认不出本片 → 越界被放行）。
//
// ── 不要用「基点之后的提交动了什么」 ────────────────────────────────────
//
//   const changed = gitOut(['diff', '--name-only', BASE, 'HEAD']);
//
// 这条**必然误报**：多片共享基点时，基点之后 HEAD 上有几百个文件的改动，
// 其中只有几个属于本片 —— 其余是别的切片与主干推进留下的。
// 根因：验收测试**判不出「哪些改动是本片的」**。
//
// 附：几个可直接用的辅助函数
//   function gitLsFiles() { return gitOut(['ls-files']); }        // 树上所有已追踪文件
//   function gitOut(args) {
//     const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
//     return (r.stdout || '').split(/\r?\n/).filter(Boolean);
//   }
