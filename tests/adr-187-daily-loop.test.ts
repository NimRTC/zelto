// ADR-187 S3：每日执行阶段的纯计算规划与硬停点测试
// C3: planDaily 为确定性纯计算；C7: 批准只来自 approved.json 锚点；
// D5: sign.requested 之后无任何自动动作。

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  type ApprovedEntry,
  DAILY_MAX_SLICES,
  type DailyProgress,
  isForbiddenEvolveEvent,
  planDaily,
} from '../src/core/evolve/index.js';

function entry(id: string, specHash = 'sha256:aaa'): ApprovedEntry {
  return {
    id,
    specPath: `specs/slices/${id}.md`,
    specHash,
    writes: [`src/${id}.ts`],
    approvedAt: '2026-12-24T00:00:00.000Z',
    approvedBy: 'owner-cli',
    via: 'cli',
  };
}

function emptyProgress(date: string, ids: string[]): DailyProgress {
  return {
    date,
    status: 'finished',
    planned: ids,
    slices: Object.fromEntries(ids.map((id) => [id, { id, specHash: 'sha256:aaa', steps: [] }])),
    skipped: [],
    signRequested: 0,
    gateFailed: 0,
  };
}

describe('ADR-187 planDaily 纯计算规划', () => {
  it('每日推进上限为 3，不按主观评分排序（按 id 确定性排序）', () => {
    assert.equal(DAILY_MAX_SLICES, 3);
    const entries = ['s-c', 's-a', 's-d', 's-b'].map((id) => entry(id));
    const plan = planDaily('20261224', entries, [], emptyProgress('20261224', []), {});
    assert.deepEqual(
      plan.items.map((i) => i.entry.id),
      ['s-a', 's-b', 's-c', 's-d'],
    );
  });

  it('按文件状态推导下一步：draft→check, frozen→run, running→gate, completed→sign_requested', () => {
    const entries = ['s1', 's2', 's3', 's4', 's5'].map((id) => entry(id));
    const plan = planDaily(
      '20261224',
      entries,
      [],
      emptyProgress(
        '20261224',
        entries.map((e) => e.id),
      ),
      {
        s1: { state: 'draft' },
        s2: { state: 'frozen', specHash: 'sha256:aaa' },
        s3: { state: 'running' },
        s4: { state: 'completed' },
        s5: {},
      },
    );
    assert.deepEqual(
      plan.items.map((i) => i.nextStep),
      ['check', 'run', 'gate', 'sign_requested', 'create'],
    );
  });

  it('specHash 漂移与当日已完成 sign_requested 的条目不再执行', () => {
    const entries = [entry('s1'), entry('s2'), entry('s3')];
    const progress = emptyProgress('20261224', ['s1', 's2', 's3']);
    progress.slices.s1.steps = ['create', 'check', 'freeze', 'run', 'gate', 'sign_requested'];
    const plan = planDaily('20261224', entries, [{ id: 's3' }], progress, {
      s2: { state: 'frozen', specHash: 'sha256:bbb' },
    });
    assert.equal(plan.items[0].nextStep, 'done');
    assert.equal(plan.items[1].nextStep, 'skip');
    assert.equal(plan.items[2].nextStep, 'skip');
    assert.deepEqual(plan.skippedDrift, ['s3']);
  });

  it('门禁失败标记后不自动重试', () => {
    const entries = [entry('s1')];
    const progress = emptyProgress('20261224', ['s1']);
    progress.slices.s1.gateFailed = true;
    const plan = planDaily('20261224', entries, [], progress, { s1: { state: 'frozen' } });
    assert.equal(plan.items[0].nextStep, 'skip');
  });

  it('规划器输出不含任何签字批准 / 合并动作', () => {
    const plan = planDaily('20261224', [entry('s1')], [], null, {
      s1: { state: 'completed', pendingSignRequestId: 'sign-s1-1' },
    });
    assert.equal(plan.items[0].nextStep, 'sign_requested');
    assert.deepEqual(Object.keys(plan), ['date', 'maxSlices', 'items', 'skippedDrift']);
  });
});

describe('ADR-187 硬停点断言', () => {
  it('evolve / owner-cli actor 禁止 sign.approved / merge.completed / version.integrated', () => {
    for (const actor of ['evolve', 'owner-cli']) {
      for (const type of ['sign.approved', 'merge.completed', 'version.integrated']) {
        assert.equal(isForbiddenEvolveEvent(actor, type), true, `${actor}/${type} 必须禁止`);
      }
      assert.equal(isForbiddenEvolveEvent(actor, 'sign.requested'), false);
    }
    assert.equal(isForbiddenEvolveEvent('human', 'sign.approved'), false);
  });
});
