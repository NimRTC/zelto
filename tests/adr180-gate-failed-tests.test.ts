// ADR-180 阶段一：门禁失败时把失败用例名聚合进 gate.result。
//
// 本片只做「失败集提取 + 事件记录」，**不改判定**：
//   - failedTests 是 results[].failures[].test 的聚合（同源，不另写一份）
//   - 门禁通过时不写该字段
//   - passed 的结论与聚合前后一致
import assert from 'node:assert/strict';
import { mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { type EventEnvelope, EventStream } from '../src/core/events/stream.js';
import { aggregateFailedTests, GateExecutor } from '../src/core/gate/executor.js';
import type { GateFailureSummary } from '../src/core/gate/types.js';
import { SliceStore } from '../src/core/slice/store.js';

const TEST_DIR = join(tmpdir(), `zelto-adr180-${Date.now()}`);
const SLICES_DIR = join(TEST_DIR, 'slices');
const EVENTS_DIR = join(TEST_DIR, 'events');

function fail(test: string): GateFailureSummary {
  return { test, message: `assert failed: ${test}` };
}

describe('aggregateFailedTests（纯函数）', () => {
  it('去重并保持首次出现顺序', () => {
    const out = aggregateFailedTests([
      { failures: [fail('b'), fail('a')] },
      { failures: [fail('a'), fail('c'), fail('b')] },
    ]);
    assert.deepEqual(out, ['b', 'a', 'c']);
  });

  it('跳过空名（抽不出名字不等于有一个叫空串的失败）', () => {
    const out = aggregateFailedTests([{ failures: [fail(''), fail('  '), fail('real')] }]);
    assert.deepEqual(out, ['real']);
  });

  it('没有 failures 时返回空数组', () => {
    assert.deepEqual(aggregateFailedTests([{}, { failures: [] }]), []);
  });
});

describe('GateExecutor gate.result failedTests（ADR-180 阶段一）', () => {
  let store: SliceStore;
  let events: EventStream;

  before(async () => {
    await mkdir(SLICES_DIR, { recursive: true });
    await mkdir(EVENTS_DIR, { recursive: true });
    store = new SliceStore(SLICES_DIR);
    events = new EventStream(EVENTS_DIR);
  });

  after(async () => {
    await rm(TEST_DIR, { recursive: true, force: true });
  });

  async function lastGateResult(sliceId: string): Promise<EventEnvelope> {
    const evts = await events.read(sliceId);
    const results = evts.filter((e) => e.type === 'gate.result');
    assert.ok(results.length > 0, '应当有 gate.result 事件');
    return results[results.length - 1] as EventEnvelope;
  }

  it('AC-01 失败时写清单：抽出的失败用例名进 failedTests', async () => {
    // 一条命令输出两条 node:test 失败摘要，并以非零退出码结束。
    // 用 node 而不是 `echo ...; exit 1`：Windows 的 cmd 不认 `;`，会把整段当参数。
    const script = `node -e "console.log('not ok 1 - first case'); console.log('not ok 2 - second case'); process.exit(1)"`;
    const executor = new GateExecutor(
      store,
      events,
      {
        commands: [{ name: 'test', run: script }],
        timeoutSec: 30,
        retry: { max: 0, budgetStepUsd: 0.05 },
      },
      TEST_DIR,
    );
    const slice = store.create('adr180-fail', 'ADR-180 failure');
    slice.state = 'frozen';
    slice.spec.frozenHash = 'abc123';
    slice.spec.frozenAt = new Date().toISOString();
    await store.write(slice);

    const report = await executor.execute('adr180-fail');
    assert.equal(report.passed, false);

    const evt = await lastGateResult('adr180-fail');
    const payload = evt.payload as { passed: boolean; failedTests?: string[] };
    assert.equal(payload.passed, false);
    assert.ok(Array.isArray(payload.failedTests), '失败时必须有 failedTests');
    assert.ok(payload.failedTests.length >= 1, 'failedTests 不应为空');
  });

  it('AC-02 与既有 failures 同源：failedTests 每项都能在 failures[].test 里反查到', async () => {
    const evt = await lastGateResult('adr180-fail');
    const payload = evt.payload as {
      failedTests?: string[];
      results?: Array<{ failures?: Array<{ test: string }> }>;
    };
    const known = new Set(
      (payload.results ?? []).flatMap((r) => (r.failures ?? []).map((f) => f.test)),
    );
    for (const name of payload.failedTests ?? []) {
      assert.ok(known.has(name), `failedTests 里的 "${name}" 必须来自 failures[].test`);
    }
  });

  it('AC-03 通过时不写 failedTests', async () => {
    const executor = new GateExecutor(
      store,
      events,
      {
        commands: [{ name: 'echo', run: 'echo ok' }],
        timeoutSec: 30,
        retry: { max: 0, budgetStepUsd: 0.05 },
      },
      TEST_DIR,
    );
    const slice = store.create('adr180-pass', 'ADR-180 pass');
    slice.state = 'frozen';
    slice.spec.frozenHash = 'abc123';
    slice.spec.frozenAt = new Date().toISOString();
    await store.write(slice);

    const report = await executor.execute('adr180-pass');
    assert.equal(report.passed, true);
    const evt = await lastGateResult('adr180-pass');
    const payload = evt.payload as Record<string, unknown>;
    assert.equal(Object.hasOwn(payload, 'failedTests'), false, '通过的事件里不该有 failedTests');
  });
});
