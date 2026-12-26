// ADR-190 交接单 —— 只搬运事实，不猜
//
// 用例守两条：
//   1. 有事实就写出来（写集、硬保护路径、停机分类、事件摘要、验收判据）；
//   2. 没事实就写「未记录」—— 不许补默认值，也不许因为缺项就崩。

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { buildHandoff, type HandoffInput } from '../src/core/handoff/index.js';

function input(over: Partial<HandoffInput> = {}): HandoffInput {
  return {
    sliceId: 'v1-halt',
    title: '停机分类与人工拉闸',
    state: 'frozen',
    writes: ['src/core/stall/**', 'tests/v1-halt*.ts'],
    acceptanceDir: 'tests/acceptance/v1-halt',
    acceptanceOracle: 'external',
    protectedPaths: ['docs/adr/**', 'policy/**'],
    stall: null,
    recentEvents: [],
    rebind: null,
    to: null,
    generatedAt: '2026-12-27T00:00:00.000Z',
    ...over,
  };
}

describe('交接单', () => {
  it('六节齐全，且带上切片身份', () => {
    const doc = buildHandoff(input());
    for (const heading of [
      '## 1. 要做什么',
      '## 2. 现在卡在哪',
      '## 3. 只能改这些路径',
      '## 4. 已经发生过什么',
      '## 5. 怎么算过',
      '## 6. 下一步',
    ]) {
      assert.ok(doc.markdown.includes(heading), `缺章节：${heading}`);
    }
    assert.match(doc.markdown, /v1-halt/);
    assert.match(doc.markdown, /停机分类与人工拉闸/);
    assert.ok(doc.lines > 20);
  });

  it('写集与硬保护路径都逐条列出（接手者的第一条硬约束）', () => {
    const doc = buildHandoff(input());
    assert.match(doc.markdown, /src\/core\/stall\/\*\*/);
    assert.match(doc.markdown, /docs\/adr\/\*\*/);
    assert.match(doc.markdown, /C5/);
  });

  it('配额墙停机：写清「重试没用」并带上重置时间', () => {
    const doc = buildHandoff(
      input({
        stall: {
          class: 'usage_limit',
          reason: '429 too many requests',
          resetAt: '2026-12-27T03:00:00Z',
        },
      }),
    );
    assert.match(doc.markdown, /usage_limit/);
    assert.match(doc.markdown, /不会因为重试而消失/);
    assert.match(doc.markdown, /2026-12-27T03:00:00Z/);
  });

  it('没有停机信息时写「未记录」，不编原因', () => {
    const doc = buildHandoff(input());
    assert.match(doc.markdown, /未记录停机/);
  });

  it('事件为空时明确说明，而不是留白', () => {
    const doc = buildHandoff(input());
    assert.match(doc.markdown, /事件流里没有这一片的记录/);
  });

  it('有事件则按时间顺序逐条列出摘要', () => {
    const doc = buildHandoff(
      input({
        recentEvents: [
          { ts: '2026-12-26T10:00:00.000Z', type: 'run.started', summary: 'Run started' },
          {
            ts: '2026-12-26T10:30:00.000Z',
            type: 'run.stalled',
            summary: 'Run stalled: usage_limit - 429',
          },
        ],
      }),
    );
    const first = doc.markdown.indexOf('Run started');
    const second = doc.markdown.indexOf('Run stalled');
    assert.ok(first > 0 && second > first, '事件必须按时间正序');
    assert.match(doc.markdown, /\[run\.stalled\]/);
  });

  it('没有验收目录时点明「还没有可判定的凭据」', () => {
    const doc = buildHandoff(input({ acceptanceDir: null, acceptanceOracle: null }));
    assert.match(doc.markdown, /未绑定验收目录/);
  });

  it('已有待消费改绑时把它写进下一步', () => {
    const doc = buildHandoff(
      input({ rebind: { to: 'cursor-agent', reason: 'usage_limit', why: '额度见底' } }),
    );
    assert.match(doc.markdown, /已登记改绑到 `cursor-agent`/);
    assert.match(doc.markdown, /额度见底/);
  });

  it('指定了目标后端但还没登记改绑时，给出该敲的命令', () => {
    const doc = buildHandoff(input({ to: 'acp' }));
    assert.match(doc.markdown, /zelto rebind v1-halt --to acp/);
  });

  it('什么都没指定时给最朴素的下一步', () => {
    const doc = buildHandoff(input());
    assert.match(doc.markdown, /zelto run v1-halt/);
  });
});
