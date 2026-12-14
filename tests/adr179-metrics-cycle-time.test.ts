// cycle_time = 门禁执行时长之和（ADR-169）
//
// 病灶：原来是「末事件 − 首事件」。事件流覆盖整个切片生命周期，
// 签字之后的 budget.spent / slice.drift_detected 会把跨度拉到几十天。
//
// 这个文件钉住四件事：
//   1. 长尾事件不把 cycle_time 拉大；
//   2. ts 非单调时不为负、也不被压成假 0；
//   3. 没有 executed→result 配对时是 null（不是 0）；
//   4. 优先用 gate.result 的 totalDurationMs，而不是 ts 差。
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { EventEnvelope, EventStream } from '../src/core/events/stream.js';
import { MetricsCollector } from '../src/core/metrics/collector.js';

function evt(ts: string, type: string, payload: Record<string, unknown> = {}): EventEnvelope {
  return {
    ts,
    runSeq: 1,
    slice: 's',
    run: null,
    type: type as EventEnvelope['type'],
    actor: 'zelto',
    payload,
  };
}

/** 只读的事件流替身 —— 不走文件。 */
function streamOf(events: EventEnvelope[]): EventStream {
  return { read: async () => events } as unknown as EventStream;
}

describe('cycle_time：门禁执行时长（ADR-169）', () => {
  it('签字后的长尾事件不把值拉大', async () => {
    const c = new MetricsCollector(
      streamOf([
        evt('2026-10-01T00:00:00.000Z', 'gate.executed'),
        evt('2026-10-01T00:00:10.000Z', 'gate.result', { totalDurationMs: 10_000 }),
        evt('2026-10-01T00:01:00.000Z', 'sign.approved'),
        evt('2026-12-01T00:00:00.000Z', 'slice.drift_detected'),
      ]),
    );
    const m = await c.cycleTime('s');
    assert.ok(m);
    assert.equal(m.name, 'cycle_time');
    assert.equal(m.unit, 'seconds');
    assert.equal(m.value, 10, '只算门禁的 10 秒，不算两个月的长尾');
    assert.equal(m.dimensions?.gateRuns, '1');
  });

  it('ts 非单调时不为负、不被压成假 0', async () => {
    // 门禁 03:00 → 03:00:30，但文件里中间夹了一条更早的 budget.spent。
    const c = new MetricsCollector(
      streamOf([
        evt('2026-10-02T03:00:00.000Z', 'gate.executed'),
        evt('2026-10-01T00:00:00.000Z', 'budget.spent'),
        evt('2026-10-02T03:00:30.000Z', 'gate.result', { totalDurationMs: 30_000 }),
      ]),
    );
    const m = await c.cycleTime('s');
    assert.ok(m);
    assert.equal(m.value, 30, '排序后配对，不受行序影响');
  });

  it('没有 totalDurationMs 时退回 ts 差', async () => {
    const c = new MetricsCollector(
      streamOf([
        evt('2026-10-01T00:00:00.000Z', 'gate.executed'),
        evt('2026-10-01T00:00:12.000Z', 'gate.result'),
      ]),
    );
    const m = await c.cycleTime('s');
    assert.ok(m);
    assert.equal(m.value, 12);
  });

  it('多轮门禁按对累加（返工时间也是执行时间）', async () => {
    const c = new MetricsCollector(
      streamOf([
        evt('2026-10-01T00:00:00.000Z', 'gate.executed'),
        evt('2026-10-01T00:00:05.000Z', 'gate.result', { totalDurationMs: 5_000 }),
        evt('2026-10-01T00:10:00.000Z', 'gate.executed'),
        evt('2026-10-01T00:10:07.000Z', 'gate.result', { totalDurationMs: 7_000 }),
      ]),
    );
    const m = await c.cycleTime('s');
    assert.ok(m);
    assert.equal(m.value, 12);
    assert.equal(m.dimensions?.gateRuns, '2');
  });

  it('没有完整配对 → null（不是 0）', async () => {
    const c = new MetricsCollector(
      streamOf([
        evt('2026-10-01T00:00:00.000Z', 'gate.executed'), // 没有 result
        evt('2026-10-01T00:01:00.000Z', 'sign.requested'),
      ]),
    );
    assert.equal(await c.cycleTime('s'), null);
  });

  it('报告里也遵守同样的 null 语义', async () => {
    const c = new MetricsCollector(streamOf([evt('2026-10-01T00:00:00.000Z', 'sign.requested')]));
    const report = await c.generateReport(['s']);
    assert.equal(report.metrics.filter((m) => m.name === 'cycle_time').length, 0);
    // stall_counts 永远有
    assert.ok(report.metrics.some((m) => m.name === 'stall_counts'));
  });
});
