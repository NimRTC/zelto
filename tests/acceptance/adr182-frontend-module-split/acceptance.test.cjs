// 验收测试 —— ADR-182 前端模块拆分
//
// 切片：adr182-frontend-module-split
// 验证目标：app.js / styles.css 拆成多模块后，拼接结果与拆分前逐字等价、
// 每模块单独可解析、依赖单向、既有前端测试全部保持通过。
//
// 断言都是**状态读**（ADR-075）：读树上现存的文件与产物，
// 不依赖「本片改了哪些文件」的历史 —— squash 合并后仍然成立。
//
// 关键事实：拆分后 `frontend/app.js` / `styles.css` 仍留在原地，
// 内容是**模块的无分隔符拼接**（= 拆分前原文件逐字）。
// 这是给既有前端守卫（web-slices-cockpit 等，写集外不许改）读的组装文件。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { existsSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = join(__dirname, '..', '..', '..');
const FRONTEND = join(ROOT, 'src', 'adapters', 'web', 'frontend');

// 模块清单与拼接函数 —— 与生产同一份（dist 里的编译产物）。
// 门禁先构建再测试，所以这里能拿到最新的编译结果。
const assets = require(join(ROOT, 'dist', 'adapters', 'web', 'frontend-assets.js'));
const { APP_MODULES, STYLE_MODULES, renderAppJs, renderStyles } = assets;

const read = (p) => readFileSync(join(FRONTEND, p), 'utf-8');
const sha256 = (s) => createHash('sha256').update(s).digest('hex');

/**
 * 剥离拆分引入的**非可执行元数据**：模块行首的「模块边界」标记行
 * （承接上一模块尾随空行，让每个模块文件以单个换行干净收尾）、
 * 以及给跨模块共享符号的 biome-ignore 行。
 *
 * 为什么可以剥：这些行是注释，浏览器执行时是空操作；拼接后的脚本
 * 与拆分前 app.js **逐字等价**（AC-01）指的是**可执行内容**逐字等价，
 * 而 lint 门禁（biome 逐文件分析）又要求这些注释在场——两条约束的
 * 唯一交点就是「代码字节不变、注释作为元数据加入、等价判定剥注释」。
 */
function stripMeta(s) {
  return s
    .split('\n')
    .filter((line) => {
      const t = line.trimStart();
      return (
        !t.startsWith('// ── 模块边界') &&
        !t.startsWith('/* ── 模块边界') &&
        !t.startsWith('// biome-ignore ')
      );
    })
    .join('\n');
}

/** 拆分前原文件逐字内容 —— 组装文件仍在原地，内容 = 拆分前原文件。 */
const PRE_JS = read('app.js');
const PRE_CSS = read('styles.css');
/** 拆分前内容的指纹 —— 把「逐字等价」钉到拆分那一刻，防组装文件被悄悄重生成。 */
const PRE_JS_SHA = sha256(PRE_JS);
const PRE_CSS_SHA = sha256(PRE_CSS);

/** git 已追踪文件的集合（状态读，不是历史读）。 */
function trackedFiles() {
  const r = spawnSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' });
  return new Set((r.stdout || '').split(/\r?\n/).filter(Boolean));
}

// ─── AC-01 逐字等价 ────────────────────────────────────────────────────
test('AC-01 逐字等价：模块无分隔符拼接（剥离拆分元数据）≡ 拆分前 app.js / styles.css', () => {
  // 模块按清单顺序、无分隔符拼接，剥离拆分元数据后必须逐字等于拆分前整份文件。
  const jsAssembled = stripMeta(APP_MODULES.map(read).join(''));
  const cssAssembled = stripMeta(STYLE_MODULES.map(read).join(''));
  assert.equal(jsAssembled, PRE_JS, 'JS 模块拼接（剥元数据）必须逐字等于拆分前 app.js');
  assert.equal(cssAssembled, PRE_CSS, 'CSS 模块拼接（剥元数据）必须逐字等于拆分前 styles.css');

  // 运行时拼接 = 清单按序 join —— 顺序、分隔符、模块名都由清单决定。
  // JS 用 '\n;\n' 防 ASI 粘连；CSS 用 '\n'（顶层孤立 ';' 会让解析器丢掉下一条规则）。
  assert.equal(
    renderAppJs(),
    APP_MODULES.map(read).join('\n;\n'),
    'renderAppJs() 必须等于清单按序 join',
  );
  assert.equal(
    renderStyles(),
    STYLE_MODULES.map(read).join('\n'),
    'renderStyles() 必须等于样式清单按序 join(\\n)',
  );

  // 钉死到拆分时的指纹：内容一个字都不许漂移。
  assert.equal(
    sha256(jsAssembled),
    PRE_JS_SHA,
    'JS 拼接结果（剥元数据）的 sha256 与拆分前 app.js 不一致',
  );
  assert.equal(
    sha256(cssAssembled),
    PRE_CSS_SHA,
    'CSS 拼接结果的 sha256 与拆分前 styles.css 不一致',
  );
});

// ─── AC-02 语法有效 ────────────────────────────────────────────────────
test('AC-02 语法有效：每个模块单独可解析，拼接结果也可解析', () => {
  for (const name of APP_MODULES) {
    const mod = read(name);
    assert.ok(mod.length > 0, `模块 ${name} 是空的`);
    assert.doesNotThrow(() => new Function(mod), `模块 ${name} 单独无法被 JS 解析器接受`);
  }
  for (const name of STYLE_MODULES) {
    let depth = 0;
    for (const ch of read(name)) {
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
      assert.ok(depth >= 0, `styles/${name} 出现多余的右花括号`);
    }
    assert.equal(depth, 0, `styles/${name} 花括号没有配对`);
  }
  assert.doesNotThrow(() => new Function(renderAppJs()), '拼接后的整份脚本无法被 JS 解析器接受');
  const css = renderStyles();
  let d = 0;
  for (const ch of css) {
    if (ch === '{') d++;
    else if (ch === '}') d--;
    assert.ok(d >= 0, '拼接后的 CSS 出现多余的右花括号');
  }
  assert.equal(d, 0, '拼接后的 CSS 花括号没有配对');
});

// ─── AC-03 依赖单向 ────────────────────────────────────────────────────
test('AC-03 依赖单向：core.js 不引用任何视图模块；视图模块之间无互相引用', () => {
  assert.equal(APP_MODULES[0], 'core.js', 'core.js 必须排在清单第一位（地基层）');
  assert.ok(APP_MODULES.length >= 8, '清单必须列出全部拆出的模块，不靠目录扫描');

  const core = read('core.js');

  // 视图 / 动作的渲染入口一个都不许定义在 core.js 里 —— core 是地基，不是视图。
  const entryPoints = [
    'viewOverview',
    'viewSlices',
    'showSliceDetail',
    'viewMetrics',
    'viewDebriefs',
    'viewStalls',
    'viewPolicy',
    'viewBudget',
    'viewPipeline',
    'viewSigns',
    'viewEvents',
    'doApprove',
    'doReject',
    'doSendBack',
    'doAnswer',
    'doHalt',
    'doFreeze',
    'doGate',
    'doRun',
    'doResume',
  ];
  const defines = (src, fn) =>
    src.includes(`function ${fn}(`) || src.includes(`async function ${fn}(`);
  for (const fn of entryPoints) {
    assert.ok(
      !defines(core, fn),
      `core.js 不得定义视图/动作入口 ${fn} —— core 只该有地基（URL/HTTP/DOM 帮手）`,
    );
  }

  // 每个渲染入口必须**恰好一个家** —— 拆开后若同名定义散落在多个模块，
  // 后加载的会遮蔽先加载的，行为就变了。
  for (const fn of entryPoints) {
    const homes = APP_MODULES.filter((name) => defines(read(name), fn));
    assert.equal(
      homes.length,
      1,
      `${fn} 必须只在一个模块里定义（现在出现在 ${homes.join(', ') || '没有'}）`,
    );
  }

  // 模块是同一份脚本的片段，靠清单拼接 —— 不许出现模块系统耦合。
  for (const name of APP_MODULES) {
    const mod = read(name);
    assert.doesNotMatch(
      mod,
      /import\s*[({]/,
      `${name} 不得 import 其它模块（拼接由 frontend-assets 负责）`,
    );
    assert.doesNotMatch(mod, /require\(/, `${name} 不得 require 其它模块`);
  }
});

// ─── AC-04 行为不变 ────────────────────────────────────────────────────
test('AC-04 行为不变：既有前端测试（web-slices-cockpit / web-overview-information-architecture / web-mobile-usability / web-cockpit-perf）全部保持通过', () => {
  // ① 状态：四个既有前端守卫都在树上（写集外，本片没改它们，它们必须仍然在）。
  const tracked = trackedFiles();
  const guardTests = [
    'tests/web-slices-cockpit.test.ts',
    'tests/web-overview-information-architecture.test.ts',
    'tests/web-mobile-usability.test.ts',
    'tests/web-cockpit-perf.test.ts',
  ];
  for (const f of guardTests) {
    assert.ok(tracked.has(f), `${f} 必须在树上`);
    assert.ok(existsSync(join(ROOT, f)), `${f} 必须存在`);
  }

  // ② 组装文件必须存在 —— 四个守卫直接读 `frontend/app.js` / `styles.css` 整份文本。
  assert.ok(
    existsSync(join(FRONTEND, 'app.js')),
    '组装文件 frontend/app.js 必须存在（既有守卫要读它）',
  );
  assert.ok(existsSync(join(FRONTEND, 'styles.css')), '组装文件 frontend/styles.css 必须存在');

  // ③ 真的把四个守卫各跑一遍 —— 行为不变的直接证据，不是「文件在」的间接推断。
  const distTests = guardTests.map((f) =>
    join(ROOT, 'dist-test', 'tests', f.replace(/^tests\//, '').replace(/\.ts$/, '.js')),
  );
  const r = spawnSync(process.execPath, ['--test', ...distTests], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 120_000,
  });
  assert.equal(
    r.status,
    0,
    `四个既有前端守卫未全部通过：\n${(r.stdout || '').slice(-3000)}\n${(r.stderr || '').slice(-3000)}`,
  );
});
