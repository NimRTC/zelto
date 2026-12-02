#!/usr/bin/env node
// ADR-153 一次性迁移：把所有已 freeze 切片的 boundaryHash
// 按新算法（writes + gateCommands + 验收目录内容）重算，并写一条
// `boundary.rehashed` 事件（C4：迁移本身也是动作，必须可审计）。
//
// 为什么不用双算法并存：C3 判定分叉的温床。一次性迁移 + 事件留痕
// 更符合 C1/C4。迁移是幂等的：重复跑不会重复写事件（摘要一致时跳过）。
//
// 用法：node scripts/migrate-adr153-boundary.mjs [--dry-run] [--root <dir>]
//
// C1: 只改文件（切片 JSON + append-only 事件），不写数据库、不留内存状态。
// C3: 判定确定性 —— 只读文件 + 纯计算，不调模型、不触网。

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = (() => {
  const i = process.argv.indexOf('--root');
  return i >= 0 ? process.argv[i + 1] : join(dirname(fileURLToPath(import.meta.url)), '..');
})();
const distUrl = (rel) => pathToFileURL(join(root, 'dist', ...rel.split('/'))).href;
const dryRun = process.argv.includes('--dry-run');

const { computeBoundaryHash } = await import(distUrl('core/lifecycle/freeze.js'));
const { EventStream } = await import(distUrl('core/events/stream.js'));

const slicesDir = join(root, '.zelto', 'slices');
const events = new EventStream(join(root, '.zelto', 'events'));

let migrated = 0;
let unchanged = 0;
let skipped = 0;

for (const file of readdirSync(slicesDir)) {
  if (!file.endsWith('.json')) continue;
  const path = join(slicesDir, file);
  let slice;
  try {
    slice = JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    skipped += 1;
    continue;
  }
  if (!slice.spec?.boundaryHash) {
    skipped += 1;
    continue;
  }
  const next = computeBoundaryHash(slice, root);
  if (next === slice.spec.boundaryHash) {
    unchanged += 1;
    continue;
  }
  const previous = slice.spec.boundaryHash;
  slice.spec.boundaryHash = next;
  if (!dryRun) {
    const { atomicWriteJson } = await import(distUrl('core/io/atomic-write.js'));
    await atomicWriteJson(path, slice);
    await events.append(slice.id, 'boundary.rehashed', 'migration', {
      sliceId: slice.id,
      reason: 'ADR-153 one-time migration: boundaryHash now includes acceptance.dir contents',
      previousHash: previous,
      boundaryHash: next,
    });
  }
  migrated += 1;
  console.log(`${dryRun ? '[dry-run] ' : ''}${file}: ${previous} → ${next}`);
}

console.log(
  `\nADR-153 migration: ${migrated} rehashed, ${unchanged} already current, ${skipped} skipped${dryRun ? ' (dry-run, no writes)' : ''}`,
);
