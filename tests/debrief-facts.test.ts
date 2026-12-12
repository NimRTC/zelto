// 复盘事实提取（ADR-175 D3）：一次门禁写两条 `gate.result`，必须合并成一次运行。
//
// 为什么这条测试必须存在：`src/core/gate/executor.ts` 里 `runAcceptance`
// 自己 append 一条 `gate.result`（只有 `acceptance`、`results` 为空），
// 与命令结果那条相距 1–2ms。实测本仓 190 条 `gate.result` 里 54 条是这种。
//
// 不合并的后果不是报错，而是**判据悄悄少算**：
//   - `retry-wasted` 的「连续失败」被那条 `passed: true` 的验收事件打断
//     （实测：排除验收事件后，本仓相邻单调对从 1 组涨到 4 组）；
//   - `gate-flaky` 的 runGeneration 计数被多算一次运行。

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { collectFacts } from '../src/core/debrief/facts.js';
import type { EventEnvelope } from '../src/core/events/stream.js';

function ev(ts: string, payload: Record<string, unknown>, type = 'gate.result'): EventEnvelope {
  return { ts, type, payload } as unknown as EventEnvelope;
}

/** 命令结果那条。 */
function cmdResult(ts: string, opts: { passed: boolean; command?: string; durationMs?: number }) {
  return ev(ts, {
    passed: opts.passed,
    results: [
      {
        command: opts.command ?? 'test',
        passed: opts.passed,
        durationMs: opts.durationMs ?? 1000,
      },
    ],
  });
}

/** 验收专用那条（`results` 为空，只有 `acceptance`）。 */
function acceptanceOnly(ts: string, status: string) {
  return ev(ts, {
    passed: status === 'passed',
    acceptance: { status, path: 'tests/acceptance/x', durationMs: 10 },
  });
}

describe('collectFacts —— 「验收专用」的 gate.result 必须并入同一次门禁', () => {
  it('紧邻的命令结果与验收结果合成**一次**运行', () => {
    const facts = collectFacts(
      new Map([
        [
          's1',
          [
            acceptanceOnly('2026-12-01T00:00:00.100Z', 'passed'),
            cmdResult('2026-12-01T00:00:00.102Z', { passed: true }),
          ],
        ],
      ]),
    );

    assert.equal(facts.gateRuns.length, 1, '两条相邻事件 = 一次门禁，不是两次');
    const run = facts.gateRuns[0];
    assert.equal(run.commands.length, 1, '命令结果要保留');
    assert.equal(run.commands[0].command, 'test');
    assert.equal(run.acceptanceStatus, 'passed', '验收结论要挂到同一次运行上');
  });

  it('验收失败会让这次运行算作未通过（即使命令结果那条写着 passed）', () => {
    // 为什么以合取为准：`executor.ts` 里 `acceptance.status === 'failed'`
    // 会把整个门禁的 passed 置 false，但老事件可能把命令结果单独写成 true。
    // 两条口径都要得到「这次门禁没过」。
    const facts = collectFacts(
      new Map([
        [
          's1',
          [
            acceptanceOnly('2026-12-01T00:00:00.100Z', 'failed'),
            cmdResult('2026-12-01T00:00:00.102Z', { passed: true }),
          ],
        ],
      ]),
    );

    assert.equal(facts.gateRuns.length, 1);
    assert.equal(facts.gateRuns[0].passed, false, '验收没过 = 这次门禁没过');
  });

  it('顺序反过来（先命令、后验收）同样只算一次', () => {
    const facts = collectFacts(
      new Map([
        [
          's1',
          [
            cmdResult('2026-12-01T00:00:00.100Z', { passed: true }),
            acceptanceOnly('2026-12-01T00:00:00.102Z', 'passed'),
          ],
        ],
      ]),
    );

    // 先命令后验收：命令那条自成一次（它已经带自己的 passed），
    // 验收那条没东西可并 —— 作为独立运行保留（见实现里的「不许静默吞掉」）。
    // 这里断言的是**命令结果没有被吞掉**，且验收结论没有丢。
    assert.ok(facts.gateRuns.length >= 1, '命令结果必须保留');
    const withAcceptance = facts.gateRuns.filter((r) => r.acceptanceStatus === 'passed');
    assert.ok(withAcceptance.length >= 1, '验收结论必须保留在某次运行上');
  });

  it('连续多次门禁的 `passed` 序列不被验收事件插入假翻转', () => {
    // 病灶的正面断言：失败 → 失败，中间夹一条验收事件，
    // 修好之后 `passed` 序列仍是 [false, false]，`retry-wasted` 才数得出连续失败。
    const facts = collectFacts(
      new Map([
        [
          's1',
          [
            acceptanceOnly('2026-12-01T00:00:00.100Z', 'passed'),
            cmdResult('2026-12-01T00:00:00.102Z', { passed: false }),
            acceptanceOnly('2026-12-01T00:01:00.100Z', 'passed'),
            cmdResult('2026-12-01T00:01:00.102Z', { passed: false }),
          ],
        ],
      ]),
    );

    assert.equal(facts.gateRuns.length, 2, '两次门禁 = 两次运行');
    assert.deepEqual(
      facts.gateRuns.map((r) => r.passed),
      [false, false],
      '两条验收事件不许变成两次「通过」，否则连续失败被打断',
    );
  });

  it('孤立的验收事件（没有命令结果相邻）保留为独立运行 —— 不许静默吞掉', () => {
    const facts = collectFacts(
      new Map([
        [
          's1',
          [
            cmdResult('2026-12-01T00:00:00.100Z', { passed: true }),
            acceptanceOnly('2026-12-01T00:05:00.000Z', 'failed'),
          ],
        ],
      ]),
    );

    // 命令那条 + 孤立验收那条 = 2 次运行。
    // 吞掉孤立验收会让「验收失败」从事实里消失。
    assert.equal(facts.gateRuns.length, 2, '孤立验收事件必须留痕');
    assert.ok(
      facts.gateRuns.some((r) => r.acceptanceStatus === 'failed'),
      '验收失败的结论必须能被后续判据看见',
    );
  });

  it('流末尾挂着的验收事件也要留痕（事件流可能被截断）', () => {
    const facts = collectFacts(
      new Map([
        [
          's1',
          [
            cmdResult('2026-12-01T00:00:00.100Z', { passed: true }),
            acceptanceOnly('2026-12-01T00:00:00.102Z', 'failed'),
          ],
        ],
      ]),
    );

    assert.equal(facts.gateRuns.length, 2);
    assert.ok(facts.gateRuns.some((r) => r.acceptanceStatus === 'failed'));
  });

  it('两次相邻的验收事件不与同一条命令结果合并 —— 多出来的那条留痕', () => {
    // 极端但可能：老格式下验收写了两条。不许把它们都吃掉。
    const facts = collectFacts(
      new Map([
        [
          's1',
          [
            acceptanceOnly('2026-12-01T00:00:00.100Z', 'passed'),
            acceptanceOnly('2026-12-01T00:00:00.101Z', 'failed'),
            cmdResult('2026-12-01T00:00:00.102Z', { passed: true }),
          ],
        ],
      ]),
    );

    assert.equal(facts.gateRuns.length, 2, '两条验收 + 一条命令 = 2 次运行（第一条验收单独留痕）');
    const statuses = facts.gateRuns.map((r) => r.acceptanceStatus).sort();
    assert.deepEqual(statuses, ['failed', 'passed'], '两个验收结论都要看得见');
  });

  it('验收跑在门禁命令里（老口径 ADR-033）仍然算「验收跑了」', () => {
    const facts = collectFacts(
      new Map([
        [
          's1',
          [
            ev('2026-12-01T00:00:00.100Z', {
              passed: true,
              results: [{ command: 'acceptance', passed: true, durationMs: 500 }],
            }),
          ],
        ],
      ]),
    );

    assert.equal(facts.gateRuns.length, 1);
    assert.equal(facts.gateRuns[0].acceptanceRanViaCommand, true);
  });
});
