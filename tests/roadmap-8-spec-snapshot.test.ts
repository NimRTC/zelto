// 优化 #8 / ADR-054：规格快照接到真实 run 路径
//
// 钉三件事：
//   1. 起跑快照写到独立 md 文件（内容与规格原文一致，带元信息）；
//   2. 收尾对比：规格没变说一致，规格变了写 spec.diff 事件并提醒复核；
//   3. 没快照时如实说「无从对比」，不编一条 diff。

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  captureRunSpecSnapshot,
  reconcileRunSpecSnapshot,
  specSnapshotPath,
} from '../src/cli/commands/spec-snapshot-run.js';
import { EventStream } from '../src/core/events/stream.js';
import { SliceStore } from '../src/core/slice/store.js';

let root: string;
let zeltoDir: string;
let specPath: string;
let store: SliceStore;
let events: EventStream;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'zelto-spec-snap-'));
  zeltoDir = join(root, '.zelto');
  mkdirSync(join(zeltoDir, 'slices'), { recursive: true });
  mkdirSync(join(root, 'specs', 'slices'), { recursive: true });
  specPath = join(root, 'specs', 'slices', 'spec-snap.md');
  writeFileSync(specPath, '# 规格\n\n原始内容\n', 'utf-8');
  store = new SliceStore(join(zeltoDir, 'slices'));
  events = new EventStream(join(zeltoDir, 'events'));
  const s = store.create('spec-snap', 'snapshot test');
  s.spec.path = 'specs/slices/spec-snap.md';
  s.spec.frozenHash = null;
  return store.write(s);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

function opts() {
  return {
    sliceId: 'spec-snap',
    runId: 'run-1',
    zeltoDir,
    repoRoot: root,
    store,
    events,
    write: () => undefined,
  };
}

describe('规格快照（#8）', () => {
  it('起跑捕获：独立 md 文件含快照原文与元信息', async () => {
    const path = await captureRunSpecSnapshot(opts());
    assert.ok(path);
    assert.equal(path, specSnapshotPath(zeltoDir, 'spec-snap', 'run-1'));
    const content = readFileSync(path, 'utf-8');
    assert.match(content, /slice=spec-snap run=run-1/);
    assert.match(content, /# 规格/);
    assert.match(content, /原始内容/);
    const s = await store.read('spec-snap');
    assert.ok(s.spec.snapshot);
    assert.match(s.spec.snapshot.hash, /^sha256:/);
  });

  it('收尾对比：规格没变 → 一致，无 spec.diff 事件', async () => {
    await captureRunSpecSnapshot(opts());
    const lines = await reconcileRunSpecSnapshot(opts());
    assert.ok(lines.some((l) => /一致/.test(l)));
    const all = await events.read('spec-snap');
    const diffs = all.filter((e) => (e.type as string) === 'spec.diff');
    assert.equal(diffs.length, 0);
  });

  it('收尾对比：规格变了 → 提醒复核并写 spec.diff 事件', async () => {
    await captureRunSpecSnapshot(opts());
    writeFileSync(specPath, '# 规格\n\n被改过的内容\n', 'utf-8');
    const lines = await reconcileRunSpecSnapshot(opts());
    assert.ok(lines.some((l) => /规格漂移/.test(l)));
    const all = await events.read('spec-snap');
    const diffs = all.filter((e) => (e.type as string) === 'spec.diff');
    assert.equal(diffs.length, 1);
    assert.equal(diffs[0].payload.kind, 'modified');
  });

  it('没有快照时如实说无从对比', async () => {
    const lines = await reconcileRunSpecSnapshot(opts());
    assert.ok(lines.some((l) => /无从对比/.test(l)));
  });
});
