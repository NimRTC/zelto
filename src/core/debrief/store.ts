// 复盘草稿的存取（ADR-175 D2）—— 只有文件，没有数据库、没有内存态
//
// C1: 状态只在文件里
// C2: 只用 Node 内置（fs / path / crypto）
// C3: 纯文件读写 + 稳定序列化；不调模型、不触网
//
// ── 为什么草稿可以被覆盖，而事件不可以 ──────────────────────────────
//
// 草稿是**可重新生成的产出**（改完判据重跑 `debrief` 就换一份新的）。
// 追溯靠的是事件流（`debrief.generated` / `accepted` / `rejected`，
// append-only，C4）—— 那是「哪份草稿生成过、哪条被采纳过」的证据。
//
// 两者不是一回事：草稿回答「现在算出什么」，事件回答「当时算过什么」。

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { atomicWriteJson, atomicWriteText, hashContent } from '../io/atomic-write.js';
import type { DebriefReport, DebriefScope } from './types.js';
import { scopeSlug } from './types.js';

/** `.zelto/debriefs/` —— 相对仓库根 */
export const DEBRIEF_ROOT = join('.zelto', 'debriefs');

/** 提示文件（T3 的落点）—— 相对仓库根 */
export const HINTS_FILE = join(DEBRIEF_ROOT, 'hints.json');

/** 片段目录（T2 的落点）—— 相对仓库根 */
export const SNIPPETS_DIR = join(DEBRIEF_ROOT, 'snippets');

/**
 * 草稿存取的目录绑定。
 *
 * 收 repoRoot 而不是 `process.cwd()`：CLI（cwd = 仓库根）与 Web/测试
 * （repoRoot 是参数）必须落在同一处 —— 绑定在构造时，测试才能用临时目录跑。
 */
export class DebriefStore {
  private readonly repoRoot: string;

  constructor(repoRoot: string) {
    this.repoRoot = repoRoot;
  }

  /** 所有草稿的目录（绝对路径） */
  get root(): string {
    return join(this.repoRoot, DEBRIEF_ROOT);
  }

  /** 某个 scope 的草稿目录（绝对路径） */
  dirForScope(scope: DebriefScope): string {
    return join(this.root, scopeSlug(scope));
  }

  /** 某 scope 下某份草稿的两个落点（绝对 + 相对） */
  pathsFor(
    scope: DebriefScope,
    reportId: string,
  ): { jsonAbs: string; mdAbs: string; jsonRel: string; mdRel: string } {
    const dir = this.dirForScope(scope);
    const jsonRel = join(DEBRIEF_ROOT, scopeSlug(scope), `${reportId}.json`);
    const mdRel = join(DEBRIEF_ROOT, scopeSlug(scope), `${reportId}.md`);
    return {
      jsonAbs: join(dir, `${reportId}.json`),
      mdAbs: join(dir, `${reportId}.md`),
      jsonRel,
      mdRel,
    };
  }

  /**
   * 写一份草稿（JSON + Markdown 两份）。
   *
   * 两份都要：JSON 给机器（`accept` / 驾驶舱读它），
   * Markdown 给人（直接打开就能读，不必启动任何东西）。
   */
  async save(
    report: DebriefReport,
    markdown: string,
  ): Promise<{
    json: string;
    markdown: string;
  }> {
    const p = this.pathsFor(report.scope, report.id);
    await atomicWriteJson(p.jsonAbs, report);
    await atomicWriteText(p.mdAbs, markdown);
    return { json: p.jsonRel, markdown: p.mdRel };
  }

  /** 读一份草稿（按 scope + id）。不存在时抛错 —— 静默返回空会让 `accept` 写空内容。 */
  async read(scope: DebriefScope, reportId: string): Promise<DebriefReport> {
    const p = this.pathsFor(scope, reportId);
    const raw = await readFile(p.jsonAbs, 'utf-8');
    return JSON.parse(raw.replace(/^\uFEFF/, '')) as DebriefReport;
  }

  /** 读得出来就返回，读不出来返回 null（列表面板用，不该被一份坏文件卡死）。 */
  async tryRead(scope: DebriefScope, reportId: string): Promise<DebriefReport | null> {
    try {
      return await this.read(scope, reportId);
    } catch {
      return null;
    }
  }

  /** 覆写一份已存在的草稿（`accept` / `reject` 改 `decisions` 时用）。 */
  async update(report: DebriefReport, markdown: string): Promise<void> {
    const p = this.pathsFor(report.scope, report.id);
    await atomicWriteJson(p.jsonAbs, report);
    await atomicWriteText(p.mdAbs, markdown);
  }

  /** 列出某个 scope 下的全部草稿 id（按文件名排序 —— ts 在前缀里，等价按时间） */
  async listScope(scope: DebriefScope): Promise<string[]> {
    const dir = this.dirForScope(scope);
    if (!existsSync(dir)) return [];
    const names = await readdir(dir);
    return names
      .filter((n) => n.endsWith('.json'))
      .map((n) => n.replace(/\.json$/, ''))
      .sort();
  }

  /**
   * 按**目录名**（`scopeSlug` 的产物）读一份草稿，读不出来返回 null。
   *
   * 为什么需要它：报告 id 里带 scope slug，但切片 id 本身可能含 `-`，
   * 从 id 反推 scope 不可靠。调用方先扫目录名，再用这个读。
   */
  async tryReadScopeDir(scopeDir: string, reportId: string): Promise<DebriefReport | null> {
    try {
      const raw = await readFile(join(this.root, scopeDir, `${reportId}.json`), 'utf-8');
      return JSON.parse(raw.replace(/^\uFEFF/, '')) as DebriefReport;
    } catch {
      return null;
    }
  }

  /**
   * 列目录里的全部 scope 子目录名（`slice-*` / `version-*` / `plan-*`）。
   *
   * 同步读：驾驶舱的列表端点要它，而 `readdirSync` 在这类小目录上
   * 与 await 版本耗时相当，少一层 async 让调用方更好写。
   */
  listScopesSync(): string[] {
    if (!existsSync(this.root)) return [];
    try {
      return readdirSync(this.root, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort();
    } catch {
      return [];
    }
  }

  /**
   * 某个 scope 目录下的全部草稿 id（按名字**倒序** —— ts 在名字里，倒序 = 新的在前）。
   *
   * 供驾驶舱的只读列表用：它要「这个 scope 最近几份」，
   * 不是「这个 scope 叫什么」（`listScope` 收的是 scope 对象，
   * 而这里手里只有目录名 —— 从目录名反推 scope 不可靠，见 `tryReadScopeDir`）。
   */
  listIdsSync(scopeDir: string): string[] {
    const dir = join(this.root, scopeDir);
    if (!existsSync(dir)) return [];
    try {
      return readdirSync(dir)
        .filter((n) => n.endsWith('.json'))
        .map((n) => n.replace(/\.json$/, ''))
        .sort()
        .reverse();
    } catch {
      return [];
    }
  }

  /** 某个 scope 目录下最新的一份草稿（按文件名排序取最后） */
  latestSync(scopeDir: string): string | null {
    const dir = join(this.root, scopeDir);
    if (!existsSync(dir)) return null;
    try {
      const names = readdirSync(dir)
        .filter((n) => n.endsWith('.json'))
        .sort();
      return names.length > 0 ? names[names.length - 1].replace(/\.json$/, '') : null;
    } catch {
      return null;
    }
  }

  /** 提示文件（T3）的绝对路径 */
  hintsPath(): string {
    return join(this.repoRoot, HINTS_FILE);
  }

  /** 片段目录（T2）的绝对路径 */
  snippetsDir(): string {
    return join(this.repoRoot, SNIPPETS_DIR);
  }

  /** 读提示表；文件不存在或坏了都返回空表（它只影响呈现，不该卡住任何判定）。 */
  readHintsSync(): DebriefHint[] {
    const file = this.hintsPath();
    if (!existsSync(file)) return [];
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf-8').replace(/^\uFEFF/, '')) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(isHint);
    } catch {
      return [];
    }
  }
}

/** 一条待办提示（T3 的落点内容）。 */
export interface DebriefHint {
  /** 来源草稿 */
  debriefId: string;
  /** 来源建议 */
  insightId: string;
  /** 归属切片（可选） */
  sliceId?: string;
  /** 一句话提示 */
  text: string;
  /** 写入时刻 */
  at: string;
}

function isHint(v: unknown): v is DebriefHint {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.debriefId === 'string' &&
    typeof o.insightId === 'string' &&
    typeof o.text === 'string' &&
    typeof o.at === 'string'
  );
}

/**
 * 事实集合的摘要（`factsDigest`）。
 *
 * 口径是**稳定序列化后的 sha256** —— 同一份事实两次算出同一个值。
 * 它是「这条建议当时基于哪份事实」的可查凭据（ADR-175 D7）。
 */
export function factsDigest(report: Omit<DebriefReport, 'factsDigest'>): string {
  const canonical = stableJson({
    scope: report.scope,
    window: report.window,
    sliceCount: report.sliceCount,
    insights: report.insights,
    advisories: report.advisories,
  });
  return hashContent(canonical);
}

/** 键排序的 JSON 序列化（与 `core/events/chain.ts` 的 stableStringify 同口径）。 */
export function stableJson(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = sortValue(v);
    }
    return out;
  }
  return value;
}

/** 确保目录存在（片段写入前调用）。 */
export async function ensureDir(dir: string): Promise<void> {
  await mkdir(dirname(join(dir, 'x')), { recursive: true });
}
