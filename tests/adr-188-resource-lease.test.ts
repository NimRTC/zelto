// ADR-188 资源租约 —— 取得 / 判定 / 回收的判据
//
// 这组用例守的是「**不回收到不该回收的**」这条底线，而不是「回收功能能跑」。
// 误收一份别人正在用的租约（一台正在跑 UI 测试的模拟器、一个正在写入的构建目录）
// 比多留一条脏记录坏得多，所以每条「不回收」的分支都要有用例钉住：
//   - 跨机租约判不了 → 不动；
//   - pid 还活 → 不动（哪怕心跳过期）；
//   - 读坏的 JSON → 不动；
// 只有「pid 确死」才动，且回收要留下 `reclaimed` 凭据。

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import {
  acquireLease,
  BUILD_READERS_DIR,
  heartbeatLease,
  isHeartbeatOverdue,
  judgeLease,
  judgeStore,
  LEASE_DIR,
  LeaseStore,
  leaseFileName,
  reclaimBuildReaders,
  reclaimLeases,
  releaseLease,
  scanBuildReaders,
} from '../src/core/lease/index.js';

/** 一定不存在的 pid（超出各平台 pid 上限）。 */
const DEAD_PID = 2_147_483_647;
const HOST = 'test-host';

let root: string;

before(() => {
  root = mkdtempSync(join(tmpdir(), 'zelto-lease-'));
});

after(() => {
  rmSync(root, { recursive: true, force: true });
});

function freshStore(name: string): LeaseStore {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  return new LeaseStore(dir);
}

describe('租约落盘', () => {
  it('写入后能原样读回', () => {
    const store = freshStore('roundtrip');
    const result = acquireLease(store, {
      key: 'device:apple-tv-1',
      kind: 'device',
      hostname: HOST,
    });
    assert.equal(result.ok, true);
    const loaded = store.get('device:apple-tv-1');
    assert.ok(loaded);
    assert.equal(loaded.kind, 'device');
    assert.equal(loaded.owner.hostname, HOST);
    assert.equal(loaded.releasedAt, null);
  });

  it('键带路径分隔符也不会写到目录之外', () => {
    const store = freshStore('escape');
    acquireLease(store, { key: '../../etc/passwd', hostname: HOST });
    const files = readdirSync(store.root);
    assert.equal(files.length, 1);
    assert.ok(
      !files[0]?.includes('/') && !files[0]?.includes('\\'),
      `文件名不该带分隔符：${files[0]}`,
    );
    // 文件确实落在租约目录里
    assert.ok(existsSync(join(store.root, files[0] ?? '')));
  });

  it('归一化后会撞名的两个键不会互相覆盖', () => {
    const store = freshStore('collision');
    acquireLease(store, { key: 'dev/a', hostname: HOST });
    acquireLease(store, { key: 'dev_a', hostname: HOST });
    assert.equal(store.list().length, 2, '两个不同的键必须各占一份租约');
    assert.notEqual(leaseFileName('dev/a'), leaseFileName('dev_a'));
  });

  it('读坏的 JSON 不静默消失，标成 unreadable', () => {
    const store = freshStore('corrupt');
    mkdirSync(store.root, { recursive: true });
    writeFileSync(join(store.root, 'broken-000000000000.json'), '{ not json', 'utf-8');
    const judged = judgeStore(store.readAll(), { hostname: HOST });
    assert.equal(judged.length, 1);
    assert.equal(judged[0]?.status, 'unreadable');
    assert.equal(judged[0]?.reclaimable, false);
  });
});

describe('租约判定', () => {
  const base = (over: Partial<Parameters<typeof judgeLease>[0]> = {}) => ({
    version: 1 as const,
    key: 'device:iphone-1',
    kind: 'device',
    owner: { pid: process.pid, hostname: HOST },
    acquiredAt: '2026-12-27T00:00:00.000Z',
    heartbeatAt: '2026-12-27T00:00:00.000Z',
    ttlSec: 0,
    releasedAt: null,
    ...over,
  });

  it('pid 活着 = active，不可回收', () => {
    const judged = judgeLease(base(), { hostname: HOST });
    assert.equal(judged.status, 'active');
    assert.equal(judged.reclaimable, false);
  });

  it('pid 死了 = stale，可回收', () => {
    const judged = judgeLease(base({ owner: { pid: DEAD_PID, hostname: HOST } }), {
      hostname: HOST,
    });
    assert.equal(judged.status, 'stale');
    assert.equal(judged.reclaimable, true);
  });

  it('agentPid 还活着也算活着（包装进程先退的情形）', () => {
    const judged = judgeLease(
      base({ owner: { pid: DEAD_PID, agentPid: process.pid, hostname: HOST } }),
      { hostname: HOST },
    );
    assert.equal(judged.status, 'active');
  });

  it('跨机租约判不了，一律不回收', () => {
    const judged = judgeLease(base({ owner: { pid: DEAD_PID, hostname: 'other-mac' } }), {
      hostname: HOST,
    });
    assert.equal(judged.status, 'unprobeable');
    assert.equal(judged.reclaimable, false);
  });

  it('主机名只差大小写仍算本机（os.hostname 与 COMPUTERNAME 不一致的真实现场）', () => {
    const judged = judgeLease(base({ owner: { pid: DEAD_PID, hostname: HOST.toUpperCase() } }), {
      hostname: HOST.toLowerCase(),
    });
    assert.equal(judged.status, 'stale');
    assert.equal(judged.reclaimable, true);
  });

  it('已释放 / 已回收的租约不再算占用', () => {
    const released = judgeLease(base({ releasedAt: '2026-12-27T01:00:00.000Z' }), {
      hostname: HOST,
    });
    assert.equal(released.status, 'released');
    const reclaimed = judgeLease(
      base({ reclaimed: { at: '2026-12-27T01:00:00.000Z', by: 'cli', reason: 'stale' } }),
      { hostname: HOST },
    );
    assert.equal(reclaimed.status, 'reclaimed');
  });

  it('心跳过期但 pid 还活着：仍算 active，默认不回收', () => {
    const now = new Date('2026-12-27T10:00:00.000Z');
    const lease = base({ ttlSec: 60, heartbeatAt: '2026-12-27T08:00:00.000Z' });
    assert.equal(isHeartbeatOverdue(lease, now), true);
    const judged = judgeLease(lease, { hostname: HOST, now });
    assert.equal(judged.status, 'active');
    assert.equal(judged.reclaimable, false);
  });
});

describe('取得与释放', () => {
  it('被活人占着时拿不到，并说清是谁', () => {
    const store = freshStore('conflict');
    acquireLease(store, { key: 'build:repo', kind: 'build', hostname: HOST });
    const second = acquireLease(store, { key: 'build:repo', hostname: HOST, label: 'window-2' });
    assert.equal(second.ok, false);
    assert.equal(second.conflict?.status, 'active');
    assert.match(second.conflict?.reason ?? '', /持有中/);
  });

  it('--force 能抢，但记录里换成新持有者', () => {
    const store = freshStore('force');
    acquireLease(store, { key: 'build:repo', hostname: HOST });
    const taken = acquireLease(store, {
      key: 'build:repo',
      hostname: HOST,
      force: true,
      label: 'window-2',
    });
    assert.equal(taken.ok, true);
    assert.equal(store.get('build:repo')?.owner.label, 'window-2');
  });

  it('崩溃遗留的 stale 租约可被直接接管', () => {
    const store = freshStore('takeover');
    acquireLease(store, { key: 'build:repo', hostname: HOST, pid: DEAD_PID });
    const taken = acquireLease(store, { key: 'build:repo', hostname: HOST });
    assert.equal(taken.ok, true);
    assert.equal(taken.replaced, 'stale');
  });

  it('释放写 releasedAt，不再算占用', () => {
    const store = freshStore('release');
    acquireLease(store, { key: 'device:tv', hostname: HOST });
    const released = releaseLease(store, 'device:tv', new Date('2026-12-27T02:00:00.000Z'));
    assert.equal(released?.releasedAt, '2026-12-27T02:00:00.000Z');
    assert.equal(
      judgeLease(released as NonNullable<typeof released>, { hostname: HOST }).status,
      'released',
    );
  });

  it('被回收的租约不会被心跳复活', () => {
    const store = freshStore('heartbeat-reclaimed');
    acquireLease(store, { key: 'device:tv', hostname: HOST });
    reclaimLeases(store, { by: 'cli', hostname: HOST });
    // 上面这份是活人持有 → 不该被收
    assert.equal(heartbeatLease(store, 'device:tv', { hostname: HOST }) !== null, true);

    acquireLease(store, { key: 'device:tv2', hostname: HOST, pid: DEAD_PID });
    reclaimLeases(store, { by: 'cli', hostname: HOST });
    assert.equal(heartbeatLease(store, 'device:tv2', { hostname: HOST }), null);
  });
});

describe('回收', () => {
  it('只收确死的，活着的原样保留', () => {
    const store = freshStore('reclaim-mixed');
    acquireLease(store, { key: 'device:alive', hostname: HOST });
    acquireLease(store, { key: 'device:dead', hostname: HOST, pid: DEAD_PID });
    acquireLease(store, { key: 'device:remote', hostname: 'other-mac', pid: DEAD_PID });

    const entries = reclaimLeases(store, { by: 'cli', hostname: HOST });
    const byKey = new Map(entries.map((e) => [e.key, e]));
    assert.equal(byKey.get('device:dead')?.action, 'reclaimed');
    assert.equal(byKey.get('device:alive')?.action, 'skipped');
    assert.equal(byKey.get('device:remote')?.action, 'skipped');

    assert.ok(store.get('device:dead')?.reclaimed, '回收必须留下凭据');
    assert.equal(store.get('device:alive')?.reclaimed, undefined);
  });

  it('--dry-run 不改盘', () => {
    const store = freshStore('reclaim-dry');
    acquireLease(store, { key: 'device:dead', hostname: HOST, pid: DEAD_PID });
    const entries = reclaimLeases(store, { by: 'cli', hostname: HOST, dryRun: true });
    assert.equal(entries[0]?.action, 'reclaimed');
    assert.equal(store.get('device:dead')?.reclaimed, undefined, '演练不该写盘');
  });

  it('--force 才收「活着但心跳过期」的', () => {
    const store = freshStore('reclaim-force');
    acquireLease(store, { key: 'device:hung', hostname: HOST, ttlSec: 60 });
    const now = new Date(Date.now() + 3_600_000);
    const withoutForce = reclaimLeases(store, { by: 'cli', hostname: HOST, now });
    assert.equal(withoutForce[0]?.action, 'skipped');
    const withForce = reclaimLeases(store, { by: 'cli', hostname: HOST, now, force: true });
    assert.equal(withForce[0]?.action, 'reclaimed');
    assert.match(store.get('device:hung')?.reclaimed?.reason ?? '', /--force/);
  });
});

describe('构建读者租约（外来格式）', () => {
  function seedReaders(name: string, files: Record<string, unknown>): string {
    const projectRoot = join(root, name);
    const dir = join(projectRoot, BUILD_READERS_DIR);
    mkdirSync(dir, { recursive: true });
    for (const [file, body] of Object.entries(files)) {
      writeFileSync(
        join(dir, file),
        typeof body === 'string' ? body : JSON.stringify(body),
        'utf-8',
      );
    }
    return projectRoot;
  }

  it('死掉的读者判 stale，活着的判 active', () => {
    const projectRoot = seedReaders('readers-scan', {
      'reader-1.json': { pid: DEAD_PID, hostname: HOST, label: 'npm test' },
      'reader-2.json': { pid: process.pid, hostname: HOST, label: 'pnpm build' },
    });
    const readers = scanBuildReaders(projectRoot, { hostname: HOST });
    assert.equal(readers.length, 2);
    assert.equal(readers.find((r) => r.file.endsWith('reader-1.json'))?.status, 'stale');
    assert.equal(readers.find((r) => r.file.endsWith('reader-2.json'))?.status, 'active');
  });

  it('只删死读者的文件，活着的和跨机的一律留着', () => {
    const projectRoot = seedReaders('readers-reclaim', {
      'reader-dead.json': { pid: DEAD_PID, hostname: HOST },
      'reader-alive.json': { pid: process.pid, hostname: HOST },
      'reader-remote.json': { pid: DEAD_PID, hostname: 'other-mac' },
      'reader-broken.json': 'not json',
    });
    const entries = reclaimBuildReaders(projectRoot, { hostname: HOST });
    const dir = join(projectRoot, BUILD_READERS_DIR);
    const left = readdirSync(dir).sort();
    assert.deepEqual(left, ['reader-alive.json', 'reader-broken.json', 'reader-remote.json']);
    assert.equal(entries.filter((e) => e.action === 'deleted').length, 1);
  });

  it('读者主机名只差大小写仍判本机，死读者照删', () => {
    const projectRoot = seedReaders('readers-host-case', {
      'reader-case.json': { pid: DEAD_PID, hostname: HOST.toUpperCase() },
    });
    const entries = reclaimBuildReaders(projectRoot, { hostname: HOST });
    assert.equal(entries[0]?.action, 'deleted');
  });

  it('没有读者目录时是空结果，不是报错', () => {
    const empty = join(root, 'readers-none');
    mkdirSync(empty, { recursive: true });
    assert.deepEqual(scanBuildReaders(empty, { hostname: HOST }), []);
    assert.deepEqual(reclaimBuildReaders(empty, { hostname: HOST }), []);
  });
});

describe('目录约定', () => {
  it('租约目录固定在 .zelto/leases', () => {
    assert.equal(LEASE_DIR, join('.zelto', 'leases'));
  });
});
