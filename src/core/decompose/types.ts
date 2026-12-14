// 规格自动分解草稿的类型定义（slice: v2-spec-decompose）
//
// 本片只铺设扩展点：具体分解规则与验收标准待需求补齐后再固化。
//
// C7：llm/ 只产草稿 —— 所有分解草稿一律标记为 `draft`，必须经人
// `confirm` 后才可进入版本计划；未确认的草稿不参与任何判定。

/** 草稿生命周期状态 —— 与既有草稿族（require/design/plan）同语义。 */
export type DecomposeStatus = 'draft' | 'confirmed' | 'discarded';

/** 一条分解出来的切片草稿（可被人在确认时覆盖）。 */
export interface DecomposeSliceDraft {
  /** 建议的切片 id */
  id: string;
  /** 切片标题 */
  title: string;
  /** 所属模块（设计上下文里的模块名） */
  module: string;
  /** 建议的写集路径 */
  writes: string[];
  /** 建议关联的需求条目 */
  requirements: string[];
}

/** 一份「规格自动分解」草稿。 */
export interface DecomposeDraft {
  /** 草稿 id，形如 `decomp-<ts>` */
  id: string;
  /** 被分解的规格文件路径（相对项目根） */
  specPath: string;
  /** 草稿来源：模型生成 / 确定性降级 */
  source: 'llm' | 'deterministic';
  /** 模型名（source === 'llm' 时有值） */
  model: string | null;
  /**
   * 说明（如确定性降级时注明「分解规则待需求补齐后再固化」）。
   * 只作记录，不参与判定。
   */
  note: string | null;
  /** 分解出的切片草稿清单 */
  slices: DecomposeSliceDraft[];
  /** 状态 —— 未确认前永远是 `draft`（C7） */
  status: DecomposeStatus;
  createdAt: string;
  confirmedAt: string | null;
  confirmedBy: string | null;
  confirmNote: string | null;
  discardReason: string | null;
  discardedAt: string | null;
}
