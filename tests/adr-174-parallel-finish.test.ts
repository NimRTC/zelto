// ADR-174 §2.1 收尾并发的行为测试（P1-1 / P1-2）
//
// 病灶：门禁从批次末尾的串行循环挂到每片自己的等待之后（并发），
// 但此前**没有任何行为测试**驱动这条路径 —— 只有 readFileSync 读源码文本断言。
// 同时 `finishShared` 里没有拉闸检查：agent 一退出就启动门禁，
// 若这之后才收到拉闸请求，该片仍会跑门禁并写 `signRequested`
// （违反 specs/slices/gate-pipeline-parallel.md 验收 #3）。
//
// 这里驱动 `createFinishPipelines`（执行器用的**同一条**流水线），
// 用可控延时验证：
//   1. 墙钟 ≈ max(gate) 而不是 Σ(gate)；
//   2. 同一片只跑一次；
//   3. 门禁前查拉闸：拉闸后不跑门禁、不发签名请求。

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createFinishPipelines } from '../src/cli/commands/parallel-executor.js';

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('ADR-174 §2.1：收尾流水线并发', () => {
  it('墙钟 ≈ 最慢的那片门禁，不是各片之和（可控延时）', async () => {
    const GATE_MS = 300;
    const SLICES = 4;
    const gateCalls: string[] = [];

    const pipelines = createFinishPipelines({
      haltReasonFor: async () => null,
      runGate: async (id) => {
        gateCalls.push(id);
        await delay(GATE_MS);
        return true;
      },
      readState: async () => 'completed',
    });

    const ids = Array.from({ length: SLICES }, (_, i) => `s${i}`);
    const start = Date.now();
    const results = await Promise.all(ids.map((id) => pipelines.run(id)));
    const wall = Date.now() - start;

    // 串行会 ≥ SLICES * GATE_MS；并发应接近 GATE_MS（留足调度余量）。
    assert.ok(
      wall < GATE_MS * SLICES * 0.6,
      `并发收尾应显著快于串行：实测 ${wall}ms，串行至少 ${GATE_MS * SLICES}ms`,
    );
    assert.equal(gateCalls.length, SLICES, '每片都跑了门禁');
    assert.deepEqual(
      results.map((r) => r.signRequested),
      ids.map(() => true),
      '门禁通过且状态 completed → 发签名请求',
    );
  });

  it('同一片被请求两次只跑一次门禁（finishSharedOnce 的语义）', async () => {
    let gateCalls = 0;
    const pipelines = createFinishPipelines({
      haltReasonFor: async () => null,
      runGate: async () => {
        gateCalls += 1;
        await delay(50);
        return true;
      },
      readState: async () => 'completed',
    });

    const [a, b] = await Promise.all([pipelines.run('s1'), pipelines.run('s1')]);
    assert.equal(gateCalls, 1, '同一片收尾不许跑两次门禁');
    assert.equal(a, b, '两次请求返回同一个 promise 的结果');
  });

  it('P1-1：agent 退出后到达的拉闸请求拦住门禁与签名请求', async () => {
    // 拉闸判定在门禁**之前**执行：这里它返回原因 → 门禁一次都不该跑。
    let gateCalls = 0;
    const pipelines = createFinishPipelines({
      haltReasonFor: async () => '人工拉闸',
      runGate: async () => {
        gateCalls += 1;
        return true;
      },
      readState: async () => 'completed',
    });

    const r = await pipelines.run('s1');
    assert.equal(gateCalls, 0, '已拉闸的片不进门禁（验收 #3）');
    assert.equal(r.halted, true);
    assert.equal(r.haltReason, '人工拉闸');
    assert.equal(r.signRequested, false, '已拉闸的片不发签名请求');
    assert.equal(r.gatePassed, null);
  });

  it('门禁失败时不发签名请求，也不读状态', async () => {
    let readStateCalls = 0;
    const pipelines = createFinishPipelines({
      haltReasonFor: async () => null,
      runGate: async () => false,
      readState: async () => {
        readStateCalls += 1;
        return 'frozen';
      },
    });

    const r = await pipelines.run('s1');
    assert.equal(r.gatePassed, false);
    assert.equal(r.signRequested, false);
    assert.equal(readStateCalls, 0, '门禁没过就不用读状态');
  });

  it('autoGate 关掉时（runGate 返回 null）不签名也不判通过', async () => {
    const pipelines = createFinishPipelines({
      haltReasonFor: async () => null,
      runGate: async () => null,
      readState: async () => 'completed',
    });
    const r = await pipelines.run('s1');
    assert.equal(r.gatePassed, null);
    assert.equal(r.signRequested, false);
    assert.equal(r.halted, false);
  });
});
