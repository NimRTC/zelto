// 复盘结论回流的类型真源（ADR-175）
//
// C1: 全是纯类型声明，没有运行期逻辑、没有文件读写
// C2: core/ 内，不依赖 adapters/
// C3: 类型本身不含判定；判定在 insights.ts（纯函数）
//
// ── 为什么类型单独一个文件 ────────────────────────────────────────────
//
// 与 `core/stall/types.ts` 同一条理由：以前 StallClass 与 StallInfo
// 分居两文件、互相 import，形成类型依赖环，环一旦形成编译器的推断
// 在某些组合下退化成 `any`。复盘这边一开始就把类型收在一处，
// `insights.ts` / `build.ts` / `store.ts` 一律**单向**依赖它。

/**
 * 归因类别（ADR-175 §4）。
 *
 * 只有这 8 类 —— 每类对应一条**可重算的判据**。加第 9 类之前
 * 必须先回答「它的判据是什么、在本仓实测命中多少」，
 * 否则就会重演 ADR-175 §4.1 那类「判据恒真」的错误。
 */
export type InsightKind =
  | 'gate-flaky' // 同一命令在同一次运行里既过又败
  | 'gate-slow' // 单次耗时 > 该命令自身历史 p90 × 1.5
  | 'retry-wasted' // 相邻失败门禁的失败用例名集合完全相同
  | 'repeat-question' // 同片同类停机 ≥ 2 次
  | 'churn-writeset' // 写集内同一路径被反复写
  | 'review-loop' // 同片退回 ≥ 2 次
  | 'scope-creep' // 越界写入（policy.violation 的 violations 非空）
  | 'unverified-acceptance'; // 门禁过了但验收没跑

/**
 * 采纳时允许写入的位置（ADR-175 D5）。
 *
 * **只有这三类**。`accept` 的实现必须对 target 做白名单校验 ——
 * 伪造一个 `target: 'policy'` 的调研条目必须被拒绝，
 * 且事件流里不得出现任何 `policy.*` / `spec.*` 写入。
 */
export type InsightTarget =
  | 'plan-note' // T1：版本计划里 VersionSlice.note（走 applyPlanPatch）
  | 'spec-fragment' // T2：.zelto/debriefs/snippets/<name>.md（草稿片段）
  | 'pending-hint'; // T3：.zelto/debriefs/hints.json（只影响呈现）

/** 三类写入的白名单 —— 运行时校验用（不依赖类型擦除后还存在的字面量）。 */
export const INSIGHT_TARGETS: readonly InsightTarget[] = [
  'plan-note',
  'spec-fragment',
  'pending-hint',
];

/**
 * 一条证据。
 *
 * 四要素（ADR-175 D4）：来源 / 条数 / 时间窗 / 样本。
 * 这是人**当场复核**的最小集合 —— 不需要读完全部事件。
 */
export interface EvidenceRef {
  /** 证据来自哪类事实（事件类型或「规格事实」的稳定名，如 `gate.result`）。 */
  source: string;
  /** 命中的条数 */
  count: number;
  /** 时间窗（ISO 闭区间）；无时间信息的事件可省略 */
  window?: { from: string; to: string };
  /** 具体引用（切片 id / 失败用例名 / 路径）—— **最多 5 条**，草稿是给人看的 */
  sample: string[];
}

/**
 * 一条建议。
 *
 * `id` 是**稳定**的：同一份事实永远同一个 id，用于跨次对齐
 * （与 ADR-023 的决策点同款）。实现方式是 kind + 归因键的 sha256 前缀。
 */
export interface Insight {
  /** 稳定 id（`ins-<12 位十六进制>`） */
  id: string;
  /** 一句话说清「这一条要改什么」 */
  title: string;
  /** 归因类别 */
  kind: InsightKind;
  /** 证据 —— **至少一条**，没有证据就不该有建议 */
  evidence: EvidenceRef[];
  /** 建议的写入目标 */
  target: InsightTarget;
  /** 建议的写入内容（确定性生成的骨架；人采纳时可以不改） */
  proposal: string;
  /**
   * 归属切片（可选）。
   *
   * 有些判据天然属于一片（`gate-flaky` 的那条命令是哪片跑的）；
   * 有些属于整个 scope（如 `gate-slow` 跨片比较）。
   * 采纳 T1（plan-note）时要靠它定位到计划里的 VersionSlice。
   */
  sliceId?: string;
}

/** 一条已做过的决定（采纳 / 拒绝）。 */
export interface InsightDecision {
  insightId: string;
  decision: 'accepted' | 'rejected';
  at: string;
  actor: string;
  /** 拒绝理由（必填）；采纳时为 null */
  reason: string | null;
  /**
   * 采纳时**实际写到了哪里**（相对仓库根的路径，或 `plan:<planId>/<version>`）。
   *
   * 为什么记：事后审计要能回答「这条建议被采纳之后到底改了什么」。
   * 没有这个字段，`accepted` 就只是一句「有人点过」。
   */
  writtenTo: string | null;
}

/** 复盘的 scope（ADR-175 D1 / D11）。 */
export type DebriefScope =
  | { kind: 'slice'; id: string }
  | { kind: 'version'; label: string }
  | { kind: 'plan'; id: string };

/** scope 的文件系统安全 slug（`slice-<id>` / `version-<label>` / `plan-<id>`）。 */
export function scopeSlug(scope: DebriefScope): string {
  switch (scope.kind) {
    case 'slice':
      return `slice-${scope.id}`;
    case 'version':
      return `version-${scope.label}`;
    case 'plan':
      return `plan-${scope.id}`;
  }
}

/** 事件归属键：事件流按「东西」分目录，复盘的事件也要有个稳定的东西。 */
export function scopeEventKey(scope: DebriefScope): string {
  switch (scope.kind) {
    case 'slice':
      // 切片 scope 直接挂在那片的事件流上 —— 这才是「这一片为什么返工」的正位。
      return scope.id;
    case 'version':
      // ADR-017：版本级事件用 `version-<label>` 作归属键。
      return `version-${scope.label}`;
    case 'plan':
      // ADR-023：草稿级事件用 `draft-<kind>-<id>` 作归属键。
      return `draft-plan-${scope.id}`;
  }
}

/** 一份复盘报告（D2：草稿文件，可被重新生成覆盖）。 */
export interface DebriefReport {
  /** 报告 id：`<scope-slug>-<ts>`，同时是草稿文件名 */
  id: string;
  scope: DebriefScope;
  /** 生成时刻（ISO 8601）—— 唯一的时间来源 */
  generatedAt: string;
  /**
   * 本轮事实集合的摘要（`sha256:<hex>`）。
   *
   * 用于回答「这条建议当时是基于哪份事实」：事件流会增长，
   * 几个月后重跑 `debrief` 得到的建议可能不同，带上摘要才追得回去。
   */
  factsDigest: string;
  /** 参与统计的时间窗（无事件时为 null） */
  window: { from: string; to: string } | null;
  /** 参与统计的切片数 */
  sliceCount: number;
  /** 建议清单（**按 kind 再按 id 排序**，保证逐字节可比） */
  insights: Insight[];
  /**
   * 提示项 —— 「判不了」的事实必须说出来，不能静默跳过。
   *
   * 典型来源：`retry-wasted` 遇到没有结构化失败清单的失败门禁
   * （ADR-175 §4.2）—— 那**不是**「没浪费」，是「测不出」。
   */
  advisories: string[];
  /** 已做过的决定（采纳 / 拒绝） */
  decisions: InsightDecision[];
  /**
   * LLM 生成的人话解释（C7 / D8）。
   *
   * **只可能出现在这里** —— 它不参与任何判定，不参与 `accept` 的写入内容。
   * 键是 `Insight.id`。关掉 LLM 之后草稿依然完整。
   */
  narration?: Record<string, string>;
}

/** 报告在磁盘上的落点（相对仓库根）—— 给人看 / 测试断言用。 */
export interface DebriefPaths {
  json: string;
  markdown: string;
}
