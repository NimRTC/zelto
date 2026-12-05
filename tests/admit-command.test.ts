import assert from 'node:assert/strict';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { EventStream } from '../src/core/events/stream.js';
import type { PolicyConfig } from '../src/core/policy/types.js';
import { Scheduler } from '../src/core/sched/engine.js';
import { SliceStore } from '../src/core/slice/store.js';

const TEST_DIR = join(tmpdir(), `zelto-admit-cmd-test-${Date.now()}`);
const SLICES_DIR = join(TEST_DIR, 'slices');
const EVENTS_DIR = join(TEST_DIR, 'events');

const samplePolicy: PolicyConfig = {
  rules: [
    {
      id: 'allow-src',
      match: { path: 'src/**/*.ts', operation: 'write' },
      action: 'allow',
      basis: 'policy.yaml',
    },
  ],
  protected: [],
};

describe('admit command', () => {
  let store: SliceStore;
  let events: EventStream;
  let scheduler: Scheduler;

  before(async () => {
    await mkdir(SLICES_DIR, { recursive: true });
    await mkdir(EVENTS_DIR, { recursive: true });
  });

  after(async () => {
    await rm(TEST_DIR, { recursive: true, force: true });
  });

  // Clean up slice files between tests to avoid write-set cross-contamination
  beforeEach(async () => {
    const entries = await readdir(SLICES_DIR).catch(() => []);
    for (const entry of entries) {
      await rm(join(SLICES_DIR, entry), { force: true });
    }
    store = new SliceStore(SLICES_DIR);
    events = new EventStream(EVENTS_DIR);
    scheduler = new Scheduler(store, events, samplePolicy);
  });

  it('admits a frozen slice with no conflicts', async () => {
    const slice = store.create('admit-test-1', 'Test 1', {
      writes: ['src/**/*.ts'],
      trace: { requirements: ['R1: 无冲突的冻结切片应被准入'], contracts: [], tests: [] },
    });
    slice.state = 'frozen';
    slice.spec.frozenHash = 'sha256:test';
    slice.spec.frozenAt = new Date().toISOString();
    await store.write(slice);

    const result = await scheduler.admit('admit-test-1');
    assert.equal(result.decision, 'admitted');
    assert.equal(result.blockedBy.length, 0);
  });

  it('admits a completed slice with no conflicts', async () => {
    const slice = store.create('admit-test-2', 'Test 2', {
      writes: ['src/**/*.ts'],
      trace: { requirements: ['R2: 已完成的切片应被准入'], contracts: [], tests: [] },
    });
    slice.state = 'completed';
    slice.spec.frozenHash = 'sha256:test';
    slice.spec.frozenAt = new Date().toISOString();
    await store.write(slice);

    const result = await scheduler.admit('admit-test-2');
    assert.equal(result.decision, 'admitted');
    assert.equal(result.blockedBy.length, 0);
  });

  it('rejects admit for draft slice', async () => {
    const slice = store.create('admit-test-3', 'Test 3', {
      trace: { requirements: ['R3: 草稿切片不该被准入'], contracts: [], tests: [] },
    });
    await store.write(slice);

    const result = await scheduler.admit('admit-test-3');
    assert.equal(result.decision, 'blocked');
    assert.ok(result.reason?.includes('draft'));
  });

  // ADR-157 §3.2：准入期硬拦收窄到**契约层**（类型定义 / API 契约）。
  // 普通代码路径重叠不再挡准入 —— 合并期 `git merge-tree` 实测兜底。
  it('detects contract-layer write-set conflicts between concurrent slices', async () => {
    const running = store.create('running-slice', 'Running', {
      writes: ['src/core/types.ts'],
      trace: { requirements: ['R4: 运行中的切片要参与写集冲突判定'], contracts: [], tests: [] },
    });
    running.state = 'frozen';
    running.spec.frozenHash = 'sha256:r1';
    running.spec.frozenAt = new Date().toISOString();
    await store.write(running);
    await store.transit('running-slice', 'RUN_START');

    const candidate = store.create('conflict-slice', 'Conflict', {
      writes: ['src/core/types.ts'],
      trace: { requirements: ['R5: 写集重叠的切片应被挡住'], contracts: [], tests: [] },
    });
    candidate.state = 'frozen';
    candidate.spec.frozenHash = 'sha256:c1';
    candidate.spec.frozenAt = new Date().toISOString();
    await store.write(candidate);

    const result = await scheduler.admit('conflict-slice');
    assert.equal(result.decision, 'blocked');
    assert.ok(result.blockedBy.includes('running-slice'));
  });

  it('allows admit with non-overlapping writes', async () => {
    const running = store.create('running-slice-2', 'Running 2', {
      writes: ['src/core/**/*.ts'],
      trace: { requirements: ['R6: 写集不重叠的切片应被准入'], contracts: [], tests: [] },
    });
    running.state = 'frozen';
    running.spec.frozenHash = 'sha256:r2';
    running.spec.frozenAt = new Date().toISOString();
    await store.write(running);
    await store.transit('running-slice-2', 'RUN_START');

    const candidate = store.create('no-conflict-slice', 'No Conflict', {
      writes: ['src/cli/**/*.ts'],
      trace: { requirements: ['R7: 写集不重叠的切片应被准入'], contracts: [], tests: [] },
    });
    candidate.state = 'frozen';
    candidate.spec.frozenHash = 'sha256:nc1';
    candidate.spec.frozenAt = new Date().toISOString();
    await store.write(candidate);

    const result = await scheduler.admit('no-conflict-slice');
    assert.equal(result.decision, 'admitted');
  });
});
