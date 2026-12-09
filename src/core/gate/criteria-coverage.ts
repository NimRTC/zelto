// 验收标准的编号覆盖核对（ZD-053 / ADR-166）
//
// 背景：门禁②只验「验收文件里有没有非 todo 的真断言」，
// 不验「规格里的每一条验收标准是否都被验到」。
// 规格的条目与验收文件的断言是同一件事的两种载体，却没有核对机制 ——
// 于是「门禁绿」被当成「全都验了」。
//
// 做法：规格的验收标准条目可以带编号（`AC-01 …`），验收断言名里带同一编号
// 即算覆盖。编号是 opt-in：一条编号都没有 → 不核对（老规格零变化）。
// 一旦开始编号就必须完整 —— 半套编号比没有编号更危险。
//
// 非测试可表达的条目在规格里声明验证方（`验证方：gate` / `checker` / `human`），
// 没有声明就按「测试验证」处理。
//
// C2: core/ 内，零第三方依赖（只用 Node 内置）。
// C3: 纯字符串解析 + 纯计算，不调模型、不触网。

/** 一条验收标准的验证方 */
export type CriterionVerifier = 'test' | 'gate' | 'checker' | 'human';

/** 从规格里抽出来的一条验收标准 */
export interface NumberedCriterion {
  /** `AC-NN` 归一后的编号；条目没编号时为 null */
  id: string | null;
  /** 条目正文（含编号原文） */
  text: string;
  /** 谁负责验证这条 */
  verifier: CriterionVerifier;
}

/** 一条核对结论的状态 */
export type CriterionStatus = 'verified' | 'unverified' | 'missing';

/** 单条验收标准的核对结论 */
export interface CriterionFinding {
  id: string | null;
  text: string;
  verifier: CriterionVerifier;
  status: CriterionStatus;
  /** 给人看的补充说明（为什么是这个状态） */
  note: string | null;
}

/** 编号覆盖核对的结论 */
export interface CriteriaCoverageReport {
  /** 是否适用（规格里至少有一条带编号的验收标准） */
  applicable: boolean;
  /** 不适用时的原因 */
  reason: string | null;
  /** 验收标准条目总数 */
  total: number;
  /** 断言里找到了编号的条目数 */
  verified: number;
  /** 已声明由其它方验证、本核对判不了的条目数（不判失败） */
  unverified: number;
  /** 应当有断言却没有的条目数（含没编号的条目）—— 门禁据此判失败 */
  missing: number;
  /** 逐条结论 */
  findings: CriterionFinding[];
}

/** 一个待扫描的验收文件 */
export interface AcceptanceSourceFile {
  /** 相对仓库根的路径（只用于报告） */
  path: string;
  /** 文件内容 */
  content: string;
}

/** 编号归一：`AC-1` / `ac-01` → `AC-01` */
export function normalizeAcId(raw: string): string {
  const m = raw.match(/AC[-_ ]?(\d+)/i);
  if (!m) return raw.trim().toUpperCase();
  return `AC-${String(Number.parseInt(m[1], 10)).padStart(2, '0')}`;
}

/**
 * 取「验收标准」章节正文。
 *
 * 与 `core/spec/format.ts` 的章节契约同一套标题别名
 * （`Acceptance Criteria` / `Acceptance` / `验收标准`），
 * 但只取正文、不依赖切片上下文 —— 这里的入参就是规格全文。
 */
function acceptanceBody(specText: string): string | null {
  const lines = specText.split('\n');
  const body: string[] = [];
  let level = 0;
  let found = false;

  for (const line of lines) {
    const heading = line.match(/^(#{1,6})\s+(.+?)\s*$/);
    if (heading) {
      const headingLevel = heading[1].length;
      if (found) {
        if (headingLevel <= level) break;
        body.push(line);
        continue;
      }
      if (/^(Acceptance Criteria|Acceptance|验收标准)$/i.test(heading[2].trim())) {
        found = true;
        level = headingLevel;
      }
      continue;
    }
    if (found) body.push(line);
  }

  return found ? body.join('\n') : null;
}

/** 条目里声明的验证方（`验证方：gate` / `验证方式：人工` …） */
function verifierOf(text: string): CriterionVerifier {
  const m = text.match(/验证(?:方|方式|由)[:：]\s*([^\s，。；,;]+)/);
  if (!m) return 'test';
  const v = m[1].toLowerCase();
  if (/human|人|人工|手/.test(v)) return 'human';
  if (/checker|检查器|检查/.test(v)) return 'checker';
  if (/gate|门禁/.test(v)) return 'gate';
  return 'test';
}

/**
 * 从规格正文里抽验收标准条目（编号、正文、验证方）。
 *
 * 只认编号列表（`1. …`），与 `core/spec/trace-extract.ts` 同口径；
 * 续行并入上一条。
 */
export function extractNumberedCriteria(specText: string): NumberedCriterion[] {
  const body = acceptanceBody(specText);
  if (body === null) return [];

  const items: string[] = [];
  let current: string | null = null;
  const flush = (): void => {
    if (current !== null) {
      const t = current.trim();
      if (t) items.push(t);
    }
    current = null;
  };

  for (const line of body.split('\n')) {
    const m = line.match(/^\s*\d+\.\s+(.+?)\s*$/);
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

  return items.map((text) => {
    const m = text.match(/^(AC[-_ ]?\d+)\b[:：]?\s*/i);
    return {
      id: m ? normalizeAcId(m[1]) : null,
      text,
      verifier: verifierOf(text),
    };
  });
}

/**
 * 扫验收文件里的断言名，收集其中的 AC 编号。
 *
 * 只认**普通**的 `test(` / `it(` / `describe(`（以及 `.only`）：
 * `test.todo(` / `test.skip(` 不算 —— todo 没跑过、skip 没执行，
 * 与 ADR-034「todo 不算验证」同口径。
 */
export function extractAcIdsFromAssertions(files: AcceptanceSourceFile[]): Set<string> {
  const ids = new Set<string>();
  // 断言调用 + 名字字面量（单引号 / 双引号 / 反引号）。
  // `test.todo(` 不会被匹配：`test` 后面紧跟的是 `.todo` 而不是 `(`。
  const re =
    /(?:^|[^.\w])(?:test|it|describe)\s*(?:\.\s*only\s*)?\(\s*(['"`])((?:\\.|(?!\1).)*)\1/g;
  for (const file of files) {
    for (const m of file.content.matchAll(re)) {
      const name = m[2];
      for (const idMatch of name.matchAll(/AC[-_ ]?\d+/gi)) {
        ids.add(normalizeAcId(idMatch[0]));
      }
    }
  }
  return ids;
}

/**
 * 核对「规格的验收标准条目」与「验收文件里的断言编号」。
 *
 * 判定规则（ADR-166）：
 * - 一条带编号的条目都没有 → 不适用（老规格零变化）；
 * - 有条目没编号 → missing（半套编号视为不完整）；
 * - 验证方是 test（默认）：断言里有同一编号 → verified，否则 missing；
 * - 验证方是 gate / checker / human：unverified（已声明的待办，不判失败）。
 */
export function evaluateCriteriaCoverage(
  specText: string,
  files: AcceptanceSourceFile[],
): CriteriaCoverageReport {
  const criteria = extractNumberedCriteria(specText);
  const applicable = criteria.some((c) => c.id !== null);

  if (!applicable) {
    return {
      applicable: false,
      reason:
        criteria.length === 0
          ? '规格里没有验收标准条目 —— 无编号可核对'
          : '验收标准没有编号（AC-NN）—— 编号覆盖核对不适用（opt-in）',
      total: criteria.length,
      verified: 0,
      unverified: 0,
      missing: 0,
      findings: [],
    };
  }

  const asserted = extractAcIdsFromAssertions(files);
  const findings: CriterionFinding[] = criteria.map((c) => {
    if (c.id === null) {
      return {
        id: null,
        text: c.text,
        verifier: c.verifier,
        status: 'missing',
        note: '条目没有编号 —— 有编号的规格里，每条都必须编号才能核对',
      };
    }
    if (c.verifier !== 'test') {
      return {
        id: c.id,
        text: c.text,
        verifier: c.verifier,
        status: 'unverified',
        note: `已声明由${c.verifier === 'human' ? '人' : c.verifier === 'gate' ? '门禁' : '检查器'}验证，本核对不判`,
      };
    }
    if (asserted.has(c.id)) {
      return { id: c.id, text: c.text, verifier: c.verifier, status: 'verified', note: null };
    }
    return {
      id: c.id,
      text: c.text,
      verifier: c.verifier,
      status: 'missing',
      note: '验收文件里没有带这个编号的断言',
    };
  });

  return {
    applicable: true,
    reason: null,
    total: findings.length,
    verified: findings.filter((f) => f.status === 'verified').length,
    unverified: findings.filter((f) => f.status === 'unverified').length,
    missing: findings.filter((f) => f.status === 'missing').length,
    findings,
  };
}

/** 渲染成门禁摘要行（逐条，不许省略） */
export function formatCriteriaCoverage(report: CriteriaCoverageReport): string[] {
  if (!report.applicable) {
    return [`验收编号覆盖：不适用（${report.reason ?? '没有编号'}）`];
  }
  const lines: string[] = [
    `验收编号覆盖：${report.verified}/${report.total} 已验证` +
      ` · 待其它方验证 ${report.unverified} · 缺覆盖 ${report.missing}`,
  ];
  for (const f of report.findings) {
    const mark = f.status === 'verified' ? '✔' : f.status === 'unverified' ? '…' : '✘';
    const id = f.id ?? '（无编号）';
    lines.push(`  ${mark} ${id} ${truncate(f.text, 60)}${f.note ? `  —— ${f.note}` : ''}`);
  }
  return lines;
}

/** 截断到上限（摘要行不能把终端刷爆） */
function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}
