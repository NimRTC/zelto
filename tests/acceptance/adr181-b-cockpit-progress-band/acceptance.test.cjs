// 验收测试 —— ADR-181 一期 B：总览进度仪表带
//
// 切片：adr181-b-cockpit-progress-band
// 规格：specs/slices/adr181-b-cockpit-progress-band.md
//
// 进度带是总览顶部、状态卡之前的三层真实计数（项目 / 版本 / 切片），
// 数据只来自既有聚合响应（summary / plan-coverage / pending-actions），
// 游戏化只做 CSS 隐喻（分段轨道 / 状态点 / 里程碑灯 / 静态双环），
// 任何位置不合成完成度百分比。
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

/** 取出 `renderProgressBand` 函数体（按花括号配平）。 */
function bandBody() {
  const start = APP.indexOf('function renderProgressBand');
  assert.notEqual(start, -1, '找不到 renderProgressBand');
  const braceStart = APP.indexOf('{', start);
  let depth = 0;
  for (let i = braceStart; i < APP.length; i++) {
    if (APP[i] === '{') depth++;
    else if (APP[i] === '}') {
      depth--;
      if (depth === 0) return APP.slice(start, i + 1);
    }
  }
  throw new Error('renderProgressBand 的花括号没配平');
}

test('AC-01 位置与口径：renderProgressBand 在 viewOverview 状态卡之前；三层计数全部来自既有聚合响应；不合成完成度百分比', () => {
  const overview = APP.indexOf('function viewOverview');
  const band = APP.indexOf('renderProgressBand');
  const statusCards = APP.indexOf('状态总览', overview);
  assert.ok(overview >= 0, 'app.js 必须有 viewOverview');
  assert.ok(band > overview, 'renderProgressBand 必须出现在 viewOverview 里');
  assert.ok(statusCards > overview, '总览必须有「状态总览」节');
  assert.ok(band < statusCards, '进度带必须渲染在状态卡之前');
  const body = bandBody();
  assert.match(body, /s\.development/, '项目层计数来自 /api/summary');
  assert.match(body, /s\.live/, '在跑点来自 /api/summary 的活性判定');
  assert.match(body, /coverage\??\.plans/, '版本层计数来自 /api/plan-coverage');
  assert.match(body, /artifactOnBranch/, '里程碑判据是 artifactOnBranch（产物在哪条分支上）');
  assert.match(body, /pending\.items/, '待处理计数来自 /api/pending-actions');
  assert.doesNotMatch(body, /%/, '不得出现百分比符号（合成完成度是一期禁止的）');
  assert.doesNotMatch(body, /toFixed\(/, '不得用 toFixed 拼小数完成度');
  assert.doesNotMatch(body, /\*\s*100/, '不得把比值乘 100 冒充百分比');
});

test('AC-02 轻量游戏化与降级：只用 CSS 分段轨道/状态点/里程碑灯/静态双环 beacon；无 canvas/图表库/SSE/成就持久化；prefers-reduced-motion 关闭过渡', () => {
  for (const selector of [
    '.progress-band',
    '.progress-rail',
    '.rail-seg',
    '.status-dots',
    '.milestone-pips',
    '.slice-ticket',
  ]) {
    assert.ok(CSS.includes(selector), `缺少样式 ${selector}`);
  }
  const reduced = CSS.match(/@media \(prefers-reduced-motion: reduce\)\s*\{([\s\S]*?)\n\}/);
  assert.ok(reduced, '必须有 prefers-reduced-motion 媒体查询');
  assert.match(reduced[1], /\.progress-band \*/, '媒体查询必须作用在进度带上');
  assert.match(reduced[1], /transition:\s*none/, '必须关闭过渡');
  assert.match(reduced[1], /animation:\s*none/, '必须关闭动画');
  const body = bandBody();
  assert.doesNotMatch(body, /canvas/, '不得用 canvas 画带');
  assert.doesNotMatch(body, /WebSocket|EventSource/, '不得用 SSE/WebSocket 推数据');
  assert.doesNotMatch(body, /localStorage|sessionStorage|indexedDB/, '不得持久化成就');
  assert.doesNotMatch(body, /new Chart|d3\.|<svg/, '不得引图表库');
});

test('AC-03 手机端：720px 断点单列堆叠、版本卡/切片票触摸目标 ≥44px、无横向滚动；保留 <details> 展开状态', () => {
  const mobileAt = CSS.indexOf('@media (max-width: 720px)');
  assert.ok(mobileAt >= 0, '必须有 720px 断点');
  const mobile = CSS.slice(mobileAt);
  assert.match(mobile, /\.progress-band/, '断点内必须有进度带规则');
  assert.match(
    mobile,
    /\.progress-rail,\s*\.status-dots,\s*\.milestone-pips,\s*\.slice-tickets\s*\{[\s\S]*?flex-direction:\s*column/,
    '窄屏必须把四个横排容器转成纵向单列',
  );
  assert.match(
    mobile,
    /\.rail-seg,\s*\.milestone-pip,\s*\.slice-ticket\s*\{[\s\S]*?min-height:\s*44px/,
    '窄屏下轨道段/版本卡/切片票必须 min-height 44px（触摸目标下限）',
  );
  assert.match(
    mobile,
    /\.rail-seg,\s*\.milestone-pip,\s*\.slice-ticket\s*\{[\s\S]*?min-width:\s*0/,
    '必须 min-width 0 —— 否则内容撑出视口，产生横向滚动',
  );
  const body = bandBody();
  assert.doesNotMatch(
    body,
    /preserveOpenWithin|restoreOpen|\.open\s*=\s*(true|false)/,
    '进度带不得保存/改写折叠状态 —— <details> 展开状态由浏览器自己记',
  );
});

test('AC-04 性能不回退：不新增 /api/slices 调用、不新增慢请求、轮询不重叠', () => {
  const body = bandBody();
  assert.doesNotMatch(body, /apiGet\(/, '进度带自身不得发起新请求');
  assert.doesNotMatch(body, /fetchJSON\(/, '进度带自身不得用 fetchJSON 取数');
  assert.doesNotMatch(
    body,
    /apiGet\(\s*['"]\/api\/slices['"]/,
    '不得为进度带新增 /api/slices 请求 —— 版本卡点击走既有切片视图，不重复取数',
  );
  assert.doesNotMatch(body, /setInterval\(/, '不得在进度带里新增轮询 —— 慢聚合到位后补画');
});

test('AC-05 测试：结构断言分别落在 web-overview-information-architecture / web-cockpit-readability / web-mobile-usability 中', () => {
  const overview = read('tests/web-overview-information-architecture.test.ts');
  const readability = read('tests/web-cockpit-readability.test.ts');
  const mobile = read('tests/web-mobile-usability.test.ts');
  assert.match(overview, /进度仪表带/, '信息架构测试必须有进度带结构断言（位置与三层数据源）');
  assert.match(readability, /进度仪表带/, '可读性测试必须有进度带断言（数据来源与动效）');
  assert.match(mobile, /进度仪表带/, '移动端测试必须有进度带断言（窄屏单列与触摸目标）');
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
