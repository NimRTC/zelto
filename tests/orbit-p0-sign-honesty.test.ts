// Slice orbit-p0-sign-honesty —— 签字诚实边界与锚点（ADR-186）
//
// 覆盖验收标准 3–6（N2 / N3 / N1 的通道标记落点）：
//   AC3  签字哈希三元组落盘：请求 + 批准后，签字 JSON 与 sign.approved 事件
//        同时含 frozenHash / boundaryHash / acceptanceDigest，且与冻结基线逐字相等
//   AC4  三元组位移 → deriveSignStale 投影派生 STALE，不抹历史事件、不写新事件（C4）
//   AC5  携带 acting-session 标记的批准一律拒绝：pending 保持、事件流 0 新增、
//        不写 sign.approved（ADR-186 选项 B：0 新增事件 + 明确拒绝理由）
//   AC6  通道标记写入事件 actor：owner-cli 批准 → sign.approved 事件 actor === 'owner-cli'
// 外加两个实现要点护栏：
//   批准时锚点位移 → 拒绝批准（不静默顺延）
//   fail closed：空通道 → 抛错、事件零新增

import assert from 'node:assert/strict';
import { mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { EventStream } from '../src/core/events/stream.js';
import { deriveSignStale, isActingSessionActor, SignManager } from '../src/core/gate/sign.js';
import { SliceStore } from '../src/core/slice/store.js';

const TEST_DIR = join(tmpdir(), `zelto-sign-honesty-${Date.now()}`);
const EVENTS_DIR = join(TEST_DIR, 'events');
const SLICES_DIR = join(TEST_DIR, 'slices');

describe('SignManager honesty boundary & anchors (orbit-p0-sign-honesty)', () => {
  let events: EventStream;
  let store: SliceStore;
  let manager: SignManager;

  before(async () => {
    await mkdir(EVENTS_DIR, { recursive: true });
    await mkdir(SLICES_DIR, { recursive: true });
    events = new EventStream(EVENTS_DIR);
    store = new SliceStore(SLICES_DIR);
    manager = new SignManager(TEST_DIR, events, store);
  });

  after(async () => {
    await rm(TEST_DIR, { recursive: true, force: true });
  });

  /** 建一片已冻结、三条哈希齐全的切片。 */
  async function writeFrozenSlice(
    id: string,
    title: string,
    hashes: { frozenHash: string; boundaryHash: string; acceptanceDigest: string },
  ) {
    const slice = store.create(id, title);
    slice.state = 'frozen';
    slice.spec.frozenHash = hashes.frozenHash;
    slice.spec.boundaryHash = hashes.boundaryHash;
    slice.spec.acceptanceDigest = hashes.acceptanceDigest;
    slice.spec.frozenAt = new Date().toISOString();
    await store.write(slice);
    return slice;
  }

  function currentAnchorsOf(sliceId: string) {
    return store.read(sliceId).then((s) => ({
      frozenHash: s.spec.frozenHash ?? null,
      boundaryHash: s.spec.boundaryHash ?? null,
      acceptanceDigest: s.spec.acceptanceDigest ?? null,
    }));
  }

  it('AC3：签字哈希三元组落盘 —— JSON 文件与 sign.approved 事件同时含三元组，与冻结基线逐字相等', async () => {
    await writeFrozenSlice('ac3-anchor', 'AC3 Anchor', {
      frozenHash: 'sha256:frozen',
      boundaryHash: 'sha256:boundary',
      acceptanceDigest: 'sha256:acceptance',
    });

    const req = await manager.request('ac3-anchor', 'agent');
    assert.ok(req.anchors, '请求必须携带锚点三元组');
    assert.deepEqual(req.anchors, {
      frozenHash: 'sha256:frozen',
      boundaryHash: 'sha256:boundary',
      acceptanceDigest: 'sha256:acceptance',
    });

    const approved = await manager.approve(req.id, 'owner-cli', 'Looks good');
    assert.equal(approved.status, 'approved');

    // 签字 JSON 文件（重读磁盘，不是内存对象）
    const onDisk = await manager.get(req.id);
    assert.deepEqual(onDisk.anchors, {
      frozenHash: 'sha256:frozen',
      boundaryHash: 'sha256:boundary',
      acceptanceDigest: 'sha256:acceptance',
    });

    // sign.approved 事件 payload
    const evts = await events.read('ac3-anchor');
    const approvedEvt = evts.find((e) => e.type === 'sign.approved');
    assert.ok(approvedEvt, '必须有 sign.approved 事件');
    assert.deepEqual(approvedEvt.payload.anchors, {
      frozenHash: 'sha256:frozen',
      boundaryHash: 'sha256:boundary',
      acceptanceDigest: 'sha256:acceptance',
    });
  });

  it('AC4：三元组位移 → deriveSignStale 投影派生 STALE，不抹历史事件、不写新事件（C4）', async () => {
    await writeFrozenSlice('ac4-stale', 'AC4 Stale', {
      frozenHash: 'sha256:frozen',
      boundaryHash: 'sha256:boundary',
      acceptanceDigest: 'sha256:acceptance',
    });

    const req = await manager.request('ac4-stale', 'agent');
    await manager.approve(req.id, 'owner-cli', 'ok');

    const before = await events.read('ac4-stale');
    const approvedBefore = before.filter((e) => e.type === 'sign.approved').length;
    assert.equal(approvedBefore, 1);

    // 签字完成后，验收摘要被重锚 —— 哈希位移
    const slice = await store.read('ac4-stale');
    slice.spec.acceptanceDigest = 'sha256:acceptance-v2';
    await store.write(slice);

    const stale = deriveSignStale(req.anchors, await currentAnchorsOf('ac4-stale'));
    assert.equal(stale, true, 'acceptanceDigest 位移后投影必须派生 STALE');

    // 不抹历史（C4 append-only）、不写新的 approval 事件
    const after = await events.read('ac4-stale');
    assert.equal(after.length, before.length, '事件条数必须不变（append-only）');
    assert.equal(after.filter((e) => e.type === 'sign.approved').length, approvedBefore);
    assert.ok(
      after.some((e) => e.type === 'sign.approved'),
      '旧 sign.approved 事件仍在事件流中',
    );
  });

  it('AC5：携带 acting-session 标记的批准一律拒绝 —— pending 保持、事件流 0 新增、不写 sign.approved', async () => {
    await writeFrozenSlice('ac5-session', 'AC5 Session', {
      frozenHash: 'sha256:frozen',
      boundaryHash: 'sha256:boundary',
      acceptanceDigest: 'sha256:acceptance',
    });

    const req = await manager.request('ac5-session', 'agent');
    const before = await events.read('ac5-session');

    await assert.rejects(() => manager.approve(req.id, 'session:abc123'), /acting-session/);
    await assert.rejects(() => manager.approve(req.id, 'acting-session:*'), /acting-session/);

    const stillPending = await manager.get(req.id);
    assert.equal(stillPending.status, 'pending', '签字文件必须保持 pending');

    const after = await events.read('ac5-session');
    assert.equal(after.length, before.length, '拒绝不得新增任何事件（ADR-186 选项 B）');
    assert.ok(!after.some((e) => e.type === 'sign.approved'), '拒绝不得写 sign.approved');
  });

  it('AC6：通道标记写入事件 actor —— owner-cli 批准的事件 actor 与通道一致', async () => {
    await writeFrozenSlice('ac6-channel', 'AC6 Channel', {
      frozenHash: 'sha256:frozen',
      boundaryHash: 'sha256:boundary',
      acceptanceDigest: 'sha256:acceptance',
    });

    const req = await manager.request('ac6-channel', 'agent');
    await manager.approve(req.id, 'owner-cli', 'approved from CLI');

    const evts = await events.read('ac6-channel');
    const approvedEvt = evts.find((e) => e.type === 'sign.approved');
    assert.equal(approvedEvt?.actor, 'owner-cli', 'sign.approved 的 actor 必须是所传通道标记');
    assert.equal(approvedEvt?.payload.comment, 'approved from CLI');
  });

  it('批准时锚点位移 → 拒绝批准（不静默顺延）', async () => {
    await writeFrozenSlice('ac-mismatch', 'Anchor Mismatch', {
      frozenHash: 'sha256:frozen',
      boundaryHash: 'sha256:boundary',
      acceptanceDigest: 'sha256:acceptance',
    });

    const req = await manager.request('ac-mismatch', 'agent');

    // request 之后、approve 之前，切片被重锚 —— 哈希位移
    const slice = await store.read('ac-mismatch');
    slice.spec.acceptanceDigest = 'sha256:acceptance-v2';
    await store.write(slice);

    await assert.rejects(() => manager.approve(req.id, 'owner-cli'), /anchors have shifted/);

    const stillPending = await manager.get(req.id);
    assert.equal(stillPending.status, 'pending', '被拒绝的请求必须保持 pending');
  });

  it('fail closed：不传通道（空串 / 空白）→ 抛错，事件零新增', async () => {
    await writeFrozenSlice('ac-empty-channel', 'Empty Channel', {
      frozenHash: 'sha256:frozen',
      boundaryHash: 'sha256:boundary',
      acceptanceDigest: 'sha256:acceptance',
    });

    const req = await manager.request('ac-empty-channel', 'agent');
    const before = await events.read('ac-empty-channel');

    await assert.rejects(() => manager.approve(req.id, ''), /no channel/i);
    await assert.rejects(() => manager.approve(req.id, '   '), /no channel/i);

    const after = await events.read('ac-empty-channel');
    assert.equal(after.length, before.length, '空通道拒绝不得新增任何事件');
  });

  it('deriveSignStale 判定：null↔null 相同，null↔具体值 STALE', () => {
    const empty = { frozenHash: null, boundaryHash: null, acceptanceDigest: null };
    const full = {
      frozenHash: 'sha256:f',
      boundaryHash: 'sha256:b',
      acceptanceDigest: 'sha256:a',
    };
    assert.equal(deriveSignStale(empty, empty), false);
    assert.equal(deriveSignStale(null, empty), false);
    assert.equal(deriveSignStale(undefined, empty), false);
    assert.equal(deriveSignStale(full, full), false);
    assert.equal(deriveSignStale(empty, full), true);
    assert.equal(deriveSignStale(full, { ...full, frozenHash: null }), true);
    assert.equal(deriveSignStale(full, { ...full, boundaryHash: null }), true);
    assert.equal(deriveSignStale(full, { ...full, acceptanceDigest: null }), true);
  });

  it('isActingSessionActor 确定性判定（纯函数，C3）', () => {
    assert.equal(isActingSessionActor('session:abc'), true);
    assert.equal(isActingSessionActor('acting-session:*'), true);
    assert.equal(isActingSessionActor('acting-session:run-3'), true);
    assert.equal(isActingSessionActor('owner-cli'), false);
    assert.equal(isActingSessionActor('owner-web'), false);
    assert.equal(isActingSessionActor('human'), false);
    assert.equal(isActingSessionActor('zelto'), false);
    assert.equal(isActingSessionActor('agent'), false);
  });
});
