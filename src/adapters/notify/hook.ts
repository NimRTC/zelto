// 事件流旁路钩子 —— 每 append 一条事件，命中触发类别就分发通知（R2/R4）。
//
// 走 EventStream.onAppend 显式注册（取代旧的 prototype 猴补丁）：
// 事件先上链，再异步分发通知。分发必须 await 而不是 fire-and-forget ——
// CLI 入口 `process.exit(exitCode)` 会掐断未完成的 Promise，通知会全丢
// （AC-02 的「正好发一次」就守不住）。有界阻塞：重试有上限、渠道并发、
// 失败只记日志。监听器抛错由 EventStream 吞掉（事件已落盘，不回滚）。

import type { EventStream } from '../../core/events/stream.js';
import { dispatchEvent } from './dispatch.js';

const installed = new WeakSet<object>();

/** 安装事件旁路钩子（同一 stream 幂等：重复调用不叠加）。 */
export function installNotifyHook(stream: EventStream, root: string): void {
  if (installed.has(stream)) return;
  installed.add(stream);
  stream.onAppend(async (envelope) => {
    await dispatchEvent(envelope, root);
  });
}
