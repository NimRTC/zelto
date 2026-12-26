// 跨后端改绑 —— 「换一个 agent 接着跑」这件事的凭据
//
// ## 为什么不是「重试」
//
// ADR-142 决策六把服务端配额墙（`usage_limit`）定为**不可自动恢复**：
// 同一面墙重试一次，只是再撞一次，还要重新起会话、重新烧 token。
// 所以 zelto 在这里**不做任何自动动作**。
//
// 但「同一个后端不能重试」不等于「这件事只能停着等人」。
// 多窗口开发里，人的真实做法是：Claude 的额度没了，就把这一片交给 Cursor / ACP 那条线继续。
// 这不是重试，是**换一个人来做同一件事** —— 写集、基线、验收判据全都不变，
// 变的只有「谁来写」。
//
// 这份记录就是那件事的凭据：谁在什么时候、因为什么、从哪个后端改到哪个后端。
// 它的语义是**一次性**的：下一轮 `zelto run` 用它一次，然后标记已消费。
// 一次性是关键 —— 否则「换过一次」会悄悄变成「以后都换」，人以为还在 Claude 上跑。
//
// ## 不改的东西
//
// - 不动 `isAutoResolvable('usage_limit') === false`（ADR-142 不动）；
// - 不在 stall 时自动建改绑（要不要换、换到哪，是人决定的）；
// - 不改切片状态、不改写集、不改基线 —— 只换执行者。
//
// C1：状态只落文件（`.zelto/rebind/<sliceId>.json`）。
// C3：纯本地判定，不调模型、不触网。
// C6：core/ 内；**合法的后端名单由调用方传入**，本模块不认识 adapters/。

/** 允许的改绑原因。封闭集合：写「别的原因」的地方应该先去开一个原因。 */
export const REBIND_REASONS = ['usage_limit', 'cognitive_stuck', 'manual'] as const;

export type RebindReason = (typeof REBIND_REASONS)[number];

export interface RebindRecord {
  version: 1;
  sliceId: string;
  /** 从哪个后端换出来；null 表示「当时没指定，用的是默认」。 */
  from: string | null;
  /** 换到哪个后端（必须是调用方给的合法名单里的一个）。 */
  to: string;
  reason: RebindReason;
  /** 人写的一句话理由（`--why`），进事件流。 */
  why?: string;
  createdAt: string;
  createdBy: string;
  /** 被哪一轮 run 消费掉了；null 表示还没用。 */
  consumedAt: string | null;
  consumedByRun: string | null;
}

export function isRebindReason(value: string): value is RebindReason {
  return (REBIND_REASONS as readonly string[]).includes(value);
}

/** 切片 id 只允许这些字符 —— 它要直接当文件名用。 */
export const SLICE_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
