// notify 适配器出口 —— 外部通知旁路（spec: notify-webhook）。
//
// 分层方向：cli → adapters → core。这里 import core 是被允许的方向。

export { loadNotifyConfig } from './config.js';
export type { ChannelInfo, TestResult } from './dispatch.js';
export {
  buildTestMessage,
  dispatchEvent,
  isTriggerEvent,
  listChannels,
  sendTestMessage,
  triggerForEvent,
  triggerMatches,
} from './dispatch.js';
export { installNotifyHook } from './hook.js';
// notify 能力的只读探测（doctor preflight 用）—— 不发请求、不写状态。
export { maskWebhookUrl, type NotifyChannelProbe, type NotifyProbe, probeNotify } from './probe.js';
export {
  bodyForChannel,
  HTTP_TIMEOUT_MS,
  MAX_RETRIES,
  postJson,
  RETRY_DELAY_MS,
  renderText,
} from './send.js';
export { buildPendingSource, buildSummary } from './summary.js';
export type { NotifyChannel, NotifyConfig, NotifyMessage, NotifyTrigger } from './types.js';
export { NOTIFY_TRIGGERS } from './types.js';
