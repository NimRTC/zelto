#!/usr/bin/env node
// 测试**隔离**名单 —— 谁不许和别的测试挤在一个 `node --test` 进程里。
//
// ── 为什么需要这个文件（2026-12-08 实测）───────────────────────────────
//
// 症状：完整 `pnpm test` 偶发红 2 条，集中在 `package-availability`：
//
//     Error: spawnSync C:\WINDOWS\system32\cmd.exe ETIMEDOUT
//       spawnargs: [ '/d','/s','/c','"npm install ...zelto-0.7.1.tgz ..."' ]
//     Error: EPERM, Permission denied: ...\zelto-install-ZvmCrO
//
// 两条都是**环境噪声**，不是代码缺陷 ——
//
//   1. `npm install` 在 949 个 suite 并行跑时被挤爆，撞上
//      `execFileSync` 的 `timeout`（实测单独跑只要 49 秒，预算 300 秒，
//      **不是网络慢**，是并发争抢）；
//   2. 超时后 `rmSync` 清理临时目录撞上 Windows 文件句柄还没释放 → `EPERM`，
//      于是同 suite 的其它用例被标成 `cancelled` —— **5 条假红**。
//
// ── 判据是什么 ────────────────────────────────────────────────────────
//
// 「跑得慢」**不**是判据 —— 慢测试只是慢，而并发是有上限的（12 核）。
// 判据是：**这个测试要起外部子进程 / 独占网络 / 独占文件系统状态**。
//
//   - `npm install` / `npm pack` → 要**写 npm 缓存**、要**网络**、
//     要**独占文件系统锁**（Windows 上尤其）；
//   - 任何一个和 948 个 suite 挤在一起，就可能被挤到超时。
//
// 与 `SLOW_PATTERNS`（慢名单）的区别：
//   - `SLOW_PATTERNS` = 「慢」→ 决定**快测**跑不跑它；
//   - 本文件的 `EXCLUSIVE_PATTERNS` = 「要独占」→ 决定它**跑不跑在同一进程**。
//   两者正交：一个测试可以既慢又独占。
//
// ── 为什么名单是**单一真源** ──────────────────────────────────────────
//
// `test.mjs`（全量）与 `test-quick.mjs`（Windows CI 快测）都要用它。
// 两处各写一份 → 迟早漂移 → 有人的 CI 跑的是 A 名单，另一个跑的是 B 名单。
//
// 做法是：真源放这里，两个脚本都 import 它。
//
// ── 为什么不是「给所有测试都开独立进程」 ─────────────────────────────
//
// 那会让 361 个测试文件变成 361 个 `node` 进程 ——
// 启动开销 × 361，而每个进程都要重新加载一遍 Node 运行时。
// 实测单文件全量跑只要 ~5 分钟；拆成 361 个进程至少翻几倍。
//
// **只隔离真正需要独占的**，其余照旧并行 ——
// 隔离的是「有资源冲突的那几个」，不是「全部」。

import { readdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * 需要**独占进程**的测试文件（按路径子串匹配）。
 *
 * ── 名单的判据（见文件头）───────────────────────────────────────────
 *
 * 要起外部子进程 / 独占网络 / 独占文件系统状态。
 *
 * ── 为什么用**子串**而不是精确文件名 ─────────────────────────────────
 *
 * 与 `filter-tests.mjs` 的 `SLOW_PATTERNS` 同一口径 ——
 * 子串能覆盖同族文件（`foo.test.js` 与 `foo-extra.test.js`），
 * 而精确名在文件改名时会**静默漏掉** → 那条测试就又回到挤在一起的命运。
 *
 * ── 每一条都要写清「为什么」 ─────────────────────────────────────────
 *
 * 光列名字的名单会烂掉：后来的人不知道该不该加进来，
 * 于是名单要么膨胀成「全部」，要么空着。
 */
export const EXCLUSIVE_PATTERNS = [
  // `npm pack` + `npm install` 本地 tarball —— 要写 npm 缓存、要网络、
  // 要独占文件系统锁。与 949 个 suite 挤在一起时会被挤到超时（实测）。
  'package-availability',

  // 真跑 `pnpm install` 修 node_modules —— 会**动真仓库的 node_modules**。
  // 与别的测试并行时，那些测试正在 import 同一份依赖 → 读到半成品。
  'ensure-deps-self-heal',
];

/**
 * 递归收集 `dir` 下所有 `*.test.js`（绝对路径）。
 *
 * 与 `filter-tests.mjs` / `test-quick.mjs` 里各自的副本**同源** ——
 * 那两处已有同样的实现，这里抽出来是为了让「枚举」与「分区」用同一份。
 *
 * @param {string} dir 测试目录
 * @returns {string[]} 绝对路径数组（排序前的原始顺序）
 */
export function collectTestFiles(dir) {
  const results = [];
  const walk = (d) => {
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(d, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name.endsWith('.test.js')) {
        results.push(full);
      }
    }
  };
  walk(dir);
  return results;
}

/**
 * 把测试文件分成「要独占跑的」与「可以挤在一起的」两份。
 *
 * @param {string[]} files 全部测试文件
 * @param {string[]} [patterns] 独占名单（默认 `EXCLUSIVE_PATTERNS`）
 * @returns {{ exclusive: string[], shared: string[] }}
 */
export function partitionExclusive(files, patterns = EXCLUSIVE_PATTERNS) {
  const exclusive = [];
  const shared = [];
  for (const f of files) {
    if (patterns.some((p) => f.includes(p))) {
      exclusive.push(f);
    } else {
      shared.push(f);
    }
  }
  return { exclusive, shared };
}
