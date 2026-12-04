// Version types

export type VersionStatus = 'planned' | 'in_progress' | 'integrated' | 'delivered';

export interface VersionSlice {
  id: string;
  module: string;
  title: string;
  writes: string[];
  specPath: string;
  state?: string;
  /**
   * 合并提交（ADR-128 决策一）。
   *
   * 钉死「这一片是哪一次合并带进版本分支的」——
   * 于是「计划里的写集」可以与「合并提交实际改了什么」**对账**。
   *
   * 为什么需要它（ADR-127 实测 7 片没一片对得上）：
   * 写集是**当初填计划时的名义值**，而合并提交是**事实**。
   * 两份真源彼此不校验，于是写集只是一句「打算改」，
   * 而不是「改了什么」的证据。而写集是**人批准过的边界**（C9 运行时强制）——
   * 批准的是哪个边界必须可查。
   *
   * 怎么来的：`zelto merge` 写 `merge.completed` 事件（payload 里有
   * `mergeCommit`）；人用 `zelto plan patch --slice <id> --merge-commit <sha>`
   * 把它钉进计划。**不让 merge 自动改计划**（ADR-128 §决策）——
   * 自动回写会让「批准的是这个边界」这句话消失。
   *
   * 钉了它才参与对账（`zelto plan check-writesets`）——
   * 历史切片不补（ADR-128 决策三）。
   */
  mergeCommit?: string;
  /**
   * 备注 —— 「这片归哪一版、依据是哪个 ADR、落在哪个提交」。
   *
   * 人写的自由文本（ADR-127）。
   *
   * 为什么要有：`note` 里常写着「ADR-031；version/v3 8abb815a」——
   * 那正是「这片的归属依据」的可查凭据。任何**重建**切片对象的操作
   * （如 remove + add）都会把它丢掉，所以必须有原样搬动的通道。
   */
  note?: string;
}

export interface Version {
  version: string;
  dependsOn: string[];
  description: string;
  slices: VersionSlice[];
  integrationTestDir: string;
  status: VersionStatus;
  /** 版本分支名；缺省派生为 `version/<label>` */
  branch?: string;
  /** 版本分支的基点 commit（建分支时的位置；可以是主干 HEAD、前置版本 tip，或计划里显式钉死的提交） */
  baseCommit?: string | null;
  /**
   * 版本 tag 名；缺省派生为 `plan-<planId>/v<label>`（ADR-110）。
   *
   * 显式写这个字段 = **人在这个版本上钉一个锚点**（ADR-078 的语义）：
   * 它优先于派生值，且不会被自动覆盖。
   * 不写则由 `zelto version ship` 按 `planVersionTagName(planId, version)` 派生。
   */
  tag?: string;
  /**
   * 这个版本的分支是不是**补建**的（ADR-056 迁移）。
   *
   * 老项目升级到版本分支制度时，版本已经在跑（`in_progress`），
   * 但版本分支从不存在 —— 得由 `zelto version adopt` 补建。
   *
   * 补建的基点是**补建时刻**的主干 HEAD，不是原始基点
   * （老项目从来没有版本级基点这个概念）。
   * 记这个标记是为了**事后审计能看出区别** ——
   * 否则基点看起来跟原生的一样，追溯链会撒谎。
   */
  adopted?: boolean;
  /** 补建时刻（ISO 时间） */
  adoptedAt?: string;
}

export type VersionPlanStatus = 'draft' | 'confirmed' | 'superseded' | 'discarded';

export interface VersionPlan {
  id: string;
  designId: string;
  title: string;
  versions: Version[];
  status: VersionPlanStatus;
  createdAt: string;
  confirmedAt: string | null;
  /** 作废理由（ADR-146 决策四）；没给理由为 null */
  discardReason?: string | null;
  /** 作废时刻（ISO 时间）；未作废为 null */
  discardedAt?: string | null;
}

export interface VersionSummary {
  id: string;
  title: string;
  versionCount: number;
  status: VersionPlanStatus;
  createdAt: string;
}
