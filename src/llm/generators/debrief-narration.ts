// 复盘说明生成器（ADR-175 D8）
//
// C7: 产出**只**是 `narration` —— 一段给人读的解释。
//     它不进 `insight.title` / `evidence` / `proposal`，也不进 `accept` 的写入内容。
//
// ── 为什么失败要静默降级 ────────────────────────────────────────────
//
// `--describe` 是**可选**的。模型挂了、返回的不是 JSON、解释漏了几条 ——
// 都不该让整份草稿生成失败：草稿本身的内容全部来自确定性计算，
// 它已经完整了。这与 `generateClarifyQuestions` 失败返回 `[]` 同一条纪律。

import type { LlmAdapter } from '../../core/ports/llm.js';
import {
  buildDebriefNarrationSystemPrompt,
  buildDebriefNarrationUserPrompt,
} from '../prompts/debrief-narration.js';

/** 生成器要的最小建议形状（不 import core/debrief 的类型，保持单向依赖）。 */
export interface NarratableInsight {
  id: string;
  title: string;
  kind: string;
  sliceId?: string;
  evidence: Array<{ source: string; count: number; sample: string[] }>;
  proposal: string;
}

/**
 * 为若干条建议生成解释。
 *
 * @returns `id → 解释`。模型不可用 / 失败 / 返回空时返回 `{}`。
 */
export async function generateDebriefNarration(
  llm: LlmAdapter | null,
  insights: NarratableInsight[],
): Promise<Record<string, string>> {
  // 没有模型时不报错、不提示 —— 没配密钥是常态，草稿不依赖它。
  if (!llm || insights.length === 0) return {};

  try {
    const response = await llm.chat({
      messages: [
        { role: 'system', content: buildDebriefNarrationSystemPrompt() },
        { role: 'user', content: buildDebriefNarrationUserPrompt(insights) },
      ],
      temperature: 0.2,
      maxTokens: 2048,
    });
    return parseNarration(response.content, insights);
  } catch (err) {
    // 模型挂了不该让复盘失败 —— 草稿的结论与证据都不依赖它。
    console.warn(`[debrief-narration] LLM 生成说明失败：${(err as Error).message}`);
    return {};
  }
}

/**
 * 解析模型输出。
 *
 * 两道过滤，两道都是「宁缺勿滥」：
 *   1. 键必须是**已存在的**建议 id —— 模型编出来的 id 一律丢掉；
 *   2. 值必须是非空字符串 —— 空解释等于没解释。
 */
export function parseNarration(
  content: string,
  insights: NarratableInsight[],
): Record<string, string> {
  let json = content.trim();
  // 模型偶尔仍会用 ```json 包一层。
  const fenced = json.match(/```(?:json)?\s*\n?([\s\S]*?)```/);
  if (fenced) json = fenced[1].trim();

  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};

  const known = new Set(insights.map((i) => i.id));
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!known.has(key)) continue;
    if (typeof value !== 'string') continue;
    const text = value.trim();
    if (!text) continue;
    out[key] = text;
  }
  return out;
}
