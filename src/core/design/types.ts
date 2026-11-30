// DesignDoc types

/**
 * 设计文档的状态。
 *
 * ADR-146 决策一：`discarded` 是**新增的终态** —— 「这份设计作废，
 * 不需要再实现了」。它与 `superseded` 语义不同，**不可互换**
 * （理由见 `src/core/requirements/types.ts` 的同名注释）。
 *
 * **已知缺口**：`superseded` 当前**不可达**（全仓没有代码路径写它）。
 * 要实现继任链得**先写 ADR**（ADR-146「一个自省」一节）。
 */
export type DesignStatus = 'draft' | 'confirmed' | 'superseded' | 'discarded';

export interface DesignModule {
  name: string;
  description: string;
  /** File globs this module is expected to touch */
  filePatterns: string[];
  /** Other modules this module depends on */
  dependencies: string[];
}

export interface DesignDoc {
  id: string;
  requirementId: string;
  title: string;
  /** AI-generated design body (Markdown) */
  body: string;
  modules: DesignModule[];
  status: DesignStatus;
  supersedes: string | null;
  createdAt: string;
  confirmedAt: string | null;
  /** 作废理由（ADR-146 决策四）；没给理由为 null */
  discardReason?: string | null;
  /** 作废时刻（ISO 时间）；未作废为 null */
  discardedAt?: string | null;
}

export interface DesignSummary {
  id: string;
  title: string;
  requirementId: string;
  status: DesignStatus;
  moduleCount: number;
  createdAt: string;
}
