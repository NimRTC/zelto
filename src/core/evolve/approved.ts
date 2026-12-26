// core/evolve/approved —— 人批准的候选队列与 specHash 锚点（ADR-187 D2 / D3）
//
// C1: 状态只落在文件里（.zelto/evolve/approved.json）
// C2: core/ 内，只用 Node 内置，不 import adapters/ / llm/
// C3: 纯文件读写 + 确定性哈希校验；不调模型、不触网
// C4: 批准动作的事件由上层调用方写（core 不做 IO 之外的判定副作用）

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

export const BACKLOG_FILE = 'backlog.json';
export const APPROVED_FILE = 'approved.json';
export const DAILY_FILE_PREFIX = 'daily-';

export interface ApprovedEntry {
  /** 候选 id（来自 scan 的 candidate.id） */
  id: string;
  /** 规格文件路径（相对仓库根，正斜杠） */
  specPath: string;
  /** 批准时刻的规格文件 SHA-256（sha256:<hex>） */
  specHash: string;
  /** 写集（人批准时声明；写集守卫仍以冻结结果为准） */
  writes: string[];
  approvedAt: string;
  /** 可审计通道标记（owner-cli / owner-web），不是无来源的 'human' */
  approvedBy: string;
  via: string;
}

export interface ApprovedStore {
  version: 1;
  entries: ApprovedEntry[];
}

export interface SpecHashMismatch {
  entry: ApprovedEntry;
  actualHash: string;
}

export function sha256Hex(text: string | Buffer): string {
  return createHash('sha256').update(text).digest('hex');
}

export function hashSpecFile(repoRoot: string, specPath: string): string | null {
  const full = join(repoRoot, specPath);
  if (!existsSync(full)) return null;
  return `sha256:${sha256Hex(readFileSync(full))}`;
}

/**
 * 规格路径是否仍落在仓库根内（C1 防穿越）。
 *
 * 用「解析后的相对路径」判定，而不是字符串包含 `..`：
 * - 合法名字里的 `..`（如 `foo..bar.md`）不再被误杀；
 * - `..` 段与绝对路径（如 `/etc/passwd`）解析后落回仓库外，判出界；
 *   在 Windows 上盘符路径（`D:\x`）同样落回仓库外；
 * - 空串 / 指向仓库根自身同样拒绝（规格必须是仓库内的文件）。
 */
export function isSpecPathInsideRoot(repoRoot: string, specPath: string): boolean {
  const rootResolved = resolve(repoRoot);
  const specResolved = resolve(rootResolved, specPath);
  const rel = relative(rootResolved, specResolved);
  if (rel === '') return false;
  if (rel.startsWith('..')) return false;
  return !isAbsolute(rel);
}

export function approvedFilePath(evolveDir: string): string {
  return join(evolveDir, APPROVED_FILE);
}

export function readApproved(evolveDir: string): ApprovedStore {
  const file = approvedFilePath(evolveDir);
  if (!existsSync(file)) return { version: 1, entries: [] };
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf-8')) as Partial<ApprovedStore>;
    if (parsed.version !== 1 || !Array.isArray(parsed.entries)) {
      return { version: 1, entries: [] };
    }
    return { version: 1, entries: parsed.entries };
  } catch {
    return { version: 1, entries: [] };
  }
}

export function writeApproved(evolveDir: string, store: ApprovedStore): void {
  mkdirSync(evolveDir, { recursive: true });
  const content = `${JSON.stringify({ version: 1, entries: store.entries }, null, 2)}\n`;
  writeFileSync(approvedFilePath(evolveDir), content, 'utf-8');
}

export interface ApproveInput {
  repoRoot: string;
  evolveDir: string;
  id: string;
  specPath: string;
  /** 人提供的期望哈希；与磁盘实际不符时拒绝 */
  specHash: string;
  writes: string[];
  approvedBy: string;
  via: string;
  now?: string;
}

export type ApproveOutcome =
  | { ok: true; entry: ApprovedEntry; store: ApprovedStore }
  | { ok: false; reason: string; expectedHash?: string; actualHash?: string };

/**
 * 批准一条候选。只允许人的显式命令调用（C7：扫描与 LLM 不得调用）。
 *
 * 校验：specPath 必须在仓库内、文件存在、实际 SHA-256 与 specHash 逐字相等。
 * 通道标记拒绝无来源的 'human' 字面量与 acting session 形态（呼应 ADR-186）。
 */
export function approveCandidate(input: ApproveInput): ApproveOutcome {
  const { repoRoot, evolveDir, id, specPath, specHash } = input;
  if (!id || !specPath || !specHash) {
    return { ok: false, reason: 'id / specPath / specHash 均为必填' };
  }
  if (!isSpecPathInsideRoot(repoRoot, specPath)) {
    return { ok: false, reason: `规格路径越出仓库根：${specPath}` };
  }
  if (
    !input.approvedBy ||
    input.approvedBy === 'human' ||
    /^session:|^acting-session:/i.test(input.approvedBy)
  ) {
    return {
      ok: false,
      reason: '批准必须带可审计通道标记（如 owner-cli），不得用无来源的 human 或 acting session',
    };
  }

  const actualHash = hashSpecFile(repoRoot, specPath);
  if (actualHash === null) {
    return { ok: false, reason: `规格文件不存在：${specPath}` };
  }
  if (actualHash !== specHash) {
    return {
      ok: false,
      reason: `规格哈希不匹配：期望 ${specHash}，实际 ${actualHash}`,
      expectedHash: specHash,
      actualHash,
    };
  }

  const store = readApproved(evolveDir);
  const entry: ApprovedEntry = {
    id,
    specPath,
    specHash,
    writes: [...new Set(input.writes)].sort(),
    approvedAt: input.now ?? new Date().toISOString(),
    approvedBy: input.approvedBy,
    via: input.via,
  };
  const rest = store.entries.filter((e) => e.id !== id);
  const next: ApprovedStore = {
    version: 1,
    entries: [...rest, entry].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
  };
  writeApproved(evolveDir, next);
  return { ok: true, entry, store: next };
}

/** daily 执行前逐条校验 specHash；漂移条目跳过，不中断整批（ADR-187 D3）。 */
export function checkApprovedSpecHashes(
  repoRoot: string,
  entries: ApprovedEntry[],
): { valid: ApprovedEntry[]; mismatches: SpecHashMismatch[] } {
  const valid: ApprovedEntry[] = [];
  const mismatches: SpecHashMismatch[] = [];
  for (const entry of entries) {
    const actualHash = hashSpecFile(repoRoot, entry.specPath);
    if (actualHash === entry.specHash) valid.push(entry);
    else mismatches.push({ entry, actualHash: actualHash ?? 'MISSING' });
  }
  return { valid, mismatches };
}
