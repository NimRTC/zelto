// 租约的落盘与读取（`.zelto/leases/`）
//
// ## 文件名不是键本身
//
// 资源键是人写的（`device:apple-tv-1`、`build:repo-root`），可能带 `/`、`..`、
// 大小写、空格、甚至冒号。直接拿它当文件名有两个坑：
//   1. 带 `../` 的键会把文件写到租约目录之外（路径穿越）；
//   2. 归一化之后不同的键撞成同一个名字（`a/b` 与 `a_b`），
//      于是一个窗口 acquire 成功、另一个窗口以为自己拿到了同一份租约。
//
// 所以文件名 = 「安全字符 + 键的 sha256 前 12 位」。前者让 `ls` 能看懂，
// 后者保证不同键**不可能**撞名。键的原值存在 JSON 里，是判定的唯一依据。
//
// ## 写入是原子的
//
// 先写 `<name>.tmp-<pid>` 再 `rename`。读者永远不会读到半个 JSON：
// 这在多窗口并行时是硬要求 —— 半截 JSON 会被判成「读坏了」，
// 于是别人手上的租约凭空消失。

import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import type { ResourceLease } from './types.js';

/** 租约目录（相对项目根）。 */
export const LEASE_DIR = join('.zelto', 'leases');

/** 键 → 安全文件名。 */
export function leaseFileName(key: string): string {
  const safe = key.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 48);
  const digest = createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 12);
  return `${safe}-${digest}.json`;
}

/** 读一个 JSON 文件并尽量解析成租约；坏数据返回 null（调用方按「读坏了」处理）。 */
function parseLease(raw: string): ResourceLease | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const o = parsed as Partial<ResourceLease>;
  if (typeof o.key !== 'string' || o.key.length === 0) return null;
  if (typeof o.owner !== 'object' || o.owner === null) return null;
  if (typeof o.owner.pid !== 'number') return null;
  if (typeof o.owner.hostname !== 'string') return null;
  if (typeof o.acquiredAt !== 'string') return null;
  if (typeof o.heartbeatAt !== 'string') return null;
  return {
    version: 1,
    key: o.key,
    kind: typeof o.kind === 'string' && o.kind.length > 0 ? o.kind : 'custom',
    owner: {
      pid: o.owner.pid,
      agentPid: typeof o.owner.agentPid === 'number' ? o.owner.agentPid : undefined,
      hostname: o.owner.hostname,
      label: typeof o.owner.label === 'string' ? o.owner.label : undefined,
    },
    acquiredAt: o.acquiredAt,
    heartbeatAt: o.heartbeatAt,
    ttlSec: typeof o.ttlSec === 'number' && o.ttlSec >= 0 ? o.ttlSec : 0,
    releasedAt: typeof o.releasedAt === 'string' ? o.releasedAt : null,
    reclaimed:
      typeof o.reclaimed === 'object' && o.reclaimed !== null
        ? {
            at: String((o.reclaimed as { at?: unknown }).at ?? ''),
            by: String((o.reclaimed as { by?: unknown }).by ?? ''),
            reason: String((o.reclaimed as { reason?: unknown }).reason ?? ''),
          }
        : undefined,
    note: typeof o.note === 'string' ? o.note : undefined,
  };
}

/** 一条读盘结果：文件、键（读坏了就只剩文件名）、租约。 */
export interface LeaseFileEntry {
  file: string;
  lease: ResourceLease | null;
}

/** 租约目录的读写门面。目录由调用方给（测试用临时目录，不碰真项目）。 */
export class LeaseStore {
  constructor(private readonly dir: string) {}

  /** 目录绝对路径。 */
  get root(): string {
    return resolve(this.dir);
  }

  private fileOf(key: string): string {
    const file = join(this.root, leaseFileName(key));
    // fileName 已消除分隔符；这里再确认一次，防止有人改了 leaseFileName 而没人发现。
    if (resolve(file) !== file) {
      throw new Error(`租约路径越界：${key}`);
    }
    return file;
  }

  /** 读盘上全部租约文件（含读坏的条目 —— 报告里要能看见它们）。 */
  readAll(): LeaseFileEntry[] {
    if (!existsSync(this.root)) return [];
    const out: LeaseFileEntry[] = [];
    for (const name of readdirSync(this.root).sort()) {
      if (!name.endsWith('.json')) continue;
      const file = join(this.root, name);
      let raw: string;
      try {
        raw = readFileSync(file, 'utf-8');
      } catch {
        out.push({ file, lease: null });
        continue;
      }
      out.push({ file, lease: parseLease(raw) });
    }
    return out;
  }

  /** 列出可解析的租约（读坏的请用 `readAll`）。 */
  list(): ResourceLease[] {
    return this.readAll()
      .map((e) => e.lease)
      .filter((l): l is ResourceLease => l !== null);
  }

  /** 按键取一份租约；没有就 null。 */
  get(key: string): ResourceLease | null {
    const file = this.fileOf(key);
    if (!existsSync(file)) return null;
    try {
      return parseLease(readFileSync(file, 'utf-8'));
    } catch {
      return null;
    }
  }

  /** 原子写一份租约（同键覆盖）。 */
  put(lease: ResourceLease): void {
    mkdirSync(this.root, { recursive: true });
    const file = this.fileOf(lease.key);
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(lease, null, 2)}\n`, 'utf-8');
    renameSync(tmp, file);
  }

  /** 文件路径（doctor / 报告里指认用）。 */
  filePathOf(key: string): string {
    return this.fileOf(key);
  }
}
