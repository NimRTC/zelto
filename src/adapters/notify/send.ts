// HTTP 发送 —— webhook / 企业微信 / Slack 三个渠道（R3）。
//
// 失败重试有上限、失败只记日志（风险 1：不阻塞、不持有状态）。

import type { NotifyMessage } from './types.js';

/** 额外重试次数（共尝试 MAX_RETRIES + 1 次）—— 重试上限（R3 / AC-05）。 */
export const MAX_RETRIES = 2;
/** 重试退避基数（毫秒）—— 通知路径不该拖慢主流程。 */
export const RETRY_DELAY_MS = 80;
/** 单次请求超时（毫秒）。 */
export const HTTP_TIMEOUT_MS = 5000;

export interface SendResult {
  ok: boolean;
  status: number | null;
  error: string | null;
  attempts: number;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * 发一次 POST（JSON）。重试策略：
 * - 5xx / 网络错误 → 重试（最多 MAX_RETRIES 次额外尝试）；
 * - 4xx → 不重试（配置/凭据问题，重试也不会好）；
 * - 失败只返回结果，绝不抛给调用方（R3：失败只记日志）。
 */
export async function postJson(
  url: string,
  body: unknown,
  bearerToken: string | null,
): Promise<SendResult> {
  let attempts = 0;
  let lastError: string | null = null;

  for (let i = 0; i <= MAX_RETRIES; i++) {
    if (i > 0) await sleep(RETRY_DELAY_MS * i);
    attempts += 1;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(bearerToken ? { Authorization: `Bearer ${bearerToken}` } : {}),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
      if (res.ok) return { ok: true, status: res.status, error: null, attempts };
      if (res.status < 500) {
        return { ok: false, status: res.status, error: `HTTP ${res.status}`, attempts };
      }
      lastError = `HTTP ${res.status}`;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  return { ok: false, status: null, error: lastError, attempts };
}

/** 把同一份摘要渲染成渠道格式（R3：IM 渠道渲染同一份摘要）。 */
export function renderText(message: NotifyMessage): string {
  const lines = [
    `${message.label}：${message.title}`,
    message.prepare,
    message.action,
    message.reason,
  ];
  return lines.join('\n');
}

/** 渠道 → 请求体（webhook 发结构化 JSON，IM 发渠道消息格式）。 */
export function bodyForChannel(name: string, message: NotifyMessage): Record<string, unknown> {
  if (name === 'wecom') {
    return { msgtype: 'text', text: { content: renderText(message) } };
  }
  if (name === 'slack') {
    return { text: renderText(message) };
  }
  return {
    event: { type: message.eventType, slice: message.slice, ts: message.ts },
    pending: {
      label: message.label,
      title: message.title,
      prepare: message.prepare,
      action: message.action,
      reason: message.reason,
    },
  };
}
