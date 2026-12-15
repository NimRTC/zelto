// 亲和上下文的前序片「对外接口摘要」—— 确定性提取（ADR-174 §3.8）
//
// 病灶：`buildAffinityContext` 只给前序片的冻结规格、写集、已合入 commit，
// 不给 diff 或对外接口摘要。并行 agent 最容易出的岔子是「各自造词 / 接口漂移」。
//
// 本文件提供从**冻结规格**与**已合入 diff** 确定性提取接口摘要的纯函数。
//
// C3：只读文件内容 + 正则/语法片段，不调模型、不触网。
// C7：摘要仍是只读建议，不参与准入与门禁判定。
//
// 提取是**剪影**，不是语义分析 —— 宁可少收、宁说「无摘要」，不给会误导的摘要。

/** 摘要里最多收多少条接口声明（防规格/diff 把上下文撑爆）。 */
export const MAX_INTERFACE_LINES = 16;

/** 接口摘要的提取结果。 */
export interface InterfaceSummaryResult {
  /** 提取出的摘要文本；提取不了为 null */
  summary: string | null;
  /** summary 为 null 时的原因；成功时为 null */
  reason: string | null;
}

/**
 * 从冻结规格与已合入 diff 里确定性提取「对外接口摘要」。
 *
 * - 规格：找 `接口` / `Interfaces` / `API` 小节，取代码块与声明型条目；
 * - diff：只扫**新增行**里的 `export` 声明，取符号名。
 *
 * 两边都提取不到 → 返回 null 并说明原因（「无摘要」，不猜）。
 * 结果确定性：正则匹配 + 稳定去重，同一输入同一输出（C3）。
 *
 * @param specContent 冻结规格的完整内容（文件文本）
 * @param mergedDiff 已合入 commit 的 diff；还没合入（拿不到 commit）为 null
 */
export function extractInterfaceSummary(
  specContent: string,
  mergedDiff: string | null,
): InterfaceSummaryResult {
  const specLines = extractSpecInterfaceLines(specContent);
  const diffLines = mergedDiff ? extractDiffExportLines(mergedDiff) : [];

  if (specLines.length === 0 && diffLines.length === 0) {
    return {
      summary: null,
      reason: '冻结规格与已合入 diff 里都没有可确定的对外接口声明 —— 无摘要',
    };
  }

  const parts: string[] = [];
  if (diffLines.length > 0) {
    parts.push(`导出符号: ${diffLines.join(', ')}`);
  }
  if (specLines.length > 0) {
    parts.push(`规格接口: ${specLines.join('; ')}`);
  }
  return { summary: parts.join('\n'), reason: null };
}

/**
 * 生成前序片的「对外接口摘要」段落 —— `buildAffinityContext` 的接线点。
 *
 * 提取不了时明说「无摘要」，不猜。接线（engine.ts 的 buildAffinityContext
 * 在构造 summary 时调用本函数）因写集边界不在本切片内，函数与测试先行。
 */
export function interfaceSummaryBlock(specContent: string, mergedDiff: string | null): string {
  const r = extractInterfaceSummary(specContent, mergedDiff);
  if (r.summary === null) {
    return `对外接口摘要: 无摘要（${r.reason ?? ''}）`;
  }
  return `对外接口摘要:\n${r.summary}`;
}

/** 规格里接口小节下的声明行（代码块内容 + 声明型条目）。 */
function extractSpecInterfaceLines(content: string): string[] {
  // 标题行：包含「接口 / Interfaces / API」即视为接口小节
  const headingRe = /^#{1,6}\s+.*(?:接口|Interfaces?|API)/;
  const lines = content.split('\n');
  const result: string[] = [];
  let inSection = false;
  let sectionLevel = 0;
  let inFence = false;

  for (const raw of lines) {
    const trimmed = raw.trim();
    const levelMatch = /^(#{1,6})\s+/.exec(trimmed);
    if (levelMatch) {
      const level = levelMatch[1].length;
      const isInterfaceHeading = headingRe.test(trimmed);
      if (isInterfaceHeading) {
        // 进入接口小节（同级或更深都可重入），记下小节层级
        inSection = true;
        sectionLevel = level;
      } else if (!inSection || level <= sectionLevel) {
        // 同级或更高级的新小节 → 离开接口小节。
        // 更深的小节标题不离开：那是接口小节下的子章节（如 ### CLI）。
        inSection = false;
      }
      continue;
    }
    if (!inSection) continue;

    // 代码块：整个块的内容都收（它通常是命令签名 / 接口声明）
    if (trimmed.startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      if (trimmed && !trimmed.startsWith('#')) {
        result.push(trimmed);
        if (result.length >= MAX_INTERFACE_LINES) return dedupe(result);
      }
      continue;
    }

    // 小节里的条目：只收「看起来像接口/命令声明」的行
    if (
      trimmed &&
      !trimmed.startsWith('#') &&
      !trimmed.startsWith('|') &&
      (/^(?:-|\*)\s+(?:zelto |export |`[^`]+`)/.test(trimmed) || /^zelto\s+/.test(trimmed))
    ) {
      result.push(trimmed.replace(/^(?:-|\*)\s+/, ''));
      if (result.length >= MAX_INTERFACE_LINES) return dedupe(result);
    }
  }
  return dedupe(result);
}

/** diff 里新增行的导出符号（稳定去重，限量）。 */
function extractDiffExportLines(diff: string): string[] {
  const result: string[] = [];
  const declRe =
    /^\+\s*export\s+(?:default\s+)?(?:function|const|class|interface|type|enum|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/;
  const namedRe =
    /^\+\s*export\s*\{\s*([A-Za-z_$][A-Za-z0-9_$]*(?:\s*,\s*[A-Za-z_$][A-Za-z0-9_$]*)*\s*)\}/;
  const starRe = /^\+\s*export\s*\*\s*from\s*['"]([^'"]+)['"]/;

  for (const raw of diff.split('\n')) {
    if (!raw.startsWith('+') || raw.startsWith('+++')) continue;

    const decl = declRe.exec(raw);
    if (decl) {
      result.push(decl[1]);
      if (result.length >= MAX_INTERFACE_LINES) return dedupe(result);
      continue;
    }
    const named = namedRe.exec(raw);
    if (named) {
      for (const name of named[1]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)) {
        result.push(name);
        if (result.length >= MAX_INTERFACE_LINES) return dedupe(result);
      }
      continue;
    }
    const star = starRe.exec(raw);
    if (star) {
      result.push(`*:${star[1]}`);
      if (result.length >= MAX_INTERFACE_LINES) return dedupe(result);
    }
  }
  return dedupe(result);
}

/** 稳定去重（保序）。 */
function dedupe(items: string[]): string[] {
  return [...new Set(items)];
}
