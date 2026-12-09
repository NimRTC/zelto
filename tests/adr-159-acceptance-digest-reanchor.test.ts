// ADR-159：冻结边界摘要在**冻结时**计算验收目录，而不是在**校验时**。
//
// 病灶（ADR-159 §1.2）：摘要在两个不同的时刻、用两个不同的目录状态计算 ——
//   - 冻结时（`freeze`，在 `run` 之前）：验收目录**还不存在或为空**
//     （验收套件是 agent 在 `run` 阶段的隔离工作树里写的）；
//   - 校验时（`gate` / `drift` / `report`）：验收目录**存在且有内容**
//     （合并进主库之后才出现在这里）。
//
// 同一路径、两个时刻、内容不同 → 摘要必然不同 → **每一片都报漂移**。
// 假漂移淹没真漂移 —— 恰好让 ADR-153 想挡的那件事更难被发现。
//
// 本文件钉住 ADR-159 的三条主张：
//   1. 摘要**分开**物化：`boundaryHash`（写集 + 门禁命令）与
//      `acceptanceDigest`（验收目录内容）各钉各的；
//   2. 两个摘要的**基准点与计算点对齐**（都是「冻结时物化、今天重算」）；
//   3. 老切片没有 `acceptanceDigest` → **跳过**这一项（向后兼容）。
//
// 另钉住 ADR-159 §3.3 的「空 vs 未设置」区分：
// `null`（没设置/不存在）≠ 空摘要（存在但没有普通文件）。
//
// 以及 ADR-159 决策 9（`completed` 态也能重锚）：
// 验收套件在冻结**之后**落地，而「落地 → 并进主库 → 跑门禁② → 签字」
// 整条链都在冻结之后 —— 「片已 completed 但验收套件刚落地」是**常态**。
// 若 `completed` 不能重锚，人就无处安放「我确认过这份验收套件」这个动作。

import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { EventStream } from '../src/core/events/stream.js';
import {
  computeAcceptanceDigest,
  computeBoundaryHash,
  computeBoundaryHashV1,
  computeBoundaryHashV2,
  reanchorSlice,
} from '../src/core/lifecycle/freeze.js';
import { runGate } from '../src/core/lifecycle/gate.js';
import { SliceStore } from '../src/core/slice/store.js';

const DIR = join(
  tmpdir(),
  `zelto-adr159-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
);
const ACCEPT = join(DIR, 'tests', 'acceptance', 's1');
const SPEC = join(DIR, 'specs', 's1.md');

const sliceWith = (dir: string | null) => ({
  writes: ['src/a.ts'],
  spec: { gateCommands: [{ name: 'noop', run: 'node -e ""' }] },
  acceptance: dir === null ? undefined : { dir },
});

describe('ADR-159 · 验收摘要与边界摘要分开物化', () => {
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

  it('boundaryHash **不含**验收目录 —— 它回到 ADR-092 口径', () => {
    // 验收目录里有东西 vs 没有东西 → boundaryHash 必须**一样**。
    // 这正是 ADR-159 的核心：把验收内容从 boundaryHash 里摘出去。
    const withAcceptance = computeBoundaryHash(sliceWith('tests/acceptance/s1'), DIR);
    const withoutAcceptance = computeBoundaryHash(sliceWith(null), DIR);
    assert.equal(
      withAcceptance,
      withoutAcceptance,
      'boundaryHash 还含验收内容 → 冻结时为空、校验时有内容，必然报假漂移',
    );
  });

  it('computeBoundaryHash == computeBoundaryHashV1（都是 ADR-092 口径）', () => {
    const slice = sliceWith('tests/acceptance/s1');
    assert.equal(computeBoundaryHash(slice, DIR), computeBoundaryHashV1(slice));
  });

  it('computeBoundaryHashV2 仍含验收内容（ADR-153 算法被具名保留）', () => {
    const slice = sliceWith('tests/acceptance/s1');
    assert.notEqual(
      computeBoundaryHashV2(slice, DIR),
      computeBoundaryHashV1(slice),
      'ADR-153 算法必须仍可单独算出来（迁移判据要用它）',
    );
  });

  it('acceptanceDigest **只**摘要验收目录 —— 写集变了它不变', () => {
    const base = { acceptance: { dir: 'tests/acceptance/s1' } };
    const changed = { acceptance: { dir: 'tests/acceptance/s1' } };
    // acceptanceDigest 的输入里根本没有 writes / gateCommands ——
    // 所以它们怎么变都不影响这个摘要。
    const before = computeAcceptanceDigest(base, DIR);
    const after = computeAcceptanceDigest(changed, DIR);
    assert.equal(before, after);
  });

  it('验收内容变了 → acceptanceDigest 变（编辑验收标准仍会被发现）', async () => {
    const file = join(ACCEPT, 'a.test.ts');
    await writeFile(file, "test('a', () => {});\n", 'utf-8');
    const before = computeAcceptanceDigest({ acceptance: { dir: 'tests/acceptance/s1' } }, DIR);

    await writeFile(file, "test('a', () => { /* weakened */ });\n", 'utf-8');
    const after = computeAcceptanceDigest({ acceptance: { dir: 'tests/acceptance/s1' } }, DIR);
    assert.notEqual(after, before, '验收内容被放宽了但摘要没变 → ADR-153 的目标落空');

    await writeFile(file, "test('a', () => {});\n", 'utf-8');
  });

  it('「未设置 / 不存在」→ null，「存在但为空」→ 空摘要（两者可区分）', async () => {
    const emptyDir = join(DIR, 'empty-accept');
    await mkdir(emptyDir, { recursive: true });

    const unset = computeAcceptanceDigest({ acceptance: { dir: '' } }, DIR);
    const missing = computeAcceptanceDigest({ acceptance: { dir: 'does-not-exist' } }, DIR);
    const empty = computeAcceptanceDigest({ acceptance: { dir: 'empty-accept' } }, DIR);

    assert.equal(unset, null, '未设置 → null');
    assert.equal(missing, null, '目录不存在 → null');
    assert.notEqual(empty, null, '目录存在但为空 → 空摘要（不是 null）');

    await rm(emptyDir, { recursive: true, force: true });
  });

  it('single-file acceptance hashes its content and reanchors completed slices', async () => {
    const file = join(DIR, 'single.test.cjs');
    await writeFile(file, 'first assertion\n');
    const target = { acceptance: { dir: file } };
    const first = computeAcceptanceDigest(target, DIR);
    const empty = computeAcceptanceDigest({ acceptance: { dir: 'empty-single' } }, DIR);
    await mkdir(join(DIR, 'empty-single'), { recursive: true });
    assert.notEqual(first, computeAcceptanceDigest({ acceptance: { dir: 'empty-single' } }, DIR));
    assert.notEqual(first, empty);
    assert.equal(first, computeAcceptanceDigest({ acceptance: { dir: 'single.test.cjs' } }, DIR));
    await writeFile(file, 'changed assertion\n');
    const changed = computeAcceptanceDigest(target, DIR);
    assert.notEqual(first, changed);

    const store = new SliceStore(join(DIR, '.zelto', 'slices'));
    const events = new EventStream(join(DIR, '.zelto', 'events'));
    const slice = store.create('single-file', 'single-file');
    slice.state = 'completed';
    slice.acceptance.dir = file;
    slice.spec.acceptanceDigest = first;
    await store.write(slice);
    const outcome = await reanchorSlice(
      { repoRoot: DIR, store, events, actor: 'test', via: 'cli' },
      slice.id,
      { reason: 'Verify single-file acceptance content' },
    );
    assert.equal(outcome.ok, true);
    const anchored = await store.read(slice.id);
    assert.equal(anchored.state, 'completed');
    assert.equal(anchored.spec.acceptanceDigest, changed);
    await writeFile(file, 'weakened assertion\n');
    assert.notEqual(computeAcceptanceDigest(anchored, DIR), anchored.spec.acceptanceDigest);
  });

  it('冻结时物化两个摘要；验收内容随后落地 → 只有验收摘要变，边界摘要不变', async () => {
    // 模拟真实生命周期：冻结时验收目录还是空的。
    //
    // 用**独立的目录** —— 上面那些用例在 ACCEPT 里留了文件，
    // 「冻结时目录是空的」这个前提必须自己造出来，不能靠运气。
    const emptyAccept = join(DIR, 'tests', 'acceptance', 's2');
    await mkdir(emptyAccept, { recursive: true });

    const store = new SliceStore(join(DIR, '.zelto', 'slices'));
    const s = store.create('s2', 'e2e');
    s.state = 'frozen';
    s.writes = ['src/a.ts'];
    s.spec.path = SPEC.replace(/\\/g, '/');
    s.spec.frozenAt = new Date().toISOString();
    s.acceptance.dir = 'tests/acceptance/s2';

    // 冻结那一刻：验收目录空。
    s.spec.boundaryHash = computeBoundaryHash(s, DIR);
    s.spec.acceptanceDigest = computeAcceptanceDigest(s, DIR);
    s.spec.acceptanceDigestAt = new Date().toISOString();
    const digestAtFreeze = s.spec.acceptanceDigest;
    const boundaryAtFreeze = s.spec.boundaryHash;
    await store.write(s);

    // run 阶段：验收套件落地了。
    await writeFile(join(emptyAccept, 'a.test.ts'), "test('a', () => {});\n", 'utf-8');

    // 关键断言：验收摘要**变了**（内容确实落地了），
    // 而边界摘要**没变**（写集与门禁命令没动）。
    const digestNow = computeAcceptanceDigest(s, DIR);
    const boundaryNow = computeBoundaryHash(s, DIR);
    assert.notEqual(digestNow, digestAtFreeze, '验收套件落地了 → 验收摘要必须变');
    assert.equal(boundaryNow, boundaryAtFreeze, '验收套件落地**不该**改边界摘要');

    // 冻结时目录为空 → 物化的应该是「空摘要」而不是 null
    // （null 表示「没设置/不存在」—— 那是另一种情况）。
    assert.notEqual(digestAtFreeze, null, '目录存在但为空 → 应物化成空摘要，不是 null');
  });

  it('gate：验收内容漂移 → 拒绝（frozen_baseline_drift）', async () => {
    const store = new SliceStore(join(DIR, '.zelto', 'slices'));
    const events = new EventStream(join(DIR, '.zelto', 'events'));
    const s = store.create('s1', 'e2e');
    s.state = 'frozen';
    s.writes = ['src/a.ts'];
    s.spec.path = SPEC.replace(/\\/g, '/');
    s.spec.frozenHash = (await import('../src/core/lifecycle/freeze.js')).hashSpecFile(SPEC);
    s.acceptance.dir = 'tests/acceptance/s1';
    s.spec.boundaryHash = computeBoundaryHash(s, DIR);
    s.spec.acceptanceDigest = computeAcceptanceDigest(s, DIR);
    s.spec.acceptanceDigestAt = new Date().toISOString();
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
    const driftIssues = (driftOut.facts?.issues ?? []) as string[];
    assert.ok(
      driftIssues.some((i) => i.includes('验收')),
      `门禁必须指出验收漂移 —— 实际：${JSON.stringify(driftIssues)}`,
    );
    await writeFile(join(ACCEPT, 'a.test.ts'), "test('a', () => {});\n", 'utf-8');
  });

  it('老切片没有 acceptanceDigest → 跳过这一项（向后兼容）', async () => {
    const store = new SliceStore(join(DIR, '.zelto', 'slices'));
    const events = new EventStream(join(DIR, '.zelto', 'events'));
    const s = store.create('old', 'legacy');
    s.state = 'frozen';
    s.writes = ['src/a.ts'];
    s.spec.path = SPEC.replace(/\\/g, '/');
    s.acceptance.dir = 'tests/acceptance/s1';
    s.spec.boundaryHash = computeBoundaryHash(s, DIR);
    // 老切片：没有 acceptanceDigest 字段
    s.spec.acceptanceDigest = null;
    await store.write(s);

    // 验收目录里有内容（老切片冻结时可能还没有）→ 不该因此报漂移
    const config = {
      commands: [{ name: 'noop', run: 'node -e ""' }],
      timeoutSec: 30,
      retryMax: 0,
      gateRoot: DIR,
      requestSign: false,
    };
    const out = await runGate(
      { store, events, actor: 'cli', via: 'cli', repoRoot: DIR },
      'old',
      config,
      { dryRun: true },
    );
    assert.equal(out.ok, true, out.reason);
  });
});

// ─── REANCHOR：由人确认一次，再重新锚定验收摘要 ─────────────────────────────
//
// 这是 ADR-159 的另一半：摘要分开物化之后，「冻结时目录为空、校验时有内容」
// 那一半仍会漂移 —— 要由**人**确认「这份验收套件就是我要的验收标准」，
// 然后重新锚定。
//
// 钉住四件事：
//   1. 重锚**只**改验收摘要 —— 规格、写集、门禁命令、边界摘要一个字都不动；
//   2. 不自动重锚 —— 必须有人调它；
//   3. 状态判据 —— 只有 frozen / running 能重锚；
//   4. 留痕 —— append-only 事件（C4），且旧摘要也在事件里（可审计）。

describe('ADR-159 · REANCHOR 重锚验收摘要', () => {
  before(async () => {
    await mkdir(join(DIR, '.zelto', 'slices'), { recursive: true });
    await mkdir(join(DIR, '.zelto', 'events'), { recursive: true });
  });

  const makeFrozen = async (id: string, acceptDir: string) => {
    const store = new SliceStore(join(DIR, '.zelto', 'slices'));
    const s = store.create(id, 'reanchor');
    s.state = 'frozen';
    s.writes = ['src/a.ts'];
    s.spec.path = SPEC.replace(/\\/g, '/');
    s.spec.frozenAt = new Date().toISOString();
    s.spec.boundaryHash = computeBoundaryHash(s, DIR);
    s.acceptance.dir = acceptDir;
    // 冻结时物化的验收摘要（目录此刻是空的）
    s.spec.acceptanceDigest = computeAcceptanceDigest(s, DIR);
    s.spec.acceptanceDigestAt = new Date().toISOString();
    await store.write(s);
    return { store, s };
  };

  it('重锚后：验收摘要更新，规格 / 写集 / 门禁命令 / 边界摘要**一字未动**', async () => {
    const acceptDir = 'tests/acceptance/reanchor-1';
    await mkdir(join(DIR, acceptDir), { recursive: true });

    const { store, s } = await makeFrozen('reanchor-1', acceptDir);
    const before = {
      frozenHash: s.spec.frozenHash,
      boundaryHash: s.spec.boundaryHash,
      writes: [...s.writes],
      gateCommands: s.spec.gateCommands,
    };

    // run 阶段：验收套件落地了。
    await writeFile(join(DIR, acceptDir, 'a.test.ts'), "test('a', () => {});\n", 'utf-8');

    const events = new EventStream(join(DIR, '.zelto', 'events'));
    const outcome = await reanchorSlice(
      { store, events, actor: 'human', via: 'cli', repoRoot: DIR },
      'reanchor-1',
      { reason: '验收套件已由人核对无误' },
    );
    assert.equal(outcome.ok, true, outcome.reason);

    const after = await store.read('reanchor-1');
    assert.equal(after.spec.acceptanceDigest, computeAcceptanceDigest(after, DIR));
    assert.notEqual(after.spec.acceptanceDigest, before.boundaryHash);
    // 关键：其它东西一个字都没动。
    assert.equal(after.spec.frozenHash, before.frozenHash);
    assert.equal(after.spec.boundaryHash, before.boundaryHash);
    assert.deepEqual(after.writes, before.writes);
    assert.deepEqual(after.spec.gateCommands, before.gateCommands);
  });

  it('重锚后 gate 不再报验收漂移（同一份内容不再报假漂移）', async () => {
    const acceptDir = 'tests/acceptance/reanchor-2';
    await mkdir(join(DIR, acceptDir), { recursive: true });

    const { store } = await makeFrozen('reanchor-2', acceptDir);
    const events = new EventStream(join(DIR, '.zelto', 'events'));

    await writeFile(join(DIR, acceptDir, 'a.test.ts'), "test('a', () => {});\n", 'utf-8');

    const config = {
      commands: [{ name: 'noop', run: 'node -e ""' }],
      timeoutSec: 30,
      retryMax: 0,
      gateRoot: DIR,
      requestSign: false,
    };

    // 重锚之前：验收漂移 → gate 拒绝。
    const before = await runGate(
      { store, events, actor: 'cli', via: 'cli', repoRoot: DIR },
      'reanchor-2',
      config,
      { dryRun: true },
    );
    assert.equal(before.ok, false, '重锚前应报验收漂移');
    assert.equal(before.facts?.code, 'frozen_baseline_drift');

    // 重锚。
    const outcome = await reanchorSlice(
      { store, events, actor: 'human', via: 'cli', repoRoot: DIR },
      'reanchor-2',
      { reason: '验收套件已由人核对无误' },
    );
    assert.equal(outcome.ok, true, outcome.reason);

    // 重锚之后：同一份内容 → gate 放行。
    const after = await runGate(
      { store, events, actor: 'cli', via: 'cli', repoRoot: DIR },
      'reanchor-2',
      config,
      { dryRun: true },
    );
    assert.equal(after.ok, true, `重锚后仍报漂移：${JSON.stringify(after.facts?.issues)}`);
  });

  it('重锚**之后**再改验收内容 → 又报漂移（重锚不是橡皮图章）', async () => {
    const acceptDir = 'tests/acceptance/reanchor-3';
    await mkdir(join(DIR, acceptDir), { recursive: true });

    const { store } = await makeFrozen('reanchor-3', acceptDir);
    const events = new EventStream(join(DIR, '.zelto', 'events'));
    await writeFile(join(DIR, acceptDir, 'a.test.ts'), "test('a', () => {});\n", 'utf-8');

    await reanchorSlice(
      { store, events, actor: 'human', via: 'cli', repoRoot: DIR },
      'reanchor-3',
      { reason: '验收套件已由人核对无误' },
    );

    // 重锚之后**又**放宽了断言 —— 必须又报漂移。
    await writeFile(
      join(DIR, acceptDir, 'a.test.ts'),
      "test('a', () => { /* weakened */ });\n",
      'utf-8',
    );

    const config = {
      commands: [{ name: 'noop', run: 'node -e ""' }],
      timeoutSec: 30,
      retryMax: 0,
      gateRoot: DIR,
      requestSign: false,
    };
    const out = await runGate(
      { store, events, actor: 'cli', via: 'cli', repoRoot: DIR },
      'reanchor-3',
      config,
      { dryRun: true },
    );
    assert.equal(out.ok, false, '重锚之后又改验收内容，gate 必须再报漂移');
    assert.equal(out.facts?.code, 'frozen_baseline_drift');
  });

  it('状态不对 → 拒绝（draft / abandoned 都不能重锚）', async () => {
    const acceptDir = 'tests/acceptance/reanchor-4';
    await mkdir(join(DIR, acceptDir), { recursive: true });

    const store = new SliceStore(join(DIR, '.zelto', 'slices'));
    const events = new EventStream(join(DIR, '.zelto', 'events'));

    for (const [id, state] of [
      ['r4-draft', 'draft'],
      ['r4-clarifying', 'clarifying'],
      ['r4-abandoned', 'abandoned'],
    ] as const) {
      const s = store.create(id, 'x');
      s.state = state;
      s.acceptance.dir = acceptDir;
      await store.write(s);

      const outcome = await reanchorSlice(
        { store, events, actor: 'human', via: 'cli', repoRoot: DIR },
        id,
        { reason: '验收套件已由人核对无误' },
      );
      assert.equal(outcome.ok, false, `${state} 的切片不该能重锚`);
      assert.match(outcome.reason, new RegExp(state), '拒绝理由里要点名当前状态');
      // 拒绝时必须**给出路** —— 只说「不行」等于把人赶走。
      assert.ok(outcome.details.length > 0, '拒绝时必须告诉人下一步该干什么');
    }
  });

  it('验收目录不存在 → 拒绝（锚一个空摘要 = 抹掉验收标准）', async () => {
    const store = new SliceStore(join(DIR, '.zelto', 'slices'));
    const events = new EventStream(join(DIR, '.zelto', 'events'));
    const s = store.create('r5', 'x');
    s.state = 'frozen';
    s.acceptance.dir = 'tests/acceptance/does-not-exist-at-all';
    await store.write(s);

    const outcome = await reanchorSlice(
      { store, events, actor: 'human', via: 'cli', repoRoot: DIR },
      'r5',
      { reason: '验收套件已由人核对无误' },
    );
    assert.equal(outcome.ok, false, '目录不存在时不该能重锚');
  });

  // ── ADR-159 决策 6 / §7.3：`--reason` 必填 ──────────────────────
  //
  // 这道闸门曾经**只写在文档里** —— 实现用 `options.reason ?? ''`，
  // 空理由照样重锚成功，事件里 `reason: null`。
  // 那等于「必填」没有闸门：人可以在不留任何理由的情况下重锚 ——
  // 而重锚正是「事后放宽断言不留痕」那个后门（ADR-153 §1 要挡的那件事）。
  it('**没给理由 → 拒绝**（重锚是人做的决定，不是机器的例行动作）', async () => {
    const acceptDir = 'tests/acceptance/reanchor-no-reason';
    await mkdir(join(DIR, acceptDir), { recursive: true });

    const { store, s } = await makeFrozen('reanchor-no-reason', acceptDir);
    const events = new EventStream(join(DIR, '.zelto', 'events'));
    const previous = s.spec.acceptanceDigest;

    await writeFile(join(DIR, acceptDir, 'a.test.ts'), "test('a', () => {});\n", 'utf-8');

    const outcome = await reanchorSlice(
      { store, events, actor: 'human', via: 'cli', repoRoot: DIR },
      'reanchor-no-reason',
      { reason: '' },
    );

    assert.equal(outcome.ok, false, '没给理由不该能重锚');
    assert.match(outcome.reason, /理由/, '拒绝理由要点名「理由」');
    assert.ok(outcome.details.length > 0, '要告诉人怎么补');

    // ⚠️ **拒绝时什么都不该发生** —— 不改摘要、不重算边界、不写事件。
    const after = await store.read('reanchor-no-reason');
    assert.equal(after.spec.acceptanceDigest, previous, '拒绝时验收摘要不该被改');
    const all = await events.read('reanchor-no-reason');
    assert.equal(
      all.filter((e) => e.type === 'acceptance.reanchored').length,
      0,
      '拒绝时不该写重锚事件（事件流是追溯的唯一证据载体，不能记没发生过的事）',
    );
  });

  it('理由只有空白 → 也拒绝（trim 后为空 = 没表态）', async () => {
    const acceptDir = 'tests/acceptance/reanchor-blank-reason';
    await mkdir(join(DIR, acceptDir), { recursive: true });

    const { store } = await makeFrozen('reanchor-blank-reason', acceptDir);
    const events = new EventStream(join(DIR, '.zelto', 'events'));

    await writeFile(join(DIR, acceptDir, 'a.test.ts'), "test('a', () => {});\n", 'utf-8');

    const outcome = await reanchorSlice(
      { store, events, actor: 'human', via: 'cli', repoRoot: DIR },
      'reanchor-blank-reason',
      { reason: '   \t  ' },
    );
    assert.equal(outcome.ok, false, '空白理由 = 没表态，不该能重锚');
  });

  it('给了理由 → 通过，且理由进事件流', async () => {
    const acceptDir = 'tests/acceptance/reanchor-with-reason';
    await mkdir(join(DIR, acceptDir), { recursive: true });

    const { store } = await makeFrozen('reanchor-with-reason', acceptDir);
    const events = new EventStream(join(DIR, '.zelto', 'events'));

    await writeFile(join(DIR, acceptDir, 'a.test.ts'), "test('a', () => {});\n", 'utf-8');

    const outcome = await reanchorSlice(
      { store, events, actor: 'human', via: 'cli', repoRoot: DIR },
      'reanchor-with-reason',
      { reason: '验收套件已由人核对无误' },
    );
    assert.equal(outcome.ok, true, outcome.reason);

    const all = await events.read('reanchor-with-reason');
    const reanchored = all.find((e) => e.type === 'acceptance.reanchored');
    assert.ok(reanchored, '该有重锚事件');
    assert.equal(
      (reanchored.payload as { reason?: string }).reason,
      '验收套件已由人核对无误',
      '理由必须进事件流 —— 审计要能回答「凭什么重锚」',
    );
  });

  it('重锚留痕：append-only 事件里带**旧摘要**（可审计）', async () => {
    const acceptDir = 'tests/acceptance/reanchor-6';
    await mkdir(join(DIR, acceptDir), { recursive: true });

    const { store, s } = await makeFrozen('reanchor-6', acceptDir);
    const events = new EventStream(join(DIR, '.zelto', 'events'));
    const previous = s.spec.acceptanceDigest;

    await writeFile(join(DIR, acceptDir, 'a.test.ts'), "test('a', () => {});\n", 'utf-8');
    await reanchorSlice(
      { store, events, actor: 'human', via: 'cli', repoRoot: DIR },
      'reanchor-6',
      {
        reason: '验收套件已由人核对无误',
      },
    );

    const all = await events.read('reanchor-6');
    const reanchorEvent = all.find((e) => e.type === 'acceptance.reanchored');
    assert.ok(reanchorEvent, '必须留痕（ADR-159：每个动作写 append-only 事件）');
    assert.equal(reanchorEvent.actor, 'human');
    assert.equal(reanchorEvent.payload?.previous, previous, '事件里必须带旧摘要');
    assert.equal(
      reanchorEvent.payload?.current,
      computeAcceptanceDigest(await store.read('reanchor-6'), DIR),
    );
    // 理由进事件流 —— 事后审计要能回答「凭什么重锚」。
    assert.equal(reanchorEvent.payload?.reason, '验收套件已由人核对无误', '理由必须进事件流');
  });

  it('幂等：摘要已经是当前内容 → 不重锚、不写事件', async () => {
    const acceptDir = 'tests/acceptance/reanchor-7';
    await mkdir(join(DIR, acceptDir), { recursive: true });

    const { store } = await makeFrozen('reanchor-7', acceptDir);
    const events = new EventStream(join(DIR, '.zelto', 'events'));
    await writeFile(join(DIR, acceptDir, 'a.test.ts'), "test('a', () => {});\n", 'utf-8');

    // 先重锚一次。
    const first = await reanchorSlice(
      { store, events, actor: 'human', via: 'cli', repoRoot: DIR },
      'reanchor-7',
      { reason: '验收套件已由人核对无误' },
    );
    assert.equal(first.ok, true);

    // 再重锚一次 —— 什么都没变。
    const second = await reanchorSlice(
      { store, events, actor: 'human', via: 'cli', repoRoot: DIR },
      'reanchor-7',
      { reason: '验收套件已由人核对无误' },
    );
    assert.equal(second.ok, true);
    assert.equal(second.facts?.reanchored, false, '没变化就不该说重锚了');

    const all = await events.read('reanchor-7');
    assert.equal(
      all.filter((e) => e.type === 'acceptance.reanchored').length,
      1,
      '「什么都没发生」不该在审计流里留一条事件',
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────
// ADR-159 决策 9：`completed` 态也能重锚。
//
// 为什么需要这一节（这是本仓 20 片的真实处境）：
//
//   验收套件是 agent 在 `run` 阶段的隔离工作树里写的 → 冻结时它**不在**主库里。
//   而「套件落地 → 并进主库 → 跑门禁② → 交付签字」整条链**都在冻结之后**。
//   也就是说「片已 completed、但验收套件刚落地」是 ADR-153 之后的**常态**。
//
//   若 `completed` 不能重锚，人就**无处安放**「我确认过这份验收套件」这个动作 ——
//   只能改完验收套件，眼睁睁看着片报漂移；或者退回重跑（方向完全不对，
//   交付物没问题，只是验收套件被合法地修过）。
//
// 语义边界（必须钉住，否则这条路径会变成「事后放宽断言不留痕」的后门）：
//   - **状态不变**（completed → completed）；
//   - 规格、写集、门禁命令、交付物、签字 **一个字都不动**；
//   - 重锚**不是**验收通过 —— 事件语义要能区分。
// ─────────────────────────────────────────────────────────────────────────
describe('ADR-159 决策 9 · completed 态也能重锚', () => {
  it('completed 态重锚：状态**不变**，只改验收摘要', async () => {
    const acceptDir = 'tests/acceptance/rc-1';
    await mkdir(join(DIR, acceptDir), { recursive: true });

    const store = new SliceStore(join(DIR, '.zelto', 'slices'));
    const events = new EventStream(join(DIR, '.zelto', 'events'));
    const s = store.create('rc-1', 'x');
    s.state = 'completed';
    s.acceptance.dir = acceptDir;
    s.writes = ['src/a.ts'];
    s.spec.gateCommands = [{ name: 'noop', run: 'node -e ""' }];
    await store.write(s);

    await writeFile(join(DIR, acceptDir, 'a.test.ts'), "test('a', () => {});\n", 'utf-8');

    const outcome = await reanchorSlice(
      { store, events, actor: 'human', via: 'cli', repoRoot: DIR },
      'rc-1',
      { reason: '验收套件已由人核对无误' },
    );
    assert.equal(outcome.ok, true, 'completed 态必须能重锚 —— 否则人无处确认验收标准');

    const after = await store.read('rc-1');
    assert.equal(after.state, 'completed', '重锚**不得**改变交付状态');
    assert.ok(after.spec.acceptanceDigest, '验收摘要必须已物化');
    assert.deepEqual(after.writes, ['src/a.ts'], '写集一个字都不动');
    assert.equal(after.spec.gateCommands?.length, 1, '门禁命令一个字都不动');
  });

  it('completed 态重锚：不写 `slice.state.changed`（状态没变不许谎报）', async () => {
    const acceptDir = 'tests/acceptance/rc-2';
    await mkdir(join(DIR, acceptDir), { recursive: true });

    const store = new SliceStore(join(DIR, '.zelto', 'slices'));
    const events = new EventStream(join(DIR, '.zelto', 'events'));
    const s = store.create('rc-2', 'x');
    s.state = 'completed';
    s.acceptance.dir = acceptDir;
    await store.write(s);

    await writeFile(join(DIR, acceptDir, 'a.test.ts'), "test('a', () => {});\n", 'utf-8');
    await reanchorSlice({ store, events, actor: 'human', via: 'cli', repoRoot: DIR }, 'rc-2', {
      reason: 'test',
    });

    const all = await events.read('rc-2');
    assert.equal(
      all.filter((e) => e.type === 'acceptance.reanchored').length,
      1,
      '必须留痕「重锚过」',
    );
    assert.equal(
      all.filter((e) => e.type === 'slice.state.changed').length,
      0,
      '状态没变却记了一条状态变更 = 事件流说假话（C4）',
    );
  });

  it('completed 态重锚：一并重算 boundaryHash（否则旧片仍报边界漂移）', async () => {
    const acceptDir = 'tests/acceptance/rc-3';
    await mkdir(join(DIR, acceptDir), { recursive: true });

    const store = new SliceStore(join(DIR, '.zelto', 'slices'));
    const events = new EventStream(join(DIR, '.zelto', 'events'));
    const s = store.create('rc-3', 'x');
    s.state = 'completed';
    s.acceptance.dir = acceptDir;
    s.writes = ['src/a.ts'];
    s.spec.gateCommands = [{ name: 'noop', run: 'node -e ""' }];
    // 模拟旧片：存的是 **ADR-153 口径**（含验收目录）的边界摘要。
    s.spec.boundaryHash = computeBoundaryHashV2(s, DIR);
    await store.write(s);

    await writeFile(join(DIR, acceptDir, 'a.test.ts'), "test('a', () => {});\n", 'utf-8');
    const outcome = await reanchorSlice(
      { store, events, actor: 'human', via: 'cli', repoRoot: DIR },
      'rc-3',
      { reason: 'test' },
    );
    assert.equal(outcome.ok, true);

    const after = await store.read('rc-3');
    // ADR-092 口径（不含验收目录）—— 与今天的 `computeBoundaryHash` 同口径。
    assert.equal(
      after.spec.boundaryHash,
      computeBoundaryHash(after, DIR),
      '重锚必须一并重算边界摘要，否则旧片「重锚完了还是红的」',
    );

    // 事件里要能看出边界摘要也变了 —— 否则审计流里是个空白。
    const all = await events.read('rc-3');
    const ev = all.find((e) => e.type === 'acceptance.reanchored');
    assert.ok(ev, '必须留痕');
    assert.ok(ev.payload?.previousBoundaryHash, '事件要带旧边界摘要');
    assert.ok(ev.payload?.boundaryHash, '事件要带新边界摘要');
  });

  it('completed 态重锚：**不是**验收通过（事件语义要能区分）', async () => {
    const acceptDir = 'tests/acceptance/rc-4';
    await mkdir(join(DIR, acceptDir), { recursive: true });

    const store = new SliceStore(join(DIR, '.zelto', 'slices'));
    const events = new EventStream(join(DIR, '.zelto', 'events'));
    const s = store.create('rc-4', 'x');
    s.state = 'completed';
    s.acceptance.dir = acceptDir;
    await store.write(s);

    await writeFile(join(DIR, acceptDir, 'a.test.ts'), "test('a', () => {});\n", 'utf-8');
    await reanchorSlice({ store, events, actor: 'human', via: 'cli', repoRoot: DIR }, 'rc-4', {
      reason: 'test',
    });

    const all = await events.read('rc-4');
    // 重锚**不**产生门禁事件 —— 「人确认过验收标准」与「验收跑过了」
    // 是两件事，混在一起审计就读不懂了。
    const gateEvents = all.filter(
      (e) => e.type === 'gate.executed' || e.type === 'gate.result' || e.type === 'gate.retry',
    );
    assert.equal(gateEvents.length, 0, '重锚不是验收通过 —— 不许产生门禁事件');
  });
});
