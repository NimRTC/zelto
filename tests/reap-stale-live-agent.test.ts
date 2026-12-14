// Issue 1/2/3 回归：stale 活进程不误杀、预约认真 agent pid、set 同步预约。
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { EventStream } from '../src/core/events/stream.js';
import {
  agentProcessAliveFor,
  ReservationStore,
  reapStaleReservations,
} from '../src/core/sched/index.js';
import { SliceStore } from '../src/core/slice/store.js';
import { reapDeadSlices } from '../src/core/stall/index.js';

const ROOT = join(
  tmpdir(),
  `zelto-reap-stale-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
);
const SLICES = join(ROOT, '.zelto', 'slices');
const EVENTS = join(ROOT, '.zelto', 'events');
const SESSIONS = join(ROOT, '.zelto', 'sessions');
const store = new SliceStore(SLICES);
const events = new EventStream(EVENTS);

function makeSlice(id: string) {
  const s = store.create(id, `Slice ${id}`, {
    writes: [`src/${id}/**`],
    trace: { requirements: [`R-${id}`], contracts: [], tests: [] },
  });
  s.state = 'running';
  s.stall.class = null;
  return s;
}

describe('Issue1: stale 活 agent 默认不 reap，--force 标记 orphaned', () => {
  before(async () => {
    await mkdir(SLICES, { recursive: true });
    await mkdir(EVENTS, { recursive: true });
    await mkdir(SESSIONS, { recursive: true });
  });
  after(async () => {
    await rm(ROOT, { recursive: true, force: true });
  });

  async function staleAlive(id: string) {
    await store.write(makeSlice(id));
    await writeFile(
      join(SESSIONS, `claude-agent-${id}.json`),
      JSON.stringify({
        sliceId: id,
        status: 'running',
        pid: 13056,
        agentPid: 21880,
        lastActivityAt: new Date(Date.now() - 600_000).toISOString(),
      }),
      'utf-8',
    );
  }

  it('无 force 时不动（进程存活）', async () => {
    await staleAlive('i1-skip');
    const r = await reapDeadSlices(store, events, ['i1-skip'], {
      includeOrphans: { projectRoot: ROOT, isProcessAlive: () => true },
    });
    assert.equal(r.length, 0);
    assert.equal((await store.read('i1-skip')).state, 'running');
  });

  it('force 时退回 frozen 且标 orphaned（非 failed）', async () => {
    await staleAlive('i1-force');
    const r = await reapDeadSlices(store, events, ['i1-force'], {
      force: true,
      includeOrphans: { projectRoot: ROOT, isProcessAlive: () => true },
    });
    assert.equal(r.length, 1);
    assert.equal(r[0].orphaned, true);
    assert.equal(r[0].agentPid, 21880);
    assert.equal((await store.read('i1-force')).state, 'frozen');
    const ev = (await events.read('i1-force')).find(
      (e) =>
        e.type === 'slice.state.changed' &&
        (e.payload as Record<string, unknown>).orphaned === true,
    );
    assert.ok(ev, 'orphaned 须留痕');
  });
});

describe('Issue2: 预约回收认 agentPid', () => {
  it('包装进程死了但 agent 活着 → 不回收', () => {
    const alive = agentProcessAliveFor(
      { sliceId: 'x', pid: 13056, agentPid: 21880, projectRoot: ROOT },
      (pid) => pid === 21880,
    );
    assert.equal(alive, true);
  });

  it('agentPid 死了即使包装活着 → 确认已死', () => {
    const alive = agentProcessAliveFor(
      { sliceId: 'x', pid: 13056, agentPid: 21880, projectRoot: ROOT },
      (pid) => pid === 13056,
    );
    assert.equal(alive, false);
  });

  it('老预约无 agentPid 时从会话记录反查', async () => {
    const dir = join(tmpdir(), `zelto-res-lookup-${Date.now()}`);
    await mkdir(join(dir, '.zelto', 'sessions'), { recursive: true });
    await writeFile(
      join(dir, '.zelto', 'sessions', 's.json'),
      JSON.stringify({ sliceId: 'rec-slice', status: 'running', pid: 111, agentPid: 222 }),
      'utf-8',
    );
    try {
      const alive = agentProcessAliveFor(
        { sliceId: 'rec-slice', pid: 111, projectRoot: dir },
        (pid) => pid === 222,
      );
      assert.equal(alive, true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('attachAgentPid 后 reapStaleReservations 不误放活预约', async () => {
    const dir = join(tmpdir(), `zelto-res-attach-${Date.now()}`);
    const rs = new ReservationStore(join(dir, 'locks'));
    try {
      await rs.acquire('live-slice', { writes: ['a/**'], projectRoot: dir });
      assert.equal(await rs.attachAgentPid('live-slice', 21880), true);
      const reaped = await reapStaleReservations(rs, {
        isProcessAlive: (pid) => pid === 21880,
      });
      assert.deepEqual(reaped, []);
      assert.equal((await rs.read('live-slice'))?.releasedAt, null);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('Issue3: set writes 同步预约（updateWrites）', () => {
  it('生效预约的 writes 被刷新；已释放预约不复活', async () => {
    const dir = join(tmpdir(), `zelto-set-sync-${Date.now()}`);
    const rs = new ReservationStore(join(dir, 'locks'));
    try {
      await rs.acquire('sync-slice', { writes: ['old/**'], projectRoot: dir });
      assert.equal(await rs.updateWrites('sync-slice', ['old/**', 'new/**']), true);
      assert.deepEqual((await rs.read('sync-slice'))?.writes, ['old/**', 'new/**']);
      await rs.release('sync-slice');
      assert.equal(await rs.updateWrites('sync-slice', ['x/**']), false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
