// `scripts/build-lock.mjs` 的类型声明（ADR-080）。
//
// 锁的实现见 `build-lock.mjs` —— 那里有完整的设计说明。
//
// ZD-041 / ZD-042 之后新增：持有者信息（`owner.json`）、
// 持有者探活、心跳、等锁可见性，以及只读的诊断入口。

/** 锁目录名（放在仓库根下） */
export declare const LOCK_NAME: string;

/** 持有者信息文件名（放在锁目录里） */
export declare const OWNER_FILE: string;

/** 锁持有者信息 */
export interface LockOwner {
  /** 持有者进程 id */
  pid: number;
  /** 持有开始时刻（ISO 时间） */
  startedAt: string;
  /** 持有者所在主机 */
  hostname: string;
  /** 持有者标签（给人看的，如 `npm test`） */
  label?: string;
}

/** 锁的当前状态（只读诊断） */
export interface BuildLockStatus {
  /** 锁目录是否存在 */
  exists: boolean;
  /** 锁目录 mtime（毫秒时间戳）；不存在时为 null */
  mtimeMs: number | null;
  /** 持有者信息；读不到时为 null */
  owner: LockOwner | null;
  /** 持有者是否活着；读不到持有者时为 null */
  ownerAlive: boolean | null;
  /** 是否判为陈旧锁（可被接管） */
  stale: boolean;
  /**
   * 心跳是否新鲜（距上次触碰 < 心跳间隔的 3 倍）。
   *
   * 心跳**不是**接管判据 —— 它是**诊断信息**，
   * 用来区分「持有者活着但在跑长任务」与「持有者崩了」。
   *
   * ⚠️ **同步持锁时不可靠**：心跳用 `setInterval` 实现，而 Node 的定时器
   * 在同步阻塞期间不 tick（实测：同步阻塞 1.2 秒 → tick 0 次）。
   * `build.mjs` / `test.mjs` 的回调全是同步的 —— 所以心跳实际从不触发，
   * 长构建上这个字段会报 `false` 而真相是「心跳没机会跑」。
   * 要判断「持有者是不是卡住了」，看 `ownerAlive`（那个是准的）。
   */
  heartbeatFresh: boolean | null;
}

/**
 * 拿构建锁。拿不到就**等**，等不到（超时）就抛错。
 *
 * 等锁期间会**打印进度**（ZD-042）：等过 5s / 30s / 60s 各打一行，
 * 报出持有者 pid、已持有多久、已等多久 —— 不再静默空转。
 *
 * @param root 仓库根目录
 * @param timeoutMs 等不到锁就放弃的上限（毫秒）
 * @param label 持有者标签（给人看的）
 * @returns 锁目录路径（release 时传回去）
 */
export declare function acquireBuildLock(root: string, timeoutMs?: number, label?: string): string;

/** 放锁 */
export declare function releaseBuildLock(lockDir: string): void;

/**
 * 在锁内跑一段逻辑。
 *
 * **异常时也放锁** —— 锁漏了会把后面的构建永久卡住。
 *
 * 持锁期间每 30 秒发一次心跳（触碰锁目录 mtime）——
 * 把「长任务静止」与「死锁」区分开（ZD-041）。
 *
 * ⚠️ **回调必须是同步的** —— 返回值不许是 Promise。
 *
 *   实现里是 `try { return fn() } finally { releaseBuildLock(lock) }`，
 *   **不 await**。所以传 async 回调的话，锁会在 promise settle
 *   **之前**就被释放 —— 症状是「锁形同虚设」：两个进程同时写 `dist/`。
 *
 *   类型上用 `T extends PromiseLike<unknown> ? never` 把这条路堵死 ——
 *   编译期就报错，而不是等到有人踩。
 *
 *   （当前 3 个调用点 —— `build.mjs` / `test.mjs` / `test-quick.mjs` ——
 *   全是同步回调，所以这是**防未来**，不是修现状。）
 */
export declare function withBuildLock<T>(
  root: string,
  fn: () => T extends PromiseLike<unknown> ? never : T,
  timeoutMs?: number,
): T;

/** 这个 pid 还活着吗（ESRCH 才算死；EPERM 算活） */
export declare function isProcessAlive(pid: number): boolean;

/** 把毫秒渲染成「8m12s」这样人能读的样子 */
export declare function formatDuration(ms: number): string;

/** 查锁的当前状态 —— 只读，不改任何东西 */
export declare function inspectBuildLock(root: string): BuildLockStatus;

// ── 读者租约（2026-12-08）───────────────────────────────────────────────
//
// 写锁是**排他**的；但只读 `dist/` 的进程（`test-quick.mjs` 跑测试）
// 不需要排他权 —— 它只是不能被写者「从底下抽走」。
//
// 读者租约把这两件事分开：读者登记自己（不排他），
// 写者在**动手删 `dist/` 之前**先等读者退场。

/** 读者租约目录名（放在仓库根下） */
export declare const READERS_DIR: string;

/**
 * 登记一个读者租约 —— 「我正在读 `dist/`，别删它」。
 *
 * 租约写在**独立的目录**（`.build-lock-readers/`）而不是锁目录里 ——
 * 因为锁目录在接管时会被整个删掉，租约不能跟着一起没。
 *
 * @param root 仓库根目录
 * @param label 读者标签（给人看的，如 `pnpm test:quick`）
 * @returns 释放函数（删掉租约文件）
 */
export declare function registerReaderLease(root: string, label?: string): () => void;

/**
 * 等读者退场 —— 写者在**动手删 `dist/` 之前**必须做这一步。
 *
 * 读者赖着不走时**明确报错**（不硬闯 —— 硬闯就是读到一半的目录）。
 *
 * @param root 仓库根目录
 * @param timeoutMs 等不到就放弃的上限
 */
export declare function waitForReadersToLeave(root: string, timeoutMs?: number): void;

/**
 * 等写者退场 —— 读者侧的对偶。
 *
 * 读者**必须先登记租约**再调用本函数（顺序不能反 ——
 * 反过来会出现「读者说没人写 → 写者建锁 → 写者说没人读」的窗口）。
 *
 * ── `onWriterPresent` 是**死锁的解法**（2026-12-08）────────────────────
 *
 * 两个 `npm test` 并发时，两边会**互等**：
 *
 *   写者 W：拿着写锁 → 等读者退场
 *   读者 R：挂着租约 → 等写者退场
 *
 * A 等 B，B 等 A —— 环闭上了。
 *
 * 解法：读者发现**有活着的写者**时，**先撤销自己的租约**再等。
 * 租约的语义是「我正在读产物目录」；还没开始读就挂着它是**撒谎** ——
 * 撒谎会让写者以为有人在读，从而一直等下去。
 *
 * @param root 仓库根目录
 * @param timeoutMs 等不到就放弃的上限
 * @param onWriterPresent 发现活着的写者时的回调 —— 用来**撤销自己的租约**。
 *        传了就撤销（解除死锁）；不传就只等（保持旧行为）。
 */
export declare function waitForWriterToLeave(
  root: string,
  timeoutMs?: number,
  onWriterPresent?: () => void,
): void;
