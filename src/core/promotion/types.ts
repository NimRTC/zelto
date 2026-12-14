// Promote 类型 —— 「仅在盘上」完成片进版本分支
//
// 本片（v3-promotion-strategy）交付的是策略核心（src/core/promotion/**）
// 与 promote-slice 命令。事件字段必须与未来 version-slices 模块的
// 读取方式兼容（spec 风险 2），所以 promote.executed 的载荷自包含、
// 字段稳定：sliceId / target / branch / evidenceHash / artifacts / via。

import type { LifecycleContext } from '../lifecycle/types.js';

/** 写集盘上校验 + 证据哈希的结果。 */
export interface PromoteEvidence {
  /** 校验是否通过（所有写集路径都在盘上） */
  ok: boolean;
  /** 相对仓库根的盘上写集文件（排序后） */
  artifacts: string[];
  /** 写集里有、但盘上缺失的路径 */
  missing: string[];
  /** `sha256:<hex>` —— 全体盘上文件的规范化摘要；失败时为 null */
  evidenceHash: string | null;
  /** 逐文件的 sha256 清单（算证据哈希的中间产物） */
  files: Array<{ path: string; sha256: string }>;
  /** 失败原因（ok 为 true 时为 null） */
  reason: string | null;
}

/**
 * promote 编排的入参 —— 与 LifecycleContext 同形状，多一个 eventsDir。
 *
 * 为什么单独给 eventsDir 而不是复用 ctx.events：
 * `promote.executed` 不在 EVENT_TYPES 里（那份清单被契约一致性测试
 * 与审计摘要表枚举着，改它会动到写集外），所以不走
 * `EventStream.append` 的类型化入口，而是直接走共享上链原语
 * `appendChainedEvent`（type: string —— ADR-149 决策一）。
 */
export interface PromoteContext extends LifecycleContext {
  /** `.zelto/events` 目录（写 promote.executed 事件用） */
  eventsDir: string;
}

export interface PromoteOptions {
  /** 显式目标分支（--target）；缺省按切片归属解析 */
  target?: string;
  /** 盘上源目录覆盖；缺省 = 切片 worktree，不存在则仓库根 */
  sourceDir?: string;
}

/** 一次成功 promote 的事实（CLI / 前端展示用）。 */
export type PromoteFacts = {
  sliceId: string;
  /** 目标分支 tip 上新建的提交 */
  commit: string;
  /** 落点分支名 */
  branch: string;
  /** 事件 `target` 字段的比对值（merge/retro 同一口径） */
  eventLabel: string;
  /** 提交信息里的 `Event-Ref` —— `<sliceId>#<runSeq>` */
  eventRef: string;
  runSeq: number;
  /** `sha256:<hex>` —— 与提交信息里的 `Evidence-Hash` 一致 */
  evidenceHash: string;
  /** 推广进分支的写集文件（相对仓库根） */
  artifacts: string[];
};
