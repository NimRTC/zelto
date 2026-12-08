#!/usr/bin/env node
// 测试不得把**终端自己的** `process.env` 当被测输入。
//
// 病灶（ZD-061，2026-11-27）：`tests/agent-env-placeholder-strip.test.ts` 的
// 「正常值照常合并（不误伤）」偶发失败 —— 同一个文件单跑 12/12 全绿。
//
// 根因：那条用例把**真实的** `process.env` 传给了被测函数的 `base` 参数。
// 被测函数会剔除「`${VAR}` 形状的未展开占位符」；只要跑测试的那个终端
// 自己导出了这种形状的变量（本轮就是），用例的期望值就被终端环境改写了 ——
// 测试输出的是「终端长什么样」，不是「函数对不对」。
//
// 后果：全量套件的结果**依赖跑测试的那个 shell**。
// CI 上绿、本机红，或反过来 —— 人开始不信红灯，
// 下一次真的坏掉的东西会被当成「又开始抖了」。
//
// 判据：`tests/**` 里出现「把 `process.env` 直接当被测输入」就报。
// 具体抓两种形状：
//   1. `mergeAgentEnv(<任意>, process.env)` —— 第二参是真实环境；
//   2. `mergeAgentEnv(<任意>, process.env.X)` —— 取单个变量（**允许**的：
//      那是一个**值**，不是一个**环境**，不会随终端漂移）。
//
// 所以只抓「整份 `process.env`」——
// `process.env.HOME` 读出来是一个确定的字符串，而 `process.env` 是一整张表，
// 表的内容取决于跑测试的那个 shell。
//
// 想测真实环境怎么办：**先构造一份受控的副本**：
//
//   const base = { ...process.env, PATH: 'x' };  // ← 仍然会把终端带进来
//   const base = { PATH: 'x', HOME: '/tmp' };    // ← 这样才对
//
// 例外：`src/` 里的生产代码用 `process.env` 是正常的（那是**被测对象的实现**，
// 不是测试的**输入**）。本规则只管 `tests/**`。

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

// 允许的「受控副本」形状：测试自己造一个对象再传进来。
// 判据是**实参**是不是 `process.env` 本身 —— 变量名不重要。
const offenders = [];

for (const file of walk(testsRoot)) {
  const rel = relative(root, file).replace(/\\/g, '/');
  const src = readFileSync(file, 'utf8');

  // `mergeAgentEnv(<arg1>, process.env)` —— 第二参是真实环境。
  // 第一参允许任意（含换行），所以用非贪婪匹配 + 括号配平做保守解析。
  const re = /mergeAgentEnv\s*\(/g;
  for (const m of src.matchAll(re)) {
    const open = m.index + m[0].length - 1; // '(' 的位置
    const args = readCallArgs(src, open);
    if (!args) continue;
    // 第二参（index 1）是 `process.env` 本身 → 违规。
    // `process.env.FOO` 是**一个值**，不是一整张表 → 不违规。
    if (args[1]?.trim() === 'process.env') {
      const line = src.slice(0, m.index).split(/\r?\n/).length;
      offenders.push(
        `${rel}:${line}  mergeAgentEnv(..., process.env) —— 整张真实环境当输入，结论会随跑测试的终端漂移`,
      );
    }
  }
}

/**
 * 从 `(` 处读出调用的实参列表（按顶层逗号切分）。
 *
 * 不用正则硬凑：实参里可能有嵌套调用、对象字面量、字符串里的逗号。
 * 解析不出来（括号不配对等）就返回 null —— **不猜**，
 * 猜错 = 漏报或误报，两个都比「不知道」坏。
 */
function readCallArgs(src, openParen) {
  let depth = 0;
  let quote = null;
  const args = [];
  let current = '';
  for (let i = openParen; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      current += ch;
      if (ch === '\\') {
        current += src[i + 1] ?? '';
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      depth++;
      if (depth === 1) continue; // 跳过调用自己的 '('
      current += ch;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      depth--;
      if (depth === 0) {
        args.push(current);
        return args;
      }
      current += ch;
      continue;
    }
    if (ch === ',' && depth === 1) {
      args.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  return null; // 括号不配对 → 不知道
}

if (offenders.length > 0) {
  console.error('[zelto] 测试不得把真实 `process.env` 整张表当被测输入（ZD-061）：');
  console.error('         症状是「同一个用例时红时绿」—— 测的是终端环境，不是函数对不对。');
  console.error('         改法：构造一份受控的副本，例如 `{ PATH: "x", HOME: "/tmp" }`。');
  console.error('         （`process.env.FOO` 读单个变量是可以的 —— 那是一个确定的值。）');
  for (const o of offenders) console.error(`  ${o}`);
  process.exitCode = 1;
} else {
  console.log('[zelto] 测试环境隔离检查通过');
}
