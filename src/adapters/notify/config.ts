// notify 配置段的解析 —— 契约说明（等同 ADR，正式 ADR/schema 由后续切片补齐）
//
// 配置格式（写入 .zelto/config.yaml，由人维护；本片只读不写）：
//
//   notify:
//     webhook:
//       url: "https://example.com/hook"     # 通用 webhook 端点；机密可写 ${ENV_NAME}
//       events:                             # 可选：只通知这些事件；缺省 = 全部触发类别
//         - sign.requested
//         - batch.halted
//     wecom:
//       webhookUrl: "${ZELTO_WECOM_WEBHOOK_URL}"  # 企业微信群机器人 webhook（含 key）
//       events: [...]                              # 可选，同上
//     slack:
//       webhookUrl: "${ZELTO_SLACK_WEBHOOK_URL}"   # Slack 入站 webhook URL
//       events: [...]                              # 可选，同上
//
// 语义：
//   - 没有 notify 段 → 通知关闭，一个请求都不发（AC-01）。
//   - URL 字段可写 `${ENV_NAME}`（ADR-026 整值引用，parseEnvRef 口径）；
//     引用的环境变量未设置 → 该渠道视为未启用。
//   - events 列表里的事件名（或 `x.*` 前缀模式）决定该渠道发哪些触发；
//     缺省 = 全部五种触发（sign.requested / stall.classified / halt.* /
//     gate.* 失败 / version.delivered）。列表项按「触发类别」归并：
//       sign.requested     → 待签字
//       stall.classified   → 停机
//       halt.* 或 batch.halted → 拉闸（当前落地事件是 batch.halted）
//       gate.* 或 gate.result → 门禁失败（只发 payload.passed === false 的）
//       version.delivered  → 版本交付
//   - 可选出站 Bearer：环境变量 ZELTO_NOTIFY_TOKEN（设置后每个请求带
//     Authorization: Bearer <token>）。
//   - 本片不写配置、不落任何 .zelto 状态（R4）。

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseEnvRef } from '../../core/config/loader.js';
import { stripSurroundingQuotes } from '../../core/policy/yaml.js';
import {
  NOTIFY_TRIGGERS,
  type NotifyChannel,
  type NotifyConfig,
  type NotifyTrigger,
} from './types.js';

/** 渠道名 → 它 URL 字段的键名。 */
const CHANNEL_URL_KEYS = {
  webhook: 'url',
  wecom: 'webhookUrl',
  slack: 'webhookUrl',
} as const;

type ChannelName = keyof typeof CHANNEL_URL_KEYS;

interface RawChannel {
  url: string | null;
  events: string[] | null;
}

type RawSection = Partial<Record<ChannelName, RawChannel>>;

/**
 * 读取并解析 `.zelto/config.yaml` 的 `notify:` 段（缺省关闭，AC-01）。
 *
 * 解析失败按「未配置」处理（fail closed）—— 不因为配置坏了就发通知，
 * 也不允许配置异常阻塞主流程（R4）。
 */
export function loadNotifyConfig(root: string, env: NodeJS.ProcessEnv = process.env): NotifyConfig {
  const sourcePath = join(root, '.zelto', 'config.yaml');
  if (!existsSync(sourcePath)) {
    return { enabled: false, channels: [], bearerToken: null, sourcePath: null };
  }

  let raw: RawSection | null;
  try {
    raw = parseNotifySection(readFileSync(sourcePath, 'utf-8'));
  } catch {
    raw = null;
  }
  if (!raw || Object.keys(raw).length === 0) {
    return { enabled: false, channels: [], bearerToken: null, sourcePath };
  }

  const bearerToken = env.ZELTO_NOTIFY_TOKEN?.trim() || null;
  const channels: NotifyChannel[] = [];
  for (const name of Object.keys(CHANNEL_URL_KEYS) as ChannelName[]) {
    const rawChannel = raw[name];
    if (!rawChannel || rawChannel.url === null) continue;
    const url = resolveChannelUrl(rawChannel.url, env);
    if (!url) continue; // env 引用的变量未设置 → 该渠道不启用
    channels.push({ name, url, triggers: resolveTriggers(rawChannel.events) });
  }

  return { enabled: channels.length > 0, channels, bearerToken, sourcePath };
}

/** URL 字段 → 解析后的 URL（先剥成对引号，再按 ${ENV} 整值引用展开；未设置 → null）。 */
function resolveChannelUrl(value: string, env: NodeJS.ProcessEnv): string | null {
  const clean = stripSurroundingQuotes(value.trim());
  const ref = parseEnvRef(clean);
  if (ref) {
    const resolved = env[ref]?.trim();
    return resolved ? resolved : null;
  }
  return clean || null;
}

/** events 列表 → 触发类别集合（缺省/空 = 全部）。 */
function resolveTriggers(events: string[] | null): readonly NotifyTrigger[] {
  if (!events || events.length === 0) return NOTIFY_TRIGGERS;
  const out = new Set<NotifyTrigger>();
  for (const entry of events) {
    const e = stripSurroundingQuotes(entry.trim());
    if (!e) continue;
    if (e === 'halt.*' || e === 'batch.halted') out.add('halt.*');
    else if (e === 'gate.*' || e === 'gate.result') out.add('gate.*');
    else if (e === 'sign.requested' || e === 'stall.classified' || e === 'version.delivered') {
      out.add(e as NotifyTrigger);
    }
    // 认不出的事件名 → 忽略（宁可少发，不猜）
  }
  return out.size > 0 ? [...out] : [];
}

/**
 * 只扫描 `notify:` 顶层段（缩进风格与 core/config/loader.ts 一致：
 * 2 空格一级、`indent = line.length - trimmed.length`）。
 */
function parseNotifySection(content: string): RawSection | null {
  const lines = content.split('\n');
  const out: RawSection = {};

  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    const isTopLevel = lines[i][0] !== ' ' && lines[i][0] !== '\t';
    if (isTopLevel && lines[i].trim() === 'notify:') {
      start = i;
      break;
    }
  }
  if (start < 0) return null;

  let current: ChannelName | null = null;
  let currentRaw: RawChannel | null = null;

  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    if (line[0] !== ' ' && line[0] !== '\t') break; // 下一个顶层键 → notify 段结束

    const indent = line.length - trimmed.length;

    if (indent === 2) {
      if (currentRaw) out[current as ChannelName] = currentRaw;
      const m = trimmed.match(/^(\w+):\s*(.*)$/);
      if (!m) continue;
      const name = m[1] as ChannelName;
      if (name !== 'webhook' && name !== 'wecom' && name !== 'slack') {
        current = null;
        currentRaw = null;
        continue;
      }
      current = name;
      currentRaw = { url: null, events: null };
      const rest = m[2].trim();
      if (rest) currentRaw.url = rest; // 行内 URL 写法
      continue;
    }

    if (indent === 4 && currentRaw) {
      const m = trimmed.match(/^(\w+):\s*(.*)$/);
      if (!m) continue;
      const key = m[1];
      const rest = m[2].trim();
      if (key === 'url' || key === 'webhookUrl') {
        currentRaw.url = rest || currentRaw.url;
      } else if (key === 'events') {
        currentRaw.events = [];
      }
      continue;
    }

    if (indent === 6 && currentRaw?.events) {
      const m = trimmed.match(/^-\s+(.+)$/);
      if (m) currentRaw.events.push(stripSurroundingQuotes(m[1].trim()));
    }
  }
  if (currentRaw) out[current as ChannelName] = currentRaw;

  return out;
}
