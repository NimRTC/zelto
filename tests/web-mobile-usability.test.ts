// 驾驶舱移动端可用性守卫 —— 触摸目标 / 键盘可达 / 焦点可见 / 窄屏导航折叠
//
// ── 为什么要有这个 ────────────────────────────────────────────────────
//
// 2026-11-28 实测（Chrome DevTools，390×844 视口，iPhone 尺寸）：
//
//   ① `.q-option`（提问候选答案按钮）只有 **57×27px**
//      —— 而它恰恰是「手机回答 agent 提问」时**最常点的元素**。
//   ② `← 返回` 按钮只有 **42×31px**。
//   ③ 整份 CSS 里**一条 `:focus-visible` 规则都没有**
//      —— 键盘用户 Tab 过去不知道自己站在哪。
//   ④ 列表页 **154 个可点击行**，一个都没有 tabindex、一个都没有 role
//      —— 键盘与读屏用户完全进不去。
//   ⑤ 9 个视图按钮 + 拉闸在 390px 下占 **3 行**（实测截图），
//      把首屏内容挤到屏幕外。
//
// 前四条是**缺陷**（该做而没做），第五条是**优化**（做了更好）。
// 但它们有一个共同点：**都是回归**。修好之后，谁改坏了都会重新坏掉。
//
// ── 为什么用「读源码断言」而不是跑端到端 ──────────────────────────────
//
// 端到端测触摸目标要真的模拟手机视口 —— 本仓库没有浏览器自动化依赖，
// 而且真机尺寸在 CI 上不稳定。
//
// 所以这里守**结构**：CSS 里有没有那条规则、JS 里有没有那个属性。
// 这些能一眼看出「改没改」，比数字更不会假绿。
//
// 但只看源码有个风险：断言写错了也会绿。所以每条断言都指向
// 一段**具体的、可读的**代码形状，不是脆弱的字符串匹配。
//
// ── 与既有测试的分工 ──────────────────────────────────────────────────
//
//   web-adr109-vpn-mobile.test.ts  钉 ADR-109 的**决策**（绑定面、同源、窄屏断点）
//   本文件                        钉 ADR-109 落地后的**实测缺口**（可点得准、键盘能用）
//
// 分开 = 两份追溯各归各（沿用 ADR-109 那条「分开写」的纪律）。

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
const FRONTEND_TS = readSrc('adapters', 'web', 'frontend.ts');

/** 取出窄屏媒体查询那一段 —— 断点内的规则才是手机上的规则。 */
function mobileBlock(css: string): string {
  const start = css.indexOf('@media (max-width: 720px)');
  assert.notEqual(start, -1, '必须有窄屏媒体查询');
  return css.slice(start);
}

/** 在一段 CSS 里找某个选择器的声明块。 */
function rule(css: string, selector: string): string {
  const idx = css.indexOf(`${selector} {`);
  if (idx === -1) return '';
  const end = css.indexOf('}', idx);
  return css.slice(idx, end);
}

describe('驾驶舱 · 移动端可用性', () => {
  describe('触摸目标 ≥ 44px（窄屏）', () => {
    it('.q-option 在窄屏被放大 —— 它是最常点的元素（实测曾只有 27px）', () => {
      const m = mobileBlock(CSS);
      const r = rule(m, '.q-option');
      assert.notEqual(r, '', '窄屏必须有 .q-option 规则');
      const pad = r.match(/padding:\s*([^;]+);/);
      assert.ok(pad, '.q-option 必须设 padding');
      const py = parseFloat(pad[1].split(/\s+/)[0]);
      // 内容高 = 13px 字 × 1.6 行高 ≈ 20.8px；上下各 12px + 2px 边框 = 46.8px
      assert.ok(py >= 11, `.q-option 上下内边距应 ≥11px，实际 ${py}px（27px→45px 的关键）`);
    });

    it('.back（返回按钮）在窄屏被放大 —— 实测曾只有 31px', () => {
      const r = rule(mobileBlock(CSS), '.back');
      assert.notEqual(r, '', '窄屏必须有 .back 规则');
      assert.match(r, /padding:\s*([^;]+);/, '.back 必须设 padding');
      const pad = r.match(/padding:\s*([^;]+);/)![1].split(/\s+/);
      const py = parseFloat(pad[0]);
      assert.ok(py >= 10, `.back 上下内边距应 ≥10px，实际 ${py}px`);
    });

    it('.next-cmd（待办里的命令行）在窄屏被放大 —— 实测曾只有 37px', () => {
      const r = rule(mobileBlock(CSS), '.next-cmd');
      assert.notEqual(r, '', '窄屏必须有 .next-cmd 规则');
      const pad = r.match(/padding:\s*([^;]+);/)!;
      const py = parseFloat(pad[1].split(/\s+/)[0]);
      assert.ok(py >= 10, `.next-cmd 上下内边距应 ≥10px，实际 ${py}px`);
    });

    it('回答输入框在窄屏 ≥44px 且字号 ≥16px（否则 iOS Safari 自动放大）', () => {
      const r = rule(mobileBlock(CSS), '.answer-input');
      assert.notEqual(r, '', '窄屏必须有 .answer-input 规则');
      assert.match(r, /min-height:\s*44px/, '输入框必须 min-height 44px');
      const fs = r.match(/font-size:\s*(\d+)px/);
      assert.ok(fs, '输入框必须设字号');
      assert.ok(
        parseInt(fs[1], 10) >= 16,
        `输入框字号应 ≥16px（小于会触发 iOS 自动放大），实际 ${fs[1]}px`,
      );
    });

    it('回答行在窄屏换行 —— 输入框与提交按钮各占一行，不挤成窄条', () => {
      const r = rule(mobileBlock(CSS), '.answer-row');
      assert.match(r, /flex-wrap:\s*wrap/, '.answer-row 必须允许换行');
    });
  });

  describe('焦点可见性', () => {
    it('有全局 :focus-visible 规则 —— 实测整份 CSS 一条都没有', () => {
      assert.match(CSS, /:focus-visible/, '必须有 :focus-visible 规则');
    });

    it('焦点环用 outline（不触发布局抖动，且高对比度模式下不被抹掉）', () => {
      const r = rule(CSS, ':focus-visible');
      assert.notEqual(r, '', '必须有 :focus-visible 规则');
      assert.match(r, /outline:\s*2px solid/, '焦点环应是 2px 实线 outline');
      assert.match(r, /outline-offset/, '焦点环应有偏移，不贴着元素边缘');
    });

    it('可点击行有专门的焦点环 —— overflow 裁不掉它', () => {
      assert.match(CSS, /tr\.clickable:focus-visible/, '必须有 tr.clickable:focus-visible 规则');
    });

    it('输入框聚焦不再抹掉轮廓 —— 原来只有 border-color 变化', () => {
      const r = rule(CSS, '.answer-input:focus');
      assert.notEqual(r, '', '必须有 .answer-input:focus 规则');
      assert.doesNotMatch(r, /outline:\s*none/, '聚焦时不能把轮廓抹掉（键盘用户看不到焦点在哪）');
    });
  });

  describe('表格行的键盘可达', () => {
    it('可点击行里有**真按钮** —— 不用在 <tr> 上挂 role=button', () => {
      // 2026-11-28 修正：上一版在 <tr> 上挂 role="button"，
      // 结果把 154 个行变成 154 个「按钮」，表格的行/列结构
      // 在无障碍树里几乎消失（实测 cell 从几百掉到 15）。
      // 正确做法是第一格放真 <button>（W3C 建议）。
      assert.match(APP_JS, /el\('button',\s*'row-open'\)/, 'table() 必须在第一格放一个真按钮');
      assert.doesNotMatch(
        APP_JS,
        /setAttribute\('role',\s*'button'\)/,
        '不能在 <tr> 上挂 role=button —— 会顶掉原生 row 角色',
      );
    });

    it('行本身不再挂 tabindex —— 键盘语义归真按钮', () => {
      assert.doesNotMatch(
        APP_JS,
        /setAttribute\('tabindex',\s*'0'\)/,
        '不该在 <tr> 上挂 tabindex —— 那是上一版的做法',
      );
    });

    it('真按钮自带键盘语义 —— 不用手写 keydown 处理 Enter/Space', () => {
      // 原生按钮自带 Enter/Space 触发与 focus ——
      // 手写 keydown 反而容易漏掉 preventDefault（Space 会滚页面）。
      assert.doesNotMatch(APP_JS, /tr\.addEventListener\('keydown'/, '不该在 <tr> 上手写 keydown');
    });

    it('按钮的点击不会**同时**触发行处理器 —— 否则点一下打开两次', () => {
      assert.match(APP_JS, /ev\.stopPropagation\(\)/, '按钮点击必须 stopPropagation');
      assert.match(
        APP_JS,
        /closest\??\.?\(\s*'\.row-open'\s*\)/,
        '行处理器必须放行来自 .row-open 的点击',
      );
    });
  });

  describe('窄屏导航折叠', () => {
    it('有折叠按钮与当前视图指示器', () => {
      assert.match(FRONTEND_TS, /id="nav-toggle"/, '必须有 #nav-toggle');
      assert.match(FRONTEND_TS, /id="nav-current"/, '必须有 #nav-current');
      assert.match(FRONTEND_TS, /id="nav-list"/, '必须有 #nav-list 容器');
    });

    it('视图按钮在 #nav-list 里，拉闸在**外面** —— 刹车不能藏在收起的菜单里', () => {
      const nav = FRONTEND_TS.match(/<nav id="nav">[\s\S]*?<\/nav>/);
      assert.ok(nav, '必须有 nav 元素');
      const body = nav[0];
      const listStart = body.indexOf('<div id="nav-list">');
      const listEnd = body.indexOf('</div>', listStart);
      assert.ok(listStart > -1 && listEnd > listStart, '必须有 #nav-list 容器');
      const listInner = body.slice(listStart, listEnd);
      const afterList = body.slice(listEnd);
      // 视图按钮在容器内
      assert.match(listInner, /data-view="overview"/, '视图按钮应在 #nav-list 内');
      // 拉闸在容器外
      assert.match(afterList, /id="halt-btn"/, '拉闸按钮必须在 #nav-list 之外');
      assert.doesNotMatch(listInner, /id="halt-btn"/, '拉闸按钮不能放在 #nav-list 内');
    });

    it('折叠按钮在桌面端隐藏 —— 桌面端一像素不变', () => {
      assert.match(CSS, /#nav-toggle\s*\{\s*display:\s*none/, '桌面端必须隐藏折叠按钮');
      assert.match(CSS, /#nav-current\s*\{\s*display:\s*none/, '桌面端必须隐藏当前视图指示器');
    });

    it('窄屏折叠态下菜单不显示', () => {
      assert.match(
        mobileBlock(CSS),
        /#nav:not\(\.open\)\s+#nav-list\s*\{\s*display:\s*none/,
        '折叠态必须隐藏菜单',
      );
    });

    it('视图按钮的绑定范围是 #nav-list button[data-view] —— 不是 nav button', () => {
      // 折叠后 nav 里多了 #nav-current 与 #nav-toggle，它们没有 data-view。
      // 若用 nav button 选中它们，点击就会 render(null) —— 把视图渲染搞崩。
      assert.match(
        APP_JS,
        /querySelectorAll\('#nav-list button\[data-view\]'\)/,
        '绑定范围必须是 #nav-list button[data-view]',
      );
      assert.doesNotMatch(
        APP_JS,
        /querySelectorAll\('nav button'\)/,
        '不能用 nav button —— 会把折叠按钮也算进去',
      );
    });

    it('切换视图后收起菜单 —— 否则菜单一直占着屏幕', () => {
      assert.match(APP_JS, /closeNavMenu\(\)/, '必须有 closeNavMenu');
    });

    it('Esc 能收起菜单 —— 键盘用户的惯例', () => {
      assert.match(APP_JS, /'Escape'/, 'Esc 必须收起菜单');
    });

    it('点菜单外面收起 —— 手机上没有「点外面」这个概念太别扭了', () => {
      assert.match(APP_JS, /nav\.contains\(ev\.target\)/, '必须处理点击外部收起');
    });

    it('菜单按钮同步 aria-expanded —— 读屏软件要知道开没开', () => {
      assert.match(APP_JS, /navToggle\.setAttribute\('aria-expanded'/, '必须同步 aria-expanded');
    });
  });

  describe('视图数据并发取', () => {
    it('viewSlices 慢接口并发发出后补位 —— 原来串行约 840ms', () => {
      const start = APP_JS.indexOf('async function viewSlices');
      assert.ok(start > -1, '必须有 viewSlices');
      const body = APP_JS.slice(start, start + 1600);
      // 慢接口必须在 await slices 之前就发出（并发），到位后以 planReady 重画补列
      const awaitIdx = body.indexOf("await apiGet('/api/slices')");
      assert.ok(awaitIdx > -1, 'viewSlices 必须取 slices');
      for (const p of ['/api/plan-coverage', '/api/worktrees']) {
        const idx = body.indexOf(p);
        assert.ok(idx > -1 && idx < awaitIdx, `${p} 必须在 await slices 之前发出`);
      }
      assert.ok(/planReady/.test(body), '补位重画必须有 planReady 标记，避免重复补位');
    });

    it('切片详情与计划索引并发 —— 两者互不依赖', () => {
      const start = APP_JS.indexOf('async function showSliceDetail');
      assert.ok(start > -1, '必须有 showSliceDetail');
      const body = APP_JS.slice(start, start + 1500);
      assert.match(body, /Promise\.all\(/, 'showSliceDetail 必须用 Promise.all');
      assert.ok(body.includes('/api/plan-coverage'), '必须并发取计划索引');
    });

    it('并发取不改变「拿不到就不显示」的语义 —— 不编', () => {
      // 计划索引拿不到 → 不出「计划」列；工作区脉络拿不到 → 整节不显示。
      //
      // 判据是「catch 之后**得到 null**」，不是「catch 的写法长什么样」。
      // 前端把 `function () { return null; }` 改成箭头函数 `() => null` 后，
      // 只认 `return null` 的老正则会**误报** —— 语义一模一样，字面不一样。
      //
      // 所以这里两种写法都认：`return null` 或箭头体的 `=> null`。
      assert.match(
        APP_JS,
        /apiGet\('\/api\/plan-coverage'\)\s*\.catch\([\s\S]{0,80}?(return null|=>\s*null)/,
        '计划索引失败必须返回 null（而不是抛出去）',
      );
    });
  });

  // ── 2026-11-28 第二轮：上一轮修完之后才发现的三个真问题 ──────────
  describe('轮询不能吃掉键盘焦点', () => {
    it('refreshSilently 替换内容前后要保存/恢复焦点', () => {
      // 实测：轮询每 5 秒 clear(main) + 重建 —— 旧节点被丢弃，
      // 焦点跟着没了，浏览器退回 body。
      // 键盘用户 Tab 到第 12 行正要回车，5 秒后得重新 Tab 12 次；
      // 读屏用户更糟：焦点一丢，读屏直接停止朗读当前内容。
      const start = APP_JS.indexOf('async function refreshSilently');
      assert.ok(start > -1, '必须有 refreshSilently');
      // 取**整个函数体**，不用固定 900 字符的窗口。
      //
      // 固定窗口看着简单，但它测的是「恢复焦点那两行碰巧排在函数前 900 字符内」——
      // 函数头部多写几行注释（比如解释过期校验的来历）就会假红，
      // 而焦点逻辑本身一个字都没变。按下一个函数截断才是「整段」。
      const next = APP_JS.indexOf('\nasync function ', start + 10);
      const body = APP_JS.slice(start, next > 0 ? next : start + 2000);
      assert.match(body, /preserveFocus/, 'refreshSilently 必须保存并恢复焦点');
      assert.match(body, /restoreFocus\(\)/, '替换内容后必须恢复焦点');
    });

    it('refreshSilently 也要保住折叠的展开状态 —— 否则人收起的段落几秒后自己展开', () => {
      // 病灶（2026-12-11 实测）：`<details>` 的展开状态活在 DOM 节点上，
      // 轮询 clear(main) 重建后按默认值重来。人刚收起「执行目录脉络」，
      // 5 秒后它又展开了。
      const start = APP_JS.indexOf('async function refreshSilently');
      const next = APP_JS.indexOf('\nasync function ', start + 10);
      const body = APP_JS.slice(start, next > 0 ? next : start + 2000);
      assert.match(body, /preserveOpenWithin\(main\)/, '必须记住重建前的折叠状态');
      assert.match(body, /restoreOpen\(\)/, '重建后必须还原折叠状态');
    });

    it('焦点位置用**路径**记 —— 元素引用在重建后无效', () => {
      assert.match(APP_JS, /function focusPath/, '必须有 focusPath');
      assert.match(APP_JS, /function nodeAtPath/, '必须有 nodeAtPath');
      assert.match(APP_JS, /childNodes/, '焦点路径必须基于 childNodes（重建后位置不变）');
    });

    it('恢复焦点用 preventScroll —— 否则页面会跳回顶部', () => {
      assert.match(
        APP_JS,
        /preventScroll:\s*true/,
        '恢复焦点必须带 preventScroll（否则滚动位置被拉回焦点处）',
      );
    });
  });

  describe('当前视图指示器不是控件', () => {
    it('#nav-current 是 <span> 不是 <button>', () => {
      // 它只是「我在哪个视图」的状态播报。
      // 做成按钮的话：Tab 到它、按回车毫无反应 —— 是个坏控件。
      assert.match(
        FRONTEND_TS,
        /<span id="nav-current"/,
        '#nav-current 必须是 span（不是 button）',
      );
      assert.doesNotMatch(
        FRONTEND_TS,
        /<button id="nav-current"/,
        '#nav-current 不能是 button —— 它不是控件',
      );
    });

    it('#nav-current 不带 aria-expanded —— 折叠语义归 #nav-toggle 独占', () => {
      // 上一版把它做成 aria-expanded=false 的按钮 ——
      // 读屏软件播报「已折叠」，但按回车毫无反应（实测：菜单不动）。
      const m = FRONTEND_TS.match(/<[^>]*id="nav-current"[^>]*>/);
      assert.ok(m, '必须有 #nav-current 元素');
      assert.doesNotMatch(
        m[0],
        /aria-expanded/,
        '#nav-current 不能有 aria-expanded（它不是折叠控件）',
      );
      assert.doesNotMatch(
        m[0],
        /aria-controls/,
        '#nav-current 不能有 aria-controls（它不控制任何东西）',
      );
    });

    it('#nav-current 用 aria-live 播报 —— 切视图时读屏会念出视图名', () => {
      const m = FRONTEND_TS.match(/<[^>]*id="nav-current"[^>]*>/);
      assert.ok(m);
      assert.match(m[0], /aria-live="polite"/, '#nav-current 必须有 aria-live');
    });

    it('播报带「当前视图：」前缀 —— 否则读屏只念一个孤零零的「总览」', () => {
      assert.match(APP_JS, /当前视图：/, '必须给 aria-live 的内容加前缀');
      assert.match(CSS, /\.sr-only/, '必须有 .sr-only 类（视觉隐藏但读屏可读）');
    });
  });

  describe('状态变化要能被告警', () => {
    it('连接状态条是 aria-live —— 读屏用户要知道服务断了', () => {
      // 实测：aria-live 区域数为 0 —— 读屏用户完全不知道
      // 「连接已断开」这件事发生过。
      const m = FRONTEND_TS.match(/<[^>]*id="conn"[^>]*>/);
      assert.ok(m, '必须有 #conn');
      assert.match(m[0], /aria-live/, '#conn 必须有 aria-live');
      assert.match(m[0], /role="alert"/, '#conn 必须是 alert（最要紧的事立刻说）');
    });

    it('动作横幅是 aria-live —— 签字成功/失败要说得出来', () => {
      const m = FRONTEND_TS.match(/<[^>]*id="banner"[^>]*>/);
      assert.ok(m, '必须有 #banner');
      assert.match(m[0], /aria-live="polite"/, '#banner 必须有 aria-live');
    });

    it('底部状态带固定在视口内 —— 长列表页上提示不能出现在屏幕外', () => {
      // 2026-12-12 实测：切片页文档高 2450、视口 906，
      // 而 #banner 在文档末尾（top=2403）—— 签字/合并的结果提示在屏幕外。
      for (const sel of ['#conn', '#banner']) {
        const r = rule(CSS, sel);
        assert.notEqual(r, '', `${sel} 必须有样式`);
        assert.match(r, /position:\s*fixed/, `${sel} 必须固定定位（否则长页面上看不到）`);
        assert.match(r, /bottom:\s*0/, `${sel} 应固定在视口底部`);
      }
    });

    it('动作横幅会自动消失 —— 固定在屏幕上之后不能永远挂着旧结果', () => {
      const fnStart = APP_JS.indexOf('function showBanner');
      const body = APP_JS.slice(fnStart, fnStart + 900);
      assert.match(body, /setTimeout\(/, 'showBanner 必须安排自动清除');
    });
  });

  // ── 渲染竞态（2026-11-28 实测复现）────────────────────────────────────
  //
  // `render(view)` 是 async —— 它要等接口回来才画内容。
  // 人在这期间又点了另一个视图，于是**两个 render 同时在飞**。
  //
  // 实测（MutationObserver 抓顺序）：
  //   点「切片」（慢，3 个接口 ≈965ms）→ 20ms 后点「停机」（快，1 个接口）
  //   渲染顺序: ["停机（0）", "全部切片（152）"]
  //   结果: 导航高亮停在「停机」，屏幕内容却是「全部切片」
  //         —— **人看到的和导航说的不是一回事**。
  //
  // 对驾驶舱来说这是硬伤：导航说「停机」，屏幕上却是切片列表，
  // 人会以为点错了。
  //
  // 修法是两道一起上：
  //   离屏容器 → 慢的那一轮画在自己的容器里，不碰 main
  //   代号校验 → 慢的那一轮画完了，发现自己过期，**连换都不换**
  //
  // 只做代号校验不够（慢的那轮会先 clear(main) 再画，闪一下）；
  // 只做离屏容器也不够（慢的那轮照样会把 main 换掉）。
  describe('渲染竞态：导航说的和屏幕显示的必须是同一件事', () => {
    /** 取出 `render()` 函数体。 */
    function renderBody(): string {
      const start = APP_JS.indexOf('async function render(view)');
      assert.notEqual(start, -1, '找不到 render()');
      // 到下一个顶层 `async function` 为止
      const end = APP_JS.indexOf('\nasync function ', start + 10);
      return APP_JS.slice(start, end > 0 ? end : start + 4000);
    }

    it('有渲染代号 —— 每一轮 render 领一个递增的身份', () => {
      assert.match(
        APP_JS,
        /let renderToken = 0;/,
        '必须有渲染代号计数器 —— 没有它就分不清「这一轮是不是最新的」',
      );
      assert.match(renderBody(), /const myToken = \+\+renderToken;/, 'render() 必须领一个递增代号');
    });

    it('画进 main 之前必须校验代号 —— 过期的那轮连换都不换', () => {
      const body = renderBody();
      const checkIdx = body.indexOf('if (!isCurrent()) return;');
      assert.notEqual(checkIdx, -1, 'render() 必须校验代号');
      const clearIdx = body.indexOf('clear(main);', body.indexOf('const holder'));
      assert.notEqual(clearIdx, -1, 'render() 必须有整体替换的动作');
      assert.ok(
        checkIdx < clearIdx,
        '代号校验必须**排在** clear(main) 之前 —— 否则过期的那轮照样会覆盖新内容',
      );
    });

    it('视图先画进离屏容器 —— 慢的那轮不许直接碰 main', () => {
      const body = renderBody();
      assert.match(body, /const holder = document\.createElement\('div'\)/, '必须先建离屏容器');
      assert.match(body, /await VIEWS\[view\]\(holder\)/, '必须渲染到离屏容器');
      assert.match(body, /while \(holder\.firstChild\) main\.appendChild/, '成功后才整体替换 main');
    });

    it('详情页也领代号 —— 快速点两个切片行会有同样的竞态', () => {
      const start = APP_JS.indexOf('async function showSliceDetail(');
      assert.notEqual(start, -1, '找不到 showSliceDetail()');
      const body = APP_JS.slice(start, start + 3000);
      assert.match(
        body,
        /const myToken = \+\+renderToken;/,
        '详情页必须也领代号 —— 否则慢的列表渲染会盖掉详情页',
      );
      assert.match(body, /if \(!isCurrent\(\)\) return;/, '详情页在画之前必须校验代号');
    });

    it('详情页每个 await 之后都要校验 —— 半路过期就别再往 main 里画', () => {
      // 详情页有 4 个 await 点（详情 / 提问 / 事件 / 审计）。
      // 只在开头校验一次不够：拿到详情之后、人还没点走之前，
      // 中间还有三个 await —— 每一个都可能已经过期了。
      const start = APP_JS.indexOf('async function showSliceDetail(');
      const body = APP_JS.slice(start, start + 9000);
      const guards = (body.match(/if \(!isCurrent\(\)\) return;/g) || []).length;
      assert.ok(guards >= 3, `详情页至少要有 3 处代号校验（4 个 await 点），实际 ${guards} 处`);
    });

    it('列表视图也用离屏容器 —— 慢的那轮不许直接碰 main', () => {
      // 只在 render() 里换容器不够：视图函数自己拿到的是 target，
      // 但它们内部还有 await（viewOverview 等）—— 换容器保证
      // 「慢的那轮画在 holder 里」，代号校验保证「过期的不搬进 main」。
      const start = APP_JS.indexOf('async function render(view)');
      assert.notEqual(start, -1, '找不到 render()');
      const body = APP_JS.slice(start, start + 3000);
      assert.match(
        body,
        /const holder = document\.createElement\('div'\)/,
        'render() 必须建离屏容器',
      );
      assert.match(body, /await VIEWS\[view\]\(holder\)/, '视图必须画进 holder');
    });
  });

  // ── 轮询竞态（2026-11-29 实测复现）────────────────────────────────────
  //
  // 上一轮（补齐之四）给 `render()` / `showSliceDetail()` 都领了代号，
  // **但漏了轮询这条路** —— `refreshSilently()`。
  //
  // 于是那个 bug 只被修好了一半：
  //   · 「手动切换」 → 修好了（render() 有代号校验）
  //   · 「切换时正好赶上轮询」 → 照样坏
  //
  // 病灶：轮询在飞的时候，人点了别的视图。轮询回来时会把
  // **它那个视图**的内容搬进 main —— 而 main 里已经是新视图的内容了。
  // 于是导航说「事件」，屏幕上却是「全部切片」。
  //
  // **同一个 bug，两条路径**。只修一条 = 只修好一半。
  describe('轮询竞态：切换视图时正好赶上轮询的那一轮必须作废', () => {
    /** 取出 `refreshSilently()` 函数体（按花括号配平，不靠下一个 `async function`）。 */
    function refreshBody(): string {
      const start = APP_JS.indexOf('async function refreshSilently');
      assert.notEqual(start, -1, '找不到 refreshSilently()');
      // 从 `{` 开始做花括号配平，找到函数真正的结尾。
      const braceStart = APP_JS.indexOf('{', start);
      let depth = 0;
      for (let i = braceStart; i < APP_JS.length; i++) {
        if (APP_JS[i] === '{') depth++;
        else if (APP_JS[i] === '}') {
          depth--;
          if (depth === 0) return APP_JS.slice(start, i + 1);
        }
      }
      throw new Error('refreshSilently() 的花括号没配平');
    }

    it('轮询也要记代号 —— 记的是**开始那一刻**的代号', () => {
      // 注意是 `= renderToken`（读当前值），不是 `++renderToken`（领新的）。
      //
      // 轮询**不该**领新代号 —— 它不是一次新的「用户意图」，
      // 它是当前视图的自我刷新。领了新代号反而会把当前视图的
      // 那次 render 作废掉。
      //
      // 它要的是「我开始时世界是什么样」，好判断自己有没有过期。
      const body = refreshBody();
      assert.match(
        body,
        /const myToken = renderToken;/,
        '轮询必须记下开始时的代号 —— 记不到就没法判断自己过期没有',
      );
      assert.doesNotMatch(
        body,
        /\+\+renderToken/,
        '轮询**不能**领新代号 —— 它不是一次新的用户意图，领了新代号会作废当前视图',
      );
    });

    it('画进 main 之前必须校验代号 —— 过期的那轮连换都不换', () => {
      const body = refreshBody();
      const checkIdx = body.indexOf('if (myToken !== renderToken) return;');
      assert.notEqual(checkIdx, -1, 'refreshSilently() 必须校验代号');
      const clearIdx = body.indexOf('clear(main);');
      assert.notEqual(clearIdx, -1, 'refreshSilently() 必须有整体替换的动作');
      assert.ok(
        checkIdx < clearIdx,
        '代号校验必须**排在** clear(main) 之前 —— 否则过期的那轮照样会覆盖新内容',
      );
    });

    it('轮询也用离屏容器 —— 慢的那轮不许直接碰 main', () => {
      const body = refreshBody();
      assert.match(body, /const holder = document\.createElement\('div'\)/, '轮询必须建离屏容器');
      assert.match(body, /await VIEWS\[view\]\(holder\)/, '轮询必须画进 holder');
    });

    it('轮询过期时**什么都不做** —— 焦点 / 连接状态 / 摘要一律不碰', () => {
      // 过期就该**什么都不做**。若过期了还去动焦点 / 连接状态 / 摘要，
      // 就是在往一个已经不属于自己的视图上盖东西 ——
      // 焦点会跳走，连接状态会被这一轮的错误结论改掉。
      //
      // 所以校验必须是**提前返回**（`return`），不是「跳过画内容但继续往下走」。
      const body = refreshBody();
      const guard = body.match(/if \(myToken !== renderToken\) return;/);
      assert.ok(guard, '必须有过期校验，且必须是提前返回');
      // 返回点之后才是「动焦点 / 连接状态 / 摘要」的那几行 ——
      // 它们在过期路径上**不可达**，这正是要的。
      const guardIdx = body.indexOf(guard[0]);
      const focusIdx = body.indexOf('preserveFocus()');
      const connIdx = body.indexOf('noteConnected()');
      const summaryIdx = body.indexOf('refreshSummary()');
      assert.ok(focusIdx > guardIdx, 'preserveFocus 必须在过期校验之后');
      assert.ok(connIdx > guardIdx, 'noteConnected 必须在过期校验之后');
      assert.ok(summaryIdx > guardIdx, 'refreshSummary 必须在过期校验之后');
    });

    it('手动切换与轮询共用**同一个**代号计数器', () => {
      // 两条路径必须共用一个计数器 ——
      // 否则「轮询记的代号」和「render 领的代号」不是一回事，
      // 比出来的结果毫无意义（轮询永远觉得自己是最新的）。
      //
      // 判据：**整个文件里只能有一个计数器声明**。
      const declarations = APP_JS.match(/let\s+renderToken\s*=\s*0\s*;/g) ?? [];
      assert.equal(
        declarations.length,
        1,
        `renderToken 必须**只声明一次**（实际 ${declarations.length} 次）—— 两个计数器比出来的代号没有意义`,
      );

      // 且两条路径都在用它 —— 一个用 `++`（领新的），一个用 `=`（读当前的）。
      const refreshStart = APP_JS.indexOf('async function refreshSilently');
      const renderStart = APP_JS.indexOf('async function render(view)');
      assert.notEqual(refreshStart, -1, '找不到 refreshSilently()');
      assert.notEqual(renderStart, -1, '找不到 render()');
      const refreshBodyText = APP_JS.slice(refreshStart, refreshStart + 2000);
      const renderBodyText = APP_JS.slice(renderStart, renderStart + 2000);
      assert.match(refreshBodyText, /\brenderToken\b/, '轮询必须用 renderToken');
      assert.match(renderBodyText, /\brenderToken\b/, '手动切换必须用 renderToken');
    });
  });

  // ── 2026-11-29 第三轮复查：命中盒与提示消失 ───────────────────────
  describe('命中盒：padding 加了不等于点得到', () => {
    it('.next-cmd 必须是 inline-block —— 行内元素的垂直内边距不撑开命中盒', () => {
      // 实测（窄屏 iframe 390px）：`.next-cmd` 只有 **37px**，
      // 明明 CSS 里已经写了 `padding: 11px 10px`。
      //
      // 原因：`<code>` 默认 `display: inline`，
      // 而**行内元素的垂直内边距不撑开它的命中盒** ——
      // padding 加了，视觉上有间距，但手指点不到那 7px。
      // 改成 inline-block 后实测 **45px** ✓
      //
      // 这就是为什么「加了 padding 就够」的直觉在这儿是错的。
      const r = rule(mobileBlock(CSS), '.next-cmd');
      assert.notEqual(r, '', '窄屏必须有 .next-cmd 规则');
      assert.match(
        r,
        /display:\s*inline-block/,
        '.next-cmd 必须 display:inline-block —— 否则垂直内边距不撑开命中盒（实测 37px）',
      );
    });

    it('.row-open 在窄屏也要够高 —— 键盘/开关控制用户聚焦到它时命中盒只有 21px', () => {
      // 整张卡片 190px 高且整块可点，所以**手指**不会扑空；
      // 但键盘/开关控制用户聚焦到按钮上时，命中盒只有 21px。
      const r = rule(mobileBlock(CSS), '.row-open');
      assert.notEqual(r, '', '窄屏必须有 .row-open 规则');
      const pad = r.match(/padding:\s*([^;]+);/);
      assert.ok(pad, '.row-open 必须设 padding');
      const py = parseFloat(pad[1].split(/\s+/)[0]);
      assert.ok(py >= 10, `.row-open 上下内边距应 ≥10px，实际 ${py}px`);
      assert.match(r, /min-height:\s*44px/, '.row-open 必须 min-height 44px');
    });
  });

  describe('操作提示不能活不过一轮轮询', () => {
    it('doApprove 的「找不到待签字请求」用横幅，不往主区域里塞', () => {
      // 主区域每 5 秒被轮询清空一次（clear(main) + 重建）。
      // 往主区域里 append 的提示**活不过一轮** ——
      // 人点了「确认签字」，看到一句错误，下一秒就没了。
      //
      // 与 doReject 的同一处错误用**同一个写法**（原先两个写法不一致：
      // 签字这条是往 main 里塞的，拒签那条走横幅）。
      const start = APP_JS.indexOf('async function doApprove');
      assert.ok(start > -1, '必须有 doApprove');
      const body = APP_JS.slice(start, start + 1200);
      assert.match(
        body,
        /showBanner\('notice bad',\s*'找不到这条切片的待签字请求。'\)/,
        'doApprove 的这条错误必须走 showBanner（横幅容器不会被轮询清空）',
      );
      assert.doesNotMatch(
        body,
        /main\.appendChild\(el\('p',\s*'notice bad',\s*'找不到这条切片的待签字请求。'\)\)/,
        'doApprove 不能把提示塞进主区域 —— 活不过一轮轮询',
      );
    });
  });

  describe('进度仪表带（ADR-181 一期 B）：窄屏单列堆叠、无横向滚动', () => {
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

    it('窄屏下轨道/状态点/版本卡/切片票单列堆叠', () => {
      assert.match(
        mobileBlock(CSS),
        /\.progress-rail,\s*\.status-dots,\s*\.milestone-pips,\s*\.slice-tickets\s*\{[\s\S]*?flex-direction:\s*column/,
        '窄屏必须把进度带的四个横排容器转成纵向单列',
      );
    });

    it('版本卡与切片票的触摸目标 ≥44px，且横向不溢出', () => {
      const m = mobileBlock(CSS);
      assert.match(
        m,
        /\.rail-seg,\s*\.milestone-pip,\s*\.slice-ticket\s*\{[\s\S]*?min-height:\s*44px/,
        '窄屏下轨道段/版本卡/切片票必须 min-height 44px（触摸目标下限）',
      );
      assert.match(
        m,
        /\.rail-seg,\s*\.milestone-pip,\s*\.slice-ticket\s*\{[\s\S]*?min-width:\s*0/,
        '必须 min-width 0 —— 否则内容撑出视口，产生横向滚动',
      );
    });

    it('进度带容器窄屏收紧内边距 —— 不撑破 720px 视口', () => {
      const r = rule(mobileBlock(CSS), '.progress-band');
      assert.notEqual(r, '', '窄屏必须有 .progress-band 规则');
      assert.match(r, /padding:\s*10px 12px;/, '窄屏内边距应收紧（桌面 10px 14px 12px）');
    });

    it('进度带的异步补位只重画自身 —— 不碰 <details> 的展开状态', () => {
      // <details> 的展开状态活在 DOM 节点上（浏览器自己记）。
      // 进度带是独立容器：paintBand 只 clear/重画 band 自己，数据到了由 .then 补画，
      // 不去保存/改写任何折叠段落的 open/close —— 否则人展开的「版本计划」会被带子补位重置。
      const body = progressBandBody();
      assert.doesNotMatch(
        body,
        /preserveOpenWithin|restoreOpen|\.open\s*=\s*(true|false)/,
        '进度带不得保存/改写折叠状态 —— 它自己是一个独立容器，<details> 展开状态不受影响',
      );
    });
  });
});
