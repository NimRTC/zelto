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
import {
  computeBoundaryHash,
  computeBoundaryHashV1,
  hashSpecFile,
} from '../src/core/lifecycle/freeze.js';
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

  it('大文件用强摘要（ADR-156 决策 1）：mtime 变化**不**改摘要，内容变才改', async () => {
    const big = join(ACCEPT, 'big.bin');
    await writeFile(big, 'x'.repeat(10 * 1024 * 1024 + 1), 'utf-8');
    const before = computeBoundaryHash(base('tests/acceptance/s1'), DIR);

    // 只改 mtime（内容、size 都不变）—— 强摘要**不该**变。
    //
    // ADR-153 当年这里写的是「mtime 变化即改变摘要」，那是**弱摘要**
    // （`weak:<size>:<mtime>`）的语义 —— 也正是它可以被 `touch -r` +
    // 等长替换骗过去的地方。ADR-156 把弱摘要取消了。
    const st = await stat(big);
    const future = new Date(st.mtimeMs + 1000);
    await utimes(big, future, future);
    const afterMtime = computeBoundaryHash(base('tests/acceptance/s1'), DIR);
    assert.equal(afterMtime, before, '只改 mtime 就变摘要 → 弱摘要还在');

    // 改内容（等长，mtime 也不动）—— 强摘要**必须**变。
    await writeFile(big, 'y'.repeat(10 * 1024 * 1024 + 1), 'utf-8');
    const st2 = await stat(big);
    await utimes(big, st2.atime, st2.mtime);
    const afterContent = computeBoundaryHash(base('tests/acceptance/s1'), DIR);
    assert.notEqual(afterContent, before, '内容改了（等长、mtime 不变）摘要却没变 → 摘要可伪造');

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

// ─── ADR-155 决策 4：迁移脚本不得成为「重置冻结基线」的开关 ──────────────────
//
// 病灶：迁移脚本对每个已冻结切片**无条件**重算并写回 `boundaryHash`，
// 且不区分「算法升级」与「验收内容被人改过」。于是：
//
//   1. 改宽 `acceptance.dir` 下的测试；
//   2. 跑一次迁移脚本 → boundaryHash 被重新锚定到篡改后的内容；
//   3. gate 的 frozen_baseline_drift 被洗掉。
//
// 修法：迁移前用**旧算法**（computeBoundaryHashV1）重算，
// 与存的哈希比对；不一致就**拒绝**迁移。

describe('ADR-155 · 迁移脚本不得重置冻结基线', () => {
  it('旧算法能重现「旧算法冻结」的哈希 —— 这是迁移守卫的前提', () => {
    const slice = {
      writes: ['src/a.ts'],
      spec: { gateCommands: [{ name: 'noop', run: 'node -e ""' }] },
    };
    const legacy = computeBoundaryHashV1(slice);
    assert.match(legacy, /^sha256:[0-9a-f]{64}$/);

    // 新算法多了验收内容 → 两者必须不同（否则守卫无从判别）
    const withAcceptance = computeBoundaryHash({ ...slice, acceptance: { dir: 'nope' } }, DIR);
    assert.notEqual(withAcceptance, legacy, '新旧算法应当产出不同摘要');
  });

  it('内容被改动后，旧算法重算 ≠ 存的哈希 → 迁移必须被拒绝', async () => {
    const slice = {
      writes: ['src/a.ts'],
      spec: { gateCommands: [{ name: 'noop', run: 'node -e ""' }] },
    };
    // 场景：切片是「旧算法」冻结的（存的哈希 == 旧算法重算）
    const storedLegacy = computeBoundaryHashV1(slice);
    assert.equal(storedLegacy, computeBoundaryHashV1(slice));

    // 现在**内容被改了**：写集被偷偷扩大
    const tampered = { ...slice, writes: ['src/a.ts', 'src/b.ts'] };

    // 守卫的判据：旧算法重算 != 存的哈希 → 内容被动过 → 拒绝
    assert.notEqual(
      computeBoundaryHashV1(tampered),
      storedLegacy,
      '写集被改后，旧算法重算必须与存的哈希不同（否则守卫失效）',
    );

    // 而新算法重算也不同 → gate 会报漂移
    assert.notEqual(computeBoundaryHash(tampered, DIR), storedLegacy);
  });

  it('内容未改动时，旧算法重算 == 存的哈希 → 允许迁移', () => {
    const slice = {
      writes: ['src/a.ts'],
      spec: { gateCommands: [{ name: 'noop', run: 'node -e ""' }] },
    };
    const storedLegacy = computeBoundaryHashV1(slice);
    // 内容没动 → 旧算法重算仍然等于存的哈希 → 守卫放行
    assert.equal(computeBoundaryHashV1(slice), storedLegacy);
  });
});
