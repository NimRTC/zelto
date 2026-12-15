// 事件 → 通知分发（R2/R3）。
//
// 只读旁路：读事件流、发消息，不写状态、不参与判定（R4）。

import type { EventEnvelope } from '../../core/events/stream.js';
import { loadNotifyConfig } from './config.js';
import { bodyForChannel, postJson } from './send.js';
import { buildSummary } from './summary.js';
import type { NotifyConfig, NotifyMessage, NotifyTrigger } from './types.js';

/** 一条事件 → 它的触发类别；不在触发范围内返回 null。 */
export function triggerForEvent(envelope: EventEnvelope): NotifyTrigger | null {
  switch (envelope.type) {
    case 'sign.requested':
    case 'stall.classified':
    case 'version.delivered':
      return envelope.type;
    case 'batch.halted':
      return 'halt.*';
    default:
      if (envelope.type.startsWith('halt.')) return 'halt.*';
      // gate.* 只通知**失败**（payload.passed === false，R2）
      if (envelope.type.startsWith('gate.')) {
        return envelope.payload?.passed === false ? 'gate.*' : null;
      }
      return null;
  }
}

/** 是否是触发类别（R2 的五类之一）。 */
export function isTriggerEvent(envelope: EventEnvelope): boolean {
  return triggerForEvent(envelope) !== null;
}

/** 渠道启用的触发类别里是否包含这条事件。 */
export function triggerMatches(trigger: NotifyTrigger, envelope: EventEnvelope): boolean {
  return triggerForEvent(envelope) === trigger;
}

/**
 * 分发一条事件到匹配的渠道。
 *
 * 永不抛错：任何一步出错都只记日志（R3 失败只记日志、R4 不阻塞主流程）。
 * 分发是有界的：渠道并发发送、重试有上限、超时有上限。
 */
export async function dispatchEvent(envelope: EventEnvelope, root: string): Promise<void> {
  try {
    if (!isTriggerEvent(envelope)) return;
    const cfg = loadNotifyConfig(root);
    if (!cfg.enabled) return;

    const trigger = triggerForEvent(envelope);
    const matched = cfg.channels.filter((ch) => ch.triggers.some((t) => t === trigger));
    if (matched.length === 0) return;

    // 消息内容只构造一次，三个渠道共用同一份（AC-03 / R3）
    const message = await buildSummary(envelope, root);

    await Promise.all(
      matched.map(async (ch) => {
        if (!ch.url) return;
        const result = await postJson(ch.url, bodyForChannel(ch.name, message), cfg.bearerToken);
        if (!result.ok) {
          console.error(
            `[zelto notify] ${ch.name} 发送失败（已尝试 ${result.attempts} 次）：${result.error ?? 'unknown'}`,
          );
        }
      }),
    );
  } catch (err) {
    console.error(`[zelto notify] 分发异常：${err instanceof Error ? err.message : String(err)}`);
  }
}

/** notify list 的一行（CLI 展示用）。 */
export interface ChannelInfo {
  name: string;
  url: string | null;
  enabled: boolean;
  triggers: readonly NotifyTrigger[];
}

/** 当前配置里启用的渠道清单。 */
export function listChannels(cfg: NotifyConfig): ChannelInfo[] {
  return cfg.channels.map((ch) => ({
    name: ch.name,
    url: ch.url,
    enabled: ch.url !== null,
    triggers: ch.triggers,
  }));
}

/** `zelto notify test` 的测试消息（不写任何 zelto 状态）。 */
export function buildTestMessage(): NotifyMessage {
  return {
    eventType: 'notify.test',
    slice: 'notify',
    ts: new Date().toISOString(),
    label: '通知测试',
    title: 'zelto 通知渠道连通性测试',
    prepare: '收到这条消息说明 notify 渠道配置可用',
    action: 'zelto notify test',
    reason: '手动触发的测试消息（不写任何 zelto 状态）',
  };
}

export interface TestResult {
  name: string;
  ok: boolean;
  error: string | null;
  attempts: number;
}

/** 给每个启用渠道发一条测试消息，返回各自结果。 */
export async function sendTestMessage(
  cfg: NotifyConfig,
  message: NotifyMessage,
): Promise<TestResult[]> {
  const results: TestResult[] = [];
  for (const ch of cfg.channels) {
    if (!ch.url) continue;
    const result = await postJson(ch.url, bodyForChannel(ch.name, message), cfg.bearerToken);
    results.push({
      name: ch.name,
      ok: result.ok,
      error: result.ok ? null : result.error,
      attempts: result.attempts,
    });
    if (!result.ok) {
      console.error(`[zelto notify] ${ch.name} 测试发送失败：${result.error ?? 'unknown'}`);
    }
  }
  return results;
}
