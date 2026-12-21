// 优化 #2 / ADR-020：拉闸现场要能被离线复现
//
// 钉两件事：
//   1. 快照能折叠成事件载荷（stdout/stderr 尾部 + 位置），读回一致；
//   2. `run.aborted` 事件真的把尾部证据和快照路径写进事件流（不是只留在内存里）。

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { EventStream } from '../src/core/events/stream.js';
import { abortHaltedRuns } from '../src/core/halt/abort.js';
import { haltSceneFromSnapshot, readHaltScene } from '../src/core/halt/scene.js';
import { captureHaltSnapshot } from '../src/core/halt/snapshot.js';
import { SliceStore } from '../src/core/slice/store.js';

let root: string;
let zeltoDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'zelto-halt-scene-'));
  zeltoDir = join(root, '.zelto');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

describe('拉闸现场（#2）', () => {
  it('快照折叠成事件载荷：尾部证据 + 执行位置 + 截断标记', async () => {
    const captured = await captureHaltSnapshot(
      zeltoDir,
      {
        sliceId: 'halt-s1',
        sessionId: 'sess-1',
        runId: 'run-1',
        cwd: '/tmp/worktree',
        startupPhase: 'initialize',
        output: ['line 1\n', 'line 2\n', 'last line\n'],
        stderr: 'boom\n',
      },
      { repoRoot: root, reason: 'test halt', now: '2026-01-01T00:00:00.000Z' },
    );
    assert.ok(captured.snapshot);
    const scene = haltSceneFromSnapshot(captured.path, captured.snapshot);
    assert.ok(scene);
    assert.equal(scene.haltSnapshotId, captured.snapshot.id);
    assert.equal(scene.haltPosition.runId, 'run-1');
    assert.equal(scene.haltPosition.startupPhase, 'initialize');
    assert.deepEqual(scene.haltStdoutTail, ['line 1', 'line 2', 'last line']);
    assert.deepEqual(scene.haltStderrTail, ['boom']);
    assert.equal(scene.haltTailTruncated, false);

    const readBack = await readHaltScene(zeltoDir, 'halt-s1');
    assert.deepEqual(readBack, scene);
  });

  it('run.aborted 事件真的带着 stdout 尾部与快照路径', async () => {
    const store = new SliceStore(join(zeltoDir, 'slices'));
    const events = new EventStream(join(zeltoDir, 'events'));
    const slice = store.create('halt-s2', 'halt test');
    slice.state = 'running';
    await store.write(slice);

    await abortHaltedRuns(
      store,
      events,
      [{ sliceId: 'halt-s2', pid: 999999, sessionId: 'sess-2' }],
      {
        reason: 'test halt',
        actor: 'human',
        sceneForSlice: () => ({ haltStdoutTail: ['evidence line'], haltTailTruncated: false }),
        snapshotPathForSlice: (id) => `/tmp/${id}.json`,
      },
      async () => ({ pid: 999999, wasAlive: false, terminated: false, killed: false }),
    );

    const all = await events.read('halt-s2');
    const abort = all.find((e) => e.type === 'run.aborted');
    assert.ok(abort, '应该有 run.aborted 事件');
    assert.deepEqual(abort.payload.haltStdoutTail, ['evidence line']);
    assert.equal(abort.payload.haltSnapshotPath, '/tmp/halt-s2.json');
  });
});
