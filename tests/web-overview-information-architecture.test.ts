// 总览页信息架构守卫 —— 关键信息前置，明细清单折叠
//
// ── 为什么要有这个 ────────────────────────────────────────────────────
//
// 2026-11-30 实测（本仓 152 片切片）：
//
//   总览页高 **5257px** = 视口的 **5.1 倍**。
//   而且**关键信息被埋在 3000px 之下** —— 卡片、预算、异常全在页面中段或末尾。
//
//   分节实测高度：
//     .next-block.top（47 条待办平铺）  1606px
//     版本计划（10 份）                  1563px
//     基线切片（27）                     1022px
//     执行目录脉络（5）                   293px
//     扫描的根（1）                       140px
//
// 一屏放不下 5 屏，**等于没有首屏** ——
// 人来驾驶舱是为了知道「现在该干什么」，不是来看清单。
//
// ── 修法：渐进披露（progressive disclosure）────────────────────────────
//
// 不是删信息（ADR-114/120/123 要求这些段都在），而是：
//   · 关键信息（状态卡 / 预算 / 异常）**提到最前**；
//   · 长尾清单（待办余项 / 版本计划 / 基线切片 / 工作区）**折叠**。
//
// 折叠用**原生** `<details>` / `<summary>` ——
//   键盘可达、读屏自带展开状态、浏览器自带查找与打印行为、零 JS。
//
// ── 为什么用「读源码断言」而不是跑端到端 ──────────────────────────────
//
// 沿用 `web-mobile-usability.test.ts` 的纪律：
// 端到端要真浏览器 + 真视口，本仓无浏览器自动化依赖。
// 这里守**结构** —— 有没有那个元素、那个类、那条 CSS 规则。
// 断言都指向具体的代码形状，不是脆弱的字符串匹配。

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

function readSrc(...parts: string[]): string {
  let dir = here;
  for (let i = 0; i < 10; i++) {
    try {
      readFileSync(join(dir, 'package.json'));
      return readFileSync(join(dir, 'src', ...parts), 'utf-8');
    } catch {
      dir = dirname(dir);
    }
  }
  throw new Error('找不到仓库根');
}

const APP_JS = readSrc('adapters', 'web', 'frontend', 'app.js');
const CSS = readSrc('adapters', 'web', 'frontend', 'styles.css');
const FRONTEND_TS_DOC = readSrc('adapters', 'web', 'frontend.ts');
const RANK_TS = readSrc('core', 'pending', 'rank.ts');

/** 取出 `viewOverview` 函数体（按花括号配平，不靠下一个函数名）。 */
function viewOverviewBody(): string {
  const start = APP_JS.indexOf('async function viewOverview');
  assert.notEqual(start, -1, '找不到 viewOverview');
  const braceStart = APP_JS.indexOf('{', start);
  let depth = 0;
  for (let i = braceStart; i < APP_JS.length; i++) {
    if (APP_JS[i] === '{') depth++;
    else if (APP_JS[i] === '}') {
      depth--;
      if (depth === 0) return APP_JS.slice(start, i + 1);
    }
  }
  throw new Error('viewOverview 的花括号没配平');
}

/** 取出 `renderProgressBand` 函数体（按花括号配平）。 */
function progressBandBody(): string {
  const start = APP_JS.indexOf('function renderProgressBand');
  assert.notEqual(start, -1, '找不到 renderProgressBand');
  const braceStart = APP_JS.indexOf('{', start);
  let depth = 0;
  for (let i = braceStart; i < APP_JS.length; i++) {
    if (APP_JS[i] === '{') depth++;
    else if (APP_JS[i] === '}') {
      depth--;
      if (depth === 0) return APP_JS.slice(start, i + 1);
    }
  }
  throw new Error('renderProgressBand 的花括号没配平');
}

/** 在一段 CSS 里找某个选择器的声明块。 */
function rule(css: string, selector: string): string {
  const idx = css.indexOf(`${selector} {`);
  if (idx === -1) return '';
  const end = css.indexOf('}', idx);
  return css.slice(idx, end);
}

/**
 * 去掉注释，只留代码。
 *
 * 为什么需要：`rank.ts` 的注释里**故意**写了 `Object.entries(facts)`
 * （解释那个 bug 是什么）。断言若扫全文，就会把「说明 bug 的注释」
 * 误判成「bug 还在」。所以断言要针对**代码**。
 */
function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => line.replace(/\/\/.*$/, ''))
    .join('\n');
}

const RANK_CODE = stripComments(RANK_TS);

describe('总览 · 信息架构：关键信息前置', () => {
  describe('折叠段落用原生 details/summary（渐进披露，不是删信息）', () => {
    it('有 collapsible 辅助函数 —— 它产出 <details class="fold">', () => {
      assert.match(APP_JS, /function collapsible\(title, hint\)/, '必须有 collapsible() 辅助函数');
      assert.match(
        APP_JS,
        /el\('details',\s*'fold'\)/,
        'collapsible 必须产出 <details class="fold">',
      );
      assert.match(
        APP_JS,
        /el\('summary',\s*'fold-sum'\)/,
        'collapsible 必须产出 <summary class="fold-sum">',
      );
    });

    it('折叠体是 <div class="fold-body"> —— 标题与内容分离', () => {
      assert.match(APP_JS, /el\('div',\s*'fold-body'\)/, '必须有 .fold-body');
    });

    it('摘要里带标题与提示两个 span —— 提示是给人看的次要信息', () => {
      assert.match(APP_JS, /el\('span',\s*'fold-title',\s*title\)/, '必须有 .fold-title');
      assert.match(APP_JS, /el\('span',\s*'fold-hint',\s*hint\)/, '必须有 .fold-hint');
    });

    it('不用 JS 手写展开/收起 —— 原生 details 自带（且自带读屏语义）', () => {
      // 原生 <details> 的展开状态由浏览器记、自己带 aria-expanded 语义。
      // 手写 onclick 切 hidden 属性的做法会丢掉这些。
      assert.doesNotMatch(
        APP_JS,
        /fold-sum'\)\.addEventListener\('click'/,
        '不该给 .fold-summary 手写 click 展开逻辑 —— 原生 details 自带',
      );
    });
  });

  describe('明细清单折叠（长尾信息收起来）', () => {
    it('版本计划段折叠 —— 原来 10 份计划表占 1563px', () => {
      const body = viewOverviewBody();
      assert.match(body, /collapsible\(/, 'viewOverview 必须用 collapsible 折叠明细段落');
      assert.match(APP_JS, /版本计划（/, '版本计划段必须带份数标签（让折叠标题自带结论）');
    });

    it('基线切片段折叠 —— 原来 27 行占 1022px', () => {
      assert.match(APP_JS, /基线切片（/, '基线切片段必须带数量标签');
    });

    it('执行目录脉络段折叠 —— 原来 5 条占 293px', () => {
      assert.match(APP_JS, /执行目录脉络（/, '执行目录脉络段必须带数量标签');
    });

    it('扫描的根段折叠 —— 原来 1 条占 140px', () => {
      assert.match(APP_JS, /扫描的根（/, '扫描的根段必须带数量标签');
    });

    it('待办余项按类别分组折叠 —— 原来 47 条平铺占 1606px', () => {
      const start = APP_JS.indexOf('function renderNextActions');
      assert.notEqual(start, -1, '找不到 renderNextActions');
      // 截到**下一个函数**，不用固定 4000 字符窗口 ——
      // 函数里多写几行注释就会把断言挤到窗口外，假红而代码没变。
      const next = APP_JS.indexOf('\nfunction ', start + 10);
      const body = APP_JS.slice(start, next > 0 ? next : start + 8000);
      assert.match(body, /collapsible\(/, 'renderNextActions 必须把余项折叠（不能平铺）');
      assert.match(
        body,
        /pending\.groups|groupRestLocally/,
        '余项分组必须由服务端给（前端不自己判断分类）',
      );
    });

    it('余项分组按优先级排序 —— 全部默认收起，展开与否由用户决定', () => {
      const start = APP_JS.indexOf('function renderNextActions');
      const next = APP_JS.indexOf('\nfunction ', start + 10);
      const body = APP_JS.slice(start, next > 0 ? next : start + 8000);
      // 2026-12-11 改：原来第一组默认展开。现在一律收起 ——
      // 人收起的段落不该被下一轮渲染重置，展开也应完全由人控制。
      assert.doesNotMatch(
        body,
        /fold\.open\s*=\s*true/,
        '余项分组不得默认展开（展开/收起由用户控制）',
      );
      // 但「最该人管的那一件」不能被藏起来 —— 大号提示本来就摆在分组之上。
      assert.match(body, /pending\.top/, '必须仍有大号提示（就这一件）');
    });
  });

  describe('导航与空节（2026-12-12 功能审视）', () => {
    it('低频视图收进「更多」菜单，高频四个留在外面', () => {
      const nav = FRONTEND_TS_DOC;
      const listStart = nav.indexOf('<div id="nav-list">');
      const listEnd = nav.indexOf('</div>', nav.indexOf('id="nav-more-menu"'));
      const inner = nav.slice(listStart, listEnd);
      for (const v of ['overview', 'slices', 'signs', 'stalls']) {
        assert.match(inner, new RegExp(`data-view="${v}"`), `${v} 必须直接可见（高频）`);
      }
      for (const v of ['events', 'metrics', 'pipeline', 'budget', 'policy']) {
        assert.match(
          inner,
          new RegExp(`data-view="${v}"`),
          `${v} 必须在 #nav-list 内（入口不能消失）`,
        );
      }
      // 低频的必须在菜单容器里
      const menuStart = nav.indexOf('id="nav-more-menu"');
      const menu = nav.slice(menuStart, nav.indexOf('</div>', menuStart));
      for (const v of ['events', 'metrics', 'pipeline', 'budget', 'policy']) {
        assert.match(menu, new RegExp(`data-view="${v}"`), `${v} 应收进更多菜单`);
      }
    });

    it('空的运行/待签字/停机节收成一行汇总，不再各占一个折叠条', () => {
      const body = viewOverviewBody();
      assert.match(body, /empty-notes/, '必须有空节汇总行');
      assert.match(body, /if \(runningRows\.length > 0\)/, '运行节有内容才渲染');
      assert.match(body, /if \(signRows\.length > 0\)/, '待签字节有内容才渲染');
      assert.match(body, /if \(stallRows\.length > 0\)/, '停机节有内容才渲染');
    });

    it('告警卡是异常汇总入口 —— 可点、可键盘进入、直达对应视图', () => {
      const body = viewOverviewBody();
      assert.match(body, /role', 'link'/, '告警卡必须有链接角色');
      assert.match(body, /tabIndex = 0/, '告警卡必须可键盘聚焦');
      assert.match(body, /go\([\s\S]{0,200}?'signs'/, '待签字卡必须直达待签字视图');
      assert.match(body, /go\([\s\S]{0,200}?'stalls'/, '停机卡必须直达停机视图');
    });
  });

  describe('关键信息提到清单之前', () => {
    it('状态卡在总览的顶部 —— 它是「现在怎么样」的答案', () => {
      const body = viewOverviewBody();
      const cardIdx = body.indexOf('cards');
      const foldIdx = body.indexOf('collapsible(');
      assert.ok(cardIdx > -1, 'viewOverview 必须有状态卡');
      assert.ok(foldIdx > -1, 'viewOverview 必须有折叠段落');
      assert.ok(cardIdx < foldIdx, '状态卡必须排在折叠明细之前 —— 否则「现在怎么样」又被埋了');
    });

    it('异常节（要人管的）排在明细之前 —— 展开与否由用户决定', () => {
      const body = viewOverviewBody();
      const abIdx = body.indexOf("'fold abnormal'");
      assert.ok(abIdx > -1, '必须有异常节（.fold.abnormal）');
      // 2026-12-11 改：原来异常节默认展开。现在与其余折叠段落一致，
      // 一律收起、由用户点开；标题带条数，不展开也知道有几件事。
      assert.doesNotMatch(
        body,
        /abnormal\.open\s*=\s*true/,
        '异常节不得默认展开（展开/收起由用户控制）',
      );
      const foldIdx = body.indexOf('collapsible(');
      assert.ok(abIdx < foldIdx, '异常节必须排在折叠明细之前');
    });

    it('异常判据来自服务端 —— 前端不自己判断「这算不算异常」', () => {
      const body = viewOverviewBody();
      assert.match(body, /s\.live/, '异常必须来自服务端的活性判定（s.live）');
      assert.match(body, /gaveUp/, '异常必须包含看门狗放弃的片（gaveUp）');
    });

    it('预算行提到清单之前 —— 超支是要人管的事', () => {
      const body = viewOverviewBody();
      const costIdx = body.indexOf('cost');
      const foldIdx = body.indexOf('collapsible(');
      assert.ok(costIdx > -1, '必须有成本行');
      assert.ok(costIdx < foldIdx, '成本行必须排在折叠明细之前');
    });
  });

  describe('进度仪表带（ADR-181 一期 B）：状态卡之前、三层真实计数、不合成百分比', () => {
    it('renderProgressBand 在 viewOverview 里被调用，且挂在状态卡之前', () => {
      const body = viewOverviewBody();
      assert.match(
        body,
        /renderProgressBand\(band, s, bandCoverage, bandPending\)/,
        'viewOverview 必须调用 renderProgressBand（band 是它自己的容器）',
      );
      assert.match(body, /const band = el\('div', 'progress-band'\)/, '必须有进度带容器');
      const bandIdx = body.indexOf('target.appendChild(band)');
      const cardsIdx = body.indexOf("el('div', 'cards')");
      assert.ok(bandIdx > -1, '进度带必须挂到总览容器');
      assert.ok(cardsIdx > -1, '总览必须有状态卡');
      assert.ok(
        bandIdx < cardsIdx,
        '进度带必须排在状态卡之前 —— 它回答「现在怎么样」的第一眼，不能被卡片/清单埋掉',
      );
    });

    it('三层计数全部来自既有聚合响应 —— 进度带自身不发任何请求', () => {
      const body = progressBandBody();
      assert.match(body, /s\.development/, '项目层计数必须来自 /api/summary 的开发切片数');
      assert.match(body, /s\.live/, '在跑点必须来自 /api/summary 的活性判定');
      assert.match(body, /coverage\??\.plans/, '版本层必须来自 /api/plan-coverage');
      assert.match(body, /artifactOnBranch/, '里程碑灯必须用「分支上有产物」判据（plan-coverage）');
      assert.match(body, /pending\.items/, '待处理票必须来自 /api/pending-actions');
      assert.doesNotMatch(
        body,
        /apiGet\(/,
        'renderProgressBand 不得发起新请求 —— 数据全是已飞行的聚合响应',
      );
      assert.doesNotMatch(
        body,
        /apiGet\(\s*'\/api\/slices'/,
        '不得为进度带新增 /api/slices 请求 —— 版本卡点击走既有切片视图，不重复取数',
      );
    });

    it('不合成完成度百分比 —— 所有数字都是真实计数', () => {
      const body = progressBandBody();
      assert.doesNotMatch(body, /%/, '不得出现百分比符号（合成完成度是一期禁止的）');
      assert.doesNotMatch(body, /toFixed\(/, '不得用 toFixed 拼小数（那是在合成完成度）');
      assert.doesNotMatch(body, /\*\s*100/, '不得把比值乘 100 冒充百分比');
    });
  });

  describe('折叠段落的样式（可点、可见、键盘可达）', () => {
    it('.fold 有边框与圆角 —— 展开时要能看出边界', () => {
      const r = rule(CSS, '.fold');
      assert.notEqual(r, '', '必须有 .fold 规则');
      assert.match(r, /border:/, '.fold 必须有边框');
      assert.match(r, /border-radius:/, '.fold 必须有圆角');
    });

    it('.fold-sum 的触摸目标 ≥44px —— 它是这一节唯一的入口', () => {
      const r = rule(CSS, '.fold-sum');
      assert.notEqual(r, '', '必须有 .fold-sum 规则');
      assert.match(
        r,
        /min-height:\s*44px/,
        '.fold-sum 必须 min-height 44px（唯一入口，点不到就等于这节不存在）',
      );
    });

    it('.fold-sum 可聚焦 —— 键盘用户要能展开它', () => {
      // 原生 <summary> 自带键盘可达性（回车/空格切换）。
      // 但如果全局给 summary 去了 outline:none，就会毁掉它。
      assert.doesNotMatch(
        CSS,
        /summary\s*\{[^}]*outline:\s*none/,
        '不能给 summary 抹掉焦点轮廓（键盘用户看不到焦点在哪）',
      );
    });

    it('.fold-body 展开时有视觉边界 —— 不然人会以为还是折叠的', () => {
      const r = rule(CSS, '.fold-body');
      assert.notEqual(r, '', '必须有 .fold-body 规则');
      assert.match(r, /border-top:/, '.fold-body 必须有上边框');
    });

    it('异常节用暖色边框 —— 它要人看的，不该跟普通段落一样', () => {
      const r = rule(CSS, '.fold.abnormal');
      assert.notEqual(r, '', '必须有 .fold.abnormal 规则');
      assert.match(r, /border-color:/, '.fold.abnormal 必须换边框色');
    });
  });

  describe('待办类别的 kind 映射（草稿整组消失的真 bug）', () => {
    it('rankPending 按**类别**迭代，不按事实字段名迭代', () => {
      // 事实集合里字段叫 `drafts`（复数），类别里叫 `draft`（单数）。
      // 原来直接 Object.entries(facts) 迭代 → key 是 'drafts' →
      // PENDING_PRIORITY['drafts'] 是 undefined（排序变 NaN），
      // 且 groupPending 找 byKind.get('draft') 永远找不到 →
      // **「规划草稿待确认」整组从 suggest 与驾驶舱消失**。
      assert.doesNotMatch(
        RANK_CODE,
        /Object\.entries\(facts\)/,
        'rankPending 不能按事实字段名迭代 —— drafts/draft 名字不一致会丢掉整组',
      );
      assert.match(
        RANK_CODE,
        /Object\.keys\(PENDING_PRIORITY\)\s+as PendingKind\[\]/,
        'rankPending 必须按 PendingKind 迭代',
      );
      assert.match(
        RANK_CODE,
        /facts\[FACTS_KEY\[kind\]\]/,
        '必须通过 FACTS_KEY 反查事实集合里的字段',
      );
    });

    it('FACTS_KEY 把 draft 映射到 drafts —— 唯一的映射表', () => {
      assert.match(RANK_CODE, /draft:\s*'drafts'/, 'FACTS_KEY 必须把 draft 类别映射到 drafts 字段');
    });

    it('每一类的 priority 都有定义 —— 不能有 undefined', () => {
      // PENDING_PRIORITY 是 Record<PendingKind, number>，
      // 类型上保证；但迭代时若拿错 key 就会 undefined。
      const table = RANK_TS.match(/PENDING_PRIORITY[^=]*=\s*\{[^}]*\}/);
      assert.ok(table, '找不到 PENDING_PRIORITY 表');
      const kinds = [
        'stalled',
        'draft',
        'rerun',
        'sign',
        'requestSign',
        'merge',
        'version',
        'autoResolved',
        'sliceState',
        'longRunning',
      ];
      for (const k of kinds) {
        assert.match(table[0], new RegExp(`\\b${k}:`), `PENDING_PRIORITY 必须有 ${k} 的权重`);
      }
    });

    it('groupPending 出的每一组都能在 PENDING_KIND_LABEL 里查到标签', () => {
      // 标签表与优先级表必须**同样齐** —— 少一个就是漏一个类别。
      const labelTable = RANK_TS.match(/PENDING_KIND_LABEL[^=]*=\s*\{[^}]*\}/);
      assert.ok(labelTable, '找不到 PENDING_KIND_LABEL 表');
      const kinds = [
        'stalled',
        'draft',
        'rerun',
        'sign',
        'requestSign',
        'merge',
        'version',
        'autoResolved',
        'sliceState',
        'longRunning',
      ];
      for (const k of kinds) {
        assert.match(
          labelTable[0],
          new RegExp(`\\b${k}:`),
          `PENDING_KIND_LABEL 必须有 ${k} 的标签`,
        );
      }
    });
  });
});
