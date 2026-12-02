// 从规格文本里提取追溯引用 —— 纯函数，不调模型、不触网（C3）
//
// 为什么需要它：追溯判据要求切片能指到「人批准的出处」（ADR-025 / ADR-032），
// 但人写规格时不会手写 `trace.requirements` 字段——他写的是规格正文里的
// 「验收标准」或「需求」。这两者的对应关系是确定的：验收标准的每一条
// 就是本片的验收要求，需求章节的每一条就是本片要满足的需求。
//
// `zelto create --from-spec` 早就在做同样的事（把「## 验收标准」下的编号条目
// 当作 requirements），这里把它抽成共享实现，让「物化追溯」只有一处逻辑。
//
// 注意边界：本模块只**读取**规格正文、只产出候选引用，不写文件、不改规格。
// 谁把它物化进切片、什么时候物化，由调用方决定（ADR-032 §3.3）。

import type { TraceViolation } from '../trace/index.js';
import { blockingViolations, judgeTrace, traceCountsOf } from '../trace/index.js';
import { extractSection, sectionByConcept } from './format.js';

/** 一条从规格里提取出来的追溯引用 */
export interface ExtractedRequirement {
  /** 引用原文（验收标准 / 需求的条目文本） */
  text: string;
  /** 条目在规格里的出处章节（用于报告，不参与判定） */
  source: 'acceptance' | 'requirements';
}

/**
 * 从章节正文里取编号条目（`1. xxx`）。
 *
 * **条目可以跨行**（ADR-050）：规格里的验收标准常写成
 *
 * ```markdown
 * 1. `signal_source` 判别式存在，且能表达三种来源；
 *    验证方式：单元测试对三种取值各断言一次。
 * ```
 *
 * 续行是缩进的、非编号的行。原来的实现只取编号行**本行**，
 * 于是「验证方式」被整段丢掉 —— 骨架里剩下的用例名只有半句，
 * agent 拿到的契约是残缺的。
 *
 * 拼回时用空格连接：条目正文是散文，空格分隔比换行更贴近原文语义。
 */
function numberedItems(body: string): string[] {
  const items: string[] = [];
  let current: string | null = null;

  const flush = (): void => {
    if (current !== null) {
      const text = current.trim();
      if (text) items.push(text);
      current = null;
    }
  };

  for (const line of body.split('\n')) {
    const m = line.match(/^\s*\d+\.\s+(.+?)\s*$/);
    if (m) {
      flush();
      current = m[1].trim();
      continue;
    }
    // 续行：缩进、非空、且不是新的列表项 → 接上一条
    if (
      current !== null &&
      line.trim() &&
      /^\s{2,}/.test(line) &&
      !/^\s*([-*+]|\d+\.)\s/.test(line)
    ) {
      current = `${current} ${line.trim()}`;
      continue;
    }
    // 空行或新列表项 → 当前条目结束
    if (!line.trim()) {
      flush();
      continue;
    }
    flush();
  }
  flush();

  return items;
}
/**
 * 从章节正文里取无序条目（`- xxx` / `* xxx`）。
 *
 * 续行的处理与编号条目一致（ADR-050）：缩进的非列表行接上一条。
 */
function bulletItems(body: string): string[] {
  const items: string[] = [];
  let current: string | null = null;

  const flush = (): void => {
    if (current !== null) {
      const text = current.trim();
      if (text) items.push(text);
      current = null;
    }
  };

  for (const line of body.split('\n')) {
    const m = line.match(/^\s*[-*]\s+(.+?)\s*$/);
    if (m) {
      flush();
      current = m[1].trim();
      continue;
    }
    if (
      current !== null &&
      line.trim() &&
      /^\s{2,}/.test(line) &&
      !/^\s*([-*+]|\d+\.)\s/.test(line)
    ) {
      current = `${current} ${line.trim()}`;
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    flush();
  }
  flush();

  return items;
}
/**
 * 从规格正文的「验收标准」章节里提取条目。
 *
 * 只认编号列表（`1. xxx`）——那是本仓库规格里唯一稳定的写法，
 * 也与 `zelto create --from-spec` 的既有解析保持一致。
 *
 * @param content 规格全文
 * @returns 条目列表（规格没有验收标准章节、或章节为空时返回空数组）
 */
export function extractAcceptanceCriteria(content: string): ExtractedRequirement[] {
  const section = sectionByConcept('Acceptance Criteria');
  if (!section) return [];

  const body = extractSection(content, section);
  if (!body) return [];

  return numberedItems(body).map((text) => ({ text, source: 'acceptance' as const }));
}

/**
 * 从规格正文的「需求」章节里提取条目。
 *
 * 认编号列表与无序列表两种写法。需求章节是「出处」的另一种写法：
 * 有些规格先列需求、再列验收标准，这时需求条目才是更贴近「出处」的那一份。
 *
 * @param content 规格全文
 * @returns 条目列表（没有需求章节时返回空数组）
 */
export function extractRequirements(content: string): ExtractedRequirement[] {
  const section = sectionByConcept('Requirements');
  if (!section) return [];

  const body = extractSection(content, section);
  if (!body) return [];

  const numbered = numberedItems(body);
  const items = numbered.length > 0 ? numbered : bulletItems(body);
  return items.map((text) => ({ text, source: 'requirements' as const }));
}

/**
 * 从规格正文里提取全部候选追溯引用。
 *
 * 顺序即优先级：**验收标准在前，需求在后**。
 * 验收标准是「这片做成什么样算完」的判据，它比需求条目更贴近实现；
 * 只有规格没写验收标准时，才退到需求章节。
 *
 * @param content 规格全文
 * @returns 候选引用列表（可能为空）
 */
export function extractRequirementReferences(content: string): ExtractedRequirement[] {
  const acceptance = extractAcceptanceCriteria(content);
  if (acceptance.length > 0) return acceptance;
  return extractRequirements(content);
}

/**
 * 物化候选的需求追溯引用。
 *
 * 已经有了追溯就不动它——人显式声明过的优先于从规格里读出来的。
 *
 * @param existing 已有的需求引用
 * @param content 规格全文
 * @returns 物化后的需求引用列表
 */
export function materializeRequirements(existing: string[], content: string): string[] {
  if (existing.length > 0) return existing;
  return extractRequirementReferences(content).map((i) => i.text);
}

/** 冻结准入的追溯闸门结论 */
export interface FreezeTraceGate {
  /** 物化后的需求追溯（已有声明优先） */
  requirements: string[];
  /** 阻断项；空数组 = 可以冻结 */
  blocking: TraceViolation[];
}

/**
 * 判定一个切片能不能被冻结（追溯部分）。
 *
 * 纯函数：入参是切片事实与规格正文，出参是「物化后的需求追溯 + 阻断项」。
 * 调用方负责把物化结果写回切片、并在有阻断项时拒绝冻结。
 *
 * 规则（ADR-032 §3.1 / §3.3）：
 *   1. 需求追溯已声明 → 原样保留；没声明 → 从规格的「验收标准 / 需求」物化；
 *   2. 物化后仍没有需求追溯 → 阻断（这段代码没有出处）；
 *   3. 基线切片（v0-）不适用追溯链 → 不阻断；
 *   4. 豁免理由非空 → 整体豁免，不阻断。
 */
export function evaluateFreezeTrace(
  slice: {
    trace: { requirements: string[]; contracts: string[]; tests: string[] };
    traceWaiver: string | null;
    baseline: boolean;
  },
  specContent: string,
): FreezeTraceGate {
  const requirements = materializeRequirements(slice.trace.requirements, specContent);

  if (slice.baseline) {
    return { requirements, blocking: [] };
  }

  const judgment = judgeTrace({
    trace: traceCountsOf({ ...slice.trace, requirements }),
    waiver: slice.traceWaiver,
  });

  return { requirements, blocking: blockingViolations(judgment) };
}
