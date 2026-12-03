#!/usr/bin/env node
// 临时目录必须带进程隔离后缀 —— 固定名会被并发进程/上一轮残留互踩。
//
// 病灶（2026-12-02）：一批测试写 `join(tmpdir(), 'zelto-...-test')`，
// 固定名在全机器只有一条目录；`after` 里的 rm -rf 会删掉别的进程
// 正在用的目录。症状是「随机红、单独跑必绿」—— 最难查的一种红。
//
// 判据：`tests/**/*.ts` 里 join(tmpdir(), '字面量') 直接当目录常量用
// （即 `const X = join(tmpdir(), '...')`）一律拒绝；
// `mkdtempSync(join(tmpdir(), 'prefix-'))` 是安全的（mkdtemp 自带随机后缀）。

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const testsRoot = join(root, 'tests');

function walk(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (e.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

const ALLOWLIST = new Set([
  // 假 git 探针表用的**查找键**，不是真目录 —— 从不 mkdir/rm。
  'tests/web-branch-evidence.test.ts',
]);

const offenders = [];
for (const file of walk(testsRoot)) {
  const rel = relative(root, file).replace(/\\/g, '/');
  if (ALLOWLIST.has(rel)) continue;
  const src = readFileSync(file, 'utf8');
  const re = /(?:const|let)\s+\w+\s*=\s*join\(\s*tmpdir\(\)\s*,\s*'([^']+)'\s*\)/g;
  for (const m of src.matchAll(re)) {
    const line = src.slice(0, m.index).split(/\r?\n/).length;
    offenders.push(`${rel}:${line}  '${m[1]}'`);
  }
}

if (offenders.length > 0) {
  console.error('[zelto] 临时目录必须带进程隔离后缀（${process.pid}-${Date.now()}-随机）：');
  for (const o of offenders) console.error(`  ${o}`);
  process.exitCode = 1;
} else {
  console.log('[zelto] 临时目录隔离检查通过');
}
