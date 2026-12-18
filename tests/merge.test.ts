import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DependencyGraph } from '../src/core/sched/depgraph.js';
import { formatMergePlan, MergePlanner, selectMergeStrategy } from '../src/core/sched/merge.js';
import type { SliceData } from '../src/core/slice/store.js';

function makeSlice(id: string, writes: string[]): SliceData {
  return {
    id,
    title: `Slice ${id}`,
    state: 'frozen',
    spec: { path: `specs/slices/${id}.md`, frozenHash: 'abc', frozenAt: new Date().toISOString() },
    acceptance: { dir: `tests/acceptance/${id}/`, oracleSrc: null },
    baseCommit: null,
    drift: { detected: false, reason: null, at: null },
    trace: { requirements: [], contracts: [], tests: [] },
    traceWaiver: null,
    baseline: false,
    writes,
    runs: [],
    stall: { class: null, autoResolved: 0, gateRetries: 0 },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

describe('MergePlanner', () => {
  it('returns empty plan for no slices', () => {
    const planner = new MergePlanner();
    const plan = planner.planFromDependencyGraph([], new Map());
    assert.equal(plan.slices.length, 0);
    assert.equal(plan.phases.length, 0);
  });

  it('plans single slice with sequential_ff', () => {
    const graph = new DependencyGraph();
    graph.addNode('slice-a', []);
    const sorted = graph.topologicalSort();
    const slices = new Map<string, SliceData>();
    slices.set('slice-a', makeSlice('slice-a', ['src/feature.ts']));

    const planner = new MergePlanner();
    const plan = planner.planFromDependencyGraph(sorted, slices);
    assert.equal(plan.strategy, 'sequential_ff');
    assert.deepEqual(plan.slices, ['slice-a']);
  });

  it('plans parallel slices with merge_commit when no overlap', () => {
    const graph = new DependencyGraph();
    graph.addNode('slice-a', []);
    graph.addNode('slice-b', []);
    const sorted = graph.topologicalSort();
    const slices = new Map<string, SliceData>();
    slices.set('slice-a', makeSlice('slice-a', ['src/feature-a.ts']));
    slices.set('slice-b', makeSlice('slice-b', ['src/feature-b.ts']));

    const planner = new MergePlanner();
    const plan = planner.planFromDependencyGraph(sorted, slices);
    assert.equal(plan.strategy, 'merge_commit');
    assert.equal(plan.phases.length, 1);
    assert.equal(plan.phases[0].strategy, 'merge_commit');
  });

  // ADR-157 §3.3：合并计划不再按路径重叠判 `manual` ——
  // 真冲突在**合并期**由 `git merge-tree` 实测判定。
  // 判 `manual` 只留给**契约层**（类型定义 / API 契约）重叠。
  it('普通代码路径重叠不再判 manual（放行，合并期实测兜底）', () => {
    const graph = new DependencyGraph();
    graph.addNode('slice-a', []);
    graph.addNode('slice-b', []);
    const sorted = graph.topologicalSort();
    const slices = new Map<string, SliceData>();
    slices.set('slice-a', makeSlice('slice-a', ['src/shared.ts']));
    slices.set('slice-b', makeSlice('slice-b', ['src/shared.ts']));

    // 显式钉住判据模式：本用例测的是**收窄逻辑本身**，不该随本机 git 版本漂移。
    // git < 2.38 的降级口径由 tests/adr-157-degraded-mode.test.ts 注入版本守着。
    const planner = new MergePlanner('contract-layer');
    const plan = planner.planFromDependencyGraph(sorted, slices);
    assert.equal(
      plan.strategy,
      'merge_commit',
      '普通代码路径重叠应放行 —— 判 manual 就是「用无信息的近似提前拦掉」',
    );
    assert.deepEqual(plan.estimatedConflicts, [], '不应再预估冲突');
  });

  // ADR-157 §3.3：合并计划不再按路径重叠判 `manual` ——
  // 真冲突在**合并期**由 `git merge-tree` 实测判定。
  it('ADR-157: 普通代码路径重叠不再判 manual（放行，合并期实测兜底）', () => {
    const graph = new DependencyGraph();
    graph.addNode('slice-a', []);
    graph.addNode('slice-b', []);
    const sorted = graph.topologicalSort();
    const slices = new Map<string, SliceData>();
    slices.set('slice-a', makeSlice('slice-a', ['src/shared/thing.ts']));
    slices.set('slice-b', makeSlice('slice-b', ['src/shared/thing.ts']));

    // 同上：显式钉住判据模式，不跟着本机 git 版本走。
    const planner = new MergePlanner('contract-layer');
    const plan = planner.planFromDependencyGraph(sorted, slices);
    assert.equal(
      plan.strategy,
      'merge_commit',
      '普通代码路径重叠应放行 —— 判 manual 就是「用无信息的近似提前拦掉」',
    );
    assert.deepEqual(plan.estimatedConflicts, [], '不应再预估冲突');
  });

  it('ADR-157: 契约层重叠仍判 manual（类型定义 / API 契约）', () => {
    const graph = new DependencyGraph();
    graph.addNode('slice-a', []);
    graph.addNode('slice-b', []);
    const sorted = graph.topologicalSort();
    const slices = new Map<string, SliceData>();
    slices.set('slice-a', makeSlice('slice-a', ['src/core/types.ts']));
    slices.set('slice-b', makeSlice('slice-b', ['src/core/types.ts']));

    const planner = new MergePlanner();
    const plan = planner.planFromDependencyGraph(sorted, slices);
    assert.equal(plan.strategy, 'manual', '契约层重叠仍必须硬拦');
    assert.equal(plan.estimatedConflicts.length, 1);
    assert.ok(plan.estimatedConflicts[0].includes('src/core/types.ts'));
  });

  it('generates multiple phases for dependency chain', () => {
    const graph = new DependencyGraph();
    graph.addNode('slice-a', []);
    graph.addNode('slice-b', ['slice-a']);
    graph.addNode('slice-c', ['slice-a']);
    const sorted = graph.topologicalSort();
    const slices = new Map<string, SliceData>();
    slices.set('slice-a', makeSlice('slice-a', ['src/core.ts']));
    slices.set('slice-b', makeSlice('slice-b', ['src/cli.ts']));
    slices.set('slice-c', makeSlice('slice-c', ['src/tests.ts']));

    const planner = new MergePlanner();
    const plan = planner.planFromDependencyGraph(sorted, slices);
    // Phase 0: slice-a (sequential_ff)
    // Phase 1: slice-b, slice-c (merge_commit — no overlap)
    assert.equal(plan.phases.length, 2);
    assert.equal(plan.phases[0].strategy, 'sequential_ff');
    assert.equal(plan.phases[1].strategy, 'merge_commit');
  });

  it('generates phase with manual strategy when overlap exists within phase', () => {
    const graph = new DependencyGraph();
    graph.addNode('slice-a', []);
    graph.addNode('slice-b', ['slice-a']);
    graph.addNode('slice-c', ['slice-a']);
    const sorted = graph.topologicalSort();
    const slices = new Map<string, SliceData>();
    slices.set('slice-a', makeSlice('slice-a', ['src/core.ts']));
    // 契约层路径 → 仍判 manual（ADR-157 §3.3）
    slices.set('slice-b', makeSlice('slice-b', ['src/core/types.ts']));
    slices.set('slice-c', makeSlice('slice-c', ['src/core/types.ts']));

    const planner = new MergePlanner();
    const plan = planner.planFromDependencyGraph(sorted, slices);
    // Phase 0: slice-a (sequential_ff)
    // Phase 1: slice-b, slice-c (manual — 契约层重叠)
    assert.equal(plan.phases.length, 2);
    assert.equal(plan.phases[0].strategy, 'sequential_ff');
    assert.equal(plan.phases[1].strategy, 'manual');
  });

  it('detectMergeConflicts finds exact file matches', () => {
    const planner = new MergePlanner();
    const conflicts = planner.detectMergeConflicts(
      ['src/shared.ts', 'src/foo.ts'],
      ['src/shared.ts', 'src/bar.ts'],
      'slice-a',
      'slice-b',
    );
    assert.ok(conflicts.length >= 1);
    const fileConflict = conflicts.find((c) => c.filePath === 'src/shared.ts');
    assert.ok(fileConflict);
    assert.deepEqual(fileConflict!.between, ['slice-a', 'slice-b']);
  });

  it('detectMergeConflicts finds pattern overlaps', () => {
    const planner = new MergePlanner();
    const conflicts = planner.detectMergeConflicts(
      ['src/**/*.ts'],
      ['src/core/types.ts'],
      'slice-a',
      'slice-b',
    );
    assert.ok(conflicts.length > 0);
  });

  it('detectMergeConflicts returns empty for non-overlapping writes', () => {
    const planner = new MergePlanner();
    const conflicts = planner.detectMergeConflicts(
      ['src/feature-a/**'],
      ['src/feature-b/**'],
      'slice-a',
      'slice-b',
    );
    assert.equal(conflicts.length, 0);
  });
});

describe('selectMergeStrategy', () => {
  it('returns sequential_ff for single slice', () => {
    assert.equal(selectMergeStrategy(['slice-a'], false, false), 'sequential_ff');
  });

  it('returns manual for overlapping write-sets', () => {
    assert.equal(selectMergeStrategy(['a', 'b'], false, true), 'manual');
  });

  it('returns sequential_ff for dependent slices with no overlap', () => {
    assert.equal(selectMergeStrategy(['a', 'b'], true, false), 'sequential_ff');
  });

  it('returns merge_commit for independent slices with no overlap', () => {
    assert.equal(selectMergeStrategy(['a', 'b'], false, false), 'merge_commit');
  });
});

describe('formatMergePlan', () => {
  it('formats a simple plan', () => {
    const plan = {
      slices: ['slice-a'],
      strategy: 'sequential_ff' as const,
      phases: [{ phase: 0, slices: ['slice-a'], strategy: 'sequential_ff' as const }],
      estimatedConflicts: [],
      createdAt: new Date().toISOString(),
    };
    const text = formatMergePlan(plan);
    assert.ok(text.includes('Merge Plan'));
    assert.ok(text.includes('sequential_ff'));
    assert.ok(text.includes('slice-a'));
  });

  it('includes conflict information when present', () => {
    const plan = {
      slices: ['slice-a', 'slice-b'],
      strategy: 'manual' as const,
      phases: [{ phase: 0, slices: ['slice-a', 'slice-b'], strategy: 'manual' as const }],
      estimatedConflicts: ['src/shared.ts'],
      createdAt: new Date().toISOString(),
    };
    const text = formatMergePlan(plan);
    assert.ok(text.includes('Estimated Conflicts'));
    assert.ok(text.includes('src/shared.ts'));
  });
});
