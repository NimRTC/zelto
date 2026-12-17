// admit 的写集比对集合：从「只看 running」扩到「活跃片 + 仍生效的预约」
//
// 为什么要有这组用例：准入是一接一个发生的，`startRun` 在后面。
// 只按状态看的话,同一批里的兄弟切片在彼此准入时都还是 frozen，互相看不见；
// 预约与状态之间也有窗口。这两处漏判都会让两个 agent 同时改同一批文件。
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { EventStream } from '../src/core/events/stream.js';
import type { PolicyConfig } from '../src/core/policy/types.js';
import { Scheduler } from '../src/core/sched/engine.js';
import { ReservationStore } from '../src/core/sched/reservation.js';
import { SliceStore } from '../src/core/slice/store.js';

const TEST_DIR = join(tmpdir(), `zelto-admit-active-${Date.now()}`);
const SLICES_DIR = join(TEST_DIR, 'slices');
const EVENTS_DIR = join(TEST_DIR, 'events');
const LOCKS_DIR = join(TEST_DIR, '.zelto', 'locks');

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

/** 造一个已冻结、还没开跑的切片 */
async function frozenSlice(
  store: SliceStore,
  id: string,
  writes: string[],
  extra: { baseline?: boolean } = {},
): Promise<void> {
  const slice = store.create(id, `Slice ${id}`, {
    writes,
    trace: { requirements: [`R1: ${id} 的需求出处`], contracts: [], tests: [] },
    ...(extra.baseline ? { baseline: true } : {}),
  });
  slice.state = 'frozen';
  slice.spec.frozenHash = `hash-${id}`;
  slice.spec.frozenAt = new Date().toISOString();
  await store.write(slice);
}

describe('Scheduler.admit — 活跃写集比对', () => {
  let store: SliceStore;
  let events: EventStream;
  let scheduler: Scheduler;

  before(async () => {
    await mkdir(SLICES_DIR, { recursive: true });
    await mkdir(EVENTS_DIR, { recursive: true });
    await mkdir(LOCKS_DIR, { recursive: true });
    store = new SliceStore(SLICES_DIR);
    events = new EventStream(EVENTS_DIR);
    scheduler = new Scheduler(store, events, samplePolicy, TEST_DIR);
  });

  after(async () => {
    await rm(TEST_DIR, { recursive: true, force: true });
  });

  it('alongside：同批冻结兄弟片占着写集时拦下', async () => {
    await frozenSlice(store, 'batch-a', ['src/core/types.ts']);
    await frozenSlice(store, 'batch-b', ['src/core/types.ts']);

    // 不带 alongside：两片都还是 frozen，按状态互相看不见
    const alone = await scheduler.admit('batch-b');
    assert.equal(alone.decision, 'admitted', '只按状态时确实看不见同批兄弟片');

    const result = await scheduler.admit('batch-b', 'zelto', { alongside: ['batch-a'] });
    assert.equal(result.decision, 'blocked');
    assert.ok(result.blockedBy.includes('batch-a'));
  });

  it('alongside：非重叠写集照常放行', async () => {
    await frozenSlice(store, 'batch-c', ['src/feature-c/**']);
    await frozenSlice(store, 'batch-d', ['src/feature-d/**']);

    const result = await scheduler.admit('batch-d', 'zelto', { alongside: ['batch-c'] });
    assert.equal(result.decision, 'admitted');
    assert.deepEqual(result.blockedBy, []);
  });

  it('alongside：基线片不占写集', async () => {
    await frozenSlice(store, 'baseline-x', ['src/core/types.ts'], { baseline: true });
    await frozenSlice(store, 'after-baseline', ['src/core/types.ts']);

    const result = await scheduler.admit('after-baseline', 'zelto', { alongside: ['baseline-x'] });
    assert.equal(result.decision, 'admitted', '基线片只描述现状、不写新代码');
  });

  it('considerReservations：仍生效的预约占着写集', async () => {
    await frozenSlice(store, 'resv-holder', ['src/core/types.ts']);
    await frozenSlice(store, 'resv-next', ['src/core/types.ts']);

    const reservations = new ReservationStore(LOCKS_DIR);
    await reservations.acquire('resv-holder', {
      writes: ['src/core/types.ts'],
      projectRoot: TEST_DIR,
    });

    const without = await scheduler.admit('resv-next');
    assert.equal(without.decision, 'admitted', '不读预约时看不见它');

    const withResv = await scheduler.admit('resv-next', 'zelto', { considerReservations: true });
    assert.equal(withResv.decision, 'blocked');
    assert.ok(withResv.blockedBy.includes('resv-holder'));

    await reservations.release('resv-holder');
  });

  it('considerReservations：持有者已死的预约不挡人', async () => {
    await frozenSlice(store, 'dead-holder', ['src/core/types.ts']);
    await frozenSlice(store, 'dead-next', ['src/core/types.ts']);

    // 手写一份「进程早就不在了」的预约（不经过 acquire，避免写进自己的 pid）
    await writeFile(
      join(LOCKS_DIR, 'dead-holder.json'),
      JSON.stringify({
        sliceId: 'dead-holder',
        writes: ['src/core/types.ts'],
        worktree: null,
        projectRoot: TEST_DIR,
        acquiredAt: new Date().toISOString(),
        releasedAt: null,
        pid: 999_999_999,
      }),
      'utf-8',
    );

    const result = await scheduler.admit('dead-next', 'zelto', { considerReservations: true });
    assert.equal(result.decision, 'admitted', '死进程的预约不该再堵队列');
  });

  it('considerReservations：切片早已完成的遗留预约不挡人', async () => {
    await frozenSlice(store, 'done-holder', ['src/core/types.ts']);
    await frozenSlice(store, 'done-next', ['src/core/types.ts']);

    const done = await store.read('done-holder');
    done.state = 'completed';
    await store.write(done);

    const reservations = new ReservationStore(LOCKS_DIR);
    await reservations.acquire('done-holder', {
      writes: ['src/core/types.ts'],
      projectRoot: TEST_DIR,
    });

    const result = await scheduler.admit('done-next', 'zelto', { considerReservations: true });
    assert.equal(result.decision, 'admitted', '只补 frozen 的预约，历史遗留不算占用');

    await reservations.release('done-holder');
  });

  it('blocked 的理由说清楚：哪一片、哪条路径、怎么办', async () => {
    await frozenSlice(store, 'why-a', ['src/core/types.ts']);
    await frozenSlice(store, 'why-b', ['src/core/types.ts']);

    const result = await scheduler.admit('why-b', 'zelto', { alongside: ['why-a'] });
    assert.equal(result.decision, 'blocked');
    const reason = result.reason ?? '';
    assert.ok(reason.includes('why-a'), `理由要点名冲突方，实际：${reason}`);
    assert.ok(reason.includes('src/core/types.ts'), `理由要给具体路径，实际：${reason}`);
    assert.ok(/排队串行|调整本片写集/.test(reason), `理由要给下一步，实际：${reason}`);
  });

  it('blocked 事件里带上 blockingPaths', async () => {
    await frozenSlice(store, 'evt-a', ['src/core/types.ts']);
    await frozenSlice(store, 'evt-b', ['src/core/types.ts']);

    await scheduler.admit('evt-b', 'zelto', { alongside: ['evt-a'] });

    const evts = await events.read('evt-b');
    const blocked = evts.filter((e) => e.type === 'sched.blocked').at(-1);
    assert.ok(blocked, '应当留下 sched.blocked 事件');
    const paths = blocked.payload.blockingPaths as string[];
    assert.ok(
      paths.includes('src/core/types.ts'),
      `事件应带阻塞路径，实际：${JSON.stringify(paths)}`,
    );
  });
});
