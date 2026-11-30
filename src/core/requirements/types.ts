// RequirementDoc types

/**
 * 需求文档的状态。
 *
 * ADR-146 决策一：`discarded` 是**新增的终态** —— 「这条需求作废，
 * 不需要再实现了」。它与 `superseded` 语义不同，**不可互换**：
 *
 * | | `superseded` | `discarded` |
 * | --- | --- | --- |
 * | 语义 | 被**继任版本**取代 | 需求**作废**，不再需要实现 |
 * | 有继任者吗 | 有（`supersedes` 指针） | **没有** |
 * | 下游还有活吗 | 有（照新版本做） | **没有** |
 *
 * 为什么不复用 `superseded`：把「不需要实现」编码成「被取代了」，
 * 下游一旦按 `superseded` 去找继任者，就会顺着 `supersedes` 指针
 * 找到空 —— 又一次静默的坏结论。
 *
 * **已知缺口**：`superseded` 当前**不可达**（全仓没有代码路径写它）。
 * 这是**有意保留**的 —— 真正的继任链需要「继任者必须已存在」的校验，
 * 本仓当前没有一条需求真的被另一条取代过。
 * 要实现它得**先写 ADR**（见 ADR-146「一个自省」一节）。
 */
export type RequirementStatus = 'draft' | 'confirmed' | 'superseded' | 'discarded';

export interface RequirementDoc {
  id: string;
  title: string;
  /** User's original natural language input */
  userInput: string;
  /** AI-generated full specification (Markdown) */
  spec: string;
  status: RequirementStatus;
  /** Previous version if this is a revision */
  supersedes: string | null;
  acceptanceCriteria: string[];
  createdAt: string;
  confirmedAt: string | null;
  /**
   * 作废理由（ADR-146 决策四）。
   *
   * 作废是**人做的决定**，决定要留痕。给了就一定存 ——
   * 给了不存等于没给。缺省为 null（没给理由）。
   *
   * **可选**（`?`）：ADR-146 之前写的文档没有这两个字段。
   * 强制必填会让所有构造点（测试 fixture、批量导入）都得补上 ——
   * 而那只是噪音，不是纪律。读取时一律归一化成 `null`。
   */
  discardReason?: string | null;
  /** 作废时刻（ISO 时间）；未作废为 null */
  discardedAt?: string | null;
}

export interface RequirementSummary {
  id: string;
  title: string;
  status: RequirementStatus;
  createdAt: string;
}
