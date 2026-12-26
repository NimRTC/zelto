// core/evolve/scan —— 每日自进化候选清单的确定性计算（ADR-187 D4）
//
// C2: core/ 内，只用 Node 内置，不 import adapters/ / llm/
// C3: 纯计算 —— 输入是文件快照与事件，输出确定性候选列表；
//     不评分、不排序偏好、不调模型、不触网、不写任何文件（IO 由上层做）。
// C7: LLM 只能补草稿文本，绝不参与筛选或判定。

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export type EvolveSource = 'debrief' | 'stall' | 'gate_failure' | 'sign_feedback' | 'doc_checklist';

export interface EvolveCandidate {
  /** 稳定 id：digest 的前 12 位，重复扫描同一事实不变 */
  id: string;
  source: EvolveSource;
  title: string;
  /** 证据锚点：事件 id / commit / 文件路径；至少一条 */
  evidence: string[];
  /** 写集线索（来自文档/事件，仅供人写规格时参考，不是写集授权） */
  writesHint: string[];
  /** 内容摘要（同一输入逐字节相同） */
  digest: string;
  /** 关联的切片 id（若可从事件推出） */
  sliceId?: string;
}

export interface ScanInput {
  /** 项目根（绝对路径） */
  repoRoot: string;
  /** 事件目录（如 <root>/.zelto/events），不存在时按空处理 */
  eventsDir: string;
  /** `.zelto/debriefs` 目录，不存在时按空处理 */
  debriefsDir?: string;
  /** 纸面清单路径（只读，显式登记项） */
  checklistPaths?: string[];
  /** 快照时刻（ISO 8601），仅用于输出标注，不参与候选计算 */
  scannedAt?: string;
}

export interface ScanResult {
  scannedAt: string;
  candidates: EvolveCandidate[];
  /** 候选列表的 SHA-256（稳定字符串化后求哈希） */
  backlogDigest: string;
  sources: EvolveSource[];
  /** 每条登记的纸面清单是否真的读到（缺失显式标注，不静默当作「没有项」） */
  checklists: ScanChecklistInfo[];
}

export interface ScanChecklistInfo {
  /** 清单绝对路径 */
  path: string;
  /** 文件是否存在且可读 */
  present: boolean;
  /** 从该清单提取到的候选项数 */
  candidates: number;
}

/** 稳定序列化 —— 键按字典序递归排序，用于 digest 与幂等比较（C3）。 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf-8').digest('hex');
}

function readJsonLines<T>(file: string): T[] {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf-8');
  } catch {
    return [];
  }
  const out: T[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line.replace(/^\uFEFF/, '')) as T);
    } catch {
      // 坏行不是判定输入，跳过（与 core/events/stream.ts 一致）
    }
  }
  return out;
}

interface EventLike {
  ts?: string;
  slice?: string;
  type?: string;
  actor?: string;
  payload?: Record<string, unknown>;
  hash?: string;
  runSeq?: number;
}

function collectEvents(eventsDir: string): EventLike[] {
  if (!existsSync(eventsDir)) return [];
  const out: EventLike[] = [];
  for (const slice of readdirSync(eventsDir)) {
    for (const rel of ['archive/events.jsonl', 'events.jsonl']) {
      out.push(...readJsonLines<EventLike>(join(eventsDir, slice, rel)));
    }
  }
  return out;
}

function asString(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function asStringArray(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === 'string' && x.length > 0);
}

/** 由事实片段构造稳定候选（不含主观评分）。 */
function makeCandidate(
  source: EvolveSource,
  title: string,
  evidence: string[],
  writesHint: string[],
  sliceId?: string,
): EvolveCandidate {
  const uniqueEvidence = [...new Set(evidence.filter(Boolean))].sort();
  const uniqueWrites = [...new Set(writesHint.filter(Boolean))].sort();
  const digest = sha256Hex(
    stableStringify({ source, title, evidence: uniqueEvidence, writesHint: uniqueWrites }),
  );
  return {
    id: `evo-${digest.slice(0, 12)}`,
    source,
    title,
    evidence: uniqueEvidence,
    writesHint: uniqueWrites,
    digest,
    ...(sliceId ? { sliceId } : {}),
  };
}

function scanDebriefs(dir?: string): EvolveCandidate[] {
  if (!dir || !existsSync(dir)) return [];
  const out: EvolveCandidate[] = [];
  // 草稿是 JSON 文件（ADR-175 D2），只读、不替人 accept
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const file = join(dir, name);
    let report: Record<string, unknown>;
    try {
      report = JSON.parse(readFileSync(file, 'utf-8')) as Record<string, unknown>;
    } catch {
      continue;
    }
    const insights = Array.isArray(report.insights) ? report.insights : [];
    for (const raw of insights) {
      if (!raw || typeof raw !== 'object') continue;
      const ins = raw as Record<string, unknown>;
      const title = asString(ins.title) || asString(ins.proposal);
      if (!title) continue;
      const evidence = asStringArray(ins.evidence).map((e) => `${file}: ${e}`);
      out.push(
        makeCandidate(
          'debrief',
          title,
          [file, ...evidence],
          [],
          asString(ins.sliceId) || undefined,
        ),
      );
    }
  }
  return out;
}

function scanEvents(events: EventLike[]): EvolveCandidate[] {
  const out: EvolveCandidate[] = [];
  let stallCount = 0;
  let gateFailCount = 0;
  let feedbackCount = 0;

  for (const e of events) {
    const anchor = `#${e.slice ?? 'unknown'}:${e.runSeq ?? '?'}${e.hash ? `@${e.hash.slice(0, 12)}` : ''}`;
    const p = e.payload ?? {};
    const sliceId = asString(e.slice) || undefined;

    if (e.type === 'stall.classified') {
      stallCount += 1;
      const kind = asString(p.kind || p.class || p.reason) || 'unknown';
      out.push(
        makeCandidate('stall', `停机分类 ${kind}（切片 ${e.slice ?? '?'}）`, [anchor], [], sliceId),
      );
    } else if (e.type === 'gate.result' && p.passed === false) {
      gateFailCount += 1;
      const failed = asStringArray(p.failedTests);
      const reason = failed.length > 0 ? failed.join(', ') : asString(p.reason) || '门禁失败';
      out.push(
        makeCandidate('gate_failure', `门禁失败：${reason}`, [anchor], failed.slice(0, 5), sliceId),
      );
    } else if (e.type === 'sign.revised' || e.type === 'sign.returned') {
      feedbackCount += 1;
      const comment = asString(p.comment);
      if (comment) {
        out.push(makeCandidate('sign_feedback', comment, [anchor], [], sliceId));
      }
    }
  }

  // 聚集性事实（不评分）：同类事件超过阈值时产出一条总览候选
  if (stallCount >= 3) {
    out.push(
      makeCandidate('stall', `停机事件聚集（${stallCount} 条）`, [`count:${stallCount}`], []),
    );
  }
  if (gateFailCount >= 3) {
    out.push(
      makeCandidate(
        'gate_failure',
        `门禁失败聚集（${gateFailCount} 条）`,
        [`count:${gateFailCount}`],
        [],
      ),
    );
  }
  if (feedbackCount >= 3) {
    out.push(
      makeCandidate(
        'sign_feedback',
        `退回意见聚集（${feedbackCount} 条）`,
        [`count:${feedbackCount}`],
        [],
      ),
    );
  }
  return out;
}

/** 从纸面清单提取显式登记的候选项（匹配 `- [ ] ...` / `P0` / `P1` 行，不读未勾选项之外的语义）。 */
function scanChecklists(paths: string[]): {
  candidates: EvolveCandidate[];
  infos: ScanChecklistInfo[];
} {
  const out: EvolveCandidate[] = [];
  const infos: ScanChecklistInfo[] = [];
  for (const file of paths) {
    if (!existsSync(file)) {
      // 缺失清单显式登记为 present=false：不同机器上是否读到清单会体现在输出里
      infos.push({ path: file, present: false, candidates: 0 });
      continue;
    }
    let content: string;
    try {
      content = readFileSync(file, 'utf-8');
    } catch {
      infos.push({ path: file, present: false, candidates: 0 });
      continue;
    }
    const before = out.length;
    const lines = content.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i].trim();
      const unchecked = /^-\s*\[\s\]\s+(.+)$/.exec(line);
      const priority = /^\|\s*(P[012])\s*\|(.+)\|/.exec(line);
      const title = unchecked ? unchecked[1] : priority ? `${priority[1]} ${priority[2]}` : '';
      if (!title) continue;
      out.push(makeCandidate('doc_checklist', title.trim(), [`${file}:${i + 1}`], []));
    }
    infos.push({ path: file, present: true, candidates: out.length - before });
  }
  return { candidates: out, infos };
}

/** 纯计算入口：同一输入逐字节同输出（除 scannedAt 标注外，候选与 digest 恒定）。 */
export function scanEvolveCandidates(input: ScanInput): ScanResult {
  const events = collectEvents(input.eventsDir);
  const checklists = scanChecklists(input.checklistPaths ?? []);
  const raw = [...scanDebriefs(input.debriefsDir), ...scanEvents(events), ...checklists.candidates];

  // 确定性去重与排序（digest 字典序；不评分）
  const byDigest = new Map<string, EvolveCandidate>();
  for (const c of raw) {
    if (!byDigest.has(c.digest)) byDigest.set(c.digest, c);
  }
  const candidates = [...byDigest.values()].sort((a, b) =>
    a.digest < b.digest ? -1 : a.digest > b.digest ? 1 : 0,
  );
  const sources = [...new Set(candidates.map((c) => c.source))].sort();
  return {
    scannedAt: input.scannedAt ?? new Date().toISOString(),
    candidates,
    backlogDigest: sha256Hex(stableStringify(candidates)),
    sources,
    checklists: checklists.infos,
  };
}
