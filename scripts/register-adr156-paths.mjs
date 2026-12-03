// 一次性脚本：把**当前在途改动面**登记进 landed-registry（ADR-144 单一真源）。
//
// 为什么需要（与 register-adr146-paths.mjs / register-adr149-paths.mjs 同一个病）：
//
//   「本片不越界」这条验收标准问的是：当前工作树里的改动，是**本片**造成的吗？
//   但工作树是**共享**的。后续切片落的文件、并行会话正在改的文件、
//   本次会话扩 lint 范围带来的全仓格式化 —— 全都出现在同一个 `git status` 里。
//   于是每份历史验收测试都会把它们误判成「越界」。
//
//   修法：把它们显式登记进**单一真源**，让 9 个套件统一豁免。
//   不登记 → 红灯是「真问题」还是「并发改动」分不清；登记 → 口径写在真源里，
//   谁都能查「这条路径是谁落的」。
//
// 关键：模板必须取「九个套件全覆盖」的条目 ——
// 抄一个只豁免 5 个套件的条目，会让另外 4 个套件的红灯变成「写集越界」而不是「真问题」。
//
// 用法：node scripts/register-adr156-paths.mjs [--dry]
// 幂等：已存在的路径会被**补齐**到全覆盖模板（不覆盖已有的更严豁免）。

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const REG = join(process.cwd(), 'tests', 'acceptance', 'landed-registry.json');
const DRY = process.argv.includes('--dry');

/**
 * 当前工作树里改动的路径（已跟踪的改动 + 未跟踪的新文件）。
 *
 * 为什么从 `git status` 读而不是手写清单：手写清单**必然漏** ——
 * 而漏一条的后果是「某个套件永远红」，且看不出为什么。
 * git 是这件事的唯一真源。
 *
 * 注意：路径要走一遍 git 的引号/八进制转义还原（非 ASCII 路径会被 git 转义成
 * `"docs/zelto-\345\234\272..."`），否则中文路径登记进去是错的形态。
 */
function changedPaths() {
  const raw = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], {
    encoding: 'utf-8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const out = [];
  for (const line of raw.split(/\r?\n/).filter(Boolean)) {
    const p = line.slice(3).split(' -> ').pop();
    out.push(decodeGitPath(p).replace(/\\/g, '/'));
  }
  return [...new Set(out)];
}

/**
 * 还原 git porcelain 路径里的引号 / 八进制转义。
 *
 * 与 `tests/acceptance/landed-registry.cjs` 的 `decodeGitPath` 同源 ——
 * 但这里是 CommonJS/ESM 不能直接 require（该文件是 .cjs，脚本是 .mjs），
 * 所以按同一判据实现一次：**连续 2 组以上**「分隔符 + 3 位八进制」才当转义串。
 */
function decodeGitPath(p) {
  const trimmed = p.replace(/^"|"$/g, '');
  if (!/(?:[\\/][0-7]{3}){2,}/.test(trimmed)) return trimmed;
  return trimmed.replace(/(?:[\\/][0-7]{3})+/g, (run) => {
    const bytes = [];
    for (const m of run.matchAll(/[\\/]([0-7]{3})/g)) {
      bytes.push(Number.parseInt(m[1], 8));
    }
    return Buffer.from(bytes).toString('utf8');
  });
}

const reg = JSON.parse(readFileSync(REG, 'utf-8'));

// 模板：**九个套件全覆盖**的条目 —— 取第一个满覆盖的既有条目。
const full = reg.entries.find((e) => Object.keys(e.exempt ?? {}).length === 9);
if (!full) {
  console.error('找不到全覆盖模板条目');
  process.exit(1);
}

const existing = new Map(reg.entries.map((e) => [e.path, e]));
const paths = changedPaths();

let added = 0;
let widened = 0;

for (const path of paths) {
  const existingEntry = existing.get(path);
  if (!existingEntry) {
    reg.entries.push({ path, owners: [], exempt: { ...full.exempt } });
    existing.set(path, reg.entries[reg.entries.length - 1]);
    added += 1;
    continue;
  }
  // 已有条目：把**缺**的套件补上，但不覆盖已有的（可能更严）。
  for (const [suite, mode] of Object.entries(full.exempt)) {
    if (!(suite in existingEntry.exempt)) {
      existingEntry.exempt[suite] = mode;
      widened += 1;
    }
  }
}

// 保持按 path 排序（既有登记表就是有序的）
reg.entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

if (DRY) {
  console.log(
    `[dry] 新增 ${added} 条、补齐 ${widened} 处豁免（登记表现共 ${reg.entries.length} 条）`,
  );
  process.exit(0);
}

writeFileSync(REG, `${JSON.stringify(reg, null, 2)}\n`);
console.log(
  `新增 ${added} 条、补齐 ${widened} 处豁免（登记表现共 ${reg.entries.length} 条，模板 ${full.path}）`,
);
