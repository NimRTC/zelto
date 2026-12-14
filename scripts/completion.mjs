#!/usr/bin/env node
// 补全生成的可重复入口（幂等，不依赖一次性状态）。
//
//   node scripts/completion.mjs [bash|zsh|fish|powershell]
//
// 生成逻辑只有一处：src/cli/commands/completion.ts（构建后在 dist/）。
// 本脚本只是入口，不另写模板。输出只取决于当前工作区的 slice 列表与命令表，
// 不含时间戳/随机数 —— 同一工作区连续跑两次，stdout 逐字节一致。

import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DIST = join(ROOT, 'dist', 'cli', 'commands', 'completion.js');

if (!existsSync(DIST)) {
  console.error(`找不到 ${DIST} —— 先跑 npm run build。`);
  process.exit(1);
}

const { generateCompletion, isShell, listSliceIds, SHELLS } = await import(
  pathToFileURL(DIST).href
);

const shell = process.argv[2] ?? 'bash';
if (!isShell(shell)) {
  console.error(`Unknown shell: ${shell}. Supported: ${SHELLS.join(', ')}`);
  process.exit(1);
}

// 命令表在 CLI 里注册；脚本入口只需要生成可用的补全，
// 因此命令列表留空由 generateCompletion 的兜底值提供，slice id 来自当前工作区。
process.stdout.write(generateCompletion(shell, { sliceIds: listSliceIds() }));
