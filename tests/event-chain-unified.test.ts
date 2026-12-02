// 事件写入的单一真源（ADR-149）—— 三条写入路径都上链 + runSeq 不撞号 + 并发安全
//
// ── 为什么要有这个 ────────────────────────────────────────────────────
//
// ADR-100 给事件流加了哈希链，让外部读者能独立验证「证据没被动过」。
// 但**事件写入有三条互不相通的路**，其中两条不上链：
//
//   core/events/stream.ts      EventStream.append        ✅ 上链
//   hook/pretool.ts             appendDecisionEvent      ❌ 裸 appendFileSync
//   adapters/claude-agent-sdk   consumeGenerator          ❌ 自己造信封
//
// 于是 hook 每写一条事件就在链中间插一条没有 hash 的事件，链从此 broken。
// 实测 223 片里 10 片 broken，未上链事件 100% 是 `policy.decision`、
// actor 100% 是 `hook` —— 那是**至今仍在运行**的路径，不是死历史。
//
// 「约定式一致性」挡不住这件事：ADR-014 写 hook 时哈希链还不存在，
// ADR-100 加哈希链时没回头看 hook。**这是时间上的必然失败。**
// 所以必须让「正确的做法」是唯一能走通的做法 —— 一份实现，三方共用。
//
// ── 为什么并发用真的多进程 ────────────────────────────────────────────
//
// 判据是「并发 append 时 runSeq 不撞号、prevHash 严格串联」。
// 单进程模拟不出**真正的竞争** —— 锁是跨进程的，
// 同一进程里的两个 append 是顺序的，撞不到号。
// 所以这里真的起 N 个 node 进程。

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  appendChainedEvent,
  buildChainedEnvelope,
  canonicalEventContent,
  eventFilePath,
  findChainTail,
  findMaxRunSeq,
  readEventLines,
  readEventRecords,
  sha256Hex,
  stableStringify,
} from '../src/core/events/chain.js';
import { acquireEventLock, isStaleLock, lockPathFor } from '../src/core/events/lock.js';
import { EventStream } from '../src/core/events/stream.js';
import { appendDecisionEvent } from '../src/hook/pretool.js';

// ─── 测试夹具 ─────────────────────────────────────────────────────────

interface Fixture {
  root: string;
  eventsDir: string;
  eventFile: string;
  cleanup(): void;
}

function makeFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'zelto-chain-'));
  const eventsDir = join(root, '.zelto', 'events');
  const sliceId = 'slice-x';
  const eventFile = eventFilePath(eventsDir, sliceId);
  mkdirSync(join(eventsDir, sliceId), { recursive: true });
  return {
    root,
    eventsDir,
    eventFile,
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** 读事件文件里的全部信封。 */
function readEnvelopes(eventFile: string): Array<Record<string, unknown>> {
  return readEventRecords(eventFile) as unknown as Array<Record<string, unknown>>;
}

// ─── 读失败不得被当成空流（P1） ──────────────────────────────────────

describe('事件读失败不能静默断链', () => {
  it('文件读不出来（readFileSync 抛错）时 readEventLines 向上抛，不返回空数组', () => {
    const fx = makeFixture();
    try {
      writeFileSync(fx.eventFile, 'existing\n', 'utf-8');
      // POSIX 上 chmod 000 能让 readFileSync 抛 EACCES；Windows 上管理员权限
      // 仍可读，所以这里只在能力具备时断言，否则用下面的 append 用例覆盖。
      chmodSync(fx.eventFile, 0o000);
      try {
        let threw = false;
        try {
          readFileSync(fx.eventFile, 'utf-8');
        } catch {
          threw = true;
        }
        if (threw) assert.throws(() => readEventLines(fx.eventFile));
      } finally {
        chmodSync(fx.eventFile, 0o644);
      }
    } finally {
      fx.cleanup();
    }
  });

  it('存在的文件读不出来时，appendChainedEvent 失败且不会追加断链事件', () => {
    const fx = makeFixture();
    try {
      const before = `${JSON.stringify({
        ts: '2026-01-01T00:00:00.000Z',
        runSeq: 1,
        slice: 'slice-x',
        run: null,
        type: 'spec.drafted',
        actor: 'cli',
        payload: {},
        prevHash: null,
        hash: 'oldhash',
      })}\n`;
      writeFileSync(fx.eventFile, before, 'utf-8');
      chmodSync(fx.eventFile, 0o000);
      try {
        assert.throws(() =>
          appendChainedEvent({
            eventFile: fx.eventFile,
            slice: 'slice-x',
            type: 'spec.checked',
            actor: 'cli',
            payload: {},
            lock: { timeoutMs: 500 },
          }),
        );
      } finally {
        chmodSync(fx.eventFile, 0o644);
      }
      assert.equal(readFileSync(fx.eventFile, 'utf-8'), before, '失败时事件文件不能被改写');
    } finally {
      fx.cleanup();
    }
  });
});

// ─── 锁释放不得删掉别人的锁（P2） ────────────────────────────────────

describe('陈旧锁接管后原持有者不能删掉新锁', () => {
  it('超时的持有者 release() 后，接管者的锁仍在', () => {
    const fx = makeFixture();
    try {
      const lockPath = lockPathFor(fx.eventFile);
      mkdirSync(join(fx.root, '.zelto', 'events', 'slice-x'), { recursive: true });

      const stale = acquireEventLock(fx.eventFile, { staleMs: 20, timeoutMs: 100 });
      assert.ok(stale, '第一次应当拿到锁');
      sleepSyncForTest(30);

      // 另一个进程「接管」—— 用不同 pid / acquiredAt 写一份锁文件
      const successor = {
        pid: process.pid + 1,
        acquiredAt: Date.now(),
        host: 'successor',
      };
      writeFileSync(lockPath, JSON.stringify(successor), 'utf-8');

      stale.release();

      assert.deepEqual(
        JSON.parse(readFileSync(lockPath, 'utf-8')),
        successor,
        '释放旧锁不能删掉接管者重新拿到的锁',
      );
    } finally {
      fx.cleanup();
    }
  });
});

function sleepSyncForTest(ms: number): void {
  const shared = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(shared, 0, 0, ms);
}

// ─── 验收标准 1：hook 写的 policy.decision 事件带 hash 与 prevHash ───

describe('ADR-149 · 验收标准 1：hook 事件上链', () => {
  it('hook 写的 policy.decision 事件带 hash，且 prevHash 指向上一条已上链事件', () => {
    const fx = makeFixture();
    try {
      // 先用 core 那条路写一条上链事件
      appendChainedEvent({
        eventFile: fx.eventFile,
        slice: 'slice-x',
        type: 'spec.drafted',
        actor: 'cli',
        payload: { sliceId: 'slice-x' },
      });

      const before = readEnvelopes(fx.eventFile);
      assert.equal(before.length, 1);
      assert.ok(before[0].hash, 'core 写的事件必须带 hash');
      const firstHash = before[0].hash as string;

      // 再让 hook 写一条
      appendDecisionEvent(fx.root, 'slice-x', { decision: 'allow', ruleId: 'r1' });

      const after = readEnvelopes(fx.eventFile);
      assert.equal(after.length, 2);
      const hookEvent = after[1];
      assert.equal(hookEvent.type, 'policy.decision');
      assert.equal(hookEvent.actor, 'hook');
      assert.ok(hookEvent.hash, 'hook 写的事件必须带 hash —— 以前这里是裸 appendFileSync，不上链');
      assert.equal(
        hookEvent.prevHash,
        firstHash,
        'hook 事件的 prevHash 必须指向前一条已上链事件的 hash',
      );
    } finally {
      fx.cleanup();
    }
  });
});

// ─── 验收标准 2：hook 事件插在链中间不再导致 broken ────────────────────

describe('ADR-149 · 验收标准 2：hook 事件不再断链', () => {
  it('hook 事件插在链中间后，verifyChain 仍是 ok', async () => {
    const fx = makeFixture();
    try {
      const events = new EventStream(fx.eventsDir);
      await events.append('slice-x', 'spec.drafted', 'cli', { sliceId: 'slice-x' });
      appendDecisionEvent(fx.root, 'slice-x', { decision: 'deny', ruleId: 'r2' });
      await events.append('slice-x', 'spec.checked', 'cli', { sliceId: 'slice-x' });

      const verdict = await events.verifyChain('slice-x');
      assert.equal(
        verdict.status,
        'ok',
        `hook 事件插在链中间不该断链，但报了 ${verdict.status}：${JSON.stringify(verdict.failures)}`,
      );
      assert.equal(verdict.failures.length, 0);
      assert.equal(verdict.checked, 3);
    } finally {
      fx.cleanup();
    }
  });

  it('hook 写的事件复算 hash 一致（字段序与 core 那份逐字相同）', () => {
    const fx = makeFixture();
    try {
      appendChainedEvent({
        eventFile: fx.eventFile,
        slice: 'slice-x',
        type: 'spec.drafted',
        actor: 'cli',
        payload: { a: 1 },
      });
      appendDecisionEvent(fx.root, 'slice-x', { decision: 'allow', ruleId: 'r1' });

      const envs = readEnvelopes(fx.eventFile);
      const hookEvent = envs[1];
      const { hash, ...rest } = hookEvent;
      assert.ok(hash);
      const recomputed = sha256Hex(canonicalEventContent(rest as never));
      assert.equal(
        recomputed,
        hash,
        'hook 事件的 hash 必须能按 ADR-100 §3 的规范内容复算出来 —— 否则 verifyChain 会误报断链',
      );
    } finally {
      fx.cleanup();
    }
  });
});

// ─── 验收标准 3：runSeq 在进程重启后不撞号 ─────────────────────────────

describe('ADR-149 · 验收标准 3：runSeq 不撞号', () => {
  it('新起 EventStream 实例首次 append 的 runSeq 大于文件里已有的号', async () => {
    const fx = makeFixture();
    try {
      // 造一个已有 runSeq = 7 的事件文件
      writeFileSync(
        fx.eventFile,
        `${JSON.stringify({
          ts: new Date().toISOString(),
          runSeq: 7,
          slice: 'slice-x',
          run: null,
          type: 'spec.drafted',
          actor: 'cli',
          payload: {},
          hash: 'deadbeef',
        })}\n`,
        'utf-8',
      );

      // 新起实例（模拟进程重启）—— 旧实现靠 fire-and-forget 的 restoreSeq，
      // 这里会发出 runSeq = 1，与文件里已有的 7 撞号。
      const events = new EventStream(fx.eventsDir);
      const written = await events.append('slice-x', 'spec.checked', 'cli', { sliceId: 'slice-x' });

      assert.ok(
        written.runSeq > 7,
        `新进程首次 append 的 runSeq 必须是 8 或更大，实际 ${written.runSeq} —— 撞号了`,
      );
    } finally {
      fx.cleanup();
    }
  });

  it('findMaxRunSeq 扫的是全部行而不是只看最后一行', () => {
    // hook（不走上链）的事件可能插在中间，最后一行的号未必是最大的
    const envs = [
      { ts: 't1', runSeq: 5, slice: 's', run: null, type: 'a.b', actor: 'x', payload: {} },
      { ts: 't2', runSeq: 12, slice: 's', run: null, type: 'a.b', actor: 'x', payload: {} },
      { ts: 't3', runSeq: 8, slice: 's', run: null, type: 'a.b', actor: 'x', payload: {} },
    ];
    assert.equal(findMaxRunSeq(envs as never), 12);
  });
});

// ─── 验收标准 4：新进程首次 append 后整条链仍 ok ──────────────────────

describe('ADR-149 · 验收标准 4：重启后链仍完整', () => {
  it('新起实例首次 append 后 verifyChain 是 ok', async () => {
    const fx = makeFixture();
    try {
      const first = new EventStream(fx.eventsDir);
      await first.append('slice-x', 'spec.drafted', 'cli', { sliceId: 'slice-x' });

      // 模拟「另一次运行」—— 新实例
      const second = new EventStream(fx.eventsDir);
      await second.append('slice-x', 'spec.checked', 'cli', { sliceId: 'slice-x' });

      const verdict = await second.verifyChain('slice-x');
      assert.equal(verdict.status, 'ok', `重启后链应仍完整，实际 ${verdict.status}`);
      assert.equal(verdict.checked, 2);
      assert.equal(verdict.unchained, 0);
    } finally {
      fx.cleanup();
    }
  });
});

// ─── 验收标准 5、6：并发 append 不撞号、prevHash 严格串联 ───────────────

describe('ADR-149 · 验收标准 5/6：并发安全', () => {
  it('并发起 6 个进程 append 同一片：runSeq 互不相同、链完整、条数正确', async () => {
    const fx = makeFixture();
    try {
      const N = 6;
      // 每个进程**多写几条** —— 一条只能撞一次，
      // 多条才能真正逼出「读链尾」与「写」之间的竞争窗口。
      const PER_PROC = 4;
      const coreDir = join(process.cwd(), 'dist-test', 'src', 'core');
      const script = `
        import { appendChainedEvent } from ${JSON.stringify(
          pathToFileURL(join(coreDir, 'events', 'chain.js')).href,
        )};
        const eventFile = ${JSON.stringify(fx.eventFile)};
        for (let i = 0; i < ${PER_PROC}; i++) {
          appendChainedEvent({
            eventFile,
            slice: 'slice-x',
            type: 'spec.drafted',
            actor: 'cli',
            payload: { pid: process.pid, i },
          });
        }
      `;
      const scriptFile = join(fx.root, 'append.mjs');
      writeFileSync(scriptFile, script, 'utf-8');

      // 用 dist-test（本测试自己所在的编译产物）—— 不在用例里重建 dist。
      // 以前这里跑 `tsc -p tsconfig.json` 重建 dist/：全量 npm test 时
      // 其它进程正用 dist/ 跑验收测试，重建会把它们打断（偶发红甚至挂死）。
      // npm test 已在测试前统一构建 dist/ 与 dist-test/，这里直接用即可。
      // **真的并发**：用 spawn 全部起起来，等它们都结束。
      // （execFileSync 是**串行**的 —— 那测不出竞争。）
      const children = Array.from({ length: N }, () =>
        spawn(process.execPath, [scriptFile], {
          cwd: process.cwd(),
          stdio: 'pipe',
        }),
      );
      const exitCodes = await Promise.all(
        children.map(
          (c) =>
            new Promise<number>((resolve, reject) => {
              let stderr = '';
              c.stderr?.on('data', (b: Buffer) => {
                stderr += b.toString();
              });
              c.on('error', reject);
              c.on('close', (code) => {
                if (code !== 0) reject(new Error(`子进程退出码 ${code}：${stderr}`));
                else resolve(code ?? 0);
              });
            }),
        ),
      );
      assert.equal(exitCodes.length, N);

      const envs = readEnvelopes(fx.eventFile);
      assert.equal(envs.length, N * PER_PROC, `并发 append 后应有 ${N * PER_PROC} 条事件`);

      // (a) runSeq 互不相同
      const seqs = envs.map((e) => e.runSeq as number);
      assert.equal(
        new Set(seqs).size,
        N * PER_PROC,
        `runSeq 必须互不相同，实际：${seqs.join(',')}`,
      );

      // (b) prevHash 严格串联
      for (let i = 1; i < envs.length; i += 1) {
        assert.equal(
          envs[i].prevHash,
          envs[i - 1].hash,
          `第 ${i} 条的 prevHash 必须等于第 ${i - 1} 条的 hash —— 断链了`,
        );
      }
      assert.equal(envs[0].prevHash, null, '第一条（创世）的 prevHash 必须是 null');

      // (c) 链校验通过
      const events = new EventStream(fx.eventsDir);
      const verdict = await events.verifyChain('slice-x');
      assert.equal(
        verdict.status,
        'ok',
        `并发后链应完整，实际 ${verdict.status}：${JSON.stringify(verdict.failures)}`,
      );
      assert.equal(verdict.checked, N * PER_PROC);
    } finally {
      fx.cleanup();
    }
  });
});

// ─── 验收标准 7：陈旧锁能自愈 ──────────────────────────────────────────

describe('ADR-149 · 验收标准 7：陈旧锁自愈', () => {
  it('放置一个过期锁文件后，append 仍能成功（不被永久卡死）', () => {
    const fx = makeFixture();
    try {
      const lockPath = lockPathFor(fx.eventFile);
      mkdirSync(join(fx.root, '.zelto', 'events', 'slice-x'), { recursive: true });
      // 一个「很久以前」拿下的锁
      writeFileSync(
        lockPath,
        JSON.stringify({ pid: 999999, acquiredAt: Date.now() - 120_000, host: 'dead' }),
        'utf-8',
      );
      assert.ok(isStaleLock(lockPath, 30_000), '120 秒前的锁必须判为陈旧');

      const written = appendChainedEvent({
        eventFile: fx.eventFile,
        slice: 'slice-x',
        type: 'spec.drafted',
        actor: 'cli',
        payload: { a: 1 },
        lock: { staleMs: 30_000, timeoutMs: 2_000 },
      });
      assert.ok(written, '陈旧锁必须自愈，不能让 append 失败');
      assert.ok(written.hash);
    } finally {
      fx.cleanup();
    }
  });

  it('活着的锁不会被自愈（否则会破坏真正的临界区）', () => {
    const fx = makeFixture();
    try {
      const lockPath = lockPathFor(fx.eventFile);
      mkdirSync(join(fx.root, '.zelto', 'events', 'slice-x'), { recursive: true });
      writeFileSync(
        lockPath,
        JSON.stringify({ pid: process.pid, acquiredAt: Date.now(), host: 'live' }),
        'utf-8',
      );
      assert.equal(isStaleLock(lockPath, 30_000), false, '刚拿下的锁不能判为陈旧');
    } finally {
      fx.cleanup();
    }
  });
});

// ─── 验收标准 8：hook 拿不到锁时判定不受影响 ──────────────────────────

describe('ADR-149 · 验收标准 8：hook 拿不到锁', () => {
  it('锁被占住时，hook 不抛错、不静默丢事件（写 stderr 告警）', () => {
    const fx = makeFixture();
    try {
      // 占住锁（未过期）
      const lockPath = lockPathFor(fx.eventFile);
      mkdirSync(join(fx.root, '.zelto', 'events', 'slice-x'), { recursive: true });
      writeFileSync(
        lockPath,
        JSON.stringify({ pid: process.pid, acquiredAt: Date.now(), host: 'busy' }),
        'utf-8',
      );

      const originalWrite = process.stderr.write.bind(process.stderr);
      let captured = '';
      (process.stderr as unknown as { write: (chunk: string) => boolean }).write = (
        chunk: string,
      ) => {
        captured += chunk;
        return true;
      };
      try {
        // **绝不能抛** —— 判定已经做完了，写事件失败不能改变判定结果
        assert.doesNotThrow(() => {
          appendDecisionEvent(fx.root, 'slice-x', { decision: 'allow', ruleId: 'r1' });
        });
      } finally {
        (process.stderr as unknown as { write: typeof originalWrite }).write = originalWrite;
      }

      assert.ok(
        captured.includes('事件') && captured.includes('未上链'),
        `拿不到锁时必须留下痕迹（不能静默丢证据），实际 stderr：${captured}`,
      );
    } finally {
      fx.cleanup();
    }
  });
});

// ─── 验收标准 9：audit verify 的 broken 输出带断点时间 ─────────────────

describe('ADR-149 · 验收标准 9：断点时间', () => {
  it('verifyChain 的 failures 带 ts，且 earliestBreakTs 是最早的断点时间', async () => {
    const fx = makeFixture();
    try {
      const events = new EventStream(fx.eventsDir);
      await events.append('slice-x', 'spec.drafted', 'cli', { sliceId: 'slice-x' });

      // 手工插一条**没上链**的事件（模拟历史上 hook 留下的）
      const existing = readEnvelopes(fx.eventFile);
      const brokenTs = '2020-01-01T00:00:00.000Z';
      writeFileSync(
        fx.eventFile,
        `${JSON.stringify(existing[0])}\n${JSON.stringify({
          ts: brokenTs,
          runSeq: 999,
          slice: 'slice-x',
          run: null,
          type: 'policy.decision',
          actor: 'hook',
          payload: {},
        })}\n`,
        'utf-8',
      );

      const verdict = await events.verifyChain('slice-x');
      assert.equal(verdict.status, 'broken');
      assert.ok(verdict.failures.length > 0);
      assert.equal(verdict.failures[0].ts, brokenTs, '断点必须带时间戳');
      assert.equal(verdict.earliestBreakTs, brokenTs, 'earliestBreakTs 必须是最早的断点时间');
    } finally {
      fx.cleanup();
    }
  });
});

// ─── 验收标准 10：历史断链不被改写 ─────────────────────────────────────

describe('ADR-149 · 验收标准 10：历史事件不被改写', () => {
  it('修复流程不会改写既有事件文件的字节内容', async () => {
    const fx = makeFixture();
    try {
      const events = new EventStream(fx.eventsDir);
      await events.append('slice-x', 'spec.drafted', 'cli', { sliceId: 'slice-x' });

      // 造一条历史「未上链」事件（hook 留下的）
      const existing = readEnvelopes(fx.eventFile);
      const legacy = {
        ts: '2020-01-01T00:00:00.000Z',
        runSeq: 999,
        slice: 'slice-x',
        run: null,
        type: 'policy.decision',
        actor: 'hook',
        payload: { decision: 'allow' },
      };
      writeFileSync(
        fx.eventFile,
        `${JSON.stringify(existing[0])}\n${JSON.stringify(legacy)}\n`,
        'utf-8',
      );

      const before = readFileSync(fx.eventFile, 'utf-8');

      // 跑一遍新的写入路径（新事件应当正常上链）
      await events.append('slice-x', 'spec.checked', 'cli', { sliceId: 'slice-x' });
      appendDecisionEvent(fx.root, 'slice-x', { decision: 'allow', ruleId: 'r1' });

      const after = readFileSync(fx.eventFile, 'utf-8');
      // **历史那几行必须逐字不变** —— 改它就是篡改证据。
      //
      // 事件流是 append-only 的：新事件只能**追加**在后面，
      // 所以判据是「旧内容是新内容的前缀」，而不是「逐行相等」
      // （新事件会让行数变多，逐行比会误判）。
      assert.ok(
        after.startsWith(before),
        '历史事件必须逐字保留 —— 新事件只能追加在后面，改写旧行就是篡改证据',
      );
      assert.ok(after.length > before.length, '新事件应当被追加进来');
    } finally {
      fx.cleanup();
    }
  });
});

// ─── 验收标准 11：hook 只依赖 core/events 这一个模块 ───────────────────

describe('ADR-149 · 验收标准 11：hook 的窄依赖', () => {
  it('src/hook/*.ts 不 import 整个 core，只 import core/events/chain.js', () => {
    const hookDir = join(process.cwd(), 'src', 'hook');
    const offenders: string[] = [];
    const allowed = new Set(['../core/events/chain.js']);

    for (const file of [
      'pretool.ts',
      'index.ts',
      'harness.ts',
      'paths.ts',
      'protected.ts',
      'acp.ts',
      'acp-always.ts',
      'managed-spec.ts',
    ]) {
      const full = join(hookDir, file);
      if (!existsSync(full)) continue;
      const src = readFileSync(full, 'utf-8');
      const re = /from\s+['"]([^'"]+)['"]/g;
      let m: RegExpExecArray | null = re.exec(src);
      while (m !== null) {
        const spec = m[1];
        // 只看指向 core 的 import
        //
        // **注意 `continue` 会跳过循环尾的 `re.exec`** ——
        // 于是「不是 core 依赖」的 import 会让 while 永远停在同一个匹配上，
        // 测试直接挂死（不是失败，是不返回）。所以这里**不用 continue**，
        // 改成 if 嵌套。
        if (/core/.test(spec) && !allowed.has(spec)) {
          offenders.push(`${file} → ${spec}`);
        }
        m = re.exec(src);
      }
    }

    assert.deepEqual(
      offenders,
      [],
      `hook 只能依赖 core/events/chain.js 这一个模块（ADR-149 决策二的「窄」），但有：${offenders.join('、')}`,
    );
  });

  it('core/events/chain.ts 与 lock.ts 不反向依赖 hook 或 adapters', () => {
    for (const file of ['chain.ts', 'lock.ts']) {
      const src = readFileSync(join(process.cwd(), 'src', 'core', 'events', file), 'utf-8');
      assert.equal(
        /from\s+['"][^'"]*(hook|adapters)[^'"]*['"]/.test(src),
        false,
        `core/events/${file} 不得反向依赖 hook 或 adapters —— 依赖方向必须单向向下`,
      );
    }
  });
});

// ─── 上链原语的纯函数性质 ─────────────────────────────────────────────

describe('ADR-149 · 上链原语的正确性', () => {
  it('stableStringify 的键序不受插入顺序影响', () => {
    const a = stableStringify({ b: 1, a: 2 });
    const b = stableStringify({ a: 2, b: 1 });
    assert.equal(a, b, '键序漂移会让同一内容算出不同 hash —— 链校验必误报');
  });

  it('buildChainedEnvelope 的 hash 与手算一致', () => {
    const existing = [
      {
        ts: '2026-01-01T00:00:00.000Z',
        runSeq: 1,
        slice: 's',
        run: null,
        type: 'a.b',
        actor: 'cli',
        payload: {},
        hash: 'prevhash',
      },
    ];
    const envelope = buildChainedEnvelope({
      slice: 's',
      type: 'a.c',
      actor: 'cli',
      payload: { x: 1 },
      existing: existing as never,
    });
    assert.equal(envelope.prevHash, 'prevhash', '链尾必须接上');
    assert.equal(envelope.runSeq, 2, 'runSeq 必须是文件最大号 + 1');
    const { hash, ...rest } = envelope;
    assert.equal(sha256Hex(canonicalEventContent(rest as never)), hash);
  });

  it('findChainTail 只认已上链的事件（老事件没有 hash）', () => {
    const envs = [
      { ts: 't', runSeq: 1, slice: 's', run: null, type: 'a.b', actor: 'x', payload: {} },
      {
        ts: 't',
        runSeq: 2,
        slice: 's',
        run: null,
        type: 'a.b',
        actor: 'x',
        payload: {},
        hash: 'h1',
      },
      { ts: 't', runSeq: 3, slice: 's', run: null, type: 'a.b', actor: 'x', payload: {} },
    ];
    assert.equal(findChainTail(envs as never), 'h1', '老事件没有 hash，不能当链尾');
  });

  it('acquireEventLock 拿不到锁时返回 null（不抛），释放后可再拿', () => {
    const fx = makeFixture();
    try {
      const first = acquireEventLock(fx.eventFile, { timeoutMs: 100 });
      assert.ok(first, '第一次应当拿到锁');

      // 同一个进程再拿一次 —— 锁是独占的，拿不到
      const second = acquireEventLock(fx.eventFile, { timeoutMs: 100, retryDelayMs: 5 });
      assert.equal(second, null, '锁是独占的，第二个必须拿不到');

      first.release();
      const third = acquireEventLock(fx.eventFile, { timeoutMs: 100 });
      assert.ok(third, '释放之后必须能再拿到');
      third?.release();
    } finally {
      fx.cleanup();
    }
  });
});
