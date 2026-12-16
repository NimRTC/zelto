// 切片页三层信息架构守卫（提案 A1–A10）
// 守源码形状 + 后端派生纯函数单测；端到端 DOM 行为需浏览器，本仓无自动化依赖。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { deriveAttention } from '../src/adapters/web/api.js';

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
const APP = readSrc('adapters', 'web', 'frontend', 'app.js');
const CSS = readSrc('adapters', 'web', 'frontend', 'styles.css');
const ROUTER = readSrc('adapters', 'web', 'router.ts');

const baseRow = {
  state: 'running',
  stalled: false,
  stallClass: null,
  stallLabel: null,
  stallSummary: null,
  watchdogGaveUp: false,
  elapsedIdleMs: null,
  liveness: 'active',
  lastActivityAt: '2026-12-16T00:00:00.000Z',
  updatedAt: '2026-12-16T00:00:00.000Z',
};

describe('切片页提案 A1–A10', () => {
  it('A1/A2 需要我层 + 空状态文案 + 排序契约', () => {
    assert.match(APP, /需要我处理/);
    assert.match(APP, /没有需要你处理的事。正在跑的/);
    assert.match(APP, /sortAttention/);
    assert.match(APP, /attentionPriority/);
  });

  it('A3 六列行规格 + title==id 弱化', () => {
    assert.match(APP, /COCKPIT_HEADERS/);
    for (const h of ['状态', '切片', '标题', '下一步', '时间', '花费']) {
      assert.ok(APP.includes(`'${h}'`), `缺列 ${h}`);
    }
    assert.match(APP, /标题同 id/);
    assert.match(APP, /未计量/);
  });

  it('A4 列表瘦身：路由剥掉 progressLine 与 trace 全文', () => {
    assert.match(ROUTER, /progressLine: undefined/);
    assert.match(ROUTER, /trace: \{ counts: r\.trace\.counts \}/);
  });

  it('A5 按版本分组 + 完成度文案', () => {
    assert.match(APP, /当前版本/);
    assert.match(APP, /已完成 \$\{done\} \/ 共 \$\{list\.length\}/);
    assert.match(APP, /groupLabelOf/);
  });

  it('A6/A7/A8 搜索 + 筛选计数 + URL 持久化', () => {
    assert.match(APP, /filter-chips/);
    assert.match(APP, /spec-only/);
    assert.match(APP, /p2\.set\('filter'/);
    assert.match(APP, /p2\.set\('q'/);
    assert.match(APP, /sliceFilter\.view = f/);
    assert.match(APP, /没有找到匹配的切片/);
  });

  it('A9 详情仍保留验收/写集/运行/花费（详情接口全量）', () => {
    assert.match(APP, /规格说了什么/);
    assert.match(APP, /追溯链/);
    assert.match(APP, /写集/);
  });

  it('A10 归档懒渲染 + 仅规格标注', () => {
    assert.match(APP, /仅规格未启动/);
    assert.match(APP, /archiveTable/);
    assert.match(APP, /加载更多/);
    assert.ok(CSS.includes('.s-dot-spec'), '仅规格状态点样式缺失');
  });

  it('§7.2 派生：提问类优先于卡住类，待签次之', () => {
    const q = deriveAttention(
      { ...baseRow, stalled: true, stallClass: 'agent_question', stallLabel: '提问' },
      { pendingQuestionSince: '2026-12-16T01:00:00.000Z' },
    );
    assert.equal(q.needsAttention, true);
    assert.equal(q.nextActionKind, 'answer');
    assert.equal(q.attentionPriority, 0);

    const g = deriveAttention({
      ...baseRow,
      stalled: true,
      stallClass: 'gate_retry',
      stallLabel: '门禁',
    });
    assert.equal(g.nextActionKind, 'gate');
    assert.equal(g.nextActionLabel, '门禁重试耗尽');

    const s = deriveAttention(baseRow, { pendingSignSince: '2026-12-16T02:00:00.000Z' });
    assert.equal(s.nextActionKind, 'sign');

    const ok = deriveAttention(baseRow);
    assert.equal(ok.needsAttention, false);
  });

  it('§3.1 异常静默：running 且长时间无输出进需要我', () => {
    const silent = deriveAttention({ ...baseRow, elapsedIdleMs: 2 * 3600000 });
    assert.equal(silent.needsAttention, true);
    assert.ok(silent.nextActionLabel.includes('已静默 2 小时'));
  });
});
