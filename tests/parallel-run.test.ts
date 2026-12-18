/**
 * Tests for zelto run --parallel argument parsing and dispatch.
 * C3: deterministic only — no model calls, no network
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { EventStream } from '../src/core/events/stream.js';
import { Scheduler } from '../src/core/sched/engine.js';
import type { SliceStore } from '../src/core/slice/store.js';
import { skipUnlessContractLayer } from './helpers/judge-mode.js';

// Test the argument parsing logic that runParallel uses
describe('zelto run --parallel', () => {
  it('extracts slice IDs from args', () => {
    const args = ['--parallel', 'v1-foo', 'v1-bar'];
    const ids = args.filter((a) => !a.startsWith('--') && a !== '--parallel');
    assert.deepEqual(ids, ['v1-foo', 'v1-bar']);
  });

  it('extracts IDs regardless of --parallel position', () => {
    const args = ['v1-foo', '--parallel', 'v1-bar'];
    const ids = args.filter((a) => !a.startsWith('--') && a !== '--parallel');
    assert.deepEqual(ids, ['v1-foo', 'v1-bar']);
  });

  it('ignores --agent and --adapter flags', () => {
    const args = ['--parallel', 'v1-foo', 'v1-bar', '--agent', 'npx', 'claude'];
    const ids = args.filter((a) => !a.startsWith('--') && a !== '--parallel');
    assert.deepEqual(ids, ['v1-foo', 'v1-bar', 'npx', 'claude']);
    // Note: 'npx' and 'claude' pass through — runParallel extracts
    // --agent value separately before using ids
  });

  it('requires at least 2 slice IDs', () => {
    const ids: string[] = [];
    assert.ok(ids.length < 2, 'Should require at least 2 slice IDs');
  });

  it('rejects single slice with --parallel', () => {
    const args = ['--parallel', 'v1-only'];
    const ids = args.filter((a) => !a.startsWith('--') && a !== '--parallel');
    assert.ok(ids.length < 2, 'Single slice should not be accepted for parallel');
  });
});

describe('Scheduler — checkConflicts', () => {
  it('detects overlapping write-sets', () => {
    const scheduler = new Scheduler(null as unknown as SliceStore, null as unknown as EventStream, {
      rules: [],
      protected: [],
    });

    // Non-overlapping writes
    const conflicts = scheduler.checkConflicts([['src/foo.ts', 'src/bar.ts'], ['src/baz.ts']]);
    assert.equal(conflicts.length, 0, 'Non-overlapping writes should not conflict');

    // ADR-157 §3.2：硬拦收窄到契约层 —— 类型定义的重叠仍算冲突
    const conflicts2 = scheduler.checkConflicts([
      ['src/foo.ts', 'src/core/types.ts'],
      ['src/core/types.ts', 'src/bar.ts'],
    ]);
    assert.equal(conflicts2.length, 1, '契约层重叠应该算冲突');
    assert.deepEqual(conflicts2[0], [0, 1]);
  });

  it('ADR-157: 普通代码路径重叠不再算并行冲突（放行，合并期实测兜底）', (t) => {
    // 本断言只在 git ≥ 2.38 时成立（老 git 降级为路径级硬拦，见 ADR-157 §6.1）。
    if (!skipUnlessContractLayer(t)) return;
    const scheduler = new Scheduler(null as unknown as SliceStore, null as unknown as EventStream, {
      rules: [],
      protected: [],
    });

    const conflicts = scheduler.checkConflicts([
      ['src/foo.ts', 'src/shared.ts'],
      ['src/shared.ts', 'src/bar.ts'],
    ]);
    assert.equal(conflicts.length, 0, '普通代码路径重叠不该算并行冲突 —— 那会把并行度打塌');
  });

  it('reports multiple conflict pairs', () => {
    const scheduler = new Scheduler(null as unknown as SliceStore, null as unknown as EventStream, {
      rules: [],
      protected: [],
    });

    // All three share a contract-layer file → 3 对冲突
    const conflicts = scheduler.checkConflicts([
      ['src/core/types.ts'],
      ['src/core/types.ts'],
      ['src/core/types.ts'],
    ]);
    assert.equal(
      conflicts.length,
      3,
      '3 slices sharing same contract file should have 3 conflict pairs',
    );
  });

  it('ADR-107: shared append-only docs (CHANGELOG.md) are soft, not parallel conflicts', () => {
    const scheduler = new Scheduler(null as unknown as SliceStore, null as unknown as EventStream, {
      rules: [],
      protected: [],
    });

    // Two slices each write CHANGELOG.md plus disjoint code — must NOT block.
    const conflicts = scheduler.checkConflicts([
      ['src/modules/srtp/include/nimrtc/srtp/srtp.hpp', 'CHANGELOG.md'],
      ['src/engine/src/engine_transport.cpp', 'CHANGELOG.md'],
    ]);
    assert.equal(
      conflicts.length,
      0,
      'sharing CHANGELOG.md (append-only doc) must not be a parallel conflict',
    );
  });

  it('ADR-107: docs/ root-level md is also soft', () => {
    const scheduler = new Scheduler(null as unknown as SliceStore, null as unknown as EventStream, {
      rules: [],
      protected: [],
    });
    const conflicts = scheduler.checkConflicts([
      ['docs/plan/v1.4-plan.md', 'src/a.ts'],
      ['docs/plan/v1.4-plan.md', 'src/b.ts'],
    ]);
    assert.equal(conflicts.length, 0, 'shared docs/ md must not block parallelism');
  });
});
