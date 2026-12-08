#!/usr/bin/env node
// 构建/测试的**互斥锁** —— 让「写 dist/」与「读 dist/」不重叠。
//
// ── 为什么需要它（ADR-080）──────────────────────────────────────────
//
//   `npm run build` 会**先删 `dist/` 再重建**（D-1：产物目录必须是当前源码的
//   精确映射）。删掉到建好之间有一个**空窗期**。
//
//   在这个空窗期里，任何读 `dist/` 的进程看到的是「不存在」：
//
//     Error: Cannot find module 'D:\MyOpen\Zelto\dist\cli\index.js'
//       code: 'MODULE_NOT_FOUND'
//
//   验收测试（`tests/acceptance/**`）跑的是**真实 CLI 进程**
//   （`dist/cli/index.js`）—— 它落在空窗期里就全红。
//   实测（2026-11-18）：全量 `npm test` 与一次 `npm run build` 并发时，
//   6 个验收用例红，全是这一个错；而它们**单独跑是绿的**。
//   判据没错，是被环境打掉的。
//
// ── 为什么不用「目录原子替换」（rename）──────────────────────────────
//
//   本来想用「编译到 .dist-new/ → 一次性 rename 换名」来消除空窗。
//   实测在 Windows 上**行不通**：
//
//     Error: EPERM: operation not permitted, rename 'D:\MyOpen\Zelto\dist'
//
//   目录 rename 在 Windows 上要求没有进程持有该目录（或其子目录）的句柄 ——
//   文件监视器（编辑器 / Cursor 的索引器）随时可能持有。
//   失败还是**偶发**的：换个时刻跑就成功了。
//
//   那是**环境依赖的判据** —— 不能拿它当保证。
//   所以换一条路：**用锁把「写」与「读」彻底分开**。
//
// ── 本模块的语义 ─────────────────────────────────────────────────────
//
//   锁是**目录**（`mkdir` 在 Windows 与 POSIX 上都是原子的：
//   已存在时抛 EEXIST）。
//   拿不到锁就**等** —— 而不是抢、也不是报错。
//
// ── 持有者探活 + 心跳 + 等锁可见性（ZD-041 / ZD-042）─────────────────
//
//   原实现只有一条判据：**mtime 超过 10 分钟就当陈旧锁接管**。
//   这条判据**不足**，有两个方向的错：
//
//   1. **死持有者锁死一切**（ZD-041）
//      锁目录一旦被 `mkdirSync` 建出来，mtime 就**再也不变** ——
//      它不再代表「有人在干活」，只代表「曾经有人来过」。
//      实测（2026-11-25）：4 个 `test.mjs` 进程在拿到锁目录之后**全部死亡**
//      （0 children = 没在跑任何测试），而它们的父 `cmd` 还活着，
//      从进程树上看不出异常 —— 纯空转在 `sleepSync(200)` 的轮询里，
//      要等 15 分钟超时才抛错。工作树完全停滞 15 分钟。
//
//   2. **长任务被误判成死锁**（同一条判据的另一半）
//      一次真实的全量测试可能跑满十几分钟，期间 mtime 也不变。
//      所以「mtime 旧」既可能是死锁，也可能是长任务 —— **判据不足**。
//
//   修法（两件事一起做，缺一不可）：
//
//   - **持有者探活**：锁目录里写 `owner.json`（`{pid, startedAt, hostname}`），
//     抢锁前 `process.kill(pid, 0)` 探活 —— ESRCH 即判死、立即接管。
//     这条把「死持有者」与「长任务」**区分开**了：活着就不接管，
//     哪怕它已经跑了 40 分钟。
//
//   - **心跳**：持有者在 `fn()` 期间每 30 秒触摸一次锁目录 mtime。
//
//     ⚠️ **心跳不是接管判据** —— 它降级为**诊断信息**。
//     原来打算用「探活失败 **且** 心跳停了才判死」来挡 pid 复用，
//     但那样会让 ZD-041 **修不好**：崩溃的进程留下的锁 mtime 是「刚刚」，
//     宽限期 90 秒里新来的构建照样被卡住 —— 而实测症状是「停滞 15 分钟」。
//     pid 复用**在探活这条判据下不是问题**：复用的新进程若活着，探活就返回「活着」。
//
//     所以接管判据是**纯探活**（`process.kill(pid, 0)`）：
//     活着 → 不接管（哪怕它已经跑了 40 分钟）；死了 → 立即接管。
//     心跳只用来区分「持有者活着但在跑长任务」与「持有者崩了」，
//     让人（`inspectBuildLock`）看得出来。
//
//   - **等锁可见性**（ZD-042）：等锁时**必须说话**。
//     原实现 `sleepSync(200)` 一声不吭 —— 人看到的现象是
//     「测试卡住了」，而不是「测试在排队」。
//     现在等过 5s / 30s / 60s 会打一行：持有者 pid、已持有多久、已等多久。
//
// C1：状态只在文件里（owner.json 就在锁目录里）—— 没有内存状态、没有 daemon。

import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';

const LOCK_NAME = '.build-lock';

/** 持有者信息文件名（放在锁目录里） */
const OWNER_FILE = 'owner.json';

/**
 * 心跳间隔 —— 持有者每这么久触碰一次锁目录的 mtime。
 *
 * 为什么是 30 秒：够细（长任务不会因为心跳停了 30 秒就误判），
 * 也够粗（一次 `utimesSync` 的开销可以忽略）。
 */
const HEARTBEAT_INTERVAL_MS = 30_000;

/** 锁目录 mtime 多久不变就当陈旧（兜底判据，兜住「owner.json 缺失/损坏」） */
const staleMs = 10 * 60 * 1000;

/**
 * 读者租约目录 —— 只读 `dist/` 的进程在这里登记自己。
 *
 * ── 为什么需要它（2026-12-08）─────────────────────────────────────────
 *
 * 写锁是**排他**的：拿到它就意味着「我在改 `dist/`」。
 * 但**只读** `dist/` 的进程（`test-quick.mjs` 跑测试）不需要排他权 ——
 * 它只是不能被写锁「从底下抽走」。
 *
 * 此前 `test-quick.mjs` 把**整段测试**放在写锁内（约 10 分钟）——
 * 代价是：这 10 分钟里**任何** `npm run build` 都被挡住。
 *
 * 两难：
 *   - 不拿锁 → 并发构建会 `rm -rf dist/` → 验收测试读到「不存在」；
 *     这正是 ADR-080 要挡的那件事。
 *   - 拿写锁 → 构建被挡 10 分钟。
 *
 * **读者租约**把这两件事分开：
 *   - 读者登记自己（不排他）→ 多个读者可以同时跑；
 *   - 写者在**动手删 `dist/` 之前**先等读者退场。
 *
 * 于是「跑测试」不再占着写锁；构建要等读者读完 ——
 * 而等待是**必要且短暂**的（读者读完就退出）。
 */
const READERS_DIR = '.build-lock-readers';

/**
 * 写者等读者退场的**上限**。
 *
 * 超过就**明确报错**（fail closed），**不**硬闯 ——
 * 硬闯就是在读者正读 `dist/` 时把它删掉重建，
 * 那正是 ADR-080 要挡的「读到一半的目录」。
 *
 * 报错的理由要写清「谁在读」—— 人能立刻决定是等还是 kill。
 */
const READER_GRACE_MS = 60 * 1000;

/** 等待（同步）—— 用 Atomics.wait，不占事件循环 */
function sleepSync(ms) {
  const shared = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(shared, 0, 0, ms);
}

/**
 * 持有者信息
 *
 * @typedef {object} LockOwner
 * @property {number} pid 持有者进程 id
 * @property {string} startedAt 持有开始时刻（ISO 时间）
 * @property {string} hostname 持有者所在主机
 * @property {string} [label] 持有者标签（给人看的，如 `npm test`）
 */

/** @returns {LockOwner | null} */
function readOwner(lockDir) {
  try {
    const raw = readFileSync(join(lockDir, OWNER_FILE), 'utf-8').replace(/^﻿/, '');
    const parsed = JSON.parse(raw);
    if (typeof parsed.pid !== 'number' || !Number.isFinite(parsed.pid)) return null;
    return {
      pid: parsed.pid,
      startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : '(未知)',
      hostname: typeof parsed.hostname === 'string' ? parsed.hostname : '(未知)',
      label: typeof parsed.label === 'string' ? parsed.label : undefined,
    };
  } catch {
    return null;
  }
}

/**
 * 这个 pid 还活着吗？
 *
 * `process.kill(pid, 0)` 不发信号，只做**权限与存在性**检查：
 * - 抛 `ESRCH` → 进程**不存在**（死了）；
 * - 抛 `EPERM` → 进程**存在**但我们无权探测（活着）；
 * - 不抛 → 活着。
 *
 * 为什么要区分 ESRCH 与 EPERM：把 EPERM 误判成「死了」会**抢走活人的锁** ——
 * 那比死锁更糟（两个进程同时写 `dist/`）。
 */
function isProcessAlive(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = err?.code;
    if (code === 'ESRCH') return false; // 不存在 → 死了
    if (code === 'EPERM') return true; // 存在但无权限 → 活着
    // 其它错误（如 EINVAL）→ 判**活**，保守：不抢别人的锁
    return true;
  }
}

/**
 * 锁是不是「死持有者留下的」。
 *
 * ── 判据 ──────────────────────────────────────────────────────────────
 *
 * 1. 读不到 `owner.json`（不存在/损坏）→ 退回**纯 mtime 兜底**：
 *    超过 `staleMs`（10 分钟）就当陈旧。
 *    这只兜住「目录存在但没有 owner.json」的情况（老版本留下的锁）。
 *
 * 2. 读得到 `owner.json` → **探活是主判据**：
 *    - 持有者**活着** → **不陈旧**，哪怕它已经跑了 40 分钟。
 *      （这正是「长任务」与「死锁」的区别 —— 长任务不该被抢锁。）
 *    - 持有者**死了** → **立即陈旧**，接管。
 *
 * ── 为什么「死了就立即接管」，不再等心跳宽限期 ──────────────────────
 *
 * 原来的想法是「探活失败 **且** 心跳停了才判死」，用宽限期挡 pid 复用。
 * 但那会让 ZD-041 **修不好**：
 *
 *   崩溃的进程留下的锁，mtime 是**刚刚**（它刚死）。
 *   宽限期 90 秒 → 这 90 秒里新来的构建**照样被卡住**。
 *   而 ZD-041 的实测症状是「工作树停滞 15 分钟」——
 *   把停滞从 15 分钟缩到 90 秒，症状还在。
 *
 * pid 复用的风险由**另一条判据**挡住，而且更精确：
 *
 *   pid 复用 = 老进程死了，新进程**拿到了同一个 pid**。
 *   而新进程如果是**活着**的（它正在跑），`isProcessAlive` 就返回 true
 *   → 判「持有者活着」→ **不接管**。
 *
 *   唯一危险的情形是：新进程拿到了同一个 pid 但**自己也刚死**——
 *   那么接管它留下的锁是**正确的**（它确实死了）。
 *
 * 所以 pid 复用在「探活」这一条判据下**不是问题**。
 * 心跳（每 30 秒触碰 mtime）保留下来，但它服务于**另一件事**：
 * 让「持有者活着但卡住了」与「持有者死了」在**诊断信息**里可区分
 * （见 `describeOwner` 与 `inspectBuildLock`），而不是接管判据。
 */
function isStaleLock(lockDir, root) {
  let mtimeMs;
  try {
    mtimeMs = statSync(lockDir).mtimeMs;
  } catch {
    return false; // 锁刚被别人释放 —— 不算陈旧，再试一次
  }

  const owner = readOwner(lockDir);
  if (!owner) {
    // 没有 owner.json —— 兜底判据（老版本留下的锁、或文件被损坏）
    //
    // **但要先看读锁**：写锁的 owner 没了、却还有活着的读者时，
    // 接管写锁会让人在读者正读 `dist/` 的时候把它删掉重建。
    if (hasLiveReader(root)) return false;
    return Date.now() - mtimeMs > staleMs;
  }

  // ── 跨主机：不能接管（但也不能说「死了」）──────────────────────────
  //
  // `owner.json` 记了 `hostname`，但 pid 是**本机**的进程号。
  // 在共享网络文件系统、或 PID 命名空间不同的容器里，
  // 本机 `process.kill(远端pid, 0)` 会返回 **ESRCH**
  // —— 但那个进程**可能好好地活着**。
  //
  // 那样判「持有者已死」→ 抢走活人的锁 → 两个进程同时写 `dist/`。
  // 那比死锁更糟。
  //
  // 所以：**持有者不在本机时，不接管**。
  // 退化到 mtime 兜底 —— 锁最终会因为 mtime 太旧而被接管，
  // 但那要求它真的放了很久，不是一上来就抢。
  //
  // （`hostname` 之前记下来却从不校验，就是这个坑的伏笔。）
  if (owner.hostname && owner.hostname !== hostname()) {
    return Date.now() - mtimeMs > staleMs;
  }

  // 持有者活着 → 不陈旧，**哪怕它已经跑了很久**
  // （长任务与死锁的区别就在这一条）。
  if (isProcessAlive(owner.pid)) return false;

  // 持有者死了 → 但**还有活着的读者**时不能接管
  //（读者正在读 `dist/`，接管会去删 `dist/`）。
  if (hasLiveReader(root)) return false;

  // 持有者死了 → 陈旧，立即接管。
  return true;
}

/**
 * 这个仓库里有没有**活着的读者**。
 *
 * 读锁是「只读 `dist/`」的租约 —— `test-quick.mjs` 用它，
 * 这样它就不必等写锁（写锁会占住整个 `npm run build` 的时间）。
 *
 * 判据与写锁**同形**：读租约文件 → 探活 → 活着就不算失效。
 *
 * 租约写在**独立的目录**（`.build-lock-readers/`）而不是锁目录里 ——
 * 因为锁目录在接管时会被整个删掉，读者租约不能跟着一起没。
 */
function hasLiveReader(root) {
  const readersDir = join(root, READERS_DIR);
  let entries;
  try {
    entries = readdirSync(readersDir, { withFileTypes: true });
  } catch {
    return false; // 没有读者目录 → 没人读
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!entry.name.endsWith('.json')) continue;
    let parsed;
    try {
      const raw = readFileSync(join(readersDir, entry.name), 'utf-8').replace(/^﻿/, '');
      parsed = JSON.parse(raw);
    } catch {
      continue; // 读坏了 → 当它不存在
    }
    if (typeof parsed.pid !== 'number' || !Number.isFinite(parsed.pid)) continue;
    // 跨主机 → 保守当成「活着」（不抢别人的锁）
    if (parsed.hostname && parsed.hostname !== hostname()) return true;
    if (isProcessAlive(parsed.pid)) return true;
  }
  return false;
}

/**
 * 列出活着的读者（给人看的）。
 *
 * @returns 读者描述数组
 */
function describeLiveReaders(root) {
  const readersDir = join(root, READERS_DIR);
  let entries;
  try {
    entries = readdirSync(readersDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    try {
      const raw = readFileSync(join(readersDir, entry.name), 'utf-8').replace(/^﻿/, '');
      const parsed = JSON.parse(raw);
      if (typeof parsed.pid !== 'number' || !Number.isFinite(parsed.pid)) continue;
      const alive =
        parsed.hostname && parsed.hostname !== hostname() ? true : isProcessAlive(parsed.pid);
      if (!alive) continue;
      out.push(
        `pid ${parsed.pid}${parsed.hostname ? `（${parsed.hostname}）` : ''}` +
          (parsed.label ? ` ${parsed.label}` : ''),
      );
    } catch {
      // 读坏了 → 当它不存在
    }
  }
  return out;
}

/**
 * 登记一个读者租约 —— 「我正在读 `dist/`，别删它」。
 *
 * **为什么租约写在独立目录**：锁目录在接管时会被整个删掉。
 * 租约要是住在里面，读者会在写者接管的那一刻**一起消失** ——
 * 而读者还活着，还在读 `dist/`。
 *
 * @returns 释放函数（删掉租约文件）
 */
export function registerReaderLease(root, label = 'reader') {
  const readersDir = join(root, READERS_DIR);
  mkdirSync(readersDir, { recursive: true });
  const leasePath = join(readersDir, `reader-${process.pid}.json`);
  const write = () => {
    try {
      writeFileSync(
        leasePath,
        JSON.stringify(
          {
            pid: process.pid,
            startedAt: new Date().toISOString(),
            hostname: hostname(),
            label,
          },
          null,
          2,
        ),
        'utf-8',
      );
    } catch {
      /* 写不进去就走 mtime 兜底 */
    }
  };
  write();
  // 心跳：让租约的 mtime 保持新鲜（读者活着但租约文件旧了也不该被当成失效）。
  const timer = setInterval(write, HEARTBEAT_INTERVAL_MS);
  if (typeof timer.unref === 'function') timer.unref();
  return () => {
    clearInterval(timer);
    try {
      rmSync(leasePath, { force: true });
    } catch {
      /* 删不掉就留着 —— 下次探活会发现主人已死 */
    }
  };
}

/**
 * 等读者退场 —— 写者在**动手删 `dist/` 之前**必须做这一步。
 *
 * 为什么等：写锁一拿到就直接 `rm -rf dist/` —— 若此时有读者在跑
 * 验收测试，它会读到「不存在」：
 *
 *     Error: Cannot find module 'D:\MyOpen\Zelto\dist\cli\index.js'
 *
 * 那正是 ADR-080 要挡的那件事。区别只是这次的读者是
 * `test-quick.mjs` 拿**租约**进来的 —— 租约就是「我还在读」的凭据。
 *
 * ── 与读者侧的握手（为什么不会死锁）───────────────────────────────────
 *
 * 读者侧（`waitForWriterToLeave`）的顺序是：
 *   1. **先**登记租约；
 *   2. **再**看有没有活着的写者；
 *   3. 有写者 → **撤销租约**、等它走、再来一轮。
 *
 * 写者侧的顺序是：
 *   1. **先**拿到写锁；
 *   2. **再**看有没有活着的读者；
 *   3. 有读者 → 等它们退场。
 *
 * 两个「先」交叉出四种情况，每一种都有出路：
 *
 * | 读者登记 | 写者建锁 | 结果 |
 * |---|---|---|
 * | 先 | 后 | 写者看到租约 → 等读者退场 ✓ |
 * | 后 | 先 | 读者看到写者 → 撤销租约、等待、重来 ✓ |
 * | 同时 | 同时 | 两边各看到对方 → 写者等读者、读者撤销租约后等写者 → 收敛 ✓ |
 * | 都没 | 都没 | 各走各的 ✓ |
 *
 * **关键**：读者登记租约**在**检查写者**之前**。
 * 若反过来的话，「读者检查完说没人写 → 写者建锁 → 写者检查说没人读
 * → 两边都以为自己是独占的」—— 那个窗口就是读到一半的目录。
 *
 * @param root 仓库根目录
 * @param timeoutMs 等不到就放弃的上限
 * @throws 读者赖着不走时**明确报错**（不硬闯 —— 硬闯就是读到一半的目录）
 */
export function waitForReadersToLeave(root, timeoutMs = READER_GRACE_MS) {
  const deadline = Date.now() + timeoutMs;
  while (hasLiveReader(root)) {
    if (Date.now() > deadline) {
      const readers = describeLiveReaders(root);
      throw new Error(
        `有读者正在读 \`dist/\`，写者不能动手（超过 ${Math.round(timeoutMs / 1000)}s 仍没退场）：` +
          `${readers.join('、') || '(读者名单读不出来)'}。` +
          `要么等它们跑完，要么确认它们卡死后手动删 ` +
          `${join(root, READERS_DIR)} 里的租约文件。`,
      );
    }
    sleepSync(200);
  }
}

/**
 * 等写者退场 —— 读者侧的对偶。
 *
 * 读者**先登记租约**再调用本函数（顺序不能反 —— 见
 * `waitForReadersToLeave` 的握手说明）。
 *
 * ── `onWriterPresent` 是**死锁的解法**（2026-12-08）────────────────────
 *
 * 两个 `npm test` 并发时，两边会**互等**：
 *
 *   写者 W：拿着写锁 → `buildDistTest()` → `waitForReadersToLeave()`
 *           → 看到 R 的租约 → 等 R 退场
 *   读者 R：登记了租约 → `waitForWriterToLeave()`
 *           → 看到 W 的写锁 → 等 W 退场
 *
 * A 等 B，B 等 A —— **死锁**，两边都等到超时才报错。
 *
 * 解法按本文件**注释里本来就写好的**协议实现：
 * 读者发现有活着的写者时，**先撤销自己的租约**，再等写者走。
 *
 * 为什么撤销是**诚实**的：租约的语义是「我正在读产物目录」。
 * 既然还没开始读（写者还在改），挂着租约是**撒谎** ——
 * 撒谎会让写者以为有人在读，从而一直等下去。
 *
 * 撤销之后，写者那边就看不到「活着的读者」了，能推进到重建、释放锁；
 * 读者下一轮重新读 owner，确认没人写 → 开跑。环打开了。
 *
 * 租约文件归**调用方**所有（`registerReaderLease` 返回的释放函数），
 * 本函数不能自己删 —— 所以撤销由**回调**完成：
 *
 * @param root 仓库根目录
 * @param timeoutMs 等不到就放弃的上限
 * @param onWriterPresent 发现活着的写者时的回调 —— 用来**撤销自己的租约**。
 *        传了就撤销（解除死锁）；不传就只等（保持旧行为）。
 */
export function waitForWriterToLeave(root, timeoutMs = READER_GRACE_MS, onWriterPresent) {
  const lockDir = join(root, LOCK_NAME);
  const deadline = Date.now() + timeoutMs;
  let revoked = false;
  for (;;) {
    const owner = readOwner(lockDir);
    // 没有锁 / 没有 owner → 没人写
    if (!owner) return;
    // 持有者活着 → 它在写，等它走
    //
    // ── 先撤销自己的租约（解除死锁）────────────────────────────────────
    //
    // 只撤销**一次**（`revoked`）：撤销之后租约就没了，
    // 再调一次是空操作；但保持「只做一次」能让意图清楚。
    if (!revoked && typeof onWriterPresent === 'function') {
      revoked = true;
      try {
        onWriterPresent();
      } catch {
        // 撤销失败不致命 —— 下面还是照样等。
        // 真的撤不掉时，写者那边会等到超时并**明确报错**（fail closed），
        // 那比「悄悄继续」好。
      }
    }
    if (owner.hostname && owner.hostname !== hostname()) {
      sleepSync(200);
      if (Date.now() > deadline) {
        throw new Error(
          `有**别的机器**上的写者正在改 \`dist/\`（${owner.hostname}，pid ${owner.pid}）—— ` +
            `等不到它退场，读者不能开跑（读到一半的目录比报错更坏）。`,
        );
      }
      continue;
    }
    if (isProcessAlive(owner.pid)) {
      sleepSync(200);
      if (Date.now() > deadline) {
        throw new Error(
          `有写者正在改 \`dist/\`（pid ${owner.pid}）—— 等不到它退场，` +
            `读者不能开跑（读到一半的目录比报错更坏）。`,
        );
      }
      continue;
    }
    // 持有者死了 → 锁是陈旧的，写者会自愈。读者可以开跑。
    return;
  }
}

/** 把持有者信息渲染成人能看的样子 */
function describeOwner(owner, lockDir) {
  if (!owner) return `持有者未知（${lockDir} 里没有 ${OWNER_FILE}）`;
  const alive = isProcessAlive(owner.pid) ? '活着' : '已死';
  const label = owner.label ? ` ${owner.label}` : '';
  return `pid ${owner.pid}（${alive}，${owner.hostname}，开始于 ${owner.startedAt}）${label}`;
}

/**
 * 拿构建锁。拿不到就等。
 *
 * @param root 仓库根目录
 * @param timeoutMs 等不到锁就放弃的上限
 * @param label 持有者标签（给人看的，如 `npm test`）
 * @returns 锁目录路径（release 时传回去）
 */
export function acquireBuildLock(root, timeoutMs = 15 * 60 * 1000, label = 'build') {
  const lockDir = join(root, LOCK_NAME);
  const deadline = Date.now() + timeoutMs;

  // ── 等锁可见性（ZD-042）─────────────────────────────────────────
  //
  // 等锁时**必须说话**。原来 `sleepSync(200)` 一声不吭 ——
  // 人看到的现象是「测试卡住了」，而不是「测试在排队」。
  //
  // 报三个时刻（5s / 30s / 60s）：前 5 秒让人知道「它在等，不是在卡」，
  // 30 秒让人开始考虑要不要 kill 掉持有者，60 秒提醒「建议串行化」。
  const REPORT_AT = [5_000, 30_000, 60_000];
  let reported = 0;
  const waitStartedAt = Date.now();

  for (;;) {
    try {
      mkdirSync(lockDir);
      // 写持有者信息 —— 探活判据的依据。
      //
      // ── 为什么写失败**不致命** ──────────────────────────────────
      //
      // 写不进去（权限、只读文件系统）时，锁**仍然有效**：
      // `isStaleLock` 会退回纯 mtime 兜底（10 分钟）。
      // 抛出去反而更糟 —— 那样这个构建**根本拿不到锁**，
      // 而锁本身是好的（目录已建，别的进程会等它）。
      //
      // ── 为什么这个「窗口」不危险 ────────────────────────────────
      //
      // `mkdirSync` 成功到 `writeFileSync` 完成之间，锁目录存在但没有
      // `owner.json`。这期间另一个进程来抢锁：
      //   - 它 `mkdirSync` 失败（目录已存在）→ 进入等待；
      //   - 它调 `isStaleLock` → 读不到 owner → 退回 mtime 兜底 →
      //     mtime 是**刚刚**（目录刚建）→ 不陈旧 → 继续等。**正确**。
      //
      // 唯一残留的风险：持有者在这个窗口里**崩溃** →
      // 锁目录永远没有 owner.json → 只能靠 10 分钟 mtime 兜底自愈。
      // 那个窗口是**一次 writeFileSync**（亚毫秒级），概率极低；
      // 而兜底判据本来就存在（为了老版本留下的锁），所以不是新洞。
      try {
        writeFileSync(
          join(lockDir, OWNER_FILE),
          JSON.stringify(
            {
              pid: process.pid,
              startedAt: new Date().toISOString(),
              hostname: hostname(),
              label,
            },
            null,
            2,
          ),
          'utf-8',
        );
      } catch {
        /* 写不进去就走 mtime 兜底 */
      }
      return lockDir;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }

    // 陈旧锁自愈（ZD-041：持有者探活；心跳只是诊断信息）
    //
    // ── 为什么要「改名 + 重新判定」而不是「直接删」 ──────────────────
    //
    // 原实现是：
    //
    //     if (isStaleLock(lockDir)) { rmSync(lockDir, ...); continue; }
    //
    // 这有一个**竞态窗口**：判定「陈旧」与「删除」之间，
    // 原来的持有者可能**正好醒来**（或者一个**新的**持有者刚好 mkdir 成功）。
    //
    // 那个窗口里发生的事：
    //
    //   A 判定「陈旧」（owner 已死）
    //   B 死掉的 owner 复活？不现实 —— 但**pid 复用**是真的：
    //      新进程拿到同一个 pid → 它 mkdir 成功 → 它是**活着的持有者**
    //   A rmSync(lockDir)  ← **把活人的锁删了**
    //   B 以为自己拿到了锁，开始写 dist/
    //   A 下一轮 mkdir 成功 → **两个进程同时写 dist/**
    //
    // 那比死锁更糟（ADR-080 全文在讲这件事）。
    //
    // 修法（**rename 抢锁**，POSIX 与 Windows 都支持的原子操作）：
    //
    //   1. 把锁目录 **rename** 成一个唯一的「待清理」名字
    //      —— rename 是原子的：要么成功，要么失败；
    //   2. rename 成功 = **这把锁归我了**（别人再也拿不到它）；
    //   3. 删掉那个「待清理」目录；
    //   4. 下一轮循环 mkdir 拿到**全新的**锁。
    //
    // 步骤 1 与 2 之间**没有窗口** —— rename 本身就是「拿到所有权」。
    // 唯一的残留风险是「rename 到了一个**活着**的持有者的锁上」——
    // 那是判定错误，不是竞态。而判定错误由下面的**二次确认**挡住。
    if (isStaleLock(lockDir, root)) {
      // ── 二次确认：判定与接管之间，持有者可能已经变了 ───────────────
      //
      // 读一次 owner 的 pid，rename **之后**再读一次 ——
      // 若 pid 变了，说明这期间有人换过锁 → **放弃接管**，
      // 重新走一轮（下一轮会重新判定）。
      const pidBefore = readOwner(lockDir)?.pid ?? null;
      const tombstone = join(root, `${LOCK_NAME}.stale-${process.pid}-${Date.now()}`);
      try {
        renameSync(lockDir, tombstone);
      } catch {
        // rename 失败（锁刚被别人释放 / 被人抢走）→ 不接管，重新判定。
        continue;
      }
      const pidAfter = readOwner(tombstone)?.pid ?? null;
      if (pidBefore !== null && pidAfter !== null && pidBefore !== pidAfter) {
        // 换过锁 → 把它放回去（不硬闯）。
        try {
          renameSync(tombstone, lockDir);
        } catch {
          /* 放不回去就让它留在那儿 —— 下一个持有者会发现它 */
        }
        continue;
      }
      // 接管成功：清掉「待清理」目录。
      rmSync(tombstone, { recursive: true, force: true });
      continue;
    }

    // ── 等锁可见性（ZD-042）──────────────────────────────────────
    const waited = Date.now() - waitStartedAt;
    while (reported < REPORT_AT.length && waited >= REPORT_AT[reported]) {
      const owner = readOwner(lockDir);
      const heldFor = (() => {
        // 用 `owner.startedAt`（持有开始的时刻），**不用** mtime ——
        //
        // 心跳每 30 秒触碰的就是锁目录的 mtime，所以一旦心跳真的在跑，
        // 「mtime 距今多久」= 「距上次心跳多久」≈ 0 ——
        // 于是「已持有约 8m12s」会变成「已持有约 0s」。那是**假话**。
        //
        // `owner.json` 里的 `startedAt` 才是「持有开始时刻」的准确来源。
        // 没有 owner.json 时才退回 mtime（那时只有粗略信息可用）。
        if (owner?.startedAt) {
          const started = Date.parse(owner.startedAt);
          if (Number.isFinite(started)) return formatDuration(Date.now() - started);
        }
        try {
          const st = statSync(lockDir);
          return formatDuration(Date.now() - st.mtimeMs);
        } catch {
          return '未知';
        }
      })();
      console.error(
        `⏳ 已在等待构建锁 ${formatDuration(waited)}` +
          `（持有者 ${describeOwner(owner, lockDir)}，已持有约 ${heldFor}）`,
      );
      reported += 1;
    }

    if (Date.now() > deadline) {
      const owner = readOwner(lockDir);
      throw new Error(
        `构建锁等不到（>${Math.round(timeoutMs / 1000)}s）。` +
          `当前持有者：${describeOwner(owner, lockDir)}。` +
          `若确认没有构建在跑，删掉 ${lockDir} 再试。`,
      );
    }
    sleepSync(200);
  }
}

/** 把毫秒渲染成「8m12s」这样人能读的样子 */
function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '未知';
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return `${m}m${rem}s`;
  const h = Math.floor(m / 60);
  return `${h}h${m % 60}m`;
}

/**
 * 心跳：每 30 秒触碰一次锁目录的 mtime。
 *
 * ── 心跳现在**不是**接管判据 ────────────────────────────────────────
 *
 * 原来的设计是「探活失败 **且** 心跳停了才接管」——
 * 那会让 ZD-041 **修不好**（崩溃留下的锁 mtime 是「刚刚」，
 * 宽限期 90 秒里新来的构建照样被卡住，而实测症状是「停滞 15 分钟」）。
 *
 * 现在接管判据是**纯探活**（见 `isStaleLock`），
 * 心跳降级为**诊断信息**：它让「持有者活着但卡住了」
 * 与「持有者死了」在 `describeOwner` / `inspectBuildLock` 里可区分。
 *
 * 心跳还有一个实际作用：让锁目录的 mtime **持续更新**，
 * 于是「owner.json 读不到」时的 mtime 兜底判据（10 分钟）
 * 对**正在正常运行的持有者**不会误触发 —— 它一直在刷新。
 *
 * @returns 停止心跳的函数
 */
function startHeartbeat(lockDir) {
  const timer = setInterval(() => {
    try {
      // `utimes` 触碰 mtime —— 目录内容没变，但 mtime 更新了
      const now = new Date();
      utimesSync(lockDir, now, now);
    } catch {
      // 锁目录可能已经被别人删了（异常退出）—— 心跳失败不影响主流程
    }
  }, HEARTBEAT_INTERVAL_MS);

  // 心跳定时器**不许**拖住进程退出
  if (typeof timer.unref === 'function') timer.unref();
  return () => clearInterval(timer);
}

/** 放锁 */
export function releaseBuildLock(lockDir) {
  rmSync(lockDir, { recursive: true, force: true });
}

/**
 * 在锁内跑一段逻辑。
 *
 * 为什么要它：**读 `dist/` 的人**（验收测试）与**写 `dist/` 的人**（构建）
 * 必须不重叠 —— 否则读到的是「删了一半的目录」。
 *
 * 心跳在 `fn()` 期间运行 —— 长任务不会因为「安静」而被误判成死锁。
 */
export function withBuildLock(root, fn, timeoutMs) {
  const lock = acquireBuildLock(root, timeoutMs, inferLabel());
  const stopHeartbeat = startHeartbeat(lock);
  try {
    return fn();
  } finally {
    stopHeartbeat();
    releaseBuildLock(lock);
  }
}

/**
 * 从当前脚本名推出持有者标签 —— 给人看的。
 *
 * 为什么自动推而不是让每个调用点传：
 *   调用点有 4 处（build.mjs / test.mjs / test-quick.mjs / …），
 *   传错一个就报出误导性的标签。**从脚本名推**只有一个真相来源。
 *
 * 推不出来时返回 '(unknown)' —— 宁可不知道，也不要说错。
 */
function inferLabel() {
  try {
    const self = process.argv[1] ?? '';
    const base = self.split(/[\\/]/).pop() ?? '';
    if (!base) return '(unknown)';
    if (base === 'build.mjs') return 'npm run build';
    if (base === 'test.mjs') return 'npm test';
    if (base === 'test-quick.mjs') return 'pnpm test:quick';
    return base;
  } catch {
    return '(unknown)';
  }
}

/**
 * 锁的当前状态 —— 供诊断用（ZD-043 的雏形）。
 *
 * 只读，不改任何东西。
 */
export function inspectBuildLock(root) {
  const lockDir = join(root, LOCK_NAME);
  let exists = true;
  let mtimeMs = null;
  try {
    mtimeMs = statSync(lockDir).mtimeMs;
  } catch {
    exists = false;
  }
  if (!exists) {
    // 形状与「有锁」时**一致** —— 字段缺一个，读的人就得写
    // `state.owner?.x ?? null`，而 `undefined` 与 `null` 混用会
    // 让「查不到」与「是 undefined」分不清（ADR-144 同一个形状）。
    return {
      exists: false,
      mtimeMs: null,
      owner: null,
      ownerAlive: null,
      stale: false,
      heartbeatFresh: null,
    };
  }
  const owner = readOwner(lockDir);
  const ownerAlive = owner ? isProcessAlive(owner.pid) : null;
  return {
    exists: true,
    mtimeMs,
    owner,
    ownerAlive,
    stale: isStaleLock(lockDir, root),
    /**
     * 心跳是否新鲜（距上次触碰 < 心跳间隔的 3 倍）。
     *
     * 心跳**不是**接管判据（见 `isStaleLock` 的说明）——
     * 它在这里的作用是**区分两种「持有者没在动」**：
     *   - 心跳新鲜 + 持有者活着 → 它正在跑（长任务）
     *   - 心跳停了 + 持有者死了 → 它崩了（死锁）
     *
     * ⚠️ **同步持锁时这个字段不可靠**（实测 2026-12-04）：
     * 心跳用 `setInterval` 实现，而 **Node 的定时器在同步阻塞期间不 tick**
     * （实测：`execFileSync` 阻塞 1.2 秒 → 定时器 tick **0** 次）。
     * 而 `build.mjs` / `test.mjs` / `test-quick.mjs` 的回调全是同步的
     * —— 所以**心跳实际上从不触发**。
     *
     * 后果：跑了超过心跳宽限期的构建，这里会报 `false`（心跳不新鲜），
     * 而真相是「心跳压根没机会跑」。**这是诊断字段的已知误差**，
     * 不影响接管判据（接管看的是 `ownerAlive`，那个是准的）。
     *
     * 所以读这个字段时要配合 `ownerAlive` 一起看：
     * `ownerAlive === true` 且 `heartbeatFresh === false` →
     * 几乎肯定是「同步持锁、心跳没机会跑」，**不是**「持有者卡住了」。
     */
    heartbeatFresh: mtimeMs === null ? null : Date.now() - mtimeMs < HEARTBEAT_INTERVAL_MS * 3,
  };
}

export { formatDuration, isProcessAlive, LOCK_NAME, OWNER_FILE };
