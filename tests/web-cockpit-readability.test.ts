// 驾驶舱「能查阅」守卫 —— 规格正文 / 列表过滤 / URL 状态 / 拉闸理由弹窗
//
// 这些是 P0 体验改进，全部遵守既定纪律：
//   · 规格正文只读呈现（textContent，不拼 innerHTML，ADR-072 §7）
//   · 过滤只在前端内存中做，不新增服务端判据（C3）
//   · URL 状态只写 hash，服务端零负担（C1）
//   · 拉闸理由用 openModal + textarea，理由能写长（ADR-147 决策五）
//
// 沿用 `web-overview-information-architecture.test.ts` 的纪律：
// 守源码形状 —— 端到端要真浏览器，本仓无浏览器自动化依赖。

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

function src(name: string): string {
  const root = join(here, '..');
  return readFileSync(join(root, 'src', 'adapters', 'web', 'frontend', name), 'utf-8');
}

const APP = src('app.js');
const CSS = src('styles.css');

describe('驾驶舱能查阅 —— 规格正文 / 过滤 / URL 状态 / 拉闸弹窗', () => {
  it('详情页会取 /api/slices/:id/spec 并渲染「规格说了什么」', () => {
    assert.match(APP, /\/api\/slices\/\$\{encodeURIComponent\(id\)\}\/spec/);
    assert.match(APP, /规格说了什么/);
    // 正文用 textContent 写入（el 的第三个参数是纯文本）
    assert.match(APP, /el\('pre', 'spec-body', specText\)/);
    assert.doesNotMatch(APP, /innerHTML\s*=/);
  });

  it('切片列表有文本 + 状态过滤，且只筛已取到的列表（不新增端点）', () => {
    assert.match(APP, /function sliceFilterBar\(/);
    assert.match(APP, /function sliceMatches\(/);
    assert.match(APP, /const shown = slices\.filter\(sliceMatches\)/);
    assert.match(APP, /type = 'search'/);
    assert.match(APP, /filter-state/);
  });

  it('URL 状态用 hash 记录视图/切片，且能从 hash 还原', () => {
    assert.match(APP, /function writeHash\(/);
    assert.match(APP, /function readHash\(/);
    assert.match(APP, /history\.replaceState\(null, '', h\)/);
    assert.match(APP, /addEventListener\('hashchange'/);
    assert.match(APP, /#slice=/);
    assert.match(APP, /#view=/);
  });

  it('拉闸理由用带 textarea 的确认界面，不再用 window.prompt', () => {
    assert.match(APP, /async function doHalt\(/);
    assert.match(APP, /el\('textarea', 'modal-reason'\)/);
    // 2026-12-11：拉闸的确认界面从弹层改为待办栏里的就地详情
    // （openTodoDetail）—— 断言随之改形状，但守的是同一件事：
    // 拉闸理由是一个能写长的 textarea，不是 window.prompt。
    assert.match(APP, /openTodoDetail\('拉闸', body, foot\)/);
    // doHalt 函数体内不再直接调用 window.prompt
    const start = APP.indexOf('async function doHalt(');
    const end = APP.indexOf('async function performHalt(', start);
    const body = APP.slice(start, end);
    // 注释里提到 window.prompt 是为了说明「为什么不用它」，真正调用必须没有
    assert.doesNotMatch(body, /=\s*window\.prompt\(/);
    assert.doesNotMatch(body, /await\s+window\.prompt\(/);
  });

  it('新增的样式类都有定义（不是裸 class）', () => {
    for (const cls of [
      '.spec-body',
      '.filter-bar',
      '.filter-text',
      '.filter-state',
      '.filter-count',
    ]) {
      assert.ok(CSS.includes(cls), `${cls} 没有样式定义`);
    }
  });

  describe('进度仪表带（ADR-181 一期 B）：数据来源与动效', () => {
    /** 取出 `renderProgressBand` 函数体（按花括号配平）。 */
    function progressBandBody(): string {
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

    it('三层数据源是既有的三个聚合响应 —— 不新增请求、不常驻轮询', () => {
      const body = progressBandBody();
      assert.match(body, /s\.development/, '项目层计数来自 /api/summary');
      assert.match(body, /s\.pendingSignCount/, '待签字点来自 /api/summary');
      assert.match(body, /s\.stalledCount/, '停机点来自 /api/summary');
      assert.match(body, /coverage\??\.plans/, '版本层来自 /api/plan-coverage');
      assert.match(body, /artifactOnBranch/, '里程碑判据是 artifactOnBranch（产物在哪条分支上）');
      assert.match(body, /pending\.items/, '待处理票来自 /api/pending-actions');
      assert.doesNotMatch(body, /apiGet\(/, '进度带不得发起新请求');
      assert.doesNotMatch(
        body,
        /setInterval\(/,
        '不得在进度带里新增轮询 —— 慢聚合到位后由 .then 补画对应层',
      );
    });

    it('无 canvas / 图表库 / SSE / 成就持久化 —— 游戏化只做 CSS 隐喻', () => {
      const body = progressBandBody();
      assert.doesNotMatch(body, /canvas/, '不得用 canvas 画带');
      assert.doesNotMatch(body, /WebSocket|EventSource/, '不得用 SSE/WebSocket 推数据');
      assert.doesNotMatch(body, /localStorage|sessionStorage|indexedDB/, '不得持久化成就');
      assert.doesNotMatch(body, /new Chart|d3\.|<svg/, '不得引图表库');
    });

    it('版本里程碑灯可点 —— 预置该版本分组过滤去切片页（不新增请求）', () => {
      const body = progressBandBody();
      assert.match(
        body,
        /sliceFilter\.group = `\$\{plan\.id\}\/\$\{v\.version\}`;/,
        '点版本卡必须预置「planId/version」分组过滤（与 /api/slices 的 group.key 同口径）',
      );
      assert.match(body, /render\('slices'\)/, '必须切到切片视图');
      assert.match(body, /setAttribute\('role', 'link'\)/, '版本卡必须是可点的链接角色');
      assert.match(body, /tabIndex = 0/, '版本卡必须可键盘聚焦');
    });

    it('prefers-reduced-motion 下进度带的过渡/动画全部关闭', () => {
      const m = CSS.match(/@media \(prefers-reduced-motion: reduce\)\s*\{([\s\S]*?)\n\}/);
      assert.ok(m, '必须有 prefers-reduced-motion 媒体查询');
      assert.match(m[1], /\.progress-band \*/, '媒体查询必须作用在进度带上');
      assert.match(m[1], /transition:\s*none/, '必须关闭过渡');
      assert.match(m[1], /animation:\s*none/, '必须关闭动画');
    });
  });
});
