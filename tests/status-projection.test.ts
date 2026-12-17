// 状态投影的行为守卫
//
// ── 为什么要有这组 ────────────────────────────────────────────────────
//
// 投影是**派生视图**，它的价值全押在三件事上，每一件都能被悄悄弄坏：
//
//   1. **确定性**：同样的输入必须得到逐字节相同的输出。
//      一旦掺进时钟（「生成于 <现在>」）或环境，投影就永远「有变化」，
//      人也分不清是真变化还是噪声 —— 那它作为恢复入口就没有意义了。
//   2. **不越权**：投影不许自己造状态。它报的状态必须来自切片状态文件，
//      停机分类必须来自切片文件，不是从事件里猜的。
//   3. **下一步说得具体**：给得出命令才给，给不出就明说「没有」，
//      不许用「继续做」这种填不满的话糊过去。
//
// 这里全部是**行为断言**（直接调纯函数、看输出），不是读源码形状 ——
// 形状对了行为照样可能错（ADR-109 补齐之四/之六的老教训）。
//
// C3：被测的是纯计算，不 IO、不调模型、不触网。

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { EventEnvelope } from '../src/core/events/stream.js';
import {
  DEFAULT_RECENT_EVENTS,
  deriveNextStep,
  projectStatus,
  renderStatusProjection,
} from '../src/core/projection/index.js';
import type { SliceData } from '../src/core/slice/store.js';

/** 最小可用切片 —— 只填投影真正会读的字段。 */
function makeSlice(over: Partial<SliceData> = {}): SliceData {
  return {
    id: 'demo',
    title: '演示切片',
    state: 'frozen',
    spec: { path: 'specs/slices/demo.md', frozenAt: null, frozenHash: null },
    acceptance: { dir: null, oracleSrc: null },
    baseCommit: null,
    drift: { detected: false, reason: null, at: null },
    trace: { requirements: [], contracts: [], tests: [] },
    traceWaiver: null,
    baseline: false,
    writes: [],
    runs: [],
    stall: { class: null, autoResolved: 0, gateRetries: 0 },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  } as SliceData;
}

function makeEvent(over: Partial<EventEnvelope> = {}): EventEnvelope {
  return {
    ts: '2026-01-01T00:00:00.000Z',
    runSeq: 1,
    slice: 'demo',
    run: null,
    type: 'spec.frozen',
    actor: 'zelto',
    payload: {},
    ...over,
  } as EventEnvelope;
}

/** 一句可预测的摘要 —— 不引入 audit 表的依赖，只验投影自己的组装。 */
const fakeSummary = (e: EventEnvelope): string => `summary:${e.type}`;

describe('状态投影', () => {
  it('确定性：同样的输入渲染出逐字节相同的结果', () => {
    const slice = makeSlice();
    const events = [
      makeEvent({ ts: '2026-01-01T00:00:00.000Z', type: 'spec.frozen' }),
      makeEvent({ ts: '2026-01-02T00:00:00.000Z', type: 'run.started' }),
      makeEvent({ ts: '2026-01-03T00:00:00.000Z', type: 'run.finished' }),
    ];
    const a = renderStatusProjection(projectStatus(slice, events, fakeSummary));
    const b = renderStatusProjection(projectStatus(slice, events, fakeSummary));
    assert.equal(a, b, '两次渲染必须逐字节相同');
    // 也不能掺进时钟：拿一份新的拷贝再算，仍然是同一份
    const c = renderStatusProjection(projectStatus(slice, [...events], fakeSummary));
    assert.equal(a, c);
  });

  it('状态与停机分类来自切片文件，不从事件里猜', () => {
    const slice = makeSlice({
      state: 'running',
      stall: { class: 'agent_question', autoResolved: 1, gateRetries: 0 },
    });
    // 事件里一条状态迁移都没有 —— 投影仍要如实报切片文件里的状态
    const p = projectStatus(slice, [], fakeSummary);
    assert.equal(p.state, 'running');
    assert.equal(p.stallClass, 'agent_question');
  });

  it('最近一次迁移取事件里最后一条迁移类事件的时间，不是切片 updatedAt', () => {
    const slice = makeSlice({ updatedAt: '2026-12-31T00:00:00.000Z' });
    const events = [
      makeEvent({ ts: '2026-02-01T00:00:00.000Z', type: 'spec.frozen' }),
      // 非迁移类事件，不该影响结论
      makeEvent({ ts: '2026-03-01T00:00:00.000Z', type: 'policy.decision' }),
      makeEvent({ ts: '2026-02-15T00:00:00.000Z', type: 'gate.result' }),
    ];
    const p = projectStatus(slice, events, fakeSummary);
    assert.equal(p.lastTransitionAt, '2026-02-15T00:00:00.000Z');
  });

  it('没有迁移类事件时 lastTransitionAt 为 null（不是拿 updatedAt 冒充）', () => {
    const slice = makeSlice({ updatedAt: '2026-12-31T00:00:00.000Z' });
    const p = projectStatus(slice, [makeEvent({ type: 'budget.spent' })], fakeSummary);
    assert.equal(p.lastTransitionAt, null);
  });

  it('最近 N 条：默认取尾部，保持时间正序（最新在最后）', () => {
    const events = Array.from({ length: 20 }, (_, i) =>
      makeEvent({
        ts: `2026-01-01T00:00:${String(i).padStart(2, '0')}.000Z`,
        runSeq: i + 1,
      }),
    );
    const p = projectStatus(makeSlice(), events, fakeSummary);
    assert.equal(p.recent.length, DEFAULT_RECENT_EVENTS);
    assert.equal(p.recent[p.recent.length - 1].ts, events[events.length - 1].ts);
    // 事件总数不受截断影响
    assert.equal(p.eventCount, 20);
  });

  it('recentCount = 0 时不列事件，但总数仍如实统计', () => {
    const events = [makeEvent(), makeEvent({ runSeq: 2 })];
    const p = projectStatus(makeSlice(), events, fakeSummary, 0);
    assert.equal(p.recent.length, 0);
    assert.equal(p.eventCount, 2);
  });

  it('摘要由注入的函数给出 —— 投影不自己另写一套措辞', () => {
    const p = projectStatus(makeSlice(), [makeEvent({ type: 'gate.result' })], fakeSummary);
    assert.equal(p.recent[0].summary, 'summary:gate.result');
  });
});

describe('下一步', () => {
  it('停机优先于状态 —— 停过机就先去处理停机现场', () => {
    const slice = makeSlice({
      state: 'running',
      stall: { class: 'environment_failure', autoResolved: 0, gateRetries: 0 },
    });
    const next = deriveNextStep(slice);
    assert.equal(next.action, 'zelto stall demo');
  });

  it('各状态给出具体命令（不是「继续做」这种空话）', () => {
    const cases: Array<[SliceData['state'], RegExp]> = [
      ['draft', /zelto check demo && zelto freeze demo/],
      ['clarifying', /zelto clarify demo/],
      ['frozen', /zelto run demo/],
      ['running', /zelto events demo/],
      ['completed', /zelto sign demo --approve/],
    ];
    for (const [state, expected] of cases) {
      const next = deriveNextStep(makeSlice({ state }));
      assert.ok(next.action, `${state} 应当给得出命令`);
      assert.match(next.action as string, expected);
      assert.ok(next.reason.length > 0, `${state} 必须说明为什么`);
    }
  });

  it('completed 的说明里点明「签字不改主干」', () => {
    const next = deriveNextStep(makeSlice({ state: 'completed' }));
    assert.match(next.reason, /merge/);
  });

  it('abandoned 是终态 —— 明说没有动作，而不是编一个', () => {
    const next = deriveNextStep(makeSlice({ state: 'abandoned' }));
    assert.equal(next.action, null);
    assert.ok(next.reason.length > 0);
  });
});

describe('投影渲染', () => {
  it('抬头点明「派生物，可重建」并指向真源', () => {
    const text = renderStatusProjection(projectStatus(makeSlice(), [], fakeSummary));
    assert.match(text, /派生物/);
    assert.match(text, /\.zelto\/slices\/demo\.json/);
    assert.match(text, /\.zelto\/events\/demo\//);
  });

  it('没有事件时如实写「还没有事件」，不留空段', () => {
    const text = renderStatusProjection(projectStatus(makeSlice(), [], fakeSummary));
    assert.match(text, /还没有事件/);
  });

  it('有事件时逐条渲染时间 / 类型 / 摘要', () => {
    const events = [
      makeEvent({ ts: '2026-01-02T03:04:05.000Z', type: 'run.started', actor: 'human' }),
    ];
    const text = renderStatusProjection(projectStatus(makeSlice(), events, fakeSummary));
    assert.match(text, /2026-01-02 03:04:05/);
    assert.match(text, /run\.started/);
    assert.match(text, /summary:run\.started/);
  });

  it('停机时把它写进抬头区（恢复的人第一眼要看到）', () => {
    const slice = makeSlice({
      state: 'running',
      stall: { class: 'agent_question', autoResolved: 0, gateRetries: 0 },
    });
    const text = renderStatusProjection(projectStatus(slice, [], fakeSummary));
    assert.match(text, /停机：\*\*agent_question\*\*/);
  });
});
