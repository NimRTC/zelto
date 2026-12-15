// LLM 通路的只读探测 + 机密掩码（doctor preflight 用）。
//
// 这一层回答两个问题，且只回答、不改变任何东西：
//   1. 现在有没有可用的 LLM key？它从哪儿来（环境变量还是配置文件）？
//   2. 如果要把它显示出来，怎么显示才不泄露？
//
// ── 为什么掩码是探测的一部分，而不是呈现层的事 ──────────────────────
//
// key 可能出现在探测的返回值、错误信息、调试日志里。只要有一个出口
// 忘了掩码，它就泄露了。所以探测**只产出掩码形态**，原始 key 不离开
// 这个函数（`maskSecret` / `redactSecrets` 是唯一的口径）。
//
// C7：llm/ 的产出只是草稿/事实，不参与任何判定。
// C2：只用 Node 内置（这里连内置都不用，纯计算）。

import { resolveApiKey } from '../../core/config/loader.js';

/** 一条 LLM key 的存在性探测结果。 */
export interface LlmKeyProbe {
  /** 有没有 key（非空） */
  present: boolean;
  /** key 从哪儿来；没有时为 null */
  source: 'ZELTO_LLM_API_KEY' | 'DEEPSEEK_API_KEY' | 'config' | null;
  /** 掩码形态（永远不含原始 key）；没有 key 时为 null */
  masked: string | null;
  /** 给人看的一句话（已掩码） */
  reason: string | null;
}

/**
 * 把一个机密值变成掩码。
 *
 * 规则：
 *   - 空值 → 空串（不是 "***"：没有值就不该看起来像有一个）；
 *   - 很短（≤4）→ 全掩掉，因为露 2 个字符等于露了一大半；
 *   - 否则露前 4 个字符 + 长度。
 *
 * 前 4 个字符是约定俗成的「渠道前缀」（`sk-…`、`ghp_…`），
 * 足够让人认出是哪把 key，又不足以还原它。
 */
export function maskSecret(value: string): string {
  const v = (value ?? '').trim();
  if (!v) return '';
  if (v.length <= 4) return '***';
  if (v.length <= 8) return `${v.slice(0, 2)}***`;
  return `${v.slice(0, 4)}***(${v.length} chars)`;
}

/**
 * 把一段文本里出现的已知机密替换成掩码。
 *
 * 用于「可能夹带 key 的自由文本」出口（错误栈、日志行、渲染后的报告）：
 * 调用方把已知的 key 值传进来，命中就替换。
 *
 * 只替换**完整出现**的值，且按长度从长到短替换 ——
 * 否则短 key 先替换会把长 key 切碎、留下后半截明文。
 */
export function redactSecrets(
  text: string,
  secrets: ReadonlyArray<string | null | undefined>,
): string {
  let out = text ?? '';
  const known = secrets
    .map((s) => (s ?? '').trim())
    .filter((s) => s.length > 0)
    .sort((a, b) => b.length - a.length);
  for (const secret of known) {
    out = out.split(secret).join(maskSecret(secret));
  }
  return out;
}

/**
 * 探测 LLM key 是否存在。
 *
 * 优先级与 `core/config/loader.ts` 的 `resolveApiKey` 完全一致
 * （同一个口径，不另抄一份）：
 *   ZELTO_LLM_API_KEY > DEEPSEEK_API_KEY > 配置里的 llm.apiKey
 *
 * 只读：不写配置、不改环境变量。
 */
export function probeLlmKey(
  configApiKey?: string,
  env: NodeJS.ProcessEnv = process.env,
): LlmKeyProbe {
  const key = resolveApiKey(configApiKey, env);
  if (!key) {
    return {
      present: false,
      source: null,
      masked: null,
      reason:
        '没有 LLM key —— 设置 ZELTO_LLM_API_KEY（或 DEEPSEEK_API_KEY），' +
        '或在 .zelto/config.yaml 的 llm.apiKey 里配置。LLM 通路（clarify / spec / stall）将不可用。',
    };
  }

  const source: LlmKeyProbe['source'] = env.ZELTO_LLM_API_KEY?.trim()
    ? 'ZELTO_LLM_API_KEY'
    : env.DEEPSEEK_API_KEY?.trim()
      ? 'DEEPSEEK_API_KEY'
      : 'config';

  return {
    present: true,
    source,
    masked: maskSecret(key),
    reason: null,
  };
}
