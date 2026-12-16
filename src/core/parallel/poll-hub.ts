// poll-hub —— 合并轮询的共享定时器
//
// ADR-174 §2.7：并行批次此前每片一个 1s 等待轮询 + 一个 2s 渲染定时器，
// N 片就有 N+1 个 setInterval。这里合并成**单一定时器**（事件驱动 + 按需轮询）：
// 所有订阅者（等待/进展探针/预算闸门/拉闸判定/渲染）共享同一个 tick，
// 各自只在自己轮到时做事。
//
// C1: 不落盘 —— 定时器是进程内瞬时机制，不是可审计状态。
// C3: 只触发读文件 / 比对作用域，没有模型参与。

type PollListener = () => void;

/**
 * 共享轮询枢纽。
 *
 * 第一个订阅者出现时自动启动，最后一个订阅者离开时自动停止 ——
 * 调用方不需要手动管理生命周期，只要在不需要时退订。
 */
export class PollHub {
  private readonly intervalMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly listeners = new Set<PollListener>();

  constructor(intervalMs = 1000) {
    this.intervalMs = intervalMs;
  }

  /** 订阅一个 tick 处理器；返回退订函数。 */
  subscribe(listener: PollListener): () => void {
    this.listeners.add(listener);
    if (this.timer === null) this.start();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) this.stop();
    };
  }

  start(): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => {
      for (const listener of [...this.listeners]) listener();
    }, this.intervalMs);
    // 不 unref：等待期间这个定时器是拉闸/预算判定的唯一驱动。
    // unref 后只剩纯 Promise 挂起时事件循环会先排空，进程提前退出，
    // 拉闸永远不会被听到（halt-wait 回归）。最后一个订阅者退订时 stop()。
  }

  stop(): void {
    if (this.timer === null) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  get listenerCount(): number {
    return this.listeners.size;
  }
}
