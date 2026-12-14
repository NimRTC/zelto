// DecomposeDraftStore —— 规格自动分解草稿的文件持久化
//
// 存储位置：`.zelto/decompose-drafts/<id>.json`（C1：状态只在文件里）。
//
// 形态对齐既有 store（`core/design/store.ts` / `core/requirements/store.ts`）：
// 读时容错（剥 BOM）、写时原子（ADR-082）、失败必抛。
// C2：只用 Node 内置模块；C3：纯文件读写，不调模型、不触网。

import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteText } from '../io/atomic-write.js';
import type { DecomposeDraft } from './types.js';

export class DecomposeDraftStore {
  private readonly dir: string;

  /** @param baseDir `.zelto` 根目录（如 `join(cwd, ZELTO_DIR)`） */
  constructor(baseDir: string) {
    this.dir = join(baseDir, 'decompose-drafts');
  }

  private ensureDir(): void {
    if (!existsSync(this.dir)) {
      mkdirSync(this.dir, { recursive: true });
    }
  }

  /** 草稿文件的路径（ADR-082：调用方需要可核对的写入凭据）。 */
  pathFor(id: string): string {
    return join(this.dir, `${id}.json`);
  }

  async save(draft: DecomposeDraft): Promise<void> {
    this.ensureDir();
    // ADR-082：原子写入 + 写完读回验证；失败必抛，不静默。
    await atomicWriteText(this.pathFor(draft.id), `${JSON.stringify(draft, null, 2)}\n`);
  }

  async read(id: string): Promise<DecomposeDraft> {
    const filePath = join(this.dir, `${id}.json`);
    if (!existsSync(filePath)) {
      throw new Error(`Decompose draft "${id}" not found`);
    }
    const content = readFileSync(filePath, 'utf-8');
    // Windows 编辑器可能带 BOM —— 去掉再解析（仓库惯例：读时容错）
    return JSON.parse(content.replace(/^\uFEFF/, '')) as DecomposeDraft;
  }

  async exists(id: string): Promise<boolean> {
    return existsSync(join(this.dir, `${id}.json`));
  }

  async list(): Promise<DecomposeDraft[]> {
    this.ensureDir();
    const drafts: DecomposeDraft[] = [];
    for (const file of readdirSync(this.dir)) {
      if (!file.endsWith('.json')) continue;
      try {
        drafts.push(await this.read(file.replace(/\.json$/, '')));
      } catch {
        // 读不懂的草稿跳过 —— 不能因为一条坏文件让整个列表崩掉
      }
    }
    return drafts.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  }
}
