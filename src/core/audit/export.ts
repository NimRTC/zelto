// 审计导出 —— 把事件流导出为结构化数据（JSONL / JSON）
//
// C4: 事件流是追溯的唯一证据载体 —— 导出只读，不修改、不裁剪、不重排事件
// C3: 纯计算 + 文件读取，不调模型、不触网
// C2: 只用 Node 内置，不 import adapters/
//
// R2: 每条记录 = 原事件信封（字段原样）+ 摘要字段（复用 trail.ts 的摘要表）
// R5: credential 类事件默认不导出明文载荷，只导出元数据 + 脱敏占位
// R4: `--verify` 的链校验三态由调用方附加，断链不拒绝导出

import type { ChainVerdict, EventEnvelope, EventStream } from '../events/stream.js';
import { AuditTrail } from './trail.js';

export interface AuditExportFilter {
  /** 起止时间（ISO 8601，含端点）。缺省 = 不过滤。 */
  since?: string | null;
  until?: string | null;
  /** 事件类型白名单（OR 语义）；空 = 不过滤。 */
  types?: string[];
}

/**
 * 导出的单条记录 —— 原信封字段 + 摘要字段（R2）。
 *
 * 原信封字段逐一原样保留（不丢字段、不改写）；`summary` 是从既有
 * `trail.ts` 摘要表派生的人话摘要（复用既有审计逻辑，不重写）。
 */
export interface AuditExportRecord {
  ts: string;
  runSeq: number;
  slice: string;
  run: string | null;
  type: string;
  actor: string;
  payload: Record<string, unknown>;
  prevHash?: string | null;
  hash?: string;
  summary: string;
}

/**
 * 是否为 credential 类事件（R5）。
 *
 * 判据：事件类型含 `credential` 字样（`credential.issued`、`credential.revoked`…）。
 * 这类事件默认不导出明文载荷。
 */
export function isCredentialEvent(e: EventEnvelope): boolean {
  return /credential/i.test(e.type);
}

/** R5 的脱敏占位 —— 替代明文 payload。 */
const REDACTED_PAYLOAD: Record<string, unknown> = { redacted: true };

/**
 * 时间/类型过滤（R3）。
 *
 * 时间比较用 epoch 毫秒（含端点：`>= since`、`<= until`）——
 * 直接字符串比较会在「用户给 `2026-01-01`、事件是 `2026-01-01T…`」时
 * 把边界事件误排除（前缀串小于完整串）。
 */
function passesFilter(e: EventEnvelope, filter: AuditExportFilter): boolean {
  if (filter.since) {
    const sinceMs = Date.parse(filter.since);
    const tsMs = Date.parse(e.ts);
    if (!Number.isNaN(sinceMs) && !Number.isNaN(tsMs) && tsMs < sinceMs) return false;
  }
  if (filter.until) {
    const untilMs = Date.parse(filter.until);
    const tsMs = Date.parse(e.ts);
    if (!Number.isNaN(untilMs) && !Number.isNaN(tsMs) && tsMs > untilMs) return false;
  }
  if (filter.types && filter.types.length > 0 && !filter.types.includes(e.type)) return false;
  return true;
}

/**
 * 收集一批切片的导出记录。
 *
 * 顺序：切片按传入顺序，每个切片内按事件文件写入顺序 —— 原样输出，只过滤不改写。
 *
 * 摘要复用 `AuditTrail`（`trail.ts` 的摘要表）—— 导出读的是既有审计读取逻辑。
 * `entries[i]` 与 `envelopes[i]` 一一对应：两者都按事件文件写入顺序读回。
 */
export async function collectAuditExport(
  stream: EventStream,
  sliceIds: string[],
  filter: AuditExportFilter,
): Promise<AuditExportRecord[]> {
  const records: AuditExportRecord[] = [];
  const audit = new AuditTrail(stream);
  for (const sliceId of sliceIds) {
    const envelopes = await stream.read(sliceId);
    if (envelopes.length === 0) continue;
    const report = await audit.forSlice(sliceId);
    const entries = report.entries;
    for (let i = 0; i < envelopes.length; i += 1) {
      const e = envelopes[i];
      if (!passesFilter(e, filter)) continue;
      const record: AuditExportRecord = { ...e, summary: '' };
      if (isCredentialEvent(e)) {
        // R5：不导出明文载荷 —— payload 换成脱敏占位；摘要也只含事件类型，
        // 不回看 payload（万一未来有 credential 类摘要器，也不能让它泄密）。
        record.payload = REDACTED_PAYLOAD;
        record.summary = `Event: ${e.type}`;
      } else {
        record.summary = entries[i]?.summary ?? `Event: ${e.type}`;
      }
      records.push(record);
    }
  }
  return records;
}

/** `--verify` 的链校验结果（ADR-105 三态），每个切片一条。 */
export interface AuditChainReport {
  slice: string;
  verdict: ChainVerdict;
}

export type AuditExportFormat = 'jsonl' | 'json';

/**
 * 序列化导出输出。
 *
 * - `jsonl`（默认）：每行一条记录；`--verify` 时第一行是链校验头（R4「输出头标注」）。
 * - `json`：单个数组；`--verify` 时包装成 `{ chain, events }`（数组无法带输出头）。
 */
export function serializeAuditExport(
  records: AuditExportRecord[],
  format: AuditExportFormat,
  chains: AuditChainReport[] | null,
): string {
  if (format === 'json') {
    return JSON.stringify(chains ? { chain: chains, events: records } : records, null, 2);
  }
  const lines: string[] = [];
  if (chains) lines.push(JSON.stringify({ chain: chains }));
  for (const r of records) lines.push(JSON.stringify(r));
  return lines.join('\n');
}
