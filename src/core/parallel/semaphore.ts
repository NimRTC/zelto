// semaphore —— 批次并发上限的计数信号量（进程内瞬时状态）
//
// ADR-174 §2.3：配置 `maxConcurrency: N` 时，批次内最多 N 个 agent 同时跑，
// 其余排队的切片等有许可再起。未配置 = 不限（与现状一致）。
//
// 为什么不落盘（C1）：这里限制的是**单次批次进程内**的调度并发，
// 进程结束即消失 —— 不是跨进程可恢复、需要审计的业务状态，
// 不存在「崩溃后要恢复」一说。C1 的「状态只在文件里」管不到它。
//
// C3: 纯调度逻辑，不调模型、不触网。

/**
 * 计数信号量。
 *
 * `max <= 0` 或 `max` 为 `Infinity` 表示不设限：`acquire()` 立即放行，
 * `release()` 什么都不做。
 */
export class Semaphore {
  private readonly max: number;
  private available: number;
  private readonly waiters: Array<() => void> = [];

  constructor(max: number) {
    this.max = max;
    this.available = max;
  }

  private get unlimited(): boolean {
    return this.max <= 0 || !Number.isFinite(this.max);
  }

  async acquire(): Promise<void> {
    if (this.unlimited) return;
    if (this.available > 0) {
      this.available -= 1;
      return;
    }
    await new Promise<void>((resolve) => {
      this.waiters.push(() => resolve());
    });
  }

  release(): void {
    if (this.unlimited) return;
    // 许可直接交给下一个等待者（它不再动 available），
    // 没有等待者时才把许可还回池子。
    const next = this.waiters.shift();
    if (next) {
      next();
    } else {
      this.available += 1;
    }
  }
}
