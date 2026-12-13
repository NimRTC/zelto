// 事件流旁路钩子 —— 每 append 一条事件，命中触发类别就分发通知（R2/R4）。
//
// 挂在 EventStream.prototype.append 上：事件先上链，再异步分发通知。
// 分发必须 await 而不是 fire-and-forget —— CLI 入口 `process.exit(exitCode)`
// 会立刻掐断未完成的 Promise，不等分发发完就退出，通知会全部丢（AC-02 的
// 「正好发一次」就守不住）。有界阻塞：重试有上限、渠道并发、失败只记日志。

import { type EventEnvelope, EventStream, type EventType } from '../../core/events/stream.js';
import { dispatchEvent } from './dispatch.js';

type AppendSignature = (
  sliceId: string,
  type: EventType,
  actor: string,
  payload: Record<string, unknown>,
  runId?: string | null,
) => Promise<EventEnvelope>;

let installed = false;

/** 安装事件旁路钩子（幂等：重复调用不叠加）。 */
export function installNotifyHook(root: string): void {
  if (installed) return;
  installed = true;

  const original = EventStream.prototype.append as AppendSignature;

  EventStream.prototype.append = function (
    this: EventStream,
    sliceId: string,
    type: EventType,
    actor: string,
    payload: Record<string, unknown>,
    runId?: string | null,
  ): Promise<EventEnvelope> {
    const result = original.call(this, sliceId, type, actor, payload, runId ?? null);
    return result.then(async (envelope: EventEnvelope) => {
      await dispatchEvent(envelope, root);
      return envelope;
    });
  } as AppendSignature;
}
