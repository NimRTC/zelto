// 「自动恢复过」待办的判据守卫
//
// ── 为什么要有这个 ────────────────────────────────────────────────────
//
// 2026-12-15 实测（Web 驾驶舱待办）：
//
//   v2-completion-help 已经合并进主干几天了，
//   待办里还挂着「瞄一眼（自动恢复过）」—— 点开没有任何可做的事。
//
// ── 病灶 ──────────────────────────────────────────────────────────────
//
// `collectAutoResolved` 的判据原来是 `stall.autoResolved > 0`。
// 但 `stall.autoResolved` 只有人显式 `zelto resume --reset-retry` 才清零，
// 于是「自愈过一次」会**永远**留在待办里：
//
//   1. 完成的片不消失（它不看 state）
//   2. 预算没耗尽的片也在排队（它不看阈值）
//
// ── 现在的判据 ────────────────────────────────────────────────────────
//
//   autoResolved >= maxRetries 且没有停机 且 不在终态
//
// 只在**重试预算耗尽**时报 —— 此时下一次失败就直接停机，人确实该看一眼。
// 预算没耗尽的自愈历史在 `zelto stall <id>` 详情里可见，不必占待办。

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { collectAutoResolved } from '../src/core/pending/slice-state.js';
import type { SliceData } from '../src/core/slice/store.js';

function makeSlice(overrides: Partial<SliceData> = {}): SliceData {
  return {
    id: 'v4-ai-teammate',
    title: 'AI 队友',
    state: 'running',
    spec: { path: 'specs/slices/v4-ai-teammate.md', frozenHash: 'sha256:x', frozenAt: null },
    acceptance: { dir: 'tests/acceptance/v4-ai-teammate/', oracleSrc: null },
    baseCommit: 'abc123',
    drift: { detected: false, reason: null, at: null },
    trace: { requirements: [], contracts: [], tests: [] },
    traceWaiver: null,
    baseline: false,
    writes: ['examples/demo/**'],
    runs: [],
    clarifyRounds: 0,
    stall: { class: null, autoResolved: 0, gateRetries: 0 },
    createdAt: '2026-12-15T00:00:00.000Z',
    updatedAt: '2026-12-15T00:00:00.000Z',
    ...overrides,
  };
}

describe('「自动恢复过」待办：只在重试预算耗尽时报', () => {
  it('预算没耗尽（autoResolved < maxRetries）→ 不进待办', () => {
    const slices = [makeSlice({ stall: { class: null, autoResolved: 1, gateRetries: 0 } })];
    assert.deepEqual(collectAutoResolved(slices, 2), []);
  });

  it('预算耗尽（autoResolved >= maxRetries）→ 进待办，且动作是重置预算', () => {
    const slices = [
      makeSlice({ id: 's1', stall: { class: null, autoResolved: 2, gateRetries: 0 } }),
    ];
    const facts = collectAutoResolved(slices, 2);
    assert.equal(facts.length, 1);
    assert.equal(facts[0].id, 's1');
    assert.match(facts[0].action, /--reset-retry/);
    assert.match(facts[0].reason ?? '', /2\/2/);
  });

  it('已经停机的片 → 不进「自动恢复过」（走「停机」那条）', () => {
    const slices = [
      makeSlice({
        stall: { class: 'environment_failure', autoResolved: 5, gateRetries: 0 },
      }),
    ];
    assert.deepEqual(collectAutoResolved(slices, 2), []);
  });

  it('已完成的片 → 不进待办（合并了就不该再挂着）', () => {
    const slices = [
      makeSlice({
        state: 'completed',
        stall: { class: null, autoResolved: 3, gateRetries: 0 },
      }),
    ];
    assert.deepEqual(collectAutoResolved(slices, 2), []);
  });

  it('已放弃的片 → 不进待办', () => {
    const slices = [
      makeSlice({
        state: 'abandoned',
        stall: { class: null, autoResolved: 3, gateRetries: 0 },
      }),
    ];
    assert.deepEqual(collectAutoResolved(slices, 2), []);
  });

  it('阈值来自调用方（config 的 maxRetries 调大后判据跟着变）', () => {
    const slices = [makeSlice({ stall: { class: null, autoResolved: 3, gateRetries: 0 } })];
    assert.equal(collectAutoResolved(slices, 2).length, 1, '默认 2 次时已耗尽');
    assert.equal(collectAutoResolved(slices, 5).length, 0, '调到 5 次时还没耗尽');
  });
});
