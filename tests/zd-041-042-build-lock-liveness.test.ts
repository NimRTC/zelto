// ZD-041 / ZD-042：构建锁必须有**持有者探活**与**等锁可见性**
//
// ── ZD-041：死持有者会锁死所有后续构建/测试 ───────────────────────────
//
// 病灶（实测 nimrtc v1.4 驾驶舱联调，2026-11-25）：
//
//   `acquireBuildLock()` 原来只有一条判据：**mtime 超过 10 分钟就当陈旧锁接管**。
//
//   锁目录一旦被 `mkdirSync` 建出来，mtime 就**再也不变** ——
//   它不再代表「有人在干活」，只代表「曾经有人来过」。
//
//   实测后果：4 个 `test.mjs` 进程在拿到锁目录之后**全部死亡**
//   （0 children = 没在跑任何测试），而它们的父 `cmd` 还活着，
//   从进程树上看不出异常 —— 纯空转在 `sleepSync(200)` 的轮询里，
//   要等 `timeoutMs = 15 分钟` 才抛错。工作树**完全停滞 15 分钟**。
//
// ── 同一条判据的另一半：长任务被误判成死锁 ───────────────────────────
//
//   一次真实的全量测试可能跑满十几分钟，期间 mtime 也不变。
//   所以「mtime 旧」既可能是死锁，也可能是长任务 —— **判据不足**。
//
// 修法：锁目录里写 `owner.json`（pid / startedAt / hostname），
// 抢锁前 `process.kill(pid, 0)` 探活 —— ESRCH 即判死、立即接管。
// 这条把「死持有者」与「长任务」**区分开**了：活着就不接管，
// 哪怕它已经跑了 40 分钟。
//
// 心跳是**诊断信息**，**不是接管判据**：持有者每 30 秒触碰一次 mtime。
// 接管判据是**纯探活** —— `process.kill(pid, 0)`，ESRCH 即判死、立即接管。
//
// 为什么心跳不做判据（落地时改的，注释曾写成「探活失败 **且** 心跳停了才判死」）：
// 那样会让 ZD-041 **修不好** —— 崩溃的进程留下的锁 mtime 是「刚刚」，
// 宽限期里新来的构建照样被卡住，而实测症状是「停滞 15 分钟」。
// pid 复用**在探活这条判据下不是问题**：复用的新进程若活着，探活就返回「活着」。
// 心跳只用来区分「持有者活着但在跑长任务」与「持有者崩了」。
//
// ── ZD-042：并发测试互抢锁，等待过程完全静默 ─────────────────────────
//
// 实测：同一次联调里出现 4 个并行的 `npm test`（不同终端/会话），
// 它们全都 `mkdirSync` 失败 → 空转等锁，**没有任何一行输出**
// （既不说「在等谁」，也不说「等了多久」）。
// 人看到的现象是「测试卡住了」，而不是「测试在排队」。
//
// 修法：等锁时**必须说话** —— 等过 5s / 30s / 60s 各打一行，
// 报出持有者 pid、已持有多久、已等多久。
//
// C1：状态只在文件里（owner.json 就在锁目录里）—— 无内存状态、无 daemon。

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

// 锁的实现是 `.mjs`（构建脚本不进 `src/`，也不进 `tsc` 的编译范围）。
// 解析方式与 `adr-080-build-lock.test.ts` 一致 —— 按**仓库根**找。
const repoRoot = (() => {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    if (existsSync(join(dir, 'package.json'))) return dir;
    const up = dirname(dir);
    if (up === dir) throw new Error('找不到仓库根（没有 package.json）');
    dir = up;
  }
})();

const lockModulePath = join(repoRoot, 'scripts', 'build-lock.mjs');

type LockApi = typeof import('../scripts/build-lock.mjs');

const {
  acquireBuildLock,
  releaseBuildLock,
  withBuildLock,
  inspectBuildLock,
  isProcessAlive,
  LOCK_NAME,
} = (await import(pathToFileURL(lockModulePath).href)) as LockApi;

/** 造一个「持有者已死」的锁：owner.json 里的 pid 指向一个不存在的进程 */
function writeDeadOwnerLock(root: string): string {
  const lockDir = join(root, LOCK_NAME);
  mkdirSync(lockDir, { recursive: true });
  writeFileSync(
    join(lockDir, 'owner.json'),
    JSON.stringify({
      // 用一个**一定不存在**的大 pid（Windows 合法 pid 上限约 32 bit）。
      pid: 0x7ffffffe,
      startedAt: new Date().toISOString(),
      // ⚠️ 必须是**本机**的 hostname ——
      //
      // 持有者不在本机时（跨主机 / 不同 PID 命名空间），
      // 本机 `process.kill(pid, 0)` 对远端 pid 会返回 ESRCH，
      // 但那个进程可能好好地活着 → 判「已死」就会**抢走活人的锁**。
      // 所以 `isStaleLock` 对**异机**持有者不接管（退化成 mtime 兜底）。
      //
      // 这个夹具要测的是「**本机**上死掉的持有者」，
      // 所以 hostname 必须是本机的 —— 之前写死 'test-host'，
      // 在加了跨主机保护之后，那个夹具就测不到「本机死持有者」这条路径了。
      hostname: hostname(),
      label: 'npm test',
    }),
    'utf-8',
  );
  return lockDir;
}

/**
 * 造一个「持有者在**别的机器**上」的锁 —— 用来验跨主机保护。
 *
 * 形状：pid 指向一个不存在的进程（看起来像死了），
 * 但 hostname 是别的机器 → 本机探活**不可信** → 不许接管。
 */
function writeForeignHostLock(root: string): string {
  const lockDir = join(root, LOCK_NAME);
  mkdirSync(lockDir, { recursive: true });
  writeFileSync(
    join(lockDir, 'owner.json'),
    JSON.stringify({
      pid: 0x7ffffffe,
      startedAt: new Date().toISOString(),
      hostname: 'some-other-host',
      label: 'npm test',
    }),
    'utf-8',
  );
  return lockDir;
}

describe('ZD-041 · 构建锁的持有者探活', () => {
  it('锁目录里有 owner.json，记录 pid / startedAt / hostname', () => {
    const root = mkdtempSync(join(tmpdir(), 'zelto-lock-'));
    try {
      const lock = acquireBuildLock(root);
      const ownerFile = join(lock, 'owner.json');
      assert.ok(existsSync(ownerFile), 'owner.json 必须存在（探活判据的依据）');
      const owner = JSON.parse(readFileSync(ownerFile, 'utf-8')) as {
        pid: number;
        startedAt: string;
        hostname: string;
      };
      assert.equal(owner.pid, process.pid, 'owner.json 记的必须是当前持有者的 pid');
      assert.ok(owner.startedAt.length > 0, '必须有开始时刻');
      assert.ok(owner.hostname.length > 0, '必须有主机名');
      releaseBuildLock(lock);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('持有者已死 → 立即接管（不必等 10 分钟）', () => {
    const root = mkdtempSync(join(tmpdir(), 'zelto-lock-'));
    try {
      writeDeadOwnerLock(root);
      // 关键：mtime 是「刚刚」—— 证明接管**不是**靠 mtime 老，而是靠探活
      const started = Date.now();
      const lock = acquireBuildLock(root, 5000);
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 4000, `接管应该很快，实际 ${elapsed}ms（不该靠等 10 分钟 mtime）`);
      const owner = JSON.parse(readFileSync(join(lock, 'owner.json'), 'utf-8')) as { pid: number };
      assert.equal(owner.pid, process.pid, '接管后 owner.json 应该是新持有者');
      releaseBuildLock(lock);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('持有者在**别的机器**上 → 不接管（异机 pid 探活不可信）', () => {
    // ── 为什么这条要守 ────────────────────────────────────────────────
    //
    // pid 是**本机**的进程号。在共享网络文件系统、或 PID 命名空间不同的
    // 容器里，本机 `process.kill(远端pid, 0)` 会返回 **ESRCH** ——
    // 但那个进程**可能好好地活着**。
    //
    // 那样判「持有者已死」→ 抢走活人的锁 → 两个进程同时写 `dist/`。
    // 那比死锁更糟。
    //
    // `owner.json` 里记了 `hostname` 却从不校验，就是这个坑的伏笔。
    const root = mkdtempSync(join(tmpdir(), 'zelto-lock-foreign-'));
    try {
      writeForeignHostLock(root);
      // 锁是「刚刚」建的（mtime 新鲜）→ 异机持有者不该被接管
      // → 拿锁必须**等**，等不到就超时抛错。
      assert.throws(
        () => acquireBuildLock(root, 300),
        /构建锁|锁/i,
        '异机持有者的锁不该被抢走 —— 异机 pid 探活不可信',
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('持有者还活着 → 不接管（哪怕它已经跑很久）', () => {
    const root = mkdtempSync(join(tmpdir(), 'zelto-lock-'));
    try {
      // 当前进程自己当持有者 —— 它活着
      const lock = acquireBuildLock(root);
      // 第二个拿锁者必须**等**，等不到就报错（而不是抢走活人的锁）
      assert.throws(() => acquireBuildLock(root, 300), /构建锁|锁/i, '活着的持有者的锁不该被抢走');
      releaseBuildLock(lock);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('isProcessAlive：ESRCH 判死、EPERM 判活（不许误抢活人的锁）', () => {
    // 当前进程活着
    assert.equal(isProcessAlive(process.pid), true);
    // 一个几乎不可能存在的 pid
    assert.equal(isProcessAlive(0x7ffffffe), false);
    // 非法 pid 判死（不会有人真的持有它）
    assert.equal(isProcessAlive(0), false);
    assert.equal(isProcessAlive(-1), false);
  });

  it('inspectBuildLock：只读报告锁的状态', () => {
    const root = mkdtempSync(join(tmpdir(), 'zelto-lock-'));
    try {
      // 没有锁
      const none = inspectBuildLock(root);
      assert.equal(none.exists, false);
      assert.equal(none.owner, null);

      // 有锁，且持有者是本进程
      const lock = acquireBuildLock(root);
      const state = inspectBuildLock(root);
      assert.equal(state.exists, true);
      assert.equal(state.owner?.pid, process.pid);
      assert.equal(state.ownerAlive, true);
      assert.equal(state.stale, false, '活着的持有者不该被判成陈旧');
      releaseBuildLock(lock);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('inspectBuildLock：持有者已死 → stale 为 true', () => {
    const root = mkdtempSync(join(tmpdir(), 'zelto-lock-'));
    try {
      writeDeadOwnerLock(root);
      const state = inspectBuildLock(root);
      assert.equal(state.exists, true);
      assert.equal(state.ownerAlive, false);
      assert.equal(state.stale, true, '死持有者的锁必须被判成可接管');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('ZD-042 · 等锁可见性', () => {
  it('等过 5 秒时会打印持有者信息（子进程实测）', () => {
    const root = mkdtempSync(join(tmpdir(), 'zelto-lock-'));
    try {
      // 当前进程持有锁
      const first = acquireBuildLock(root);

      // 起一个子进程去等锁 —— 它必须**打印**持有者信息，而不是静默空转
      const script = `
        import { acquireBuildLock } from ${JSON.stringify(pathToFileURL(lockModulePath).href)};
        try { acquireBuildLock(${JSON.stringify(root)}, 8000); } catch (e) { console.error(e.message); }
      `;
      let stderr = '';
      try {
        // 用 `spawnSync` 而不是 `execFileSync` —— 后者在**成功**时
        // 不把 stderr 交回来（只在抛错时才有 `err.stderr`）。
        // 而这个子进程是**故意** catch 掉错误再正常退出的（退出码 0），
        // 所以必须用能同时拿到两路输出的形式。
        const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
          encoding: 'utf-8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 30_000,
        });
        stderr = r.stderr ?? '';
      } catch (err) {
        stderr = String((err as { stderr?: string }).stderr ?? '');
      }
      assert.match(
        stderr,
        /等待构建锁/,
        '等锁时必须说话 —— 否则人看到的现象是「卡住了」而不是「在排队」',
      );
      assert.match(stderr, /pid/, '可见性消息必须报出持有者 pid');
      releaseBuildLock(first);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('ZD-041 · 锁的生命周期', () => {
  it('withBuildLock 在回调期间持有锁，回调结束后释放', () => {
    const root = mkdtempSync(join(tmpdir(), 'zelto-lock-'));
    try {
      let seenInside: boolean | null = null;
      withBuildLock(root, () => {
        seenInside = existsSync(join(root, LOCK_NAME));
      });
      assert.equal(seenInside, true, '回调期间锁必须存在');
      assert.equal(existsSync(join(root, LOCK_NAME)), false, '回调结束后锁必须释放');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
