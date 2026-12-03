// 事件流的单写者锁（ADR-149 决策三之一）—— 单片粒度
//
// 为什么需要它：`runSeq` 必须**唯一标识一条事件**（契约里写死的
// "Per-run monotonic sequence number"）。两个进程同时往同一片追加时，
// 若都在锁外读到同一个链尾、算出同一个 `prevHash`，链上就会出现
// 两条 `prevHash` 相同的事件 —— 第二条的 `prevHash` 对不上第一条的
// `hash`，**链照样断**。所以临界区必须覆盖「读链尾 → 算 hash → 写」整体。
//
// 粒度是**单片**（一个切片事件文件一把锁），不是全局锁：
// 不同切片的事件流互不相干，全局锁会把并行切片的写入串成一条线。
//
// C2: core/ 零第三方运行时依赖 —— 只用 Node 内置。
// C3: 纯计算 + 文件读写，不调模型、不触网。
//
// C1: 锁文件是**临时协调物**，不是状态 —— 持有即释放，陈旧即自愈。

import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * 陈旧锁阈值（毫秒）。
 *
 * 为什么必须有：持有者崩溃 / 被 kill 时锁文件会留在磁盘上。
 * 没有自愈，一次崩溃就让那一片**永远写不了事件** ——
 * 而事件流是 C4 说的追溯的唯一载体，永久卡死比断链更糟。
 *
 * 为什么是 30 秒：一次临界区只做「读一个文件 + 写一行」，正常是毫秒级；
 * 30 秒足够覆盖极慢的磁盘与 GC 停顿，又不会让一次崩溃卡太久。
 */
export const STALE_LOCK_MS = 30_000;

/** 默认重试间隔（毫秒）。 */
const DEFAULT_RETRY_DELAY_MS = 20;

/** 锁文件后缀。 */
const LOCK_SUFFIX = '.lock';

export interface LockOptions {
  /** 陈旧锁阈值（毫秒），默认 {@link STALE_LOCK_MS}。 */
  staleMs?: number;
  /** 拿不到锁时的总超时（毫秒）。超过即返回 null。 */
  timeoutMs?: number;
  /** 重试间隔（毫秒）。 */
  retryDelayMs?: number;
  /** 每次尝试前是否同步（默认 true —— 用同步 IO 才能保证临界区不被抢占）。 */
  sync?: boolean;
}

export interface LockHandle {
  /** 锁文件路径。 */
  path: string;
  /** 释放锁（幂等）。 */
  release(): void;
}

/**
 * 锁文件路径 —— 与事件文件同目录、同名加 `.lock` 后缀。
 *
 * **为什么与事件文件同目录**：锁必须与它保护的文件**在同一个文件系统**
 * 上，否则「锁住 A、写入 B」的原子性不成立。
 */
export function lockPathFor(eventFile: string): string {
  return join(dirname(eventFile), `${eventFile.split(/[\\/]/).pop() ?? 'events'}${LOCK_SUFFIX}`);
}

/**
 * 锁持有者的标识 —— 释放时用来核对「这把锁还是不是我的」。
 *
 * 为什么要核对：临界区超过 `staleMs` 时，另一个进程会按陈旧锁自愈接管；
 * 原持有者随后 `release()` 若无条件 unlink，就会**删掉别人的锁**，
 * 让接管者的「读链尾 → 算 hash → 写」临界区失去保护，链照样断。
 */
interface LockIdentity {
  pid: number;
  acquiredAt: number;
  host: string;
}

interface LockPayload extends LockIdentity {}

function readLockPayload(lockPath: string): LockPayload | null {
  try {
    const raw = readFileSync(lockPath, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<LockPayload>;
    if (typeof parsed.acquiredAt !== 'number') return null;
    return {
      pid: typeof parsed.pid === 'number' ? parsed.pid : 0,
      acquiredAt: parsed.acquiredAt,
      host: typeof parsed.host === 'string' ? parsed.host : '',
    };
  } catch {
    return null;
  }
}

/**
 * 锁是否已陈旧（持有者可能已经没了）。
 *
 * **判据是「年龄」而不是「进程还在不在」**：
 * 进程可能在别的机器上持有锁（共享文件系统），本机 `kill(pid, 0)` 查不到；
 * 也可能 PID 被复用（「进程不在了」但锁是别人刚拿的）。
 * 年龄是唯一在两种情况下都可靠的判据。
 */
export function isStaleLock(lockPath: string, staleMs: number = STALE_LOCK_MS): boolean {
  return inspectStaleLock(lockPath, staleMs).stale;
}

/**
 * 判陈旧 + **一并返回本轮读到的身份**（ADR-155 决策 5）。
 *
 * 为什么把身份一起返回：接管路径需要在「判陈旧」与「删除」之间做一次
 * 身份比对（防 TOCTOU）。如果 `isStaleLock` 只回一个布尔，调用方就得
 * **再读一次**文件才能拿到身份 —— 那第二次读到的可能已经是别人的锁，
 * 比对就失去意义。所以读一次、两个结果一起给。
 */
function inspectStaleLock(
  lockPath: string,
  staleMs: number,
): { stale: boolean; identity: LockPayload | null } {
  let payload: LockPayload | null = null;
  try {
    payload = readLockPayload(lockPath);
  } catch {
    payload = null;
  }
  // 读不出内容 —— 文件正在被写（半截 JSON），或内容已损坏。
  // 这时按「锁文件存在但不可解析」处理：**先看年龄**，别急着接管。
  const age = payload ? Date.now() - payload.acquiredAt : ageOfFile(lockPath);
  return { stale: age >= staleMs, identity: payload };
}

/**
 * 尝试接管一把**陈旧锁** —— 带身份校验（ADR-155 决策 5）。
 *
 * **为什么必须有身份校验（TOCTOU）**：
 *
 * 判「陈旧」和「删除」之间有窗口：
 *
 *   A 进程：读到锁文件 → 判为陈旧（持有者已死）
 *                    ← 此刻 B 进程 也判为陈旧，接管并写入了**新**身份
 *   A 进程：unlinkSync(lockPath)        ← 删掉的是 **B 的锁**！
 *
 * 结果：A 和 B 都认为自己持有锁，两个进程同时进入临界区
 * → 「读链尾 → 算 hash → 写」不再原子 → `runSeq` 重复、`prevHash` 对不上
 * → 事件链断裂（C4 的追溯载体断链）。
 *
 * `release()` 早就做了这个校验（见 `makeHandle`），但接管路径没补 —— ADR-155 补齐。
 *
 * **校验怎么做**：接管前**重读**锁文件，与刚才判定陈旧时读到的身份比对。
 * 不一致 → 锁已经被别人接管/换过了 → **放弃接管**（返回 false，不删任何东西），
 * 交给下一轮重试。宁可多等一轮，也不能删掉别人的锁。
 *
 * @param expected 本轮判定陈旧时读到的身份（null = 读不出内容的损坏锁）
 * @returns 是否已接管（true = 锁已被删除，下一轮可重新抢占）
 */
function tryTakeOverStaleLock(lockPath: string, expected: LockPayload | null): boolean {
  // 重读当前身份，与判定陈旧时读到的一致才允许接管。
  const current = readLockPayload(lockPath);

  if (expected === null) {
    // 判定陈旧时锁文件**读不出内容**（损坏 / 写了一半）。
    // 这种锁没有身份可比 —— 但如果现在**能**读出身份，说明它已经被换过了
    // （有人持锁并写了正常内容），放弃接管。
    if (current !== null) return false;
  } else if (current === null || !sameLockIdentity(current, expected)) {
    // 身份变了（或读不出来了）—— 锁已经不是刚才那把了，放弃接管。
    return false;
  }

  try {
    unlinkSync(lockPath);
  } catch {
    // 锁刚被别人删掉 —— 下一轮重试时自然能重新抢占。
    return false;
  }
  return true;
}

function ageOfFile(lockPath: string): number {
  try {
    return Date.now() - statSync(lockPath).mtimeMs;
  } catch {
    // 文件已经不在了 —— 不算陈旧（调用方会重新尝试抢占）
    return 0;
  }
}

/**
 * 拿一把锁。拿不到返回 `null`（**不抛**）。
 *
 * **为什么不抛**：调用方分两类 ——
 * - `EventStream.append`（编排层）：拿不到锁应当**等**到超时再决定；
 * - hook（判定关键路径）：拿不到锁**不能**阻塞判定（决策三之三）。
 * 两者的处置不同，所以原语只负责「拿到 / 没拿到」，处置留给调用方。
 *
 * @param eventFile 要保护的事件文件路径
 * @param options 超时与陈旧阈值
 */
export function acquireEventLock(eventFile: string, options: LockOptions = {}): LockHandle | null {
  const staleMs = options.staleMs ?? STALE_LOCK_MS;
  const timeoutMs = options.timeoutMs ?? 5_000;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const _sync = options.sync ?? true;

  const lockPath = lockPathFor(eventFile);
  const deadline = Date.now() + timeoutMs;

  // 目录可能不存在（首次写事件）
  try {
    mkdirSync(dirname(lockPath), { recursive: true });
  } catch {
    // 建不出来就让它自然失败在 openSync
  }

  for (;;) {
    // ── 尝试独占创建 ──────────────────────────────────────────────
    //
    // `wx` = 独占创建，文件已存在即失败。这是 Node 内置的原子原语，
    // 不需要第三方锁库（C2）。
    try {
      const fd = openSync(lockPath, 'wx');
      const identity: LockIdentity = {
        pid: process.pid,
        acquiredAt: Date.now(),
        host: process.env.COMPUTERNAME ?? process.env.HOSTNAME ?? '',
      };
      try {
        writeSync(fd, JSON.stringify(identity));
      } finally {
        closeSync(fd);
      }
      return makeHandle(lockPath, identity);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') {
        // 别的错（比如权限、只读盘）—— 当作拿不到，交给调用方处置
        return null;
      }
    }

    // ── 锁已存在：判断是否陈旧 ───────────────────────────────────
    //
    // 陈旧锁自愈：持有者崩溃会让锁留在盘上，没有自愈就永久卡死。
    //
    // 接管前**必须做身份校验**（ADR-155 决策 5）：
    // 判「陈旧」与「删除」之间存在 TOCTOU 窗口 —— 此刻锁可能已被
    // 别的进程接管（身份已换），此时无条件 unlink 会**删掉别人的锁**，
    // 让两个进程同时认为自己持锁 → 事件链可能并发写坏（C4 断链）。
    //
    // 所以：读一次、拿身份 → 判陈旧 → 删除前**重读比对**，不一致就放弃接管。
    const inspected = inspectStaleLock(lockPath, staleMs);
    if (inspected.stale) {
      if (tryTakeOverStaleLock(lockPath, inspected.identity)) {
        // 接管成功 → 下一轮重新抢占（`openSync(..., 'wx')` 现在能成功）
        continue;
      }
      // 放弃接管（锁已被别人换过 / 已被删掉）→ 落到下面的等待分支，
      // 下一轮重试时自然会重新读到最新状态。
    }

    // ── 锁是活的：等到超时 ───────────────────────────────────────
    if (Date.now() >= deadline) return null;
    sleepSync(retryDelayMs);
  }
}

function makeHandle(lockPath: string, identity: LockIdentity): LockHandle {
  let released = false;
  return {
    path: lockPath,
    release(): void {
      if (released) return;
      released = true;
      try {
        // 自己的锁可能已经被陈旧自愈接管，文件里是别人的身份 ——
        // 无条件 unlink 会删掉别人的锁，让别人的临界区失去保护。
        const current = readLockPayload(lockPath);
        if (current && !sameLockIdentity(current, identity)) return;
        unlinkSync(lockPath);
      } catch {
        // 释放失败不能让调用方崩 —— 交给陈旧锁自愈兜底
      }
    },
  };
}

function sameLockIdentity(a: LockIdentity, b: LockIdentity): boolean {
  return a.pid === b.pid && a.acquiredAt === b.acquiredAt && a.host === b.host;
}

/**
 * 同步睡眠。
 *
 * **为什么同步**：锁的临界区是同步的（`openSync`/`writeSync`），
 * 如果重试等待是异步的，调用方的临界区就被切成了异步的，
 * 「读链尾 → 算 hash → 写」不再是原子的 —— 那锁就白加了。
 */
function sleepSync(ms: number): void {
  if (ms <= 0) return;
  // Atomics.wait 是唯一能在**同步**上下文里睡眠的 Node 内置手段
  const shared = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(shared, 0, 0, ms);
}

/**
 * 在锁保护下跑一段同步临界区。拿不到锁返回 `null`。
 *
 * 临界区回调**必须同步**且**必须做完「读链尾 → 算 hash → 写」三步**，
 * 否则临界区被切开后锁就没有意义了（决策三之二）。
 */
export function withEventLock<T>(
  eventFile: string,
  fn: () => T,
  options: LockOptions = {},
): T | null {
  const handle = acquireEventLock(eventFile, options);
  if (!handle) return null;
  try {
    return fn();
  } finally {
    handle.release();
  }
}
