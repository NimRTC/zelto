// 规格快照 —— 对外暴露的类型（v1-slice-state）
//
// 快照与差异的**数据形态**（SpecSnapshotRecord / SpecDiffRecord）定义在
// `src/core/slice/store.ts` —— 它们持久化在切片状态文件里（`spec.snapshot` /
// `spec.diff`），是切片状态契约的一部分，消费方经 `SliceStore` 读取。
// 本模块只定义**操作**侧的入参与出参形状。
//
// C2: core/ 内只用 Node 内置 + 其它 core 模块
// C3: 判定确定性 —— 只读文件、纯计算
// C6: 不 import adapters/

import type { SpecDiffRecord, SpecSnapshotRecord } from '../slice/store.js';

/** 捕获规格快照的选项。 */
export interface CaptureSnapshotOptions {
  /**
   * 仓库根 —— 规格路径是相对仓库根的（`specs/slices/<id>.md`）。
   *
   * 缺省用 `resolveRepoRoot()`（从 cwd 向上找 `.git`）。
   * 测试与 Web 侧必须显式传，否则会读到**别的项目**的规格（ADR-156 决策 3）。
   */
  repoRoot?: string;
  /** 事件 actor（缺省 'system'） */
  actor?: string;
}

/** 执行后对比（与写 `spec.diff` 事件）的选项。 */
export interface CompareSnapshotOptions {
  repoRoot?: string;
  actor?: string;
}

/** 一次「快照 vs 实际」对比的结论。 */
export interface SpecCompareResult {
  sliceId: string;
  /** 对比用的基准快照；切片开始时没捕获过为 null */
  snapshot: SpecSnapshotRecord | null;
  /** 对比结论（差异的持久化形态，也写进 `spec.diff` 事件） */
  diff: SpecDiffRecord;
  /**
   * 是否需要人工复核。
   *
   * 为 true 当且仅当对比发现规格与快照**不一致**（modified / missing）。
   * `no-snapshot`（没有基准可对）不算需要复核 —— 那不是「规格被改」，
   * 是「当时没留基准」。
   */
  needsReview: boolean;
}
