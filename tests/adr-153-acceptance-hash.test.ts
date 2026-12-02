// ADR-153：冻结边界必须钉住验收测试内容。
//
// 病灶：原来 computeBoundaryHash 只覆盖 writes + gateCommands，
// 人（或 agent）直接改验收测试文件不会被发现，README:25「editing the test」
// 的承诺没有实现支撑。本文件钉住：
//   - 同一验收内容 → 同一摘要（确定性）；
//   - 改验收内容 → 摘要变；
//   - 空目录 / 未设置 / 不存在 → 视为同一（决策 3）；
//   - 大文件用弱摘要（决策 2）；
//   - 符号链接不跟随（ADR-134 同口径）。

import assert from 'node:assert/strict';
import { mkdir, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { EventStream } from '../src/core/events/stream.js';
import { computeBoundaryHash, hashSpecFile } from '../src/core/lifecycle/freeze.js';
import { runGate } from '../src/core/lifecycle/gate.js';
import { SliceStore } from '../src/core/slice/store.js';

const DIR = join(
  tmpdir(),
  `zelto-adr153-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
);
const ACCEPT = join(DIR, 'tests', 'acceptance', 's1');
const SPEC = join(DIR, 'specs', 's1.md');

const base = (dir: string | null) => ({
  writes: ['src/a.ts'],
  spec: { gateCommands: [{ name: 'noop', run: 'node -e ""' }] },
  acceptance: dir === null ? undefined : { dir },
});

describe('ADR-153 · 冻结边界纳入验收测试内容', () => {
  before(async () => {
    await mkdir(ACCEPT, { recursive: true });
    await mkdir(join(DIR, 'specs'), { recursive: true });
    await mkdir(join(DIR, '.zelto', 'slices'), { recursive: true });
    await mkdir(join(DIR, '.zelto', 'events'), { recursive: true });
    await writeFile(SPEC, '# spec\n', 'utf-8');
  });

  after(async () => {
    await rm(DIR, { recursive: true, force: true });
  });

  it('同一验收内容 → 同一摘要（确定性）', async () => {
    await writeFile(join(ACCEPT, 'a.test.ts'), "test('a', () => {});\n", 'utf-8');
    const a = computeBoundaryHash(base('tests/acceptance/s1'), DIR);
    const b = computeBoundaryHash(base('tests/acceptance/s1'), DIR);
    assert.equal(a, b);
  });

  it('改验收内容 → 摘要变（editing the test 可被发现）', async () => {
    const before = computeBoundaryHash(base('tests/acceptance/s1'), DIR);
    await writeFile(join(ACCEPT, 'a.test.ts'), "test('a', () => { /* weakened */ });\n", 'utf-8');
    const after = computeBoundaryHash(base('tests/acceptance/s1'), DIR);
    assert.notEqual(after, before);
    await writeFile(join(ACCEPT, 'a.test.ts'), "test('a', () => {});\n", 'utf-8');
  });

  it('新增验收文件 → 摘要变', async () => {
    const before = computeBoundaryHash(base('tests/acceptance/s1'), DIR);
    await writeFile(join(ACCEPT, 'b.test.ts'), "test('b', () => {});\n", 'utf-8');
    const after = computeBoundaryHash(base('tests/acceptance/s1'), DIR);
    assert.notEqual(after, before);
    await rm(join(ACCEPT, 'b.test.ts'));
  });

  it('空目录 / 未设置 / 不存在 → 视为同一（决策 3）', async () => {
    const emptyDir = join(DIR, 'empty');
    await mkdir(emptyDir, { recursive: true });
    const unset = computeBoundaryHash(base(null), DIR);
    const empty = computeBoundaryHash(base('empty'), DIR);
    const missing = computeBoundaryHash(base('does-not-exist'), DIR);
    assert.equal(empty, unset);
    assert.equal(missing, unset);
    await rm(emptyDir, { recursive: true, force: true });
  });

  it('大文件用弱摘要（决策 2）：mtime 变化即改变摘要', async () => {
    const big = join(ACCEPT, 'big.bin');
    await writeFile(big, 'x'.repeat(10 * 1024 * 1024 + 1), 'utf-8');
    const before = computeBoundaryHash(base('tests/acceptance/s1'), DIR);
    const st = await stat(big);
    const future = new Date(st.mtimeMs + 1000);
    await utimes(big, future, future);
    const after = computeBoundaryHash(base('tests/acceptance/s1'), DIR);
    assert.notEqual(after, before);
    await rm(big);
  });

  it('符号链接不跟随（ADR-134 同口径）', async () => {
    const link = join(ACCEPT, 'link');
    try {
      await symlink(join(DIR, 'outside.txt'), link);
    } catch {
      return;
    }
    const withLink = computeBoundaryHash(base('tests/acceptance/s1'), DIR);
    await rm(link);
    const without = computeBoundaryHash(base('tests/acceptance/s1'), DIR);
    assert.equal(withLink, without);
  });

  it('gate 在验收内容漂移时拒绝（frozen_baseline_drift）', async () => {
    const store = new SliceStore(join(DIR, '.zelto', 'slices'));
    const events = new EventStream(join(DIR, '.zelto', 'events'));
    const s = store.create('s1', 'e2e');
    s.state = 'frozen';
    s.writes = ['src/a.ts'];
    s.spec.path = SPEC.replace(/\\/g, '/');
    s.spec.frozenHash = hashSpecFile(SPEC);
    s.acceptance.dir = 'tests/acceptance/s1';
    s.spec.boundaryHash = computeBoundaryHash(s, DIR);
    await store.write(s);

    const config = {
      commands: [{ name: 'noop', run: 'node -e ""' }],
      timeoutSec: 30,
      retryMax: 0,
      gateRoot: DIR,
      requestSign: false,
    };
    const okOut = await runGate(
      { store, events, actor: 'cli', via: 'cli', repoRoot: DIR },
      's1',
      config,
      { dryRun: true },
    );
    assert.equal(okOut.ok, true, okOut.reason);

    await writeFile(join(ACCEPT, 'a.test.ts'), "test('a', () => { /* weakened */ });\n", 'utf-8');
    const driftOut = await runGate(
      { store, events, actor: 'cli', via: 'cli', repoRoot: DIR },
      's1',
      config,
      { dryRun: true },
    );
    assert.equal(driftOut.ok, false);
    assert.equal(driftOut.facts?.code, 'frozen_baseline_drift');
    assert.ok(driftOut.facts);
    assert.ok((driftOut.facts.issues as string[]).some((i) => i.includes('验收测试内容变了')));
    await writeFile(join(ACCEPT, 'a.test.ts'), "test('a', () => {});\n", 'utf-8');
  });
});
