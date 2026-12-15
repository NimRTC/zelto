// ADR-174 §3.1 / §3.2：批次运行记录与续跑判据
//
// 这一组守的是批次 detach / 续跑的**文件层**契约：
//   1. 记录是可读回的 JSON 快照（C1），补丁式更新不冲掉别的字段；
//   2. batchId 是确定性的（同一输入同一 id），且不含路径分隔符；
//   3. 「完成」的判据（isResumable / slicesToResume）只认记录里的 completed；
//   4. 监督进程参数解析：缺参数是错误，不是静默默认。

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  type BatchRecord,
  listBatchRecords,
  loadBatchRecord,
  makeBatchId,
  patchBatchRecord,
  saveBatchRecord,
  setPhaseStatus,
  setSliceStatus,
} from '../src/cli/commands/batch-record.js';
import {
  isResumable,
  parseBatchSupervisorArgs,
  slicesToResume,
  summarizeBatch,
} from '../src/cli/commands/batch-supervisor.js';

function baseRecord(overrides: Partial<BatchRecord> = {}): BatchRecord {
  return {
    batchId: 'batch-test-1',
    eventKey: 'batch',
    source: 'run-parallel',
    phases: [
      { index: 0, slices: ['s1', 's2'], status: 'pending' },
      { index: 1, slices: ['s3'], status: 'pending' },
    ],
    slices: { s1: 'pending', s2: 'pending', s3: 'pending' },
    params: { ids: ['s1', 's2', 's3'] },
    status: 'running',
    startedAt: '2026-12-14T00:00:00.000Z',
    updatedAt: '2026-12-14T00:00:00.000Z',
    ...overrides,
  };
}

/** 在临时目录里跑（记录路径相对项目根）. */
async function inTemp(fn: () => Promise<void> | void): Promise<void> {
  const prev = process.cwd();
  const tmp = mkdtempSync(join(tmpdir(), 'zelto-batch-'));
  process.chdir(tmp);
  try {
    await fn();
  } finally {
    process.chdir(prev);
    try {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      /* 残留不致命 */
    }
  }
}

describe('ADR-174 批次记录：文件态 + 补丁式更新', () => {
  it('保存后能读回同样的内容', async () => {
    await inTemp(() => {
      saveBatchRecord(baseRecord());
      const loaded = loadBatchRecord('batch-test-1');
      assert.ok(loaded);
      assert.equal(loaded.eventKey, 'batch');
      assert.deepEqual(
        loaded.phases.map((p) => p.slices),
        [['s1', 's2'], ['s3']],
      );
    });
  });

  it('patchBatchRecord 只改给的字段', async () => {
    await inTemp(() => {
      saveBatchRecord(baseRecord());
      patchBatchRecord('batch-test-1', { supervisorPid: 4242, status: 'failed' });
      const loaded = loadBatchRecord('batch-test-1');
      assert.ok(loaded);
      assert.equal(loaded.supervisorPid, 4242);
      assert.equal(loaded.status, 'failed');
      // 没被 patch 的字段还在
      assert.deepEqual(loaded.params.ids, ['s1', 's2', 's3']);
    });
  });

  it('patch 不存在的批次返回 null（不凭空造一个）', async () => {
    await inTemp(() => {
      assert.equal(patchBatchRecord('nope', { status: 'failed' }), null);
    });
  });

  it('setSliceStatus / setPhaseStatus 只改目标项，并记阶段起止时刻', async () => {
    await inTemp(() => {
      saveBatchRecord(baseRecord());
      setSliceStatus('batch-test-1', 's2', 'completed');
      setPhaseStatus('batch-test-1', 0, 'running');
      let loaded = loadBatchRecord('batch-test-1');
      assert.ok(loaded);
      assert.equal(loaded.slices.s2, 'completed');
      assert.equal(loaded.slices.s1, 'pending');
      assert.equal(loaded.phases[0].status, 'running');
      assert.ok(loaded.phases[0].startedAt, 'running 阶段要记下开始时刻');

      setPhaseStatus('batch-test-1', 0, 'done');
      loaded = loadBatchRecord('batch-test-1');
      assert.ok(loaded);
      assert.equal(loaded.phases[0].status, 'done');
      assert.ok(loaded.phases[0].endedAt, '结束阶段要记下结束时刻');
    });
  });

  it('listBatchRecords 新到旧', async () => {
    await inTemp(() => {
      saveBatchRecord(baseRecord({ batchId: 'batch-old', startedAt: '2026-12-01T00:00:00.000Z' }));
      saveBatchRecord(baseRecord({ batchId: 'batch-new', startedAt: '2026-12-10T00:00:00.000Z' }));
      assert.deepEqual(
        listBatchRecords().map((r) => r.batchId),
        ['batch-new', 'batch-old'],
      );
    });
  });
});

describe('ADR-174 批次 id：确定性、可 grep、无路径分隔符', () => {
  it('同一输入同一 id', () => {
    assert.equal(
      makeBatchId('version-v1', '2026-12-14T01:02:03.456Z'),
      makeBatchId('version-v1', '2026-12-14T01:02:03.456Z'),
    );
  });

  it('eventKey 里的分隔符被替换（id 要能当文件名）', () => {
    const id = makeBatchId('version/v1 alpha', '2026-12-14T01:02:03.456Z');
    assert.ok(!id.includes('/'));
    assert.ok(!id.includes(' '));
    assert.ok(!id.includes(':'));
  });
});

describe('ADR-174 续跑判据：「完成」只认记录里的 completed', () => {
  it('有未完成的片 → 可续跑，待续列表按阶段顺序', () => {
    const record = baseRecord({
      status: 'failed',
      slices: { s1: 'completed', s2: 'failed', s3: 'skipped' },
    });
    assert.equal(isResumable(record), true);
    assert.deepEqual(slicesToResume(record), ['s2', 's3']);
  });

  it('全部 completed → 不可续跑，待续为空', () => {
    const record = baseRecord({
      status: 'completed',
      slices: { s1: 'completed', s2: 'completed', s3: 'completed' },
    });
    assert.equal(isResumable(record), false);
    assert.deepEqual(slicesToResume(record), []);
  });

  it('aborted（准入就没过）→ 不算可续跑：要人先修，再重跑', () => {
    const record = baseRecord({ status: 'aborted', reason: '写集冲突' });
    assert.equal(isResumable(record), false);
  });

  it('running → 可续跑（主管可能已死，由人判断）', () => {
    assert.equal(isResumable(baseRecord({ status: 'running' })), true);
  });

  it('summarizeBatch 报出阶段与切片进度', () => {
    const record = baseRecord({
      slices: { s1: 'completed', s2: 'failed', s3: 'pending' },
      phases: [
        { index: 0, slices: ['s1', 's2'], status: 'failed' },
        { index: 1, slices: ['s3'], status: 'pending' },
      ],
    });
    const text = summarizeBatch(record);
    assert.match(text, /running/);
    assert.match(text, /阶段 0\/2/);
    assert.match(text, /切片 1\/3/);
  });
});

describe('ADR-174 批次监督参数：缺参数是错误', () => {
  it('完整参数可解析', () => {
    const args = parseBatchSupervisorArgs([
      '--project-root',
      'D:/proj',
      '--batch-id',
      'batch-x',
      '--log-file',
      'D:/proj/.zelto/supervisor/batch-x.log',
    ]);
    assert.ok(args);
    assert.equal(args.batchId, 'batch-x');
  });

  it('缺 batch-id → null', () => {
    assert.equal(parseBatchSupervisorArgs(['--project-root', 'D:/proj']), null);
  });
});
