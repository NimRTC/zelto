// ADR-053 · 死切片的批量清理
//
// 病灶（ADR-047 修复后剩下的一半）：
//
//   ADR-047 让死切片不再阻塞别人，但它们仍然占着 `zelto status` 的
//   「running」计数，人得逐片 `zelto resume` 才能清掉。
//
//   `zelto halt --rollback` 扫不到它们 —— 那扫的是「持有预约的进程已死」
//   （批次崩了），而死切片**没有预约**（agent 挂了，预约已释放）。
//
// 决策：显式命令 `zelto stall --reap`，批量把死切片退回 `frozen`。
//   - 提问回路（agent_question）不算死切片 —— 那个 agent 还活着，只是等人数码
//   - 停机分类**保留** —— 停机这件事本身仍然成立，人还没看过现场

import assert from 'node:assert/strict';
import { mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { EventStream } from '../src/core/events/stream.js';
import { SliceStore } from '../src/core/slice/store.js';
import { findDeadSlices, findOrphanShells, reapDeadSlices } from '../src/core/stall/index.js';

const TEST_DIR = join(tmpdir(), `zelto-adr053-test-${Date.now()}`);
const SLICES_DIR = join(TEST_DIR, '.zelto', 'slices');
const EVENTS_DIR = join(TEST_DIR, '.zelto', 'events');

/** 造一片处于指定状态、带指定停机分类的切片 */
function makeSlice(
  store: SliceStore,
  id: string,
  state: 'running' | 'frozen' | 'completed',
  stallClass: string | null,
) {
  const slice = store.create(id, `Slice ${id}`, {
    writes: [`src/${id}/**`],
    trace: { requirements: [`R: ${id} 的需求出处`], contracts: [], tests: [] },
  });
  slice.state = state;
  slice.spec.frozenHash = `sha256:${id}`;
  slice.spec.frozenAt = new Date().toISOString();
  slice.stall.class = stallClass as never;
  return slice;
}

describe('ADR-053 · 死切片的批量清理', () => {
  let store: SliceStore;
  let events: EventStream;

  before(async () => {
    await mkdir(SLICES_DIR, { recursive: true });
    await mkdir(EVENTS_DIR, { recursive: true });
    store = new SliceStore(SLICES_DIR);
    events = new EventStream(EVENTS_DIR);
  });

  after(async () => {
    await rm(TEST_DIR, { recursive: true, force: true });
  });

  // ─── 判据：谁是死切片 ────────────────────────────────────────────────────

  it('running + 带停机分类 = 死切片', () => {
    const slice = makeSlice(store, 'dead-1', 'running', 'environment_failure');
    const dead = findDeadSlices([slice]);
    assert.equal(dead.length, 1);
    assert.equal(dead[0].sliceId, 'dead-1');
    assert.equal(dead[0].stallClass, 'environment_failure');
  });

  it('提问回路不算死切片 —— 那个 agent 还活着，只是等人数码', () => {
    // ADR-013 §3.5：agent 停下来等答复，答完在原地续跑。
    // 把它判成尸体 = 把一个还在等答复的会话判死。
    const slice = makeSlice(store, 'question-1', 'running', 'agent_question');
    const dead = findDeadSlices([slice]);
    assert.equal(dead.length, 0, '提问回路必须被排除');
  });

  it('没有停机分类的 running 切片不算死切片（它可能真在跑）', () => {
    const slice = makeSlice(store, 'alive-1', 'running', null);
    assert.equal(findDeadSlices([slice]).length, 0);
  });

  it('停机但已经退回 frozen 的切片不算死切片', () => {
    // ADR-047 修好之后，正常停机的切片就已经在 frozen 了 ——
    // 只有「卡在 running」的才是残留。
    const slice = makeSlice(store, 'stalled-frozen', 'frozen', 'environment_failure');
    assert.equal(findDeadSlices([slice]).length, 0);
  });

  it('completed 的切片永远不算死切片', () => {
    const slice = makeSlice(store, 'done-1', 'completed', 'environment_failure');
    assert.equal(findDeadSlices([slice]).length, 0);
  });

  // ─── 清理动作 ────────────────────────────────────────────────────────────

  it('清理把死切片从 running 退回 frozen', async () => {
    await store.write(makeSlice(store, 'reap-1', 'running', 'environment_failure'));

    const results = await reapDeadSlices(store, events, ['reap-1']);

    assert.equal(results.length, 1);
    assert.equal(results[0].reverted, true);
    assert.equal(results[0].from, 'running');
    assert.equal(results[0].to, 'frozen');
    assert.equal((await store.read('reap-1')).state, 'frozen');
  });

  it('清理**保留**停机分类 —— 停机这件事仍然成立', async () => {
    // 与 ADR-047 的 resume() 不同：resume 是「人确认处理完了」，
    // 清理只是「把状态掰回可跑的样子」。清掉分类 = 宣称已经处理好了。
    await store.write(makeSlice(store, 'reap-keep', 'running', 'environment_failure'));

    await reapDeadSlices(store, events, ['reap-keep']);

    const after = await store.read('reap-keep');
    assert.equal(after.state, 'frozen');
    assert.equal(after.stall.class, 'environment_failure', '分类必须保留');
  });

  it('清理写 slice.state.changed 事件，带 reaped 标记（C4）', async () => {
    await store.write(makeSlice(store, 'reap-trace', 'running', 'permission_prompt'));

    await reapDeadSlices(store, events, ['reap-trace']);

    const evts = await events.read('reap-trace');
    const changed = evts.find(
      (e) =>
        e.type === 'slice.state.changed' && (e.payload as Record<string, unknown>).reaped === true,
    );
    assert.ok(changed, '批量清理必须留痕');
    const payload = changed?.payload as Record<string, unknown>;
    assert.equal(payload.from, 'running');
    assert.equal(payload.to, 'frozen');
    assert.equal(payload.previousStallClass, 'permission_prompt');
  });

  it('批量清理：一次处理多片，互不影响', async () => {
    await store.write(makeSlice(store, 'reap-a', 'running', 'environment_failure'));
    await store.write(makeSlice(store, 'reap-b', 'running', 'context_exhaustion'));

    const results = await reapDeadSlices(store, events, ['reap-a', 'reap-b']);

    assert.equal(results.length, 2);
    assert.equal((await store.read('reap-a')).state, 'frozen');
    assert.equal((await store.read('reap-b')).state, 'frozen');
  });

  it('不会误伤正在跑的切片和提问回路', async () => {
    await store.write(makeSlice(store, 'safe-running', 'running', null));
    await store.write(makeSlice(store, 'safe-question', 'running', 'agent_question'));

    const results = await reapDeadSlices(store, events, ['safe-running', 'safe-question']);

    assert.equal(results.length, 0, '这两个都不该被动');
    assert.equal((await store.read('safe-running')).state, 'running');
    assert.equal((await store.read('safe-question')).state, 'running');
  });

  it('找不到的切片跳过，不阻断整批', async () => {
    await store.write(makeSlice(store, 'reap-ok', 'running', 'environment_failure'));

    const results = await reapDeadSlices(store, events, ['reap-ok', 'does-not-exist']);

    assert.equal(results.length, 1, '不存在的切片被跳过，其余照常');
    assert.equal((await store.read('reap-ok')).state, 'frozen');
  });

  it('已完成的切片在批量里也不会被改回 frozen（终态不可逆）', async () => {
    await store.write(makeSlice(store, 'reap-done', 'completed', null));

    const results = await reapDeadSlices(store, events, ['reap-done']);

    assert.equal(results.length, 0);
    assert.equal((await store.read('reap-done')).state, 'completed');
  });
});

// ─── D-30 · 空壳（无停机分类的僵尸 running）────────────────────────────────
//
// 实测（nimrtc）：`zelto run --detach` 之后 CLI 主进程退出，后台监视器
// 跟着被 process.exit() 杀掉 —— agent 早就没了，但没人写收尾，
// 会话/任务文件永远停在 running。这类切片**没有停机分类**，
// 旧判据（findDeadSlices 只认带分类的）永远看不见它们。

describe('D-30 · 空壳切片（running 但无停机分类、现场无人在管）', () => {
  let store: SliceStore;
  let events: EventStream;
  const ROOT = join(tmpdir(), `zelto-orphan-test-${Date.now()}`);
  const SESSIONS = join(ROOT, '.zelto', 'sessions');

  before(async () => {
    await mkdir(join(ROOT, '.zelto', 'slices'), { recursive: true });
    await mkdir(join(ROOT, '.zelto', 'events'), { recursive: true });
    await mkdir(SESSIONS, { recursive: true });
    store = new SliceStore(join(ROOT, '.zelto', 'slices'));
    events = new EventStream(join(ROOT, '.zelto', 'events'));
  });

  after(async () => {
    await rm(ROOT, { recursive: true, force: true });
  });

  async function writeSession(id: string, data: Record<string, unknown>) {
    const { writeFile } = await import('node:fs/promises');
    await writeFile(join(SESSIONS, `claude-agent-${id}.json`), JSON.stringify(data), 'utf-8');
  }

  it('老会话文件没有 pid 也没有心跳 = 空壳（不能因为「没心跳」当它刚起跑）', async () => {
    const slice = makeSlice(store, 'shell-legacy', 'running', null);
    await store.write(slice);
    await writeSession('shell-legacy', {
      sliceId: 'shell-legacy',
      status: 'running',
      output: [],
    });

    const shells = findOrphanShells([slice], ROOT, () => true);
    assert.equal(shells.length, 1);
    assert.equal(shells[0].liveness.state, 'stale');
  });

  it('pid 已死的 running 切片 = 空壳（dead）', async () => {
    const slice = makeSlice(store, 'shell-dead', 'running', null);
    await store.write(slice);
    await writeSession('shell-dead', {
      sliceId: 'shell-dead',
      status: 'running',
      pid: 999999,
      lastActivityAt: new Date().toISOString(),
    });

    const shells = findOrphanShells([slice], ROOT, () => false);
    assert.equal(shells.length, 1);
    assert.equal(shells[0].liveness.state, 'dead');
  });

  it('真正在跑的切片（pid 活着、心跳新鲜）不算空壳', async () => {
    const slice = makeSlice(store, 'shell-alive', 'running', null);
    await store.write(slice);
    await writeSession('shell-alive', {
      sliceId: 'shell-alive',
      status: 'running',
      pid: 4242,
      lastActivityAt: new Date().toISOString(),
    });

    assert.equal(findOrphanShells([slice], ROOT, () => true).length, 0);
  });

  it('带停机分类的归 findDeadSlices 管，不在这里重复报', async () => {
    const slice = makeSlice(store, 'shell-stalled', 'running', 'environment_failure');
    await store.write(slice);
    await writeSession('shell-stalled', { sliceId: 'shell-stalled', status: 'running' });

    assert.equal(findOrphanShells([slice], ROOT, () => true).length, 0);
  });

  it('清理需要显式 opt-in —— 不传 includeOrphans 时空壳不动', async () => {
    await store.write(makeSlice(store, 'shell-noopt', 'running', null));
    await writeSession('shell-noopt', { sliceId: 'shell-noopt', status: 'running' });

    const results = await reapDeadSlices(store, events, ['shell-noopt']);
    assert.equal(results.length, 0);
    assert.equal((await store.read('shell-noopt')).state, 'running');
  });

  it('显式 opt-in 后空壳退回 frozen，事件里标 orphanShell', async () => {
    await store.write(makeSlice(store, 'shell-reap', 'running', null));
    await writeSession('shell-reap', { sliceId: 'shell-reap', status: 'running' });

    const results = await reapDeadSlices(store, events, ['shell-reap'], {
      includeOrphans: { projectRoot: ROOT, isProcessAlive: () => true },
    });

    assert.equal(results.length, 1);
    assert.equal(results[0].stallClass, 'orphan_shell');
    assert.equal((await store.read('shell-reap')).state, 'frozen');
    const evt = (await events.read('shell-reap')).find(
      (e) =>
        e.type === 'slice.state.changed' &&
        (e.payload as Record<string, unknown>).orphanShell === true,
    );
    assert.ok(evt, '空壳清理必须留痕');
  });

  it('opt-in 也不能误伤真正在跑的切片（判据在清理时重算，不信列表）', async () => {
    await store.write(makeSlice(store, 'shell-live-2', 'running', null));
    await writeSession('shell-live-2', {
      sliceId: 'shell-live-2',
      status: 'running',
      pid: 4242,
      lastActivityAt: new Date().toISOString(),
    });

    const results = await reapDeadSlices(store, events, ['shell-live-2'], {
      includeOrphans: { projectRoot: ROOT, isProcessAlive: () => true },
    });

    assert.equal(results.length, 0);
    assert.equal((await store.read('shell-live-2')).state, 'running');
  });

  // ─── ADR-124 · 两个目录合并判定 ──────────────────────────────────────────
  //
  // 实测（nimrtc-v14 v4-d5-audio-dtx，2026-11-26）：监督进程无收尾死亡后，
  // 任务文件停在 running（有 lastActivityAt、有 supervisorPid，但没有 pid），
  // 会话文件被覆盖写成 0 字节。旧判据「会话优先、读到一条就收工」读会话
  // 目录得 null → 退到任务目录 → 看到 running 记录 → 判 active → 看不见这片。

  it('会话文件为空、任务文件是没人管的 running 记录 = 空壳（ADR-124）', async () => {
    const { writeFile } = await import('node:fs/promises');
    await mkdir(join(ROOT, '.zelto', 'tasks'), { recursive: true });
    const slice = makeSlice(store, 'shell-two-dirs', 'running', null);
    await store.write(slice);
    // 会话文件 0 字节（覆盖写被中断的现场）
    await writeFile(join(SESSIONS, 'claude-agent-shell-two-dirs.json'), '', 'utf-8');
    // 任务文件：running、两小时没动、有 supervisorPid 但没有 pid
    await writeFile(
      join(ROOT, '.zelto', 'tasks', 'task-shell-two-dirs.json'),
      JSON.stringify({
        taskId: 'task-shell-two-dirs',
        sliceId: 'shell-two-dirs',
        status: 'running',
        startedAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
        lastActivityAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
        supervisorPid: 999999,
      }),
      'utf-8',
    );

    const shells = findOrphanShells([slice], ROOT, () => false);
    assert.equal(shells.length, 1, '两个目录合并看：任务文件里的 running 记录没人管 = 空壳');
    assert.equal(shells[0].liveness.state, 'stale');
    assert.match(shells[0].liveness.reason, /没有人在管/);
  });

  it('会话文件判 dead、任务文件里还有一条新鲜的 running = **不是**空壳（宁可漏不可误）', async () => {
    const { writeFile } = await import('node:fs/promises');
    await mkdir(join(ROOT, '.zelto', 'tasks'), { recursive: true });
    const slice = makeSlice(store, 'shell-mixed', 'running', null);
    await store.write(slice);
    await writeSession('shell-mixed', {
      sliceId: 'shell-mixed',
      status: 'running',
      pid: 999999,
      lastActivityAt: new Date().toISOString(),
    });
    await writeFile(
      join(ROOT, '.zelto', 'tasks', 'task-shell-mixed.json'),
      JSON.stringify({
        taskId: 'task-shell-mixed',
        sliceId: 'shell-mixed',
        status: 'running',
        startedAt: new Date().toISOString(),
        lastActivityAt: new Date().toISOString(),
        pid: 4242,
      }),
      'utf-8',
    );

    assert.equal(
      findOrphanShells([slice], ROOT, () => true).length,
      0,
      '任何一条记录看起来还活着，这片就不动',
    );
  });
});
