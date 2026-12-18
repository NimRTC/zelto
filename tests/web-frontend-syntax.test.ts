// 前端资源的**语法守卫** —— 前端脚本必须能被真实解析器接受。
//
// ── 为什么必须单独一条 ────────────────────────────────────────────────
//
// 2026-11-19 实测发现：`renderAppJs()` 生成的 45KB 脚本里有一个
// **未闭合的字符串**（`doResume` 的多行 confirm 文案），整段脚本被
// 浏览器拒绝执行。
//
// 症状是**最坏的那种**：
//   - 页面永远停在「加载中…」，没有任何错误提示
//   - 脱离上下文看，像「服务连不上」或「轮询卡住」，其实是**一行都没跑**
//   - 2602 个测试全绿、lint 全绿、编码检查全绿 —— 没有一条看得见它
//
// 当时的根因：代码藏在一个**外层模板字符串**里，内层的 `'\n'` 被外层
// 求值成真换行。ADR-093 已把前端脚本迁成独立文件（`frontend/app.js`），
// **那一类故障从此在结构上不可能发生** —— 但也正因为代码搬了家，
// 必须有测试盯着「搬出来的文件」与「嵌进首页的那串字符」是同一份。
//
// ── ADR-182：模块化后守卫跟着改形状 ──────────────────────────────────
//
// app.js 拆成 8 个模块（core / views / cockpit / slice-detail / actions /
// router / overview / more-menu），styles.css 拆进 `styles/`。旧的判据
// 「renderAppJs() ≡ app.js 文件」升级成两层：
//
//   ① **每个模块单独可解析** —— 模块化后，「某一模块里写坏一处语法」
//      以前会被整文件报出来，现在拆开后可能只在拼接时才炸，所以每个
//      模块都要单独过真实解析器；
//   ② **拼接结果可解析** —— 分隔符 `\n;\n` 是拼接点，ASI 在边界上
//      粘错会让「每个模块都对、拼起来错」，这条盯着拼接后的整体。
//
// 另外保留并加强「拼接就是清单按序拼」的判定：清单顺序（APP_MODULES /
// STYLE_MODULES）是唯一拼接点，顺序一乱，行为就变 —— 必须钉死。
//
// ── 组装文件（frontend/app.js、styles.css）还在，且是生成的 ──────────
//
// 既有前端守卫（web-slices-cockpit 等）读的是 `frontend/app.js` 整份文本，
// 本片不动它们（写集不含那些测试）。所以拆出模块后，`app.js` / `styles.css`
// 仍以**组装文件**的形式留在原地：内容 = 模块的无分隔符拼接（= 拆分前的
// 原文件逐字）。改模块后若不同步组装文件，下面「≡ 组装文件」这条会红。

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

import {
  APP_MODULES,
  renderAppJs,
  renderStyles,
  STYLE_MODULES,
} from '../src/adapters/web/frontend-assets.js';

const here = dirname(fileURLToPath(import.meta.url));

/**
 * 找到仓库根的 `src/adapters/web/frontend/`。
 *
 * 不用「往上数几层」—— `dist-test/tests/` 与仓库根的深度是实现细节，
 * 改一次 tsconfig 的 `outDir` 就会错位。这里从当前文件向上走到有
 * `package.json` 的那一层，再拼相对路径。
 */
function findFrontendDir(from: string): string {
  let dir = from;
  for (let i = 0; i < 10; i++) {
    try {
      readFileSync(join(dir, 'package.json'));
      return join(dir, 'src', 'adapters', 'web', 'frontend');
    } catch {
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  throw new Error(`找不到仓库根（从 ${from} 向上没碰到 package.json）`);
}

const SRC_ASSET_DIR = findFrontendDir(here);

/** 读某个模块文件（相对 `frontend/`）。 */
function readModule(name: string): string {
  return readFileSync(join(SRC_ASSET_DIR, name), 'utf-8');
}

/**
 * 剥离拆分引入的非可执行元数据（模块行首「模块边界」标记行、给跨模块
 * 共享符号的 biome-ignore 行）—— 拼接等价判定的是**可执行内容**逐字
 * 等价；这些注释是 lint 门禁（biome 逐文件分析）要求在场、浏览器执行
 * 时为空的元数据，剥掉后才与拆分前原文件逐字可比。
 */
function stripMeta(s: string): string {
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

describe('前端资源守卫（ADR-093 / ADR-182）', () => {
  describe('模块化（ADR-182）—— 每个模块单独可解析', () => {
    it('app.js 拆成了至少 2 个模块（清单存在且有序）', () => {
      assert.ok(APP_MODULES.length >= 2, 'APP_MODULES 不该只有一个模块');
      assert.ok(STYLE_MODULES.length >= 2, 'STYLE_MODULES 不该只有一个模块');
    });

    it('每个 JS 模块单独可被真实解析器解析', () => {
      for (const name of APP_MODULES) {
        const mod = readModule(name);
        assert.ok(mod.length > 0, `模块 ${name} 是空的`);
        assert.doesNotThrow(() => {
          new Function(mod);
        }, `模块 ${name} 单独有语法错误 —— 浏览器会整段拒绝执行`);
      }
    });

    it('每个 CSS 模块单独花括号配对', () => {
      for (const name of STYLE_MODULES) {
        const mod = readModule(name);
        let depth = 0;
        for (const ch of mod) {
          if (ch === '{') depth++;
          else if (ch === '}') depth--;
          assert.ok(depth >= 0, `styles/${name} 出现了多余的右花括号`);
        }
        assert.equal(depth, 0, `styles/${name} 花括号没有配对`);
      }
    });
  });

  describe('拼接（ADR-182）—— 顺序固定、整体可解析', () => {
    it('renderAppJs() 的产物是合法 JavaScript', () => {
      const js = renderAppJs();
      assert.ok(js.length > 1000, '生成的脚本不该是空的');
      // 用一个**真实的 JS 解析器**判 —— 正则永远追不上语法。
      assert.doesNotThrow(() => {
        new Function(js);
      }, '嵌入的脚本有语法错误 —— 浏览器会整段拒绝执行，页面将永远停在「加载中…」');
    });

    it('renderAppJs() 就是 APP_MODULES 按 `\n;\n` 顺序拼接', () => {
      const expected = APP_MODULES.map(readModule).join('\n;\n');
      assert.equal(
        renderAppJs(),
        expected,
        "renderAppJs() 必须等于清单按序 join('\\n;\\n') —— 顺序、分隔符、模块名变一点都不行",
      );
    });

    it('renderStyles() 就是 STYLE_MODULES 按 `\\n` 顺序拼接', () => {
      // CSS 不能用 `\n;\n`：顶层孤立的 `;` 会开启一条无效规则，
      // 把边界后的第一条规则整条吞掉（#content 的 grid 布局就丢过一次）。
      const expected = STYLE_MODULES.map(readModule).join('\n');
      assert.equal(renderStyles(), expected, 'renderStyles() 必须等于样式清单按序 join(换行)');
    });

    it('模块的无分隔符拼接 ≡ 组装文件 app.js（剥离拆分元数据后逐字等价）', () => {
      const assembled = stripMeta(APP_MODULES.map(readModule).join(''));
      const fromDisk = readModule('app.js');
      assert.equal(
        assembled,
        fromDisk,
        '模块的无分隔符拼接（剥元数据）必须与 frontend/app.js 逐字相同 —— 组装文件必须随时从模块再生成',
      );
    });

    it('CSS 模块的无分隔符拼接 ≡ 组装文件 styles.css', () => {
      const assembled = stripMeta(STYLE_MODULES.map(readModule).join(''));
      const fromDisk = readModule('styles.css');
      assert.equal(assembled, fromDisk, 'styles.css 必须等于样式模块的无分隔符拼接（剥元数据）');
    });
  });

  describe('沿用旧判据（ADR-093 留下的，仍然有效）', () => {
    it('脚本里没有跨行的字符串字面量', () => {
      // 与 ADR-093 之前同一个判据，仍然值得留：现在虽然不太可能再犯，
      // 但它描述的是「浏览器会怎么理解这串字符」，不是「我们怎么写的」。
      const js = renderAppJs();
      for (const [i, line] of js.split('\n').entries()) {
        const quoteCount = (line.match(/'/g) ?? []).length;
        assert.equal(
          quoteCount % 2,
          0,
          `第 ${i + 1} 行的单引号个数是奇数（字符串跨行未闭合）：${line}`,
        );
      }
    });

    it('脚本在空上下文里能跑到「拿不到 DOM」为止，而不是语法报错', () => {
      const js = renderAppJs();
      const fakeDoc = {
        getElementById: () => null,
        querySelectorAll: () => [],
        querySelector: () => null,
        createElement: () => ({ appendChild() {}, addEventListener() {} }),
      };
      let err: unknown;
      try {
        runInNewContext(js, { document: fakeDoc, window: {}, setInterval: () => 0 });
      } catch (e) {
        err = e;
      }
      if (err instanceof Error) {
        assert.ok(
          !(err instanceof SyntaxError),
          `脚本在解析阶段就失败了（不是运行时）：${err.message}`,
        );
      }
    });

    it('脚本里没有把 DOM 节点当文本传进 el() 的写法', () => {
      // 2026-11-19 实测：`renderLiveBox` 写成 `el('span', 'ev', liveBadge(summary))`，
      // 而 liveBadge 返回的是节点 —— el() 内部 `String(text)` 把它变成了
      // 字面量 "[object HTMLSpanElement]"，详情页真的把那串东西显示给了人。
      // 预算页的「已超支」徽标同理。
      const js = renderAppJs();
      const offenders: string[] = [];
      const nodeHelpers = ['liveBadge', 'costCell', 'progressCell', 'stateBadge', 'livenessCell'];
      const re = new RegExp(`el\\([^)]*,\\s*(?:[^)]*,\\s*)?(?:${nodeHelpers.join('|')})\\(`);
      for (const [i, line] of js.split('\n').entries()) {
        if (re.test(line)) offenders.push(`第 ${i + 1} 行：${line.trim()}`);
      }
      assert.deepEqual(
        offenders,
        [],
        `这些行把返回 DOM 节点的 helper 传给了 el()，页面会显示 "[object HTMLSpanElement]"：\n${offenders.join('\n')}`,
      );
    });

    it('样式表非空且花括号配对', () => {
      const css = renderStyles();
      assert.ok(css.length > 100, '样式表不该是空的');
      let depth = 0;
      for (const ch of css) {
        if (ch === '{') depth++;
        else if (ch === '}') depth--;
        assert.ok(depth >= 0, 'CSS 出现了多余的右花括号');
      }
      assert.equal(depth, 0, 'CSS 花括号没有配对');
    });
  });
});
