// notify 能力的只读探测（doctor preflight 用）。
//
// 回答「通知这一层现在是什么状态」，全部来自**读配置 + 纯计算**：
//   - notify 段在不在（没配 = 关闭，不是错误）；
//   - 每个渠道的 URL 解析出来了没有（`${ENV}` 引用未设置 → 该渠道未启用）；
//   - 出站 Bearer 有没有配置（只报存在，掩码显示）。
//
// **不发任何请求**：发通知是有副作用的（外部请求），探测不该做它。
// 「配置齐全」是这里能给出的最强结论；「能不能真的发出去」只有真发才知道。
//
// 不写任何状态（R4 / C1）。

import { maskSecret } from '../llm/probe.js';
import { loadNotifyConfig } from './config.js';
import type { NotifyTrigger } from './types.js';

/** 单个渠道的探测事实。 */
export interface NotifyChannelProbe {
  name: string;
  /** URL 已解析（渠道可用） */
  enabled: boolean;
  /** 掩码后的 URL（不含原始 webhook key） */
  maskedUrl: string | null;
  triggers: readonly NotifyTrigger[];
}

/** notify 层只读探测的结果。 */
export interface NotifyProbe {
  level: 'ok' | 'warn';
  /** 至少一个渠道可用 */
  enabled: boolean;
  channels: NotifyChannelProbe[];
  /** 出站 Bearer 是否存在（不显示原文） */
  hasBearer: boolean;
  /** 掩码后的 Bearer（存在时） */
  maskedBearer: string | null;
  /** 配置文件路径（没有 notify 段时为 null） */
  sourcePath: string | null;
  details: string[];
}

/**
 * 把 webhook URL 掩码成「看得出是哪家、看不出 key」的形态。
 *
 * webhook URL 的最后一段通常就是机密（企业微信 / Slack 的 token 都在里面）：
 *   https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abcd-1234
 *   → https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abcd***
 *
 * 保留 scheme + host + path，只掩值部分（`key=` / 最后一段）。
 */
export function maskWebhookUrl(url: string): string {
  try {
    const parsed = new URL(url);
    for (const key of [...parsed.searchParams.keys()]) {
      const value = parsed.searchParams.get(key) ?? '';
      if (value) parsed.searchParams.set(key, maskSecret(value));
    }
    // 路径最后一段也可能是机密（Slack 的 /services/T/B/XXXX）。
    const segments = parsed.pathname.split('/');
    const last = segments[segments.length - 1];
    if (last && last.length >= 16) {
      segments[segments.length - 1] = maskSecret(last);
      parsed.pathname = segments.join('/');
    }
    return parsed.toString();
  } catch {
    // 不是合法 URL → 整体掩码（宁可看不出，也不泄露）。
    return url.length > 12 ? `${url.slice(0, 8)}***` : '***';
  }
}

/**
 * 只读探测 notify 层。
 *
 * @param root 项目根（读 `.zelto/config.yaml`）
 * @param env  环境变量（解析 `${ENV}` 引用与 Bearer 用）
 */
export function probeNotify(root: string, env: NodeJS.ProcessEnv = process.env): NotifyProbe {
  const cfg = loadNotifyConfig(root, env);
  const details: string[] = [];

  const channels: NotifyChannelProbe[] = cfg.channels.map((ch) => ({
    name: ch.name,
    enabled: ch.url !== null,
    maskedUrl: ch.url ? maskWebhookUrl(ch.url) : null,
    triggers: ch.triggers,
  }));

  if (!cfg.sourcePath) {
    details.push('notify：未配置（没有 .zelto/config.yaml）—— 通知关闭');
  } else if (!cfg.enabled) {
    details.push(`notify：配置段存在但没有可用渠道（URL 缺失，或 \${ENV} 引用的变量未设置）`);
  } else {
    details.push(`notify：${channels.length} 个渠道可用`);
  }
  for (const ch of channels) {
    details.push(
      ch.enabled
        ? `  ✅ ${ch.name}：${ch.maskedUrl}（触发：${ch.triggers.join('、') || '无'}）`
        : `  ⚠️ ${ch.name}：URL 未解析（渠道未启用）`,
    );
  }
  details.push(
    cfg.bearerToken
      ? `出站 Bearer：已配置 ${maskSecret(cfg.bearerToken)}`
      : '出站 Bearer：未配置（ZELTO_NOTIFY_TOKEN）',
  );

  // 「有配置但一个渠道都不可用」才是 warn；完全没配是正常状态。
  const level: 'ok' | 'warn' =
    cfg.sourcePath && !cfg.enabled && channels.length === 0 ? 'warn' : 'ok';
  if (level === 'warn') {
    details.push(`  ⚠️ 写了 notify 段却没有可用渠道 —— 检查 URL 或 \${ENV} 引用的变量`);
  }

  return {
    level,
    enabled: cfg.enabled,
    channels,
    hasBearer: cfg.bearerToken !== null,
    maskedBearer: cfg.bearerToken ? maskSecret(cfg.bearerToken) : null,
    sourcePath: cfg.sourcePath,
    details,
  };
}
