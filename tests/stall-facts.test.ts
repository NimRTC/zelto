/**
 * 停机事实（core/stall/facts.ts）—— 分类 → 人话。
 *
 * 钉的是「驾驶舱与 CLI 读同一份」这件事的判定部分：
 *   - 10 个分类都有中文名（认不出的原样返回，不吞）
 *   - 原因 / 数字从**最后一条** stall.classified 取（事件流 append-only）
 *   - 没有事件可依据时不编数字，按分类兜底
 *   - 下一步与 stallNextStep 一致（同一份映射）
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { EventEnvelope } from '../src/core/events/stream.js';
import { stallClassLabel, stallFacts } from '../src/core/stall/facts.js';
import { stallNextStep } from '../src/core/stall/next-step.js';

/** 造一条 stall.classified 事件（只填本模块会读的字段）。 */
function stallEvent(payload: Record<string, unknown>): EventEnvelope {
  return {
    ts: '2026-12-10T00:00:00.000Z',
    runSeq: 1,
    slice: 's1',
    run: null,
    type: 'stall.classified',
    actor: 'zelto',
    payload: { sliceId: 's1', ...payload },
  } as EventEnvelope;
}

describe('停机事实：分类名', () => {
  test('10 个分类都有中文名', () => {
    const classes = [
      'permission_prompt',
      'environment_failure',
      'context_exhaustion',
      'cognitive_stuck',
      'plan_gate',
      'budget_exhausted',
      'gate_retry',
      'agent_question',
      'human_halt',
      'usage_limit',
    ] as const;
    for (const c of classes) {
      const label = stallClassLabel(c);
      assert.ok(label && label !== c, `${c} 必须有中文名（拿到 ${label}）`);
    }
  });

  test('认不出的分类原样返回（不吞信息）', () => {
    assert.equal(stallClassLabel('some_future_class'), 'some_future_class');
  });

  test('null → null', () => {
    assert.equal(stallClassLabel(null), null);
  });
});

describe('停机事实：原因与细节', () => {
  test('预算耗尽：花多少 / 上限来自事件', () => {
    const f = stallFacts('budget_exhausted', [
      stallEvent({ class: 'budget_exhausted', spent: 2.5, limit: 2 }),
    ]);
    assert.equal(f.label, '预算耗尽');
    assert.match(f.summary, /\$2\.50/);
    assert.match(f.summary, /\$2\.00/);
    assert.ok(f.details.some((d) => d.key === '花费' && d.value.includes('$2.50')));
  });

  test('拉闸：理由是事件里的原文', () => {
    const f = stallFacts('human_halt', [
      stallEvent({ class: 'human_halt', reason: '门禁反复失败，先停下看现场' }),
    ]);
    assert.equal(f.summary, '门禁反复失败，先停下看现场');
  });

  test('只看最后一条：早先的停机不覆盖现状', () => {
    const f = stallFacts('budget_exhausted', [
      stallEvent({ class: 'gate_retry', retryCount: 2, maxRetries: 2 }),
      stallEvent({ class: 'budget_exhausted', spent: 1.25, limit: 1 }),
    ]);
    assert.match(f.summary, /\$1\.25/);
    assert.ok(!f.details.some((d) => d.key === '自动重试'), '旧事件的细节不该出现');
  });

  test('没有事件：按分类兜底，不编数字', () => {
    const f = stallFacts('agent_question', []);
    assert.equal(f.label, 'agent 提问');
    assert.ok(f.summary.length > 0);
    assert.equal(f.details.length, 0);
  });

  test('未分类（null）：明说原因未分类', () => {
    const f = stallFacts(null, []);
    assert.equal(f.label, null);
    assert.equal(f.summary, '原因未分类');
  });

  test('下一步与 stallNextStep 同源', () => {
    for (const c of ['budget_exhausted', 'human_halt', 'usage_limit'] as const) {
      assert.equal(stallFacts(c, []).nextStep, stallNextStep(c));
    }
  });

  test('状态文件里的重试计数也进细节', () => {
    const f = stallFacts('gate_retry', [], { autoResolved: 2, gateRetries: 1 });
    assert.ok(f.details.some((d) => d.key === '已自愈' && d.value === '2 次'));
    assert.ok(f.details.some((d) => d.key === '门禁重试' && d.value === '1 次'));
  });
});
