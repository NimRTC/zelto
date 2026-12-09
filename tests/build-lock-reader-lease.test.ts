// 构建锁的**读者租约**与**接管竞态**（2026-12-08）
//
// ── 病灶一：`test-quick.mjs` 把整段测试放在**写锁**内 ──────────────────
//
// 写锁是排他的。于是快测跑的那 10 分钟里，**任何** `npm run build`
// 都被挡住 —— 而快测**只读** `dist/`，它并不需要排他权。
//
// 两难：
//   - 不拿锁 → 并发构建 `rm -rf dist/` → 验收测试读到「不存在」
//     （正是 ADR-080 要挡的那件事）；
//   - 拿写锁 → 构建被挡 10 分钟。
//
// **读者租约**把两件事分开：读者登记自己（不排他），
// 写者在**动手删 `dist/` 之前**先等读者退场。
//
// ── 病灶二：陈旧锁接管的**竞态窗口** ──────────────────────────────────
//
// 原实现：
//
//     if (isStaleLock(lockDir)) { rmSync(lockDir, ...); continue; }
//
// 「判定陈旧」与「删除」之间有一个窗口。若这期间原来的持有者
// **恰好拿到同一个 pid 复活**（pid 复用是真的），
// 那么它 mkdir 成功 → 它是活着的持有者 → 而 A 紧接着把它的锁删了。
//
// 结果：两个进程同时写 `dist/`。那比死锁更糟。
//
// 修法：**rename 抢锁**。rename 是原子的 —— 成功即等于拿到所有权。
// 再加一道**二次确认**（rename 前后读 owner 的 pid，变了就放回去）。

import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';

const repoRoot = (() => {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    if (existsSync(join(dir, 'package.json'))) return dir;
    const up = dirname(dir);
    if (up === dir) throw new Error('找不到仓库根（没有 package.json）');
    dir = up;
  }
})();

type LockApi = typeof import('../scripts/build-lock.mjs');

const {
  acquireBuildLock,
  releaseBuildLock,
  registerReaderLease,
  waitForReadersToLeave,
  waitForWriterToLeave,
} = (await import(pathToFileURL(join(repoRoot, 'scripts', 'build-lock.mjs')).href)) as LockApi;
function makeRoot(): string {
  return mkdtempSync(join(tmpdir(), 'zelto-reader-'));
}

describe('构建锁 · 读者租约', () => {
  it('登记租约 → 有活着的读者', () => {
    const root = makeRoot();
    try {
      const release = registerReaderLease(root, 'test-reader');
      try {
        const readersDir = join(root, '.build-lock-readers');
        assert.ok(existsSync(readersDir), '租约目录必须存在');
        const files = readdirSync(readersDir);
        assert.equal(files.length, 1, '应有一个租约文件');
        const lease = JSON.parse(readFileSync(join(readersDir, files[0]), 'utf-8')) as {
          pid: number;
          hostname: string;
          label: string;
        };
        assert.equal(lease.pid, process.pid, '租约要记自己的 pid（探活靠它）');
        assert.ok(lease.hostname, '租约要记 hostname（跨主机不能抢）');
        assert.equal(lease.label, 'test-reader');
      } finally {
        release();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('释放租约 → 租约文件消失（不留在磁盘上）', () => {
    const root = makeRoot();
    try {
      const release = registerReaderLease(root, 'test-reader');
      release();
      const readersDir = join(root, '.build-lock-readers');
      const files = existsSync(readersDir) ? readdirSync(readersDir) : [];
      assert.equal(files.length, 0, `租约必须被删掉，实际还剩：${files.join(', ')}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('**活着的读者**让写者等不到 → 明确报错（不硬闯）', () => {
    const root = makeRoot();
    try {
      // 读者活着（本进程）→ 写者不能动手。
      const release = registerReaderLease(root, 'test-reader');
      try {
        assert.throws(
          () => waitForReadersToLeave(root, 300),
          /读者|dist/,
          '有活着的读者时，写者必须明确报错 —— 硬闯就是读到一半的目录',
        );
      } finally {
        release();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('读者退场后 → 写者可以动手', () => {
    const root = makeRoot();
    try {
      const release = registerReaderLease(root, 'test-reader');
      release();
      // 不该抛 —— 没人读了。
      waitForReadersToLeave(root, 500);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('**死掉的读者**不构成阻碍（探活判定）', () => {
    const root = makeRoot();
    try {
      // 造一个「主人已死」的租约 —— pid 用一个几乎不可能活着的值。
      // Windows 上 pid 是 32 位；用 0x7fffffff（2147483647）。
      const readersDir = join(root, '.build-lock-readers');
      mkdirSync(readersDir, { recursive: true });
      writeFileSync(
        join(readersDir, 'reader-dead.json'),
        JSON.stringify({
          pid: 2147483647,
          startedAt: new Date().toISOString(),
          hostname: hostname(),
          label: 'dead-reader',
        }),
        'utf-8',
      );
      // 死读者 → 不该挡住写者。
      waitForReadersToLeave(root, 500);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('**别的机器**上的读者 → 保守当成「活着」（不抢别人的锁）', () => {
    const root = makeRoot();
    try {
      const readersDir = join(root, '.build-lock-readers');
      mkdirSync(readersDir, { recursive: true });
      writeFileSync(
        join(readersDir, 'reader-remote.json'),
        JSON.stringify({
          pid: 12345,
          startedAt: new Date().toISOString(),
          hostname: 'some-other-host',
          label: 'remote-reader',
        }),
        'utf-8',
      );
      // 跨主机 → 本机探活那个 pid 毫无意义 → 必须保守当「活着」。
      assert.throws(
        () => waitForReadersToLeave(root, 300),
        /读者|dist/,
        '跨主机的读者不能被本机判成死的（那是抢活人的锁）',
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('构建锁 · 陈旧锁接管的竞态', () => {
  it('陈旧锁（主人已死）能被接管', () => {
    const root = makeRoot();
    try {
      // 造一个主人已死的锁。
      const lockDir = join(root, '.build-lock');
      mkdirSync(lockDir, { recursive: true });
      writeFileSync(
        join(lockDir, 'owner.json'),
        JSON.stringify({
          pid: 2147483647,
          startedAt: new Date().toISOString(),
          hostname: hostname(),
          label: 'dead',
        }),
        'utf-8',
      );

      const lock = acquireBuildLock(root, 5000);
      assert.ok(existsSync(lock));
      releaseBuildLock(lock);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('**活着的持有者**的锁不被抢', () => {
    const root = makeRoot();
    try {
      const first = acquireBuildLock(root);
      // 第二个拿锁者等不到就报错 —— 说明它**没有**抢走活人的锁。
      assert.throws(() => acquireBuildLock(root, 300), /构建锁|锁/i);
      releaseBuildLock(first);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('接管用 **rename**（原子）—— 不会留下「判完还没删」的窗口', () => {
    // 这条钉住**实现形状**：接管必须走 rename，而不是「判定后直接 rm」。
    //
    // 判据：源码里接管路径必须有 `renameSync`，且**不能**是
    // 「isStaleLock → rmSync(lockDir) → continue」这个形状。
    //
    // 为什么形状也要钉：形状变了，竞态就回来了，
    // 而竞态**测不出来**（它需要两个进程精确地在窗口里撞上）。
    // 所以只能用**形状**来守。
    const src = readFileSync(join(repoRoot, 'scripts', 'build-lock.mjs'), 'utf-8');
    assert.ok(
      src.includes('renameSync(lockDir, tombstone)'),
      '接管必须走 rename（原子操作）—— 直接 rm 会留竞态窗口',
    );
    assert.ok(
      !/isStaleLock\([^)]*\)\s*\{\s*rmSync\(lockDir/.test(src),
      '不能是「判定陈旧就直接删锁目录」的形状',
    );
  });

  it('接管之后，锁属于**新持有者**', () => {
    const root = makeRoot();
    try {
      // 造一个主人已死的锁。
      const lockDir = join(root, '.build-lock');
      mkdirSync(lockDir, { recursive: true });
      writeFileSync(
        join(lockDir, 'owner.json'),
        JSON.stringify({
          pid: 2147483647,
          startedAt: new Date().toISOString(),
          hostname: hostname(),
          label: 'dead',
        }),
        'utf-8',
      );

      // 拿锁 —— 接管路径会跑（rename + 二次确认）。
      const lock = acquireBuildLock(root, 5000);
      assert.ok(existsSync(lock));
      // 接管之后，锁目录里应该是**新持有者**的 owner.json。
      const owner = JSON.parse(readFileSync(join(lock, 'owner.json'), 'utf-8')) as { pid: number };
      assert.equal(owner.pid, process.pid, '接管后锁属于新持有者');
      releaseBuildLock(lock);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ─── 读者/写者**互等**的死锁（2026-12-08）──────────────────────────────
//
// ── 病灶 ──────────────────────────────────────────────────────────────
//
// 两个 `npm test` 并发时，两边会**互等**：
//
//   写者 W：拿着写锁 → `buildDistTest()` → `waitForReadersToLeave()`
//           → 看到 R 的租约 → 等 R 退场
//   读者 R：挂着租约 → `waitForWriterToLeave()`
//           → 看到 W 的写锁 → 等 W 退场
//
// A 等 B，B 等 A —— **环闭上了**，两边都等到超时才报错。
//
// 为什么之前没暴露：`test-quick.mjs` 早就有租约，但它**不构建** `dist-test/`，
// 也就不会在「拿租约」的同时去「拿写锁」—— 环闭不上。
// 这次给 `test.mjs` 也加租约（它要先构建再测试），环就闭上了。
//
// ── 修法 ──────────────────────────────────────────────────────────────
//
// 读者发现**有活着的写者**时，**先撤销自己的租约**再等。
// 租约的语义是「我正在读产物目录」；还没开始读就挂着它是**撒谎** ——
// 撒谎会让写者以为有人在读，从而一直等下去。
//
// 撤销后写者能推进到重建、释放锁；读者下一轮重新读 owner，
// 确认没人写 → 开跑。环打开了。
describe('构建锁 · 读者/写者互等的死锁', () => {
  it('发现活着的写者 → **撤销自己的租约**（解除死锁的第一步）', () => {
    const root = makeRoot();
    try {
      // 造一个**活着**的写者（本进程持锁）。
      const lock = acquireBuildLock(root);

      let releaseReader: (() => void) | null = registerReaderLease(root, 'test-reader');
      let revoked = false;
      const revoke = () => {
        revoked = true;
        if (releaseReader) {
          releaseReader();
          releaseReader = null;
        }
      };

      try {
        // 等写者退场 —— 它还活着，所以会走「撤销租约」那条路。
        // 这里给一个短超时：撤销后依然等不到写者 → 抛错，但**撤销已经发生**。
        assert.throws(
          () => waitForWriterToLeave(root, 500, revoke),
          /写者|dist/,
          '写者一直不走时必须明确报错（fail closed）',
        );
        assert.ok(revoked, '发现活着的写者时必须撤销租约 —— 否则死锁');
        assert.equal(releaseReader, null, '撤销后不该再持有租约');

        // 关键：**租约文件必须真的没了** —— 否则写者那边还是以为有人在读。
        const readersDir = join(root, '.build-lock-readers');
        const files = existsSync(readersDir) ? readdirSync(readersDir) : [];
        assert.equal(files.length, 0, `撤销后租约文件必须消失，实际还剩：${files.join(', ')}`);
      } finally {
        if (releaseReader) releaseReader();
        releaseBuildLock(lock);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('撤销租约后 → 写者能立刻推进（不再被读者挡住）', () => {
    const root = makeRoot();
    try {
      const lock = acquireBuildLock(root);
      try {
        // 读者：登记租约 → 发现写者活着 → 撤销 → 等写者。
        let releaseReader: (() => void) | null = registerReaderLease(root, 'test-reader');
        const revoke = () => {
          if (releaseReader) {
            releaseReader();
            releaseReader = null;
          }
        };
        assert.throws(() => waitForWriterToLeave(root, 300, revoke), /写者|dist/);
        if (releaseReader) releaseReader();

        // 写者这边：现在没有活着的读者了 → 不该被挡。
        waitForReadersToLeave(root, 500);
      } finally {
        releaseBuildLock(lock);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('**没有**撤销回调时保持旧行为（只等，不动租约）', () => {
    // 为什么要守这条：`waitForWriterToLeave` 以前**没有**第三个参数。
    // 不传回调时必须保持「只等」—— 不能偷偷删别人的租约。
    const root = makeRoot();
    try {
      const lock = acquireBuildLock(root);
      const releaseReader = registerReaderLease(root, 'test-reader');
      try {
        assert.throws(() => waitForWriterToLeave(root, 300), /写者|dist/);

        // 租约还在 —— 没传回调就不该被动它。
        const readersDir = join(root, '.build-lock-readers');
        const files = existsSync(readersDir) ? readdirSync(readersDir) : [];
        assert.equal(files.length, 1, '没传回调时租约必须原样保留');
      } finally {
        releaseReader();
        releaseBuildLock(lock);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('`test.mjs` **不再**把整段测试放在写锁内（死锁的另一半）', () => {
    // 这条钉住**实现形状**：`test.mjs` 必须把「构建」与「跑测试」分成两段，
    // 中间**释放写锁**，测试阶段只拿**读者租约**。
    //
    // 为什么形状也要钉：死锁需要两个进程精确地对撞才复现，
    // 单进程测不出来 —— 只能用**形状**来守。
    const src = readFileSync(join(repoRoot, 'scripts', 'test.mjs'), 'utf-8');

    // 有写锁（构建阶段）
    assert.ok(src.includes('withBuildLock(root'), '构建阶段必须拿写锁');
    // 有读者租约（测试阶段）
    assert.ok(src.includes('registerReaderLease(root'), '测试阶段必须拿读者租约');
    // 释放租约的回调（解除死锁）
    assert.ok(
      src.includes('waitForWriterToLeave(root, undefined, revokeLease)'),
      '等待写者时必须传撤销回调 —— 否则读者与写者互等',
    );
    // 跑测试那段**不在**写锁闭包里
    const lockStart = src.indexOf('withBuildLock(root, () => {');
    const runTests = src.indexOf('runTests();');
    assert.ok(lockStart !== -1 && runTests !== -1, '两段都要在');
    const lockEnd = src.indexOf('});', lockStart);
    assert.ok(runTests > lockEnd, '跑测试必须在写锁闭包**之外** —— 否则读者与写者永远互等');
  });

  for (const script of ['test.mjs', 'test-quick.mjs']) {
    it(`${script} 连续遇到写者后仍须持有租约才能开始测试`, () => {
      const src = readFileSync(join(repoRoot, 'scripts', script), 'utf-8');
      const start = src.indexOf('const revokeLease =');
      const wait = src.indexOf('waitForWriterToLeave(root, undefined, revokeLease);', start);
      const end = src.indexOf('while (!releaseReader)', wait);
      assert.ok(start >= 0 && end >= 0, '撤销后必须循环重试登记');
      const closing = /\n\s*\}/.exec(src.slice(end));
      assert.ok(closing);
      const body = src.slice(start, end + closing.index + closing[0].length);
      let leases = 1;
      let attempts = 0;
      runInNewContext(`${body}\nif (!releaseReader) throw new Error('missing lease');`, {
        root: '',
        releaseReader: () => {
          leases -= 1;
        },
        registerReaderLease: () => {
          leases += 1;
          return () => {
            leases -= 1;
          };
        },
        waitForWriterToLeave: (_root: string, _timeout: unknown, revoke: () => void) => {
          if (attempts++ < 3) revoke();
        },
      });
      assert.equal(attempts, 4);
      assert.equal(leases, 1, '测试开始时必须保留一个有效租约');
    });
  }

  it('快测原地编译前也必须等待读者退场', () => {
    const src = readFileSync(join(repoRoot, 'scripts', 'test-quick.mjs'), 'utf-8');
    const lock = src.indexOf('withBuildLock(root');
    const wait = src.indexOf('waitForReadersToLeave(root)', lock);
    const compile = src.indexOf('const tscBin', lock);
    assert.ok(wait > lock && wait < compile);
  });

  it('`buildDistTest()` 会等读者退场（`dist-test/` 原地覆写要互斥）', () => {
    // 为什么这条重要：`tsc -p tsconfig.test.json` **不清空** `dist-test/`，
    // 而是原地覆写 —— 读者会读到**写到一半**的模块：
    //
    //     SyntaxError: The requested module './format.js' does not provide
    //     an export named 'extractSection'
    //
    // 源码里明明有那个 export —— 因为文件正被改写。
    const src = readFileSync(join(repoRoot, 'scripts', 'build-dist.mjs'), 'utf-8');
    assert.ok(
      src.includes('export function buildDistTest'),
      '必须有独立的 buildDistTest() —— dist-test/ 的保护不能靠调用方自觉',
    );
    const fnStart = src.indexOf('export function buildDistTest');
    const body = src.slice(fnStart, fnStart + 2000);
    assert.ok(
      body.includes('waitForReadersToLeave(root)'),
      'buildDistTest() 必须先等读者退场 —— 否则读者读到半写模块',
    );
  });
});
