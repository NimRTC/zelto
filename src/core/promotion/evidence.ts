// 写集盘上校验 + 证据哈希 —— 「仅在盘上」完成片进版本分支
//
// 风险 5：写集校验按「磁盘存在 + 内容哈希」，不按 git 跟踪。
// `.zelto/` 被 gitignore 时，盘上文件可能从未进过 git ——
// 校验只看「文件在不在、内容是什么」，不看 git 状态。

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { stableStringify } from '../events/chain.js';
import { pathInWriteSet } from '../pathspec/index.js';
import type { PromoteEvidence } from './types.js';

export const EVIDENCE_HASH_PREFIX = 'sha256:';

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * 列出目录下全部文件（相对路径，排序），跳过 `.git`。
 *
 * 给 glob 展开用：写集里的 glob 要变成**具体的盘上文件**才能提交。
 */
export function listFilesOnDisk(dir: string): string[] {
  const results: string[] = [];
  const walk = (current: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(current);
    } catch {
      return;
    }
    entries.sort();
    for (const entry of entries) {
      const full = join(current, entry);
      let isDir = false;
      try {
        isDir = statSync(full).isDirectory();
      } catch {
        continue;
      }
      if (isDir) {
        if (entry === '.git') continue;
        walk(full);
      } else {
        results.push(relative(dir, full).split('\\').join('/'));
      }
    }
  };
  walk(dir);
  results.sort();
  return results;
}

/**
 * 把写集在盘上展开成具体文件（glob / 目录前缀 / 具体文件都展开）。
 *
 * 展开口径与运行时写集判定（C9 的 `pathInWriteSet`）是同一份 ——
 * 推广时盘上认什么，运行时越界就认什么，不许两套判据（D-11 的老教训）。
 */
export function expandWriteSetOnDisk(
  writes: string[],
  sourceDir: string,
): { paths: string[]; missing: string[] } {
  const onDisk = listFilesOnDisk(sourceDir);
  const matched = new Set<string>();
  const missing: string[] = [];

  for (const write of writes) {
    const trimmed = write.trim();
    if (!trimmed) continue;
    const hits = onDisk.filter((file) => pathInWriteSet(file, [trimmed]));
    if (hits.length > 0) {
      for (const h of hits) matched.add(h);
    } else {
      // 写集里没有任何盘上文件命中 —— 具体文件缺失，或 glob 零命中。
      missing.push(trimmed);
    }
  }

  return { paths: [...matched].sort(), missing: [...missing].sort() };
}

/** 证据哈希 —— 对「路径 → 内容哈希」的规范化清单再哈希（sha256）。 */
export function computeEvidenceHash(files: Array<{ path: string; sha256: string }>): string {
  const manifest: Record<string, string> = {};
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    manifest[f.path] = f.sha256;
  }
  return `${EVIDENCE_HASH_PREFIX}${sha256Hex(stableStringify(manifest))}`;
}

/** 校验写集在盘上存在，并算证据哈希。存在缺失或写集为空 → 失败。 */
export function verifyPromoteEvidence(writes: string[], sourceDir: string): PromoteEvidence {
  const { paths, missing } = expandWriteSetOnDisk(writes, sourceDir);

  if (missing.length > 0) {
    return {
      ok: false,
      artifacts: [],
      missing,
      evidenceHash: null,
      files: [],
      reason: `写集里的文件在磁盘上缺失：${missing.join('、')}`,
    };
  }
  if (paths.length === 0) {
    return {
      ok: false,
      artifacts: [],
      missing,
      evidenceHash: null,
      files: [],
      reason: '写集为空',
    };
  }

  const files = paths.map((p) => {
    const content = readFileSync(join(sourceDir, p));
    return { path: p, sha256: sha256Hex(content) };
  });

  return {
    ok: true,
    artifacts: paths,
    missing: [],
    evidenceHash: computeEvidenceHash(files),
    files,
    reason: null,
  };
}
