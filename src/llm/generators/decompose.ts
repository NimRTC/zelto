// 规格自动分解生成器 —— 把大型规格拆成可执行的切片草稿
//
// slice: v2-spec-decompose。本片只铺设扩展点：具体分解规则与验收标准
// 待需求补齐后再固化，所以生成器只保证**结构完整**、不保证拆分质量。
//
// C7：这里产出的永远是**草稿**（标记 status: 'draft'），
// 进下游须经人 confirm —— 由 `core/decompose/engine.ts` 强制。
//
// 确定性降级：没有 LLM 时不自己发明分解规则（AGENTS.md：不按「更合理」的
// 直觉补全），返回空切片清单并注明「分解规则待需求补齐后再固化」。
//
// C2：只依赖 core/ 的类型（import type，编译期擦除）与 core/ports，
// 不 import adapters/。

import type {
  DecomposeDraftInput,
  DecomposeGenerationResult,
} from '../../core/decompose/engine.js';
import type { DecomposeSliceDraft } from '../../core/decompose/types.js';
import type { LlmAdapter } from '../../core/ports/llm.js';
import { DECOMPOSE_PROMPT, DECOMPOSE_SYSTEM_PROMPT } from '../prompts/decompose.js';

export type { DecomposeSliceDraft };

/** 确定性降级时的说明 —— 分解规则尚未固化，不自己发明拆分算法。 */
export const DECOMPOSE_RULES_TBD_NOTE =
  '分解规则与验收标准待需求补齐后再固化 —— 当前未做自动拆分（切片清单为空，需人手工填写）。';

/**
 * 生成分解结果。
 *
 * 有 LLM 时走模型；模型输出不可用（空 / 解析失败 / 结构不合法）或没有 LLM
 * 时走确定性降级 —— 降级不发明规则，结构完整性不靠模型心情。
 */
export async function generateDecomposition(
  llm: LlmAdapter | null,
  input: DecomposeDraftInput,
): Promise<DecomposeGenerationResult> {
  if (!llm) {
    return buildDeterministicDecomposition(input);
  }

  const prompt = DECOMPOSE_PROMPT.replace('{{SPEC_PATH}}', input.specPath).replace(
    '{{SPEC_CONTENT}}',
    input.specContent,
  );

  try {
    const response = await llm.chat({
      messages: [
        { role: 'system', content: DECOMPOSE_SYSTEM_PROMPT },
        { role: 'user', content: prompt },
      ],
      temperature: 0.3,
      maxTokens: 2048,
    });

    const slices = parseDecompositionResponse(response.content);
    if (slices) {
      return { slices, source: 'llm', model: response.model, note: null };
    }
  } catch {
    // 模型调用失败 → 降级，不把一次失败升级成「拆不出来」
  }

  return buildDeterministicDecomposition(input);
}

/**
 * 确定性降级：不拆分（空切片清单），注明原因。
 *
 * 为什么不给一个「整份规格作为单个切片」的兜底：
 * 那也是一种分解规则，而分解规则恰好是本片**留给需求补齐后固化**的部分。
 * 工具自己选一个兜底规则，等于把「待固化」的决策提前替人做了（AGENTS.md）。
 */
export function buildDeterministicDecomposition(
  input: DecomposeDraftInput,
): DecomposeGenerationResult {
  return {
    slices: [],
    source: 'deterministic',
    model: null,
    note: `${DECOMPOSE_RULES_TBD_NOTE}（规格：${input.specPath}）`,
  };
}

/**
 * 解析并校验模型的 JSON 输出。
 *
 * 容忍 Markdown 代码块包裹（```json ... ```）与前后噪音；
 * 任何一条切片结构不合法 → 整体判不可用（返回 null → 调用方降级）。
 * 宁可整份降级，也不静默丢弃部分切片 —— 那会让草稿悄悄缺一块。
 */
export function parseDecompositionResponse(content: string): DecomposeSliceDraft[] | null {
  if (!content || content.trim().length === 0) return null;

  const trimmed = content.trim();
  // 剥掉 ```json ... ``` 代码块
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fenced ? fenced[1].trim() : trimmed;

  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    // 再试一次：模型可能在数组前后加了散落文字
    const start = candidate.indexOf('[');
    const end = candidate.lastIndexOf(']');
    if (start < 0 || end < start) return null;
    try {
      parsed = JSON.parse(candidate.slice(start, end + 1));
    } catch {
      return null;
    }
  }

  if (!Array.isArray(parsed)) return null;

  const slices: DecomposeSliceDraft[] = [];
  for (const item of parsed) {
    if (item === null || typeof item !== 'object') return null;
    const record = item as Record<string, unknown>;
    if (typeof record.id !== 'string' || record.id.trim().length === 0) return null;
    if (typeof record.title !== 'string' || record.title.trim().length === 0) return null;
    if (!Array.isArray(record.writes) || record.writes.some((w) => typeof w !== 'string')) {
      return null;
    }
    const requirements =
      Array.isArray(record.requirements) && record.requirements.every((r) => typeof r === 'string')
        ? record.requirements
        : [];
    slices.push({
      id: record.id.trim(),
      title: record.title.trim(),
      module: typeof record.module === 'string' ? record.module : '',
      writes: record.writes as string[],
      requirements,
    });
  }

  return slices;
}
