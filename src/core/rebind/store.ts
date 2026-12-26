// 改绑记录的落盘（`.zelto/rebind/<sliceId>.json`）
//
// 一个切片同时只有一份「待消费」的改绑：它是一条**指令**，不是流水账。
// 历史（谁改过几次）在事件流里（`rebind.created` / `rebind.consumed`），
// 不在这里堆数组 —— 指令被覆盖是正常的，历史不能被覆盖，两者不该放同一个文件。
//
// C1：状态只落文件；写入原子（tmp + rename）。

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { type RebindReason, type RebindRecord, SLICE_ID_PATTERN } from './types.js';

/** 改绑目录（相对项目根）。 */
export const REBIND_DIR = join('.zelto', 'rebind');

function parseRecord(raw: string): RebindRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const o = parsed as Partial<RebindRecord>;
  if (typeof o.sliceId !== 'string' || !SLICE_ID_PATTERN.test(o.sliceId)) return null;
  if (typeof o.to !== 'string' || o.to.length === 0) return null;
  if (typeof o.reason !== 'string') return null;
  return {
    version: 1,
    sliceId: o.sliceId,
    from: typeof o.from === 'string' ? o.from : null,
    to: o.to,
    reason: o.reason as RebindReason,
    why: typeof o.why === 'string' ? o.why : undefined,
    createdAt: typeof o.createdAt === 'string' ? o.createdAt : '',
    createdBy: typeof o.createdBy === 'string' ? o.createdBy : '',
    consumedAt: typeof o.consumedAt === 'string' ? o.consumedAt : null,
    consumedByRun: typeof o.consumedByRun === 'string' ? o.consumedByRun : null,
  };
}

export class RebindStore {
  constructor(private readonly dir: string) {}

  get root(): string {
    return resolve(this.dir);
  }

  private fileOf(sliceId: string): string {
    if (!SLICE_ID_PATTERN.test(sliceId)) {
      throw new Error(`切片 id 只能包含字母数字与 . _ -：${sliceId}`);
    }
    return join(this.root, `${sliceId}.json`);
  }

  get(sliceId: string): RebindRecord | null {
    const file = this.fileOf(sliceId);
    if (!existsSync(file)) return null;
    try {
      return parseRecord(readFileSync(file, 'utf-8'));
    } catch {
      return null;
    }
  }

  list(): RebindRecord[] {
    if (!existsSync(this.root)) return [];
    const out: RebindRecord[] = [];
    for (const name of readdirSync(this.root).sort()) {
      if (!name.endsWith('.json')) continue;
      try {
        const record = parseRecord(readFileSync(join(this.root, name), 'utf-8'));
        if (record) out.push(record);
      } catch {
        // 读坏了就当没有：清理由人 `rebind clear` 或重写覆盖。
      }
    }
    return out;
  }

  put(record: RebindRecord): void {
    mkdirSync(this.root, { recursive: true });
    const file = this.fileOf(record.sliceId);
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, 'utf-8');
    renameSync(tmp, file);
  }

  /** 删掉待消费的指令；返回是否真的删了。 */
  clear(sliceId: string): boolean {
    const file = this.fileOf(sliceId);
    if (!existsSync(file)) return false;
    unlinkSync(file);
    return true;
  }
}
