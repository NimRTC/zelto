// 冲突判据模式的测试辅助（ADR-157 §6.1）
//
// ── 为什么需要 ────────────────────────────────────────────────────────
//
// ADR-157 §3.2 把准入期的硬拦收窄到契约层，前提是 **git ≥ 2.38**
// （`merge-tree --write-tree` 可用）。版本不够时 §6.1 要求 fail closed，
// 退回路径级硬拦（`path-level`）。
//
// 于是「普通代码路径重叠 → 放行」这类断言**只在 git ≥ 2.38 的机器上成立**。
// 在老 git 的机器上它们必然红 —— 那不是「zelto 有 bug」，
// 是「测试断言了一个本机不存在的世界」。
//
// 两种应对，用法不同：
//
//   1. **被测的是收窄逻辑本身** → 显式传 `'contract-layer'`。
//      与 `tests/adr-174-phase.test.ts` 同款：「判据模式怎么解析」是
//      ADR-157 测试的地盘，不该让每个测试都依赖本机版本。
//
//   2. **被测的东西内部自己解析模式**（`Scheduler` / 真实 CLI 进程）→
//      用 `skipUnlessContractLayer(t)` 跳过并说清原因。
//      降级路径本身由 `tests/adr-157-degraded-mode.test.ts` 守着（注入版本）。
//
// C3: 只读 git 事实（一条 `git --version`），纯判定。

import { resolveConflictJudgeMode } from '../../src/core/sched/conflict-mode.js';

/** 本机是否走契约层收窄（= git 支持 merge-tree --write-tree）。 */
export function contractLayerAvailable(): boolean {
  return resolveConflictJudgeMode().mode === 'contract-layer';
}

/**
 * 需要契约层收窄才成立的用例：版本不够时**跳过并说清原因**。
 *
 * @returns true = 可以继续跑；false = 已跳过（调用方立即 return）
 */
export function skipUnlessContractLayer(t: { skip: (reason: string) => void }): boolean {
  const resolution = resolveConflictJudgeMode();
  if (resolution.mode === 'contract-layer') return true;
  t.skip(
    `本机 git 不支持 merge-tree --write-tree（< 2.38）→ 判据降级为路径级硬拦，` +
      '本条断言的「普通代码路径放行」不成立。降级路径见 tests/adr-157-degraded-mode.test.ts。',
  );
  return false;
}
