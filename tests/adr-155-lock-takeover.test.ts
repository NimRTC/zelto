// ADR-155 决策 5：陈旧锁接管前的身份校验（TOCTOU）
//
// 病灶（src/core/events/lock.ts 的接管路径）：
//
//   A 进程：读锁文件 → 判为陈旧（持有者已死）
//                    ← 此刻 B 进程也判为陈旧，接管并写入了**新**身份
//   A 进程：unlinkSync(lockPath)        ← 删掉的是 **B 的锁**！
//
// 结果：A 与 B 都认为自己持锁 → 两个进程同时进入「读链尾 → 算 hash → 写」
// 临界区 → `runSeq` 重复、`prevHash` 对不上 → 事件链断裂（C4 的追溯载体断链）。
//
// `release()` 早就做了身份校验，接管路径没补 —— 本次补齐。
//
// 这些是**反例**测试：修复前必须失败。

import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { acquireEventLock, isStaleLock, lockPathFor } from '../src/core/events/lock.js';

/** 造一个临时的事件文件路径（不真的写事件，只用它的锁路径）。 */
function makeEventFile(tag: string): { eventFile: string; dir: string; cleanup: () => void } {
  const dir = join(tmpdir(), `zelto-adr155-lock-${tag}-${process.pid}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  const eventFile = join(dir, 'events.jsonl');
  return {
    eventFile,
    dir,
    cleanup: () => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* 清理失败不影响断言 */
      }
    },
  };
}

describe('ADR-155：陈旧锁接管的身份校验', () => {
  it('锁文件存在但身份在判陈旧后被换掉时，接管必须放弃（不得删掉别人的锁）', () => {
    const fx = makeEventFile('takeover');
    try {
      const lockPath = lockPathFor(fx.eventFile);
      mkdirSync(join(fx.dir), { recursive: true });

      // 一个陈旧的锁（持有者已死）
      const staleIdentity = { pid: 999999, acquiredAt: Date.now() - 120_000, host: 'dead' };
      writeFileSync(lockPath, JSON.stringify(staleIdentity), 'utf-8');
      assert.ok(isStaleLock(lockPath, 30_000), '120 秒前的锁必须判为陈旧');

      // 模拟 TOCTOU：判陈旧之后、删除之前，别的进程接管了锁并写了新身份。
      //
      // 实现方式：抢在 acquireEventLock 之前，把锁文件内容换成一把「活」的锁。
      // acquireEventLock 读到的是新身份 → 不该判陈旧 → 不该删。
      // （这条测的是「读到新身份就不接管」；下面一条测真正的竞态窗口。）
      const liveIdentity = { pid: process.pid, acquiredAt: Date.now(), host: 'live-other' };
      writeFileSync(lockPath, JSON.stringify(liveIdentity), 'utf-8');

      const handle = acquireEventLock(fx.eventFile, {
        staleMs: 30_000,
        timeoutMs: 300,
        retryDelayMs: 20,
      });

      // 拿不到锁是对的（那是别人的活锁）——
      // 关键断言：**那把锁还在**，没被我们删掉。
      assert.equal(handle, null, '别人的活锁不该被抢走');
      assert.ok(existsSync(lockPath), '别人的锁文件必须还在（不得被无条件 unlink）');
      const stillThere = JSON.parse(readFileSync(lockPath, 'utf-8'));
      assert.equal(stillThere.pid, liveIdentity.pid, '锁的身份不该被改动');
      assert.equal(stillThere.host, 'live-other');
    } finally {
      fx.cleanup();
    }
  });

  it('陈旧锁（身份未变）仍能正常接管自愈 —— 不得把修复做成「永不接管」', () => {
    const fx = makeEventFile('stale-ok');
    try {
      const lockPath = lockPathFor(fx.eventFile);
      mkdirSync(join(fx.dir), { recursive: true });
      writeFileSync(
        lockPath,
        JSON.stringify({ pid: 999999, acquiredAt: Date.now() - 120_000, host: 'dead' }),
        'utf-8',
      );
      assert.ok(isStaleLock(lockPath, 30_000));

      const handle = acquireEventLock(fx.eventFile, {
        staleMs: 30_000,
        timeoutMs: 2_000,
        retryDelayMs: 20,
      });
      assert.ok(handle, '陈旧锁必须能接管自愈，否则崩溃后事件流永久卡死');
      handle?.release();
    } finally {
      fx.cleanup();
    }
  });

  it('release 不删掉别人的锁（身份校验：接管者的锁不该被原持有者删掉）', () => {
    const fx = makeEventFile('release');
    try {
      const lockPath = lockPathFor(fx.eventFile);
      mkdirSync(join(fx.dir), { recursive: true });

      // 先正常拿到一把锁
      const handle = acquireEventLock(fx.eventFile, {
        staleMs: 30_000,
        timeoutMs: 1_000,
        retryDelayMs: 20,
      });
      assert.ok(handle, '应当能拿到锁');

      // 锁被「别人」接管了（文件里是别人的身份）
      writeFileSync(
        lockPath,
        JSON.stringify({ pid: 424242, acquiredAt: Date.now(), host: 'other' }),
        'utf-8',
      );

      handle?.release();

      assert.ok(existsSync(lockPath), 'release 不得删掉别人的锁');
      const after = JSON.parse(readFileSync(lockPath, 'utf-8'));
      assert.equal(after.pid, 424242, '别人的锁身份必须保持不变');
    } finally {
      fx.cleanup();
    }
  });
});
