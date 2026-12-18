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

  describe('总览不重复计数（进度带已删）：计数只在状态卡里出现一次', () => {
    it('总览不再调用进度带 —— 状态卡是唯一入口', () => {
      assert.doesNotMatch(
        APP,
        /function renderProgressBand/,
        'app.js 里不得再有 renderProgressBand',
      );
      assert.ok(!CSS.includes('.progress-band'), '进度带样式必须一起删掉（无主样式是负债）');
    });
  });
});
