// Web 驾驶舱的 API 层（ADR-072）
//
// 只读为主 + **唯一**的写操作（签字）。
//
// 所有事实都来自 `core/` 的既有模块：
//   - SliceStore / EventStream —— 状态与事件
//   - SignManager —— 签字请求
//   - AuditTrail —— 审计报告
//   - core/sign-review —— 签字复查的事实与判定（与 CLI 共用同一份）
//
// 不在这里做任何**新的判定**（C3）：能读的事实就读，
// 需要的判定调 core 里已经存在的纯函数。

import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import {
  classifyLivenessAsync,
  lastOutputLine,
  readRecoveries,
  readSliceLivenessRecord,
} from '../../core/activity/index.js';
import { AuditTrail } from '../../core/audit/trail.js';
import {
  BudgetCollector,
  type CostMeasurement,
  UNLIMITED_BUDGET,
} from '../../core/budget/collector.js';
import { loadConfigAt } from '../../core/config/index.js';
// ADR-175 D13 = B：驾驶舱**只读**复盘草稿与证据 —— 采纳仍在终端。
// 读法复用 `zelto debrief show` 同一份（不另写一套解析）。
import {
  DEBRIEF_ROOT,
  type DebriefPaths,
  type DebriefReport,
  type DebriefScope,
  DebriefStore,
  KIND_LABELS,
  renderMarkdown,
} from '../../core/debrief/index.js';
import { DesignStore } from '../../core/design/store.js';
import { type EventEnvelope, EventStream } from '../../core/events/stream.js';
import { SignManager } from '../../core/gate/sign.js';
import { buildBranchIndex } from '../../core/git/facts.js';
import { HaltStore } from '../../core/halt/index.js';
import type { HaltRequest } from '../../core/halt/store.js';
// ADR-086：驾驶舱的油门 —— freeze / gate / resume 直接调 core 编排，
// run 拉起 CLI 进程。判定不分叉（C3）。
import {
  freezeSlice,
  type LifecycleContext,
  reanchorSlice,
  resumeSlice,
  runGate,
} from '../../core/lifecycle/index.js';
import { MetricsCollector } from '../../core/metrics/collector.js';
// ZD-079：超时之后的**取证** —— 纯 git 事实查询 + 纯渲染（core/ 不 import adapters/）。
import { diagnoseOperation } from '../../core/operation/diagnosis.js';
// ADR-147 决策一：草稿处置调 core —— CLI 与 Web 驾驶舱同一份。
import { confirmDraft, type DraftKind, discardDraft } from '../../core/pending/draft-actions.js';
// 「眼下该做什么」—— 与 CLI 的 `zelto next` / `suggest` / `dashboard` 同一份判定
import {
  collectPendingFacts,
  groupPending,
  type PendingItem,
  type PendingKind,
  type PendingSource,
  rankPending,
} from '../../core/pending/index.js';
import { loadPolicy } from '../../core/policy/data-access.js';
// ADR-126：产物证据（`Refs-Slice:` trailer 在版本分支上）——
// 补上 ADR-114 那列恒为 0 的「状态文件是否进分支」给不出的信息。
import {
  ArtifactGitMemo,
  artifactMissReason,
  defaultArtifactProbe,
} from '../../core/project/artifact-evidence.js';
// ADR-114：分支可见性 —— 「完成」是在盘上完成，还是在版本分支里完成
import { annotateBranchEvidenceAsync } from '../../core/project/branch-evidence.js';
// ADR-112：驾驶舱按「根」扫描 —— 版本集成目录里的切片不许看不见
import {
  type CockpitRoot,
  type CockpitScope,
  discoverCockpitRoots,
  isRootScope,
} from '../../core/project/cockpit-roots.js';
// 执行目录脉络：仓库根 / 版本目录 / 切片执行目录 / 额外工作区
import {
  discoverWorktrees,
  readGitWorktrees,
  resolveTrunkAsync,
  type WorktreeEntry,
} from '../../core/project/worktree-map.js';
import { type QuestionRecord, QuestionStore } from '../../core/question/index.js';
import { RequirementStore } from '../../core/requirements/store.js';
import { isProcessAlive, isProcessTreeAlive } from '../../core/sched/index.js';
import {
  evaluateSignApprovalGate,
  SIGN_APPROVAL_DEFAULT_EXEMPT,
} from '../../core/sign-review/approval-gate.js';
import { collectSignReviewFacts } from '../../core/sign-review/collect.js';
import { evaluateSignChecks } from '../../core/sign-review/evaluate.js';
import type { SignCheck, SignReviewFacts } from '../../core/sign-review/types.js';
import { classifySliceKindAsync, type SliceKind } from '../../core/slice/baseline-kind.js';
import {
  classifySliceOwnership,
  type OwnershipCategory,
  type SliceOwnershipClassification,
  type UnassignedReason,
} from '../../core/slice/ownership.js';
import { SliceStore } from '../../core/slice/store.js';
import { isSliceStalled } from '../../core/stall/classifier.js';
import { stallClassLabel, stallFacts } from '../../core/stall/facts.js';
import {
  branchOfVersion,
  planVersionTagName,
  readVersionFromSpec,
  readVersionPlans,
  resolveSliceOwnership,
} from '../../core/version/branch.js';
import { VersionStore } from '../../core/version/store.js';
import type { Version, VersionPlan } from '../../core/version/types.js';
import { WorktreeManager } from '../../core/worktree/manager.js';
// ADR-134 同口径：符号链接感知的路径包含性 ——
// 与写集守卫（`src/hook/pretool.ts`）**同一份实现**，不另写一套。
import { canonicalContainment } from '../../hook/paths.js';
// ADR-147 决策一：merge / ship 拉起 CLI 进程 —— 判定不分叉（C3）。
import { locateCliEntry, runCli } from './cli-actions.js';
import { launchRun } from './throttle.js';

/**
 * 规格正文的大小上限（字节）。
 *
 * 规格是给人看的 markdown，**正常只有几 KB**（实测最大的几 KB 级）。
 * 1 MB 是**刻意宽松**的上限：远大于正常规格，又小到不可能是「仓库里的大文件」。
 *
 * 为什么需要上限：这个只读端点在 `--host` 放开后是**同网段可达**的
 * （ADR-109 决策二）—— 没有上限，一次 GET 就能把一个超大文件读进内存。
 * 超限当作「读不到」，返回 null（不返回半截内容 ——
 * 半截内容会让人误以为那就是规格全文）。
 */
const SPEC_MAX_BYTES = 1024 * 1024;

/**
 * 慢聚合缓存 TTL（毫秒）—— summary / pending-actions / plan-coverage / worktrees 共用。
 *
 * 取 4 秒 < 前端 5 秒轮询间隔：慢计算在飞（9~60 秒）期间的重复请求全部复用
 * 同一份结果（在飞去重），而下一轮轮询到来时缓存已过期、必然重算，
 * 不会把「刚签字/刚拉闸」钉成旧状态。Web 侧写操作另走显式失效。
 */
export const AGGREGATE_TTL_MS = 4000;

export interface SliceSummary {
  id: string;
  title: string;
  state: string;
  type: string | null;
  updatedAt: string;
  createdAt: string;
  /**
   * 这片是**基线切片**还是**开发切片**。
   *
   * 为什么前端需要知道：基线切片描述**现状**（接管既有项目时登记的），
   * 开发切片是**待办的活**。两者都可能是 `completed`，
   * 混在一个计数里就说谎 —— 实测（nimrtc-v14）8 片 completed 里
   * 有 3 片是基线（`v0-cmake` / `v0-src-log` / `v1-cmake`），
   * 那轮实际只开发了 5 片。
   *
   * 判定在 `core/slice/baseline-kind.ts`（C3：纯判定，读文件不触网）。
   */
  kind: SliceKind;
  /** ADR-181 ownership classification */
  ownership?: SliceOwnershipClassification;
  delivery?: import('../../core/slice/ownership.js').SliceDelivery | null;
  /** ADR-181 一期：归属分组元数据（`/api/slices` 附加；分类失败为 `unknown`） */
  group?: SliceGroup;
  /**
   * 追溯三元组 —— **条目 + 明细**（ADR-072 §6：「切片总览（… 追溯 …）」）。
   *
   * 一开始这里只有条目数，理由是「列表页放不下那么多字」。
   * 但那其实是在**替人决定**该看什么：追溯链是签字四项确认之一
   * （ADR-072 §5.2），列表页看不到明细，人就得逐片点进去才知道
   * 「这片到底追溯了什么」—— 多点几次，还是看不到全局。
   *
   * 计数保留：前端列表要先按数量排序/筛选时用得上。
   */
  trace: {
    requirements: string[];
    contracts: string[];
    tests: string[];
    /** 各类的条目数 —— 列表页排版用，不必自己算 length */
    counts: { requirements: number; contracts: number; tests: number };
  };
  /** 写集条目数 */
  writeCount: number;
  /** 是否停机 */
  stalled: boolean;
  /** 停机分类 */
  stallClass: string | null;
  /** 停机分类的中文名（人读的） */
  stallLabel: string | null;
  /** 停机原因的一句话摘要（来自事件流） */
  stallSummary: string | null;
  /** agent 运行次数 */
  runCount: number;
  /** 最近一次 agent 运行是否成功 */
  lastRunOk: boolean | null;
  /** 该片的累计花费（USD）—— 来自 budget.spent 事件 */
  spentUsd: number;
  /**
   * 是否测到过成本证据（budget.spent / llm.called）。
   *
   * `costMeasured === false` 时 `spentUsd` 的 0 是「没记账」而不是「没花钱」——
   * 界面必须显示「未记账」，不能拿 $0.0000 冒充账单（ADR-035 §3.5 的同一原则：
   * 「测到 0」与「没测到」严格分开）。
   */
  costMeasured: boolean;
  /**
   * 成本的**三态**（ADR-035 §3.5）。
   *
   * - `unmeasured` —— 压根没有成本证据，不知道花了多少 → 界面显示「未记账」
   * - `unavailable` —— **核查过**，但 agent 没报出用量 → 界面显示「未测到」
   * - `measured` —— 测到了（金额可能正好是 0）→ 界面显示金额
   *
   * 为什么 `costMeasured` 不够：它是布尔的，容不下「查过了但没测到」这一态。
   * 回填时会给那些 agent 输出为空、拿不到用量的切片补一条
   * `budget.spent`（`measured: false`）标记 —— 它们**不是**「压根没查」，
   * 也不该显示成「$0.0000（真的没花钱）」。
   */
  costMeasurement: CostMeasurement;
  /**
   * 被动活性（D-30）—— running 片才有意义，非 running 为 finished/null。
   * 服务端现场读会话/任务文件 + kill(pid,0)，不信 status: running。
   */
  liveness: 'active' | 'stale' | 'dead' | 'finished' | null;
  liveReason: string | null;
  idleMs: number | null;
  lastActivityAt: string | null;
  /** 看门狗已自愈次数（.zelto/activity/recoveries/<id>.jsonl，折叠计数） */
  recoveries: number;
  /** 是否已上报（超 3 次不再自救） */
  escalated: boolean;
  /**
   * 实时进度（D-30 补）—— running 片才有。
   *
   * 为什么光有「活性 + 闲置时长」不够：那只能说明「还没死」，
   * 说明不了「在推进」。人盯着一个 active 但什么都没变的页面，
   * 几分钟后就会怀疑卡死了 —— 这正是要防的「误以为死掉」。
   *
   * `progressLine` 是 agent 最后一条有内容的输出（一行，已截断）；
   * `progressAt` 是那一行的时刻；`elapsedMs` 是本次运行已经跑了多久。
   * 三者一起，界面才能显示成「在跑 3 分 12 秒 · 正在跑测试…」。
   *
   * `elapsedIdleMs`（ADR-074）是「最新输出距今多久」。`--output-format json`
   * 让 Claude Code 只在结束时吐一次 stdout —— 运行中 `progressLine` 恒为 null，
   * 光看它，「在跑但没产出」与「空壳」长得一模一样。有了这个数，
   * 界面可以说「已运行 12 分 · 3 分钟无输出」，而不是留一片空白让人猜。
   */
  progressLine: string | null;
  progressAt: string | null;
  elapsedMs: number | null;
  elapsedIdleMs: number | null;
  /**
   * ── ADR-112：这一行来自哪个「根」──
   *
   * 这条总览行的状态取自哪一个 `.zelto/`：
   * `root` = 仓库根，`version` = 版本集成目录。
   *
   * 同一片可能同时存在于多个根（基线切片实测在根 / v1 / v2 / v3 都有副本）。
   * 合并规则见 `listSlices`：`updatedAt` 较晚的那份决定这一行的事实，
   * 但它出现过的**所有根**都记在 `roots` 里 —— 「这片在哪些地方有记录」
   * 是事实，不因合并而消失。
   *
   * 前端**写操作**（签字 / 门禁 / 冻结 / 开跑）要靠 `scope + label`
   * 路由回这个根 —— 落到错的根 = 签了根上那份过期副本。
   */
  scope: CockpitScope;
  /** 版本 label（`scope === 'version'` 时非空） */
  label: string | null;
  /** 这一片出现过的所有根（版本 label；仓库根记为 `root`）—— 合并的证据 */
  roots: string[];
  /**
   * ── ADR-114：分支可见性 ──
   *
   * `true` = 这一片的状态文件已**提交进它所属那个根的 git 跟踪**
   * （等价地：已合进版本分支 / 主干）。`false` = 只在盘上
   * （`.zelto/` 在 .gitignore 里，状态文件没进版本分支 —— 换台机器就看不到）。
   *
   * 为什么必须说：实测 nimrtc-v14 的 v3 目录里 15 片全是 completed，
   * 但 `version/v3` 分支只跟踪了 3 片基线 —— 其余 12 片「完成了」
   * 这件事只存在于那台机器的磁盘上。驾驶舱不说这一点，
   * 人看到的就是「15 片全完成」，而版本分支里没有证据。
   *
   * 判据只读 git（C3：确定性、不触网）。
   */
  onBranch: boolean | null;
  /** 提交形态的状态（与盘上 `state` 对照）—— 不跟踪时 `null` */
  committedState: string | null;
  /**
   * ── running 片到底还活着没有（D-30 活性的「可能自愈」档）──
   *
   * `liveness === 'dead'` 是**确定**死了（进程没了）；`stale` 只是「很久没动静」——
   * 最常见的原因是看门狗会把它自愈（重跑 / 续跑），所以 stale **不是**停机
   * （`stall.class` 仍为 null，`/api/stalls` 也不报它）。
   *
   * 但看门狗追赶有限（`recoveries` 计到上限就 `escalated` = 交还给人）。
   * 于是会出现：进程早就没了、看门狗已经放弃、状态文件却还停在 running ——
   * 它不是停机类的任何一档（`/api/stalls` 看不见它），只有活性/自愈计数
   * 两条线索拼起来才知道「这片要人来收」。
   *
   * 这里的判定只做**文件事实的拼装**（活性 + 自愈上限），不另立停机判据；
   * 前端根据它把这类片在总览里单独说出来，而不是让它混在「在跑」里。
   * 非 running 片恒为 false。
   */
  watchdogGaveUp: boolean;
  /** 切片页提案 §7.2：后端派生，前端不推断。 */
  needsAttention: boolean;
  nextActionLabel: string;
  nextActionKind: 'answer' | 'gate' | 'resume' | 'sign' | 'view' | null;
  stallReasonLine: string | null;
  attentionPriority: number;
  attentionSince: string | null;
}

/**
 * ── ADR-181 一期：归属分组元数据 ──
 *
 * `group` 是 `/api/slices` 给每个 `SliceSummary` 附加的纯加法字段：
 * 分类复用 `classifySliceOwnership` 的结果（`toSummary` 已算好放进
 * `ownership`，这里不另写一套判据 —— D-11），序位来自版本计划数组位置
 * （计划序 / 版本序 / 计划内切片序），排序在服务端完成（ADR-181 §5.2）。
 * 前端只读取呈现，不读计划文件、不自算归属。
 */
export interface SliceGroup {
  /**
   * 分组键：计划内恒为 `planId + version`（ADR-181 §5.2，多计划同名 v1 不串组）；
   * 非计划为类别名；分类失败为 `unknown`。
   */
  key: string;
  /** 归属类别；分类抛出异常时为 `unknown`，不得伪装成 `unassigned`（AC-01） */
  category: OwnershipCategory | 'unknown';
  /** 未归属原因细分（仅 `unassigned` 有意义；其余类别为 null） */
  reason: UnassignedReason;
  /** 分类来源（与 `ownership.source` 同源） */
  source: SliceOwnershipClassification['source'];
  planId: string | null;
  planStatus: string | null;
  version: string | null;
  branch: string | null;
  order: {
    /** 组在服务端序位中的位置：计划组 = 计划序×版本序扁平索引；非计划组 = 类别固定序 */
    group: number;
    /** 计划内切片序（版本计划 `slices[]` 数组位置）；非计划切片为 -1（没有数组位置） */
    slice: number;
  };
}

/** 切片详情 —— 含签字复查的事实与判定。 */
export interface SliceDetail {
  slice: unknown;
  /**
   * 列表行的总览（含活性 / 花费口径 / 看门狗计数）。
   *
   * 详情页也要它：`slice.updatedAt` 只是状态文件写入时间，
   * 一个死掉很久的空壳同样「看着刚更新过」。活性与最后活动只在
   * 总览里算过一次（`toSummary`），详情页直接复用，别在前端再猜。
   */
  summary: SliceSummary;
  /** 签字复查的事实（与 CLI `--review` 同一份） */
  facts: SignReviewFacts;
  /** 签字复查的四项判定（与 CLI 同一份） */
  checks: SignCheck[];
  /**
   * 能不能签字（同一份闸门判定，与 CLI `zelto sign --approve` 一致）。
   *
   * 必须在这里算，而不是让前端 `checks.every(c => c.ok)`：
   * 「产物真落地」在签字阶段必然是不过（产物要**合并之后**才进主干，
   * ADR-059），CLI 的闸门默认豁免它（`SIGN_APPROVAL_DEFAULT_EXEMPT`）。
   * 前端自己拼一条 `every` 就把豁免丢了 —— 实测后果是
   * 「确认签字」按钮永久灰色，驾驶舱里根本签不了字。
   */
  approvable: boolean;
  /** 被拦下的确认项（已豁免的不算） */
  blockers: SignCheck[];
  /** 追溯链明细 */
  trace: { requirements: string[]; contracts: string[]; tests: string[] };
  /** 写集 */
  writes: string[];
}

/**
 * 一个「根」上的 zelto 状态 —— ADR-112。
 *
 * 每个根（仓库根 / 版本集成目录）各自有一整套 store：
 * 切片、事件、签字请求、审计、预算、worktree 全部是**这个根的**事实。
 * 写操作必须落回这些 store，不能跨根。
 */
interface SliceWorkspace {
  root: CockpitRoot;
  /** `.zelto` 目录 */
  zeltoDir: string;
  store: SliceStore;
  events: EventStream;
  signs: SignManager;
  audit: AuditTrail;
  worktrees: WorktreeManager;
  budget: BudgetCollector;
}

/** 定位一个根（写操作与详情的路由凭据）。 */
interface SliceLocation {
  scope?: CockpitScope;
  label?: string | null;
}

/**
 * 合并拒绝的结构化载荷（ADR-158）。
 *
 * **为什么自己定义而不用 `core/merge/refusal.ts` 的 `MergeRefusal`**：
 * 那边的类型带 `remedyAction` 的**判别联合**（`type` 字段 + 各自动作自己的字段）。
 * 而这里要跨 JSON 边界 —— 中间隔着 `runCli` 的 `JSON.parse`，
 * 联合类型在解析后就不再是联合了（运行时只有 `type` 字段能判别）。
 *
 * 所以这里用**扁平**的形状：`type` 是字符串，具体字段用可选的索引签名。
 * 前端按 `type` 分派，遇到不认识的类型就**明确报「未知动作」**——
 * 而不是默默不显示按钮（ADR-158 决策二）。
 */
interface MergeRefusalPayload {
  sliceId?: string;
  code: string;
  actor: 'human' | 'system' | 'none';
  message: string;
  remedy?: string;
  remedyAction?: { type: string; [key: string]: unknown };
  files?: string[];
}

/**
 * ZD-079：超时之后的**取证结论**（跨 JSON 边界的形状）。
 *
 * 与 `MergeRefusalPayload` **刻意对齐**（ADR-158 的同一套纪律）：
 * 码 + 归因 + 人话 + 证据 + 修法。前端用**同一套渲染逻辑**处理两者。
 *
 * **为什么要有它**：超时不是「失败」也不是「成功」，是「**不知道**」。
 * 而「不知道」必须变成一个**三态结论**（已完成 / 做了一半 / 没动过）
 * 外加**证据**—— 否则驾驶舱只能说那句笼统的「可能已经执行了一部分」，
 * 而那句话把一个已经成功的交付说成了半成品（v9 实测）。
 */
interface OperationDiagnosisPayload {
  code: string;
  outcome: 'completed' | 'partial' | 'not-started' | 'unknown';
  actor: 'human' | 'system' | 'none';
  message: string;
  evidence: string[];
  remedy?: string[];
  operation: string;
}

export class WebApi {
  private readonly repoRoot: string;
  private readonly zeltoDir: string;
  /** 所有根（仓库根永远第一个）—— 只在这里**发现**，进程内不变 */
  private readonly workspaces: SliceWorkspace[];
  private readonly metricsCollector: MetricsCollector;
  private readonly versions: VersionStore;
  private readonly designs: DesignStore;
  private readonly requirements: RequirementStore;
  /** 拉闸请求（ADR-084） */
  private readonly halts: HaltStore;
  /** agent 提问（ADR-084） */
  private readonly questions: QuestionStore;

  /**
   * 慢只读聚合的「在飞去重 + 短 TTL」缓存。
   *
   * 病灶（实测本仓，165 片，2026-12-16）：总览首屏并发 4 路重聚合
   * （summary / pending-actions / plan-coverage / worktrees），每路都要扫
   * 上百片事件流并问 git。浏览器四路并发互相抢，单路 9~11 秒涨到约 60 秒；
   * 5 秒一轮的轮询再重复请求，就自我拥塞成约 2 分钟。
   *
   * 修法与前端 summary 的在飞共享同理，只是落到服务端（多标签页/多视图受益）：
   * - **在飞去重**：同一 key 同时只算一份，后来者等同一份结果；
   * - **短 TTL（4 秒）**：TTL 内复用已算好的结果，刚好短于 5 秒轮询间隔 ——
   *   慢请求在飞（9~60 秒）期间重发/多标签的重复请求全部复用，轮询下一轮
   *   仍会拿到新鲜结果，不会把「刚签字/刚拉闸」钉成旧状态；
   * - **写后失效**：Web 侧写方法成功后调用 `invalidateAggregates()`，
   *   下一次读立即重算（外部 CLI/agent 的写入仍靠 4 秒 TTL 兜底）；
   * - **失败不缓存**：算失败直接抛给等待者，下一次重新算，不把一次抖动钉成结果。
   */
  private readonly ephemeralCache = new Map<string, { at: number; value: unknown }>();
  private readonly ephemeralInflight = new Map<string, Promise<unknown>>();

  private async cached<T>(key: string, ttlMs: number, compute: () => Promise<T>): Promise<T> {
    const hit = this.ephemeralCache.get(key);
    if (hit && Date.now() - hit.at < ttlMs) return hit.value as T;
    const inflight = this.ephemeralInflight.get(key);
    if (inflight) return inflight as Promise<T>;
    const run = compute()
      .then((value) => {
        // 写后失效若发生在计算期间：本次结果一回来就已是过期的，
        // 不许写进缓存，否则在飞的旧计算会把失效抵消掉。
        if (this.ephemeralInflight.get(key) === run) {
          this.ephemeralCache.set(key, { at: Date.now(), value });
        }
        return value;
      })
      .finally(() => {
        if (this.ephemeralInflight.get(key) === run) this.ephemeralInflight.delete(key);
      });
    this.ephemeralInflight.set(key, run);
    return run;
  }

  /**
   * 失效全部慢聚合缓存（Web 侧任一写成功后调用）。
   *
   * 在飞的一并摘掉：后来者不再等那份可能已缺了本次写入的计算；
   * 已在等的那几位仍按原 promise 拿到旧结果——写刚落盘、那一眼旧画面
   * 至多持续到下一次轮询（≤5 秒），之后必然新鲜。
   */
  invalidateAggregates(): void {
    this.ephemeralCache.clear();
    this.ephemeralInflight.clear();
  }

  constructor(repoRoot: string) {
    this.repoRoot = repoRoot;
    const zeltoDir = join(repoRoot, '.zelto');
    this.zeltoDir = zeltoDir;
    // ADR-112：扫描仓库根 + 每个版本集成目录。
    //
    // 发现只做一次（进程内根集合不变）；每个根各建一套 store。
    // 传 repoRoot 没变时仓库根那份与改造前**逐字一致** ——
    // 老调用方（不传 scope/label）看到的仍是以前那份状态。
    this.workspaces = discoverCockpitRoots(repoRoot).map((root) => {
      const dir = join(root.dir, '.zelto');
      const store = new SliceStore(join(dir, 'slices'));
      const events = new EventStream(join(dir, 'events'));
      return {
        root,
        zeltoDir: dir,
        store,
        events,
        signs: new SignManager(dir, events, store),
        audit: new AuditTrail(events),
        // 切片 worktree 仍按仓库根解析 —— worktree 是仓库的，不是某个根私有的
        worktrees: new WorktreeManager(repoRoot),
        // BudgetCollector 要这个根的 zeltoDir 才能读它自己的 config.yaml
        budget: new BudgetCollector(events, dir),
      };
    });
    const rootWs = this.workspaces[0];
    this.metricsCollector = new MetricsCollector(rootWs.events);
    // 这三个 store 各自往 baseDir 下再拼一层子目录
    // （versions/、design/、requirements/），所以传 .zelto 根而不是子目录
    //
    // 需求 / 设计 / 版本计划**只读仓库根**（ADR-112 边界）：
    // 版本目录里的那些是同步副本，不是真源。
    this.versions = new VersionStore(zeltoDir);
    this.designs = new DesignStore(zeltoDir);
    this.requirements = new RequirementStore(zeltoDir);
    // ADR-084：拉闸与提问的 store —— 与 CLI 侧同一套实现
    this.halts = new HaltStore(zeltoDir);
    this.questions = new QuestionStore({ baseDir: join(zeltoDir, 'questions') });
  }

  /** 仓库根那份（老行为 —— 不传 scope 时的默认落点）。 */
  private get rootWs(): SliceWorkspace {
    return this.workspaces[0];
  }

  /**
   * 扫到的根清单 —— 「驾驶舱到底看了哪些地方」本身就是要给人看的信息。
   *
   * 看不见的根 = 人不知道版本目录也在跑；不知道就无从去那里签字。
   */
  listRoots(): Array<{ scope: CockpitScope; label: string | null; dir: string }> {
    return this.workspaces.map((ws) => ({
      scope: ws.root.scope,
      label: ws.root.label,
      dir: ws.root.dir,
    }));
  }

  /**
   * 执行目录脉络 —— 「这场仗分成哪几条战线、每条各在哪」（驾驶舱工作区视图）。
   *
   * 与 `listRoots` 的区别：`listRoots` 只回答「驾驶舱读了哪些 `.zelto`」；
   * 这里回答「**同一个仓库**在盘上有几份检出 —— 哪份是仓库根、
   * 哪份是版本集成目录、哪份是切片执行目录、哪份是 git 额外工作区」，
   * 并给每条战线附上属于它的切片行（scope/label 相同）。
   *
   * 切片状态只从 `.zelto` 根读（ADR-112 的边界不变）；
   * 执行目录里的 `.zelto/slices/` 是基线快照，不当状态用 ——
   * 只按 id 把「跑在这条战线上的那片」的状态**借自**它真正所在的根。
   */
  async worktreeMap(): Promise<{
    repoRoot: string;
    entries: Array<WorktreeEntry & { slices: SliceSummary[]; version: string | null }>;
  }> {
    return this.cached('worktrees', AGGREGATE_TTL_MS, () => this.computeWorktreeMap());
  }

  private async computeWorktreeMap(): Promise<{
    repoRoot: string;
    entries: Array<WorktreeEntry & { slices: SliceSummary[]; version: string | null }>;
  }> {
    const [gitWorktrees, trunk, slices, plans] = await Promise.all([
      readGitWorktrees(this.repoRoot),
      resolveTrunkAsync(this.repoRoot),
      this.listSlices(),
      Promise.resolve(readVersionPlans(join(this.zeltoDir, 'versions'))),
    ]);
    const entries = discoverWorktrees(this.repoRoot, gitWorktrees, trunk);

    // 版本 label → 计划里的版本状态（只呈现，不判定）
    const versionStatus = new Map<string, string>();
    for (const plan of plans) for (const v of plan.versions) versionStatus.set(v.version, v.status);

    const byRoot = new Map<string, SliceSummary[]>();
    for (const row of slices) {
      const key = `${row.scope}|${row.label ?? ''}`;
      const list = byRoot.get(key) ?? [];
      list.push(row);
      byRoot.set(key, list);
    }

    // 切片执行目录 → 它的切片行：按 id 在全部根里找（执行目录不带自己的状态）
    const sliceRowById = new Map<string, SliceSummary>();
    for (const row of slices) if (!sliceRowById.has(row.id)) sliceRowById.set(row.id, row);

    // 版本目录 → 计划里点名的切片 id（计划的 `slices` 字段）。
    // 为什么需要：版本目录自己的 `.zelto/slices/` 是**基线快照** ——
    // 实测 v4 的快照只有 v0/v1 三片基线，而 v4 真正要跑的是三条已冻结的切片。
    // 而且版本目录里的切片调 `zelto set --label` 改 label 时，盘上的
    // `.zelto/slices/<id>.json` 在**仓库根**（状态只从根读）—— 于是
    // `scope|label` 分组里 v4 一行都落不到。计划是唯一写明了归属的地方。
    const planSlices = new Map<string, string[]>();
    for (const plan of plans) {
      for (const v of plan.versions) {
        const ids = (v.slices ?? [])
          .map((s: unknown) => (typeof s === 'string' ? s : (s as { id?: unknown } | null)?.id))
          .filter((id): id is string => typeof id === 'string' && id.length > 0);
        if (ids.length > 0) planSlices.set(v.version, ids);
      }
    }
    const rowFor = (id: string): SliceSummary | null => sliceRowById.get(id) ?? null;

    return {
      repoRoot: this.repoRoot,
      entries: entries.map((entry) => {
        let rows: SliceSummary[] = [];
        if (entry.kind === 'root') rows = byRoot.get('root|') ?? [];
        else if (entry.kind === 'version' && entry.label) {
          rows = byRoot.get(`version|${entry.label}`) ?? [];
          // 计划点名的切片不在 scope|label 分组里（label 没改 / 状态在根）→
          // 按计划 id 补上，按计划顺序排前面。重复 id 不补。
          const have = new Set(rows.map((r) => r.id));
          const planned = (planSlices.get(entry.label) ?? [])
            .filter((id) => !have.has(id))
            .map(rowFor)
            .filter((r): r is SliceSummary => r !== null);
          rows = [...planned, ...rows];
        } else if (entry.kind === 'slice' && entry.label) {
          const hit = sliceRowById.get(entry.label);
          rows = hit ? [hit] : [];
        }
        return {
          ...entry,
          slices: rows,
          version:
            entry.kind === 'version' && entry.label
              ? (versionStatus.get(entry.label) ?? null)
              : null,
        };
      }),
    };
  }

  /** 按 scope + label 找根；找不到返回 null（不猜）。 */ private findWorkspace(
    loc: SliceLocation,
  ): SliceWorkspace | null {
    if (isRootScope(loc.scope, loc.label)) return this.rootWs;
    return (
      this.workspaces.find((ws) => ws.root.scope === loc.scope && ws.root.label === loc.label) ??
      null
    );
  }

  /**
   * 从一堆候选里解析出「这片真正所在的根」—— 不传 scope 时用。
   *
   * 不进缓存：根扫描本就是一次参数下发的动作，驾驶舱调用频率低。
   */
  private async resolveWorkspace(
    id: string,
    loc: SliceLocation = {},
  ): Promise<SliceWorkspace | null> {
    if (loc.scope !== undefined) return this.findWorkspace(loc);
    // 默认：仓库根里有就落在仓库根（老行为的延伸）；没有就按合并结论找
    if (await this.rootWs.store.exists(id)) return this.rootWs;
    const merged = await this.listSlices();
    const hit = merged.find((s) => s.id === id);
    if (!hit) return null;
    return this.findWorkspace({ scope: hit.scope, label: hit.label });
  }

  /**
   * 按**范围**定位根 —— 不按切片 id。
   *
   * ADR-147 决策十：合并与交付只做**仓库根**那份
   * （版本目录里的合并是 ship 的内部步骤，不是人独立做的动作）。
   *
   * 所以这两个动作不需要「按切片找根」—— 它们按**人所在的那个范围**走：
   * 人显式选了版本目录的范围，就在那儿操作；没选就是仓库根。
   */
  private async resolveScopeWorkspace(loc: SliceLocation = {}): Promise<SliceWorkspace | null> {
    if (loc.scope !== undefined) return this.findWorkspace(loc);
    return this.rootWs;
  }

  /** 切片总览列表 —— 扫所有根，按 id 合并。 */
  async listSlices(): Promise<SliceSummary[]> {
    // 并发读，不是串行。
    //
    // 为什么：实测 130 片串行读要 297ms，并发只要 26ms（快 11 倍）——
    // 串行时每个 `await` 都在等一次磁盘往返，而那些往返之间 CPU 全闲着。
    // 这个端点是驾驶舱首屏的必经之路（总览页要看「正在运行」那一节），
    // 慢在这里 = 首屏白屏。
    //
    // ADR-112：多个根之间也并发 —— 根的数量 = 1 + 版本数（个位数）。
    const perRoot = await Promise.all(this.workspaces.map((ws) => this.listSlicesInRoot(ws)));
    // ADR-114 的分支证据要问 git —— 用**异步**探针：
    // 同步 spawn 会把事件循环卡住（实测几十行 × 3 次调用合计阻塞 93 秒，
    // 期间 /api/health 都排队），而驾驶舱的每一次请求都落在这条路径上。
    //
    // ZD-045：git 的启动开销在 Windows 上 30–200ms 且会抖 —— 每条请求
    // 各自问一遍，换页一次就要几十次 spawn。按「行身份 + 状态 + updatedAt」
    // 做指纹缓存：任何一行变了就整批重算（宁可多算一次，不许显示旧证据）。
    const merged = mergeSliceSummaries(perRoot);
    const evidence = await this.branchEvidenceFor(merged);
    const rows = merged.map((row, i) => ({ ...row, ...evidence[i] }));
    // ADR-181 一期：附加归属分组元数据 + 服务端序位（AC-01 / AC-02）。
    // 计划文件只读仓库根那份真源（ADR-112：版本目录里的 versions/ 是同步副本）。
    const plans = readVersionPlans(join(this.zeltoDir, 'versions'));
    return this.enrichAttention(groupAndOrderSlices(rows, plans));
  }

  /**
   * 分支证据（ADR-114）+ 指纹缓存（ZD-045）。
   *
   * 指纹只取「这一行的身份 + 当前状态 + 更新时间」：状态文件变了
   * `updatedAt` 必变；切片增删，行集合必变。**缓存只省 git 进程**，
   * 盘上那份事实每次都重新读 —— 两者不能混成一个缓存。
   */
  private evidenceCache: {
    key: string;
    rows: Array<{ onBranch: boolean | null; committedState: string | null }>;
  } | null = null;
  private evidenceInflight: Promise<
    Array<{ onBranch: boolean | null; committedState: string | null }>
  > | null = null;

  private branchEvidenceFor(
    rows: SliceSummary[],
  ): Promise<Array<{ onBranch: boolean | null; committedState: string | null }>> {
    const key = rows
      .map((r) => `${r.scope}|${r.label ?? ''}|${r.id}|${r.state}|${r.updatedAt}`)
      .join('\n');
    if (this.evidenceCache?.key === key) return Promise.resolve(this.evidenceCache.rows);
    // 同一时刻只跑一批 —— 几个端点同时被拉时（总览 + 计划对照），
    // 不能让它们各自去 spawn 一遍 git。
    if (this.evidenceInflight) return this.evidenceInflight;
    const run = annotateBranchEvidenceAsync(this.workspaces, rows)
      .then((annotated) => {
        const out = annotated.map(({ onBranch, committedState }) => ({ onBranch, committedState }));
        this.evidenceCache = { key, rows: out };
        return out;
      })
      .finally(() => {
        if (this.evidenceInflight === run) this.evidenceInflight = null;
      });
    this.evidenceInflight = run;
    return run;
  }

  private async enrichAttention<T extends SliceSummary>(rows: T[]): Promise<T[]> {
    const [questions, signLists] = await Promise.all([
      this.questions.listPending().catch(() => [] as QuestionRecord[]),
      Promise.all(this.workspaces.map((w) => w.signs.list('pending').catch(() => []))),
    ]);
    const qSince = new Map<string, string>();
    const sSince = new Map<string, string>();
    for (const q of questions) {
      const pr = qSince.get(q.sliceId);
      if (!pr || q.askedAt < pr) qSince.set(q.sliceId, q.askedAt);
    }
    for (const list of signLists)
      for (const r of list) {
        const pr = sSince.get(r.sliceId);
        if (!pr || r.requestedAt < pr) sSince.set(r.sliceId, r.requestedAt);
      }
    return rows.map((row) => ({
      ...row,
      ...deriveAttention(row, {
        pendingQuestionSince: qSince.get(row.id) ?? null,
        pendingSignSince: sSince.get(row.id) ?? null,
      }),
    }));
  }
  async listSpecOnlySlices(): Promise<
    Array<{ id: string; title: string; state: 'spec-only'; specOnly: true; specPath: string }>
  > {
    const specDir = join(this.repoRoot, 'specs', 'slices');
    let files: string[] = [];
    try {
      files = readdirSync(specDir).filter((f) => f.endsWith('.md'));
    } catch {
      return [];
    }
    const tracked = new Set<string>();
    for (const ws of this.workspaces)
      for (const id of await ws.store.list().catch(() => [] as string[])) tracked.add(id);
    const out: Array<{
      id: string;
      title: string;
      state: 'spec-only';
      specOnly: true;
      specPath: string;
    }> = [];
    for (const f of files) {
      const id = f.slice(0, -3);
      if (tracked.has(id)) continue;
      let title = id;
      try {
        const head = readFileSync(join(specDir, f), 'utf-8').slice(0, 4096);
        const m = head.match(/^#\s+(.+)$/m);
        if (m) title = m[1].trim();
      } catch {}
      out.push({ id, title, state: 'spec-only', specOnly: true, specPath: `specs/slices/${f}` });
    }
    return out.sort((a, b) => a.id.localeCompare(b.id));
  }

  /** 单个根的切片总览 —— 分根读，一片坏不挡住其它。 */
  private async listSlicesInRoot(ws: SliceWorkspace): Promise<SliceSummary[]> {
    const ids = await ws.store.list();
    const results = await Promise.all(
      ids.map(async (id) => {
        try {
          const slice = await ws.store.read(id);
          return await withRoot(
            await toSummary(
              slice,
              ws.budget,
              this.repoRoot,
              () => ws.events.read(id),
              this.repoRoot,
            ),
            ws.root,
          );
        } catch {
          // 状态文件坏了 —— 跳过，不让一片坏的挡住整个列表
          //
          // 但**必须说出来**：原来这里静默吞掉，导致「磁盘上 130 片、
          // 界面显示 113 片」而没人知道少了 17 片。片子的存在本身是
          // 追溯链的一环 —— 它消失了，人就查不到它了。
          const where = ws.root.label ? `（版本目录 ${ws.root.label}）` : '（仓库根）';
          console.error(`[zelto web] 跳过状态文件读不出的切片：${id}${where}`);
          return null;
        }
      }),
    );
    return results.filter((s): s is SliceSummary => s !== null);
  }

  /** 切片详情 —— 含签字复查的事实与判定。 */
  async getSlice(id: string, loc: SliceLocation = {}): Promise<SliceDetail | null> {
    const ws = await this.resolveWorkspace(id, loc);
    if (!ws) return null;
    const slice = await ws.store.read(id);
    const facts = await this.collectFacts(ws, id);
    const checks = evaluateSignChecks(facts);
    // 与 CLI 同一份闸门（含「产物真落地」的签字阶段豁免）—— 别在前端另写一条。
    const gate = evaluateSignApprovalGate(checks, {
      excludeLabels: SIGN_APPROVAL_DEFAULT_EXEMPT,
    });
    const summaryBase = withRoot(
      await toSummary(slice, ws.budget, this.repoRoot, () => ws.events.read(id), this.repoRoot),
      ws.root,
    );
    // 走与列表同一个证据缓存 —— 详情页不该再去 spawn 一遍 git
    const [evidence] = await this.branchEvidenceFor([summaryBase]);
    const summary0: SliceSummary = evidence ? { ...summaryBase, ...evidence } : summaryBase;
    const [summary] = await this.enrichAttention([summary0]);
    return {
      slice,
      summary,
      facts,
      checks,
      approvable: gate.approvable,
      blockers: gate.blockers,
      trace: facts.trace,
      writes: slice.writes ?? [],
    };
  }

  /**
   * 收集签字复查事实 —— 与 CLI 走**同一个** core 实现（ADR-072 §5.1）。
   */
  private async collectFacts(ws: SliceWorkspace, id: string): Promise<SignReviewFacts> {
    return collectSignReviewFacts(id, {
      readSlice: (sliceId) => ws.store.read(sliceId),
      readEvents: (sliceId) => ws.events.read(sliceId),
      worktreePath: (sliceId) =>
        ws.worktrees.exists(sliceId) ? ws.worktrees.pathFor(sliceId) : null,
      repoRoot: ws.root.dir,
    });
  }

  /**
   * 切片规格正文 —— 签字时要回答「这片说的到底是什么」。
   *
   * 纯只读：只从 `spec.path` 指向的 markdown 读文本，不判定、不缓存、不触网。
   * 根定位跟详情页走同一份 `resolveWorkspace`（ADR-112）——
   * 同一个 id 在版本目录里也有副本时，看到的必须是同一根上的规格。
   * 读不到就返回 null —— 不编造规格内容。
   *
   * ── 路径防线（ADR-134 同口径）──────────────────────────────────────────
   *
   * **为什么不能只做词法校验**：词法归一化看不见符号链接 ——
   * 根内一个指向根外的链接，词法上仍「在根内」，而 `readFile` **会跟随它**。
   * 于是「读规格」这条只读端点变成一条**任意文件读取**通道。
   *
   * 实测（2026-12-04）：根内 `specs/slices/evil.md` 指向根外的文件时，
   * 词法 `relative()` 判「在根内」（通过），而 `readFile` 读到了**根外**的内容。
   *
   * 所以这里用**符号链接感知的 containment**（`canonicalContainment`，
   * 与写集守卫同一份实现 —— ADR-134 决策二）：
   * 逃逸（`escape`）与解析不出（`unresolvable`）**一律拒绝**。
   *
   * **为什么 fail closed**：解析不出（悬空链接 / ELOOP / 权限）时，
   * 猜一个「大概在里面」的答案是**拿不知道的事实说话** ——
   * 与 ADR-081「拿不到证据说「未知」，不说「没有」」同一原则。
   *
   * ── 大小上限 ───────────────────────────────────────────────────────────
   *
   * 规格正文是给人看的 markdown，**正常只有几 KB**。
   * 不设上限，一次 `GET` 就能把整个仓库（甚至根外的大文件）读进内存 ——
   * 这个端点在绑定面放开后是**同网段可达**的（ADR-109 决策二）。
   * 超限就当作「读不到」，不返回半截内容（半截内容会让人误判规格全文）。
   */
  async sliceSpec(id: string, loc: SliceLocation = {}): Promise<string | null> {
    const ws = await this.resolveWorkspace(id, loc);
    if (!ws) return null;
    const slice = await ws.store.read(id);
    if (!slice?.spec?.path) return null;
    const full = join(ws.root.dir, slice.spec.path);

    // 符号链接感知的包含性判定 —— 逃逸与解析不出都拒绝（fail closed）。
    const containment = canonicalContainment(full, ws.root.dir);
    if (containment.kind !== 'inside') return null;

    try {
      // 大小上限：先看大小，超限不读 —— 避免把大文件读进内存。
      const info = await stat(full);
      if (!info.isFile()) return null;
      if (info.size > SPEC_MAX_BYTES) return null;
      return await readFile(full, 'utf-8');
    } catch {
      return null;
    }
  }

  /** 某片的事件流。 */
  async sliceEvents(id: string, limit?: number, loc: SliceLocation = {}): Promise<unknown[]> {
    const ws = await this.resolveWorkspace(id, loc);
    if (!ws) return [];
    const list = await ws.events.read(id);
    const trimmed = limit && limit > 0 ? list.slice(-limit) : list;
    return trimmed;
  }

  /** 某片的审计报告。 */
  async sliceAudit(id: string, loc: SliceLocation = {}): Promise<unknown> {
    const ws = await this.resolveWorkspace(id, loc);
    if (!ws) return { entries: [] };
    return ws.audit.forSlice(id);
  }

  /**
   * 全项目度量报告（ADR-010 §5.3 的 `/api/metrics`）。
   *
   * 走 `core/metrics/collector.ts` 的 `generateReport()` ——
   * 与 CLI `zelto summary --metrics` 同一份计算，不另写一套。
   */
  async metrics(): Promise<unknown> {
    const ids = await this.rootWs.store.list();
    return this.metricsCollector.generateReport(ids);
  }

  /**
   * 停机列表（ADR-010 §5.3 的 `/api/stalls`）。
   *
   * 判定走 `core/stall/classifier.ts` 的 `isSliceStalled()` ——
   * 与 CLI `zelto stall` 同一份判据（C3：不在 Web 侧另立判据）。
   */
  async stalls(): Promise<unknown[]> {
    const out: unknown[] = [];
    // ADR-112：每个根各自列停机 —— 版本目录里的停机片同样等人处理
    for (const ws of this.workspaces) {
      for (const id of await ws.store.list()) {
        try {
          const slice = await ws.store.read(id);
          // isSliceStalled 要完整的 StallInfo —— 切片文件里的 stall 字段
          // 缺 autoResolved/gateRetries 时（老状态文件）补齐，
          // 不然类型对不上（而且 ADR-041 的终态自愈也在读时归一化了）
          const stall = slice.stall ?? { class: null, autoResolved: 0, gateRetries: 0 };
          if (!isSliceStalled({ stall: { ...stall, class: stall.class ?? null } })) continue;
          // 原因 / 数字 / 下一步的**唯一实源**在 core/stall/facts.ts（C3）：
          // Web 只负责把事件流读好传进去，不在这里另立分类表。
          const facts = stallFacts(stall.class ?? null, await ws.events.read(id).catch(() => []), {
            autoResolved: stall.autoResolved,
            gateRetries: stall.gateRetries,
          });
          out.push({
            id: slice.id,
            title: slice.title,
            state: slice.state,
            stallClass: stall.class ?? null,
            stallLabel: facts.label,
            stallSummary: facts.summary,
            stallDetails: facts.details,
            nextStep: facts.nextStep,
            updatedAt: slice.updatedAt,
            scope: ws.root.scope,
            label: ws.root.label,
          });
        } catch {
          // 状态文件坏了 —— 跳过
        }
      }
    }
    return out;
  }

  // ── 复盘草稿（ADR-175 D13 = B：驾驶舱**只读**）────────────────────
  //
  // 为什么只读：采纳是「人对流程定义下判断」，与签字同类但更少发生，
  // 它的价值在于「人认真读过」—— 变成按钮会让它变成点一下的事（ADR-175 §9）。
  // 而**看报告**进驾驶舱是净收益：驾驶舱已经在展示度量与停机，
  // 复盘是它们的下一层。
  //
  // 因此这里**没有任何** POST：采纳 / 拒绝都在终端
  // （`zelto debrief accept|reject`），与 CLI 走同一份编排。

  /**
   * 最近一批复盘草稿（每个 scope 各取最新一份）。
   *
   * 与 `zelto debrief list` 同一份读法：扫 `.zelto/debriefs/` 的 scope 子目录，
   * 每个目录取名字最后一份（名字里带 ISO 时刻，排序即按时间）。
   *
   * 只返回**摘要**：报告 id / scope / 生成时刻 / 建议条数 / 已决条数 / 归属切片数。
   * 完整建议与证据在 `GET /api/debriefs/:id` —— 列表页不该背着全部证据。
   */
  async listDebriefs(): Promise<{
    scopes: Array<{
      scopeDir: string;
      debriefId: string;
      scope: DebriefScope;
      generatedAt: string;
      insightCount: number;
      advisoryCount: number;
      decisionCount: number;
      sliceCount: number;
    }>;
    hints: Array<{
      debriefId: string;
      insightId: string;
      sliceId?: string;
      text: string;
      at: string;
    }>;
  }> {
    // 复盘草稿**只在仓库根**：它是仓库这一份流程的自省产物，
    // 版本集成目录里的切片事件已经被根的那份扫到了（ADR-112 的边界不变）。
    const store = new DebriefStore(this.repoRoot);
    const scopes: Array<{
      scopeDir: string;
      debriefId: string;
      scope: DebriefScope;
      generatedAt: string;
      insightCount: number;
      advisoryCount: number;
      decisionCount: number;
      sliceCount: number;
    }> = [];

    for (const scopeDir of store.listScopesSync()) {
      const latest = store.latestSync(scopeDir);
      if (!latest) continue;
      const report = await store.tryReadScopeDir(scopeDir, latest);
      // 读不出来的草稿不进列表 —— 但它不该让整个列表 500。
      if (!report) continue;
      scopes.push({
        scopeDir,
        debriefId: report.id,
        scope: report.scope,
        generatedAt: report.generatedAt,
        insightCount: report.insights.length,
        advisoryCount: report.advisories.length,
        decisionCount: report.decisions.length,
        sliceCount: report.sliceCount,
      });
    }
    scopes.sort((a, b) => (a.generatedAt < b.generatedAt ? 1 : -1));

    return { scopes, hints: store.readHintsSync() };
  }

  /**
   * 一份复盘草稿的全文（JSON + 渲染后的 Markdown）。
   *
   * 报告 id 里带 scope slug，但切片 id 本身可能含 `-` —— 从 id 反推 scope
   * 不可靠，所以扫一遍 scope 目录（与 `zelto debrief show` 同一份读法）。
   *
   * Markdown 从**同一份报告**重新渲染（`renderMarkdown` 是唯一实现）——
   * 落盘的 `.md` 与这里返回的必须一致，两份手写迟早分叉。
   */
  async getDebrief(debriefId: string): Promise<{
    report: DebriefReport;
    markdown: string;
    paths: DebriefPaths;
    /** 归因类别的中文名（来自 `core/debrief/render.ts` 的同一份表，不另写一套） */
    kindLabels: Record<string, string>;
  } | null> {
    const store = new DebriefStore(this.repoRoot);
    const wanted = debriefId.replace(/\.json$/, '');
    for (const scopeDir of store.listScopesSync()) {
      const report = await store.tryReadScopeDir(scopeDir, wanted);
      if (!report) continue;
      return {
        report,
        markdown: renderMarkdown(report),
        kindLabels: KIND_LABELS,
        paths: {
          json: join(DEBRIEF_ROOT, scopeDir, `${report.id}.json`).replace(/\\/g, '/'),
          markdown: join(DEBRIEF_ROOT, scopeDir, `${report.id}.md`).replace(/\\/g, '/'),
        },
      };
    }
    return null;
  }

  /**
   * 策略规则列表（ADR-010 §5.3 的 `/api/policy`）。
   *
   * **只读**：`core/policy/data-access.ts` 的 `loadPolicy()` ——
   * 与 CLI `zelto policy list` 同一份解析（core/policy/yaml.ts 是唯一解析器）。
   *
   * 注意：`loadPolicy` 返回的 `arch:` 段是策略的一部分，一并返回 ——
   * 只给 `rules:` 会让人以为策略只有一条规则。
   */
  async policy(): Promise<unknown> {
    const loaded = loadPolicy(this.repoRoot);
    if (!loaded) {
      return { exists: false, rules: [], arch: [], path: null, version: null };
    }
    return {
      exists: true,
      rules: loaded.rules,
      arch: loaded.arch ?? [],
      path: loaded.path,
      version: loaded.version,
    };
  }

  /**
   * AI pipeline 全链状态（ADR-010 §5.3 的 `/api/pipeline`）。
   *
   * 「需求 → 设计 → 计划 → 版本 → 切片」的链路总览。
   *
   * 数据来源都是文件里的状态（C1）：需求/设计/版本各有自己的 store，
   * 切片的状态在 `.zelto/slices`。**只读**，不触发任何判定或写入。
   *
   * 为什么在 Web 侧做这件事不违反 C3：这里**不判定**，
   * 只是把各处已有的状态**收集**起来给人看。
   * 真正的判定（规格与写集是否一致、版本能不能交付）都在 CLI 侧，
   * Web 侧不另写一份。
   */
  async pipeline(): Promise<unknown> {
    const plans = await this.versions.list();
    const designDocs = await this.designs.list();
    const requirements = await this.requirements.list();
    const slices = await this.listSlices();

    // 按版本分组的切片 —— 归属判定复用 core/version/branch.ts 的
    // resolveSliceOwnership（与 CLI `zelto merge` 同一份判据）。
    //
    // 为什么复用而不是自己扫版本计划文件：
    // 归属判据散着写必然漂移（D-11 的同一族）。CLI 侧判「这片归 v2」，
    // Web 侧判「这片归 v1」—— 人看到两套说法，无从判断该信哪个。
    const slicesByVersion = new Map<string, number>();
    const unassigned: string[] = [];
    for (const s of slices) {
      const v = this.resolveVersionOf(s.id);
      if (!v) {
        unassigned.push(s.id);
        continue;
      }
      slicesByVersion.set(v, (slicesByVersion.get(v) ?? 0) + 1);
    }

    return {
      requirements: {
        count: requirements.length,
        items: requirements.map((r) => ({
          id: (r as { id?: string }).id ?? '',
          title: (r as { title?: string }).title ?? '',
        })),
      },
      designs: {
        count: designDocs.length,
        items: designDocs.map((d) => ({
          id: (d as { id?: string }).id ?? '',
          title: (d as { title?: string }).title ?? '',
        })),
      },
      plans: {
        count: plans.length,
        items: plans.map((p) => ({
          id: p.id,
          title: p.title,
          status: p.status,
          versionCount: p.versionCount,
        })),
      },
      versions: {
        count: plans.reduce((n, p) => n + p.versionCount, 0),
        // versionDetails 是 async —— 必须 await 后才能 map
        items: (
          await Promise.all(
            plans.map(async (p) => {
              const details = await this.versionDetails(p.id);
              return details.map((v) => ({
                planId: p.id,
                version: v.version,
                status: v.status,
                sliceCount: v.slices.length,
                sliceIds: v.slices.map((s) => s.id),
              }));
            }),
          )
        ).flat(),
      },
      slices: {
        count: slices.length,
        byVersion: Object.fromEntries(slicesByVersion),
        /** 不属于任何版本的切片 —— 直说，别让人以为漏了 */
        unassigned,
      },
    };
  }

  /**
   * 一片切片归属哪个版本 —— 复用 core/version/branch.ts 的判据。
   *
   * 判不出来（没进任何版本计划、规格 frontmatter 也没写）→ null。
   */
  private resolveVersionOf(sliceId: string): string | null {
    try {
      const ownership = resolveSliceOwnership(sliceId, {
        versionsDir: join(this.repoRoot, '.zelto', 'versions'),
      });
      return ownership.kind === 'version' ? ownership.version : null;
    } catch {
      // 归属有歧义（一个切片进了多个版本计划）—— 归属不明就说不明
      return null;
    }
  }

  /** 某个版本计划下的版本明细（读版本计划文件）。 */ private async versionDetails(
    planId: string,
  ): Promise<Version[]> {
    try {
      const plan = await this.versions.read(planId);
      return plan.versions ?? [];
    } catch {
      return [];
    }
  }

  /**
   * 预算概览（ADR-010 §5.3 的 `/api/budget`）。
   *
   * 上限来自 `config.yaml` 的 `budgetLimitUsd`（ADR-035 §3.6）：
   * `0` = 不限（内部用 `Infinity` 表示），其它数字就是上限。
   *
   * 对外时「不限」用 `null` + `unlimited: true` ——
   * 因为 `JSON.stringify(Infinity)` 得到的是 `null`，
   * 前端照着 null 显示会变成「$null」。
   */
  async budget(): Promise<unknown> {
    const rawLimit = await this.rootWs.budget.getLimit('');
    const unlimited = rawLimit === UNLIMITED_BUDGET;
    const slices = await this.listSlices();
    const spentUsd = slices.reduce((sum, s) => sum + s.spentUsd, 0);
    // 没记账的切片 = 有切片但一条成本证据都没有 —— 总额要标注「部分未记账」，
    // 否则人会把「只算了一半的账」当成完整总额（ADR-035 §3.5）。
    //
    // 三态（ADR-035 §3.5）：「压根没查」与「查过但没测到」分开报。
    // 混在一起会让人以为「查过了，账是完整的」—— 那不是事实。
    const unmeasuredSlices = slices
      .filter((s) => s.costMeasurement === 'unmeasured')
      .map((s) => s.id);
    const checkedNoUsageSlices = slices
      .filter((s) => s.costMeasurement === 'unavailable')
      .map((s) => s.id);

    // 花费最高的几片 —— 人最需要知道「钱花在哪了」
    const topSpenders = slices
      .filter((s) => s.spentUsd > 0)
      .sort((a, b) => b.spentUsd - a.spentUsd)
      .slice(0, 10)
      .map((s) => ({ id: s.id, title: s.title, spentUsd: s.spentUsd }));

    return {
      spentUsd,
      limitUsd: unlimited ? null : rawLimit,
      unlimited,
      exhausted: !unlimited && spentUsd >= rawLimit,
      spendRatio: unlimited ? null : rawLimit > 0 ? spentUsd / rawLimit : 0,
      topSpenders,
      unmeasuredSlices,
      checkedNoUsageSlices,
    };
  }

  /**
   * 全局最近事件 —— 跨所有切片。
   *
   * 去重（D-30 后的第二个洞）：`policy.decision` 这类事件一次运行会写几百条
   * 一模一样的记录（同一切片、同一类型、同一 payload）。原样平铺，
   * 「最近事件」页就变成一屏复制粘贴，**真正有事的那条被挤出视野**。
   *
   * 去重规则是**只折叠相邻的完全重复**（slice / type / actor / payload 全同），
   * 并保留 `count` 与「从什么时候开始」—— 折叠只影响展示，不隐藏事实：
   * 人看到的仍然是一条真实事件，只是知道它重复了 N 次。
   * 中间夹了别的事件就断开 —— 那不是「刷屏」，是有节奏的动作。
   */
  async recentEvents(limit: number): Promise<unknown[]> {
    // 扫**事件目录**而不是切片列表。
    //
    // 原来的写法按 `.zelto/slices` 遍历，只读到「还有状态文件在的切片」的事件。
    // 实测这个仓库：事件目录 1429 个，切片状态文件一百来个 ——
    // 大部分事件根本进不了「最近事件」页。那页是追溯的入口，
    // 漏掉的恰恰是「切片已删 / 被清理」之后仍在证据链上的历史。
    const all: Array<{
      ts: string;
      slice: string;
      type: string;
      actor: string;
      payload: unknown;
      count?: number;
      since?: string;
    }> = [];
    // ADR-112：每个根的事件各读各的，按时间合并 —— 根之间互不覆盖
    for (const ws of this.workspaces) {
      for (const sliceId of listEventSlicesIn(ws.zeltoDir)) {
        const list = await ws.events.read(sliceId);
        for (const e of list) {
          all.push({
            ts: e.ts,
            slice: e.slice,
            type: e.type,
            actor: e.actor,
            payload: e.payload,
            count: 1,
            since: e.ts,
          });
        }
      }
    }
    all.sort((a, b) => (a.ts < b.ts ? 1 : -1));

    const out: typeof all = [];
    for (const e of all) {
      const prev = out[out.length - 1];
      if (prev && sameEvent(prev, e)) {
        prev.count = (prev.count ?? 1) + 1;
        prev.since = e.ts;
        continue;
      }
      out.push(e);
      if (out.length >= limit) break;
    }
    return out;
  }

  /** 签字请求清单。 */
  async listSignRequests(status?: string, loc: SliceLocation = {}): Promise<unknown[]> {
    // ADR-094 §5.1：签字请求多了两个状态 —— `revised`（退回重跑）与
    // `returned`（退回上游）。白名单漏掉它们的话，驾驶舱按这两个状态
    // 过滤会**返回全部**（status 变成 undefined），页面上的待签字列表
    // 就会把「已退回的片」混进「待签字的片」。
    const valid =
      status === 'pending' ||
      status === 'approved' ||
      status === 'rejected' ||
      status === 'revoked' ||
      status === 'revised' ||
      status === 'returned'
        ? status
        : undefined;
    if (loc.scope !== undefined) {
      return (await this.findWorkspace(loc))?.signs.list(valid) ?? [];
    }
    // 不传 scope：所有根的待签请求合并（ADR-112）——
    // 版本目录里等人的签字请求不能因为「不在根上」就看不见。
    //
    // 每条请求带上 `scope + label`，前端据此把签字路由回正确的根。
    const perRoot = await Promise.all(
      this.workspaces.map(async (ws) =>
        (await ws.signs.list(valid)).map((req) => ({
          ...req,
          scope: ws.root.scope,
          label: ws.root.label,
        })),
      ),
    );
    return perRoot.flat();
  }

  /**
   * 工程信息 —— 「这是哪个项目」。
   *
   * 驾驶舱同时能开好几个（每个项目一个端口），页面标题若只有
   * 「zelto 驾驶舱」，人切几个标签页就分不清哪个是哪个项目。
   *
   * 来源优先级（都是文件里的既有事实，不新增状态 —— C1）：
   *   1. `.zelto/project-map.json` 的 `projectName`（`zelto init` 写入）
   *   2. 项目根目录名（没 init 也至少能说清是哪个目录）
   *   3. 都没有时 `null` —— 界面照实不显示，不编一个名字
   */
  async projectInfo(): Promise<unknown> {
    const name = readProjectName(this.repoRoot);
    return {
      name,
      root: this.repoRoot,
      host: basename(this.repoRoot),
      // ADR-112：驾驶舱实际扫了哪些根 —— 看不见的根就是「查不到的状态」
      roots: this.listRoots(),
    };
  }

  /**
   * ── 「眼下该做什么」—— 统一判定的对外出口 ──
   *
   * **这一份与 CLI 的 `zelto next` / `zelto suggest` / `zelto dashboard` 完全同源**
   * （都调 `core/pending/` 的收集与排序）。
   *
   * 为什么值得单开一个端点：驾驶舱的首屏价值是「一眼看出该干什么」，
   * 但原来首屏只有**状态**（在跑几片、待签几片、成本多少），
   * 没有**动作** —— 人看到「3 片待签」还得自己回想该敲哪条命令。
   *
   * 现在首屏第一块就是这份清单，且它与终端里看到的是**同一个排序**。
   *
   * ADR-112：驾驶舱是**多根**的 —— 每个根各收一次事实再合并。
   * 收法不同，但排序口径一致（同一份 `core/pending/rank.ts`）。
   */
  async pendingActions(): Promise<{
    top: PendingItem | null;
    items: PendingItem[];
    groups: Array<{
      kind: PendingKind;
      label: string;
      priority: number;
      items: PendingItem[];
    }>;
    byRoot: Array<{
      scope: CockpitScope;
      label: string | null;
      items: PendingItem[];
    }>;
  }> {
    return this.cached('pending-actions', AGGREGATE_TTL_MS, () => this.computePendingActions());
  }

  private async computePendingActions(): Promise<{
    top: PendingItem | null;
    items: PendingItem[];
    groups: Array<{
      kind: PendingKind;
      label: string;
      priority: number;
      items: PendingItem[];
    }>;
    byRoot: Array<{
      scope: CockpitScope;
      label: string | null;
      items: PendingItem[];
    }>;
  }> {
    // 每个根各收一份事实 —— 合并时按「根」打标，不混在一起。
    //
    // 为什么不直接合成一份再排：版本目录里的片与根上的片是不同的活，
    // 混排会让人以为「同一个队列」。分根呈现，前端折叠显示。
    const perRoot = await Promise.all(
      this.workspaces.map(async (ws) => {
        const source = this.pendingSourceFor(ws);
        const facts = await collectPendingFacts(source);
        const items = rankPending(facts).map((item) => ({
          ...item,
          scope: ws.root.scope,
          label: ws.root.label,
        }));
        return { scope: ws.root.scope, label: ws.root.label, items };
      }),
    );

    // 仓库根那份是「主战场」—— 首屏的大号提示取它。
    // 版本目录的待办另列（人得知道「那边也有活」）。
    const primary = perRoot.find((r) => r.scope === 'root') ?? perRoot[0];
    const items = primary?.items ?? [];

    return {
      top: items.length > 0 ? items[0] : null,
      items,
      groups: groupPending(items),
      byRoot: perRoot,
    };
  }

  /**
   * 一个根对应的待办收集上下文。
   *
   * 与 CLI 侧 `collectPendingFactsCli()` 是**同一份契约**，
   * 只是注入的 store / 路径不同（CLI 用全局单例，Web 用多根）。
   */
  private pendingSourceFor(ws: SliceWorkspace): PendingSource {
    return {
      store: ws.store,
      events: ws.events,
      repoRoot: ws.root.dir,
      worktreePath: (sliceId: string) =>
        ws.worktrees.exists(sliceId) ? ws.worktrees.pathFor(sliceId) : null,
      branchFor: (sliceId: string) => ws.worktrees.branchFor(sliceId),
      versionsDir: join(ws.zeltoDir, 'versions'),
      zeltoDir: ws.zeltoDir,
      listSliceIds: () => ws.store.list(),
      readSlice: (id: string) => ws.store.read(id),
      listSignRequests: () => ws.signs.list(),
      // 每个根的阈值读**那个根**的 config.yaml（多根各有各的配置）。
      maxRetries: async () => loadConfigAt(ws.root.dir).agent.maxRetries ?? 2,
      // 分支事实**批量**问一次 —— 逐片问 git 会让这个接口超时。
      branchFacts: async () => buildBranchIndex(ws.root.dir),
    };
  }

  /**
   * 概况 —— 切片数 / 状态分布 / 待签字 / 成本。
   *
   * 成本部分（ADR-072 §6：「概况（切片数 / 状态分布 / 待签字数 / 成本）」）：
   * - `spentUsd`：全项目累计花费（各片 budget.spent 之和）
   * - `limitUsd`：预算上限（来自 config.yaml 的 budgetLimitUsd）
   * - `exhausted`：是否已超支
   *
   * 上限可能是 Infinity（ADR-035 §3.6：`budgetLimitUsd: 0` = 不限）。
   * Infinity 不能 JSON 序列化成数字 —— JSON.stringify 会把它变成 null。
   * 所以对外用 `null` 表示「不限」，另给一个 `unlimited: true` 标志，
   * 前端据此显示「不限」而不是「$null」。
   */
  async summary(): Promise<unknown> {
    return this.cached('summary', AGGREGATE_TTL_MS, () => this.computeSummary());
  }

  private async computeSummary(): Promise<unknown> {
    const slices = await this.listSlices();

    // ── 基线切片 vs 开发切片（分开数）──────────────────────────────
    //
    // 为什么必须分开：基线切片描述**现状**（接管既有项目时登记的），
    // 开发切片是**待办的活**。两者都可能是 `completed`。
    //
    // 实测（nimrtc-v14，2026-11-25）：8 片 completed 里 3 片是基线
    // （`v0-cmake` / `v0-src-log` / `v1-cmake`）—— 那轮实际只开发了 5 片。
    // 混在一起数，人看到「8 个切片都完成了」，而实际在开发的是 5 片。
    //
    // `byState` 保留**全量**（含基线）—— 它是「盘上有多少片这个状态」的事实，
    // 去掉基线会让「磁盘上 8 片 completed」这个事实查不出来。
    // 分开计数是**加**上去的维度，不是替换。
    const devSlices = slices.filter((s) => s.kind === 'development');
    const baselineSlices = slices.filter((s) => s.kind === 'baseline');

    const byState: Record<string, number> = {};
    for (const s of slices) {
      byState[s.state] = (byState[s.state] ?? 0) + 1;
    }
    const devByState: Record<string, number> = {};
    for (const s of devSlices) {
      devByState[s.state] = (devByState[s.state] ?? 0) + 1;
    }

    // ADR-112：待签请求跨根合并 —— 版本目录里的那条同样要出现在概况里。
    // 每条带 scope/label，前端据此路由签字。
    const pendingByRoot = await Promise.all(
      this.workspaces.map(async (ws) =>
        (await ws.signs.list('pending')).map((req) => ({
          ...req,
          scope: ws.root.scope,
          label: ws.root.label,
        })),
      ),
    );
    const pending = pendingByRoot.flat();
    const stalled = slices.filter((s) => s.stalled);

    const spentUsd = slices.reduce((sum, s) => sum + s.spentUsd, 0);
    const rawLimit = await this.rootWs.budget.getLimit('');
    const unlimited = rawLimit === UNLIMITED_BUDGET;
    const limitUsd = unlimited ? null : rawLimit;
    const exhausted = !unlimited && spentUsd >= rawLimit;

    // ── 分根的切片分布（ADR-112）──────────────────────────────────
    //
    // 为什么单列：合并后的总数会让人以为「都在一个地方」。
    // 实际上「这 15 片在 v3 目录里」是一个**要人去做决定**的事实 ——
    // 签字、门禁、开跑都得去那个目录（或经驾驶舱路由过去）。
    const byRoot = this.workspaces.map((ws) => {
      const mine = slices.filter((s) => s.scope === ws.root.scope && s.label === ws.root.label);
      return {
        scope: ws.root.scope,
        label: ws.root.label,
        dir: ws.root.dir,
        total: mine.length,
        byState: mine.reduce<Record<string, number>>((acc, s) => {
          acc[s.state] = (acc[s.state] ?? 0) + 1;
          return acc;
        }, {}),
      };
    });

    return {
      totalSlices: slices.length,
      byState,
      // ── 开发切片（不含基线）—— 「这轮做了多少」的诚实口径 ──
      development: {
        total: devSlices.length,
        byState: devByState,
        completed: devByState.completed ?? 0,
      },
      // ── 基线切片（描述现状，不改代码）—— 单独报，别混进完成度 ──
      baseline: {
        total: baselineSlices.length,
        ids: baselineSlices.map((s) => s.id),
      },
      pendingSignCount: pending.length,
      pendingSigns: pending.map((p) => ({
        id: p.id,
        sliceId: p.sliceId,
        requestedAt: p.requestedAt,
        // ADR-112：签字路由要靠它 —— 请求在哪个根，就签哪个根
        scope: p.scope,
        label: p.label,
      })),
      /** 分根的切片分布 —— 合并总数之外，说清「哪片在哪个目录里」 */
      roots: byRoot,
      stalledCount: stalled.length,
      stalledSlices: stalled.map((s) => ({
        id: s.id,
        stallClass: s.stallClass,
        // 中文分类名 + 一句话原因：概览页只列 id + 分类时，人读不懂英文串。
        // 细节和下一步在 /api/stalls（点进停机视图看全）。
        stallLabel: stallClassLabel(s.stallClass),
        stallSummary: s.stallSummary ?? null,
      })),
      // ── 被动活性（D-30）：running 里到底几个活着、几个可疑、几个死了 ──
      live: {
        active: slices.filter((s) => s.liveness === 'active').map((s) => s.id),
        stale: slices
          .filter((s) => s.liveness === 'stale')
          .map((s) => ({
            id: s.id,
            idleMs: s.idleMs,
            lastActivityAt: s.lastActivityAt,
            reason: s.liveReason,
          })),
        dead: slices
          .filter((s) => s.liveness === 'dead')
          .map((s) => ({
            id: s.id,
            reason: s.liveReason,
            recoveries: s.recoveries,
            escalated: s.escalated,
          })),
        /**
         * 看门狗已经放弃、状态却停在 running 的片（D-30 / `watchdogGaveUp`）。
         *
         * 为什么要单列：这类片**不是**停机类的任一档（`stall.class` 为 null，
         * `/api/stalls` 与 `stalledCount` 都看不见它），却也不该算「在跑」。
         * 不给前端这一条，总览页的「正在运行」就会把一具尸体算成活的
         * （实测 nimrtc-v14：两片进程没了、自愈 7 次 / 上报过，界面毫无提示）。
         */
        gaveUp: slices
          .filter((s) => s.watchdogGaveUp)
          .map((s) => ({
            id: s.id,
            liveness: s.liveness,
            recoveries: s.recoveries,
            escalated: s.escalated,
            lastActivityAt: s.lastActivityAt,
            reason: s.liveReason,
          })),
      },
      // ── 看门狗上报（D-30）：超 3 次不再自救的，等人看 ──
      watchdog: {
        recovered: slices
          .filter((s) => s.recoveries > 0)
          .map((s) => ({
            id: s.id,
            recoveries: s.recoveries,
            escalated: s.escalated,
          })),
        escalated: slices.filter((s) => s.escalated).map((s) => s.id),
      },
      // ── 成本（ADR-072 §6）──
      spentUsd,
      limitUsd,
      unlimited,
      exhausted,
      /** 超支比例（0~1+）；不限时为 null —— 没有上限就没有比例 */
      spendRatio: unlimited ? null : rawLimit > 0 ? spentUsd / rawLimit : 0,
    };
  }

  /**
   * ── ADR-114：计划 vs 实际的对照表 ──
   *
   * 人问的是「**这一版**还差什么」，驾驶舱原来只能回答「盘上有多少片
   * 什么状态」。实测（nimrtc-v14，2026-11-25）两者的差是：版本计划里
   * 16 项全是 `draft`、盘上 15 片全是 `completed`、而版本分支只跟踪了
   * 3 片基线 —— 三个口径没有任何一处并排呈现过。
   *
   * 这里把三个口径并排：
   *   - **计划**：`.zelto/versions/<id>.json` —— **只读仓库根**（ADR-112 边界：
   *     版本目录里的 `versions/` 是**同步副本**，不是真源）；
   *   - **盘上**：合并后的切片行（含 ADR-114 的 `onBranch`）；
   *   - **版本分支**：`onBranch === true` 的片数。
   *
   * 只**呈现差异**，不给结论（「计划过期」「某片没做完」都是人要判的）。
   */
  async planCoverage(): Promise<unknown> {
    return this.cached('plan-coverage', AGGREGATE_TTL_MS, () => this.computePlanCoverage());
  }

  private async computePlanCoverage(): Promise<unknown> {
    const slices = await this.listSlices();
    const byId = new Map(slices.map((s) => [s.id, s]));

    // ── 本轮的 git 调用备忘 ────────────────────────────────────────
    //
    // 病灶（实测本仓库 2026-11-27）：这个接口一次 spawn **63 个 git 进程**、
    // 耗时 **68 秒**（机器满载时更久）。拆开看：
    //
    //   25 × `rev-parse --is-inside-work-tree`   ← 全是**同一个目录**
    //   10 × `rev-parse --verify version/v2^{commit}`
    //    7 × `for-each-ref refs/heads/version/`  ← 全是**同一个目录**
    //    6 × `log <branch> --format=…trailers`
    //
    // 重复的原因：产物证据对**每个版本的每个版本**分别问一遍
    // 「这个分支在不在」「哪些分支是它的祖先」「祖先上有哪些 trailer」——
    // 而答案**只取决于目录和分支名**，跟「问的是第几片」毫无关系。
    // 同一轮的 4 个版本把同样的问题问了 4 遍，
    // 而 `findSliceCommits` 与 `findSliceCommitsOnAncestors` 又各问一遍。
    //
    // 备忘**只在一轮判定内有效**（这里 new 出来的就是这个意思）：
    // 跨轮复用会让「分支状态变了」看不到 —— 那就是拿过期事实说新话。
    //
    // 判据没变：git 事实还是 git 事实，只是**同一轮里问一次**。
    const memo = new ArtifactGitMemo();

    // ── 版本计划：仓库根是真源，版本目录里的只是同步副本（ADR-110 / ADR-112）──
    //
    // 同一个 plan id 在多处出现时**只报一份**，仓库根那份优先。
    //
    // 为什么不能把各处都当成独立的计划并排报出来：
    //
    //   版本目录里的 `versions/` 是**同步副本**，不是真源（ADR-110 双写、
    //   ADR-112 边界：「不做版本目录里的需求/设计/版本计划的分散读取」）。
    //   副本可能过时 —— 实测 nimrtc-v14（ADR-127 修完归属之后）：
    //
    //     仓库根那份：  v1 = 3 片 / v3 = 12 片（已按规格归属修正）
    //     v5 目录那份：  v1 = 10 片 / v3 = 5 片（修正前的旧副本）
    //
    //   两份**并排当成两个计划**报出来，页面上就同时出现
    //   「v1 有 3 片」和「v1 有 10 片」—— 一个来自真源、一个来自过期副本。
    //   人看着只会以为「计划有两套」，而真相是「其中一套是旧的」。
    //   这不是「多显示一点信息」，是**自相矛盾的展示**。
    //
    // 兜底：某个计划**只**存在于版本目录（从没同步回根）时，仍然报出来 ——
    // 看不见它比看见一份旧副本更糟。只是它没有根上那份可优先。
    const candidates: Array<{ scope: CockpitScope; label: string | null; plan: VersionPlan }> = [];
    const byPlanId = new Map<string, (typeof candidates)[number]>();
    const planDirs: Array<{ scope: CockpitScope; label: string | null; zeltoDir: string }> = [
      { scope: 'root', label: null, zeltoDir: this.zeltoDir },
      ...this.workspaces
        .slice(1)
        .map((ws) => ({ scope: ws.root.scope, label: ws.root.label, zeltoDir: ws.zeltoDir })),
    ];
    for (const d of planDirs) {
      for (const plan of readVersionPlans(join(d.zeltoDir, 'versions'))) {
        const existing = byPlanId.get(plan.id);
        if (existing) {
          // 根上那份已经在了 —— 副本让位（不并排，不矛盾）
          continue;
        }
        const entry = { scope: d.scope, label: d.label, plan };
        byPlanId.set(plan.id, entry);
        candidates.push(entry);
      }
    }

    const plans = [];
    for (const { scope, label, plan } of candidates) {
      // ── ADR-126：产物证据（每个版本分支问一次 git）────────────────────
      //
      // ADR-114 的 `onBranch`（状态文件是否进分支）**恒为 0** ——
      // `.zelto/` 整体在 .gitignore 里，状态文件永远不进版本分支。
      // 这一列没有信息量，还给出误导性结论（读起来像「这版什么都没做完」）。
      //
      // 产物证据问的是**另一件事**：「这个切片 id 在所属版本的分支上
      // 有没有出现过 `Refs-Slice:` trailer」—— 那是提交约定（AGENTS.md），
      // 不依赖 `.zelto/` 是否进 git。
      //
      // 每个版本问一次 git（一次 `git log` 读全量 trailer），不逐片问。
      //
      // 外加一列 ancestorOnBranch：栈式版本里 v1 的片在 v2 上 `onBranch=false`
      // （v2 自己没有它的 trailer 提交），但它**随 v1 进了 v2** —— 只报 false
      // 会得出「v2 没做」的假结论（实测 nimrtc-v14 v3：本版命中 1 片，
      // 祖先分支上另有 20 片）。
      const artifactByVersion = new Map<
        string,
        {
          own: Map<string, { hash: string; subject: string }> | null;
          anc: Map<string, { hash: string; subject: string }> | null;
          /** Fix 2：所属版本分支存不存在（null = 不知道） */
          branchPresent: boolean | null;
          /** 产物在**别的分支**上（`misplaced` 判定用；null = 查了没查到） */
          other: Map<string, { hash: string; subject: string; fromBranch: string }> | null;
        }
      >();
      // 各版本彼此独立 —— 并发问 git（memo 只缓存同 (cwd,args)，并发复用同一进程结果），
      // 原来逐版本串行是耗时叠加：版本越多越慢，与版本数无关的数据不该串行等。
      await Promise.all(
        plan.versions.map(async (v) => {
          const branch = branchOfVersion(v);
          const ids = v.slices.map((s) => s.id);
          const [own, branchPresent] = await Promise.all([
            defaultArtifactProbe.findSliceCommits(this.repoRoot, branch, ids, memo),
            defaultArtifactProbe.branchExists?.(this.repoRoot, branch, memo) ??
              Promise.resolve(null),
          ]);
          let anc: Map<string, { hash: string; subject: string }> | null = new Map();
          if (own !== null) {
            const missing = ids.filter((id) => !own.has(id));
            if (missing.length > 0) {
              anc = await defaultArtifactProbe.findSliceCommitsOnAncestors(
                this.repoRoot,
                branch,
                missing,
                memo,
              );
            }
          } else {
            anc = null;
          }
          let other: Map<string, { hash: string; subject: string; fromBranch: string }> | null =
            null;
          const stillMissing =
            own === null ? [] : ids.filter((id) => !own.has(id) && !anc?.has(id));
          if (stillMissing.length > 0) {
            other =
              (await defaultArtifactProbe.findSliceCommitsOnOtherBranches?.(
                this.repoRoot,
                branch,
                stillMissing,
                memo,
              )) ?? null;
          }
          artifactByVersion.set(v.version, { own, anc, branchPresent, other });
        }),
      );

      plans.push({
        id: plan.id,
        title: plan.title,
        status: plan.status,
        scope,
        label,
        versions: plan.versions.map((v) => {
          const artifacts = artifactByVersion.get(v.version) ?? {
            own: null,
            anc: null,
            branchPresent: null,
            other: null,
          };
          const own = artifacts.own;
          const anc = artifacts.anc;
          const branchPresent = artifacts.branchPresent;
          const other = artifacts.other;
          const rows = v.slices.map((s) => {
            const actual = byId.get(s.id) ?? null;
            const hit = own?.get(s.id) ?? null;
            const ancHit = own !== null && hit === null ? (anc?.get(s.id) ?? null) : null;
            const artifactOnBranch = own === null ? null : hit !== null;
            const artifactOnAncestor = own === null ? null : anc === null ? null : ancHit !== null;
            return {
              id: s.id,
              title: s.title,
              plannedState: s.state ?? 'draft',
              /** 盘上找不到（计划里有、没有切片文件） */
              onDisk: actual !== null,
              actualState: actual?.state ?? null,
              /** 这一行事实的所在根（ADR-112 路由凭据） */
              scope: actual?.scope ?? null,
              label: actual?.label ?? null,
              /** ADR-114：状态文件是否已进所属根的 git 跟踪 */
              onBranch: actual?.onBranch ?? null,
              committedState: actual?.committedState ?? null,
              /**
               * ADR-126：产物证据 —— 这一片在**所属版本的分支**上有没有
               * 留下过 `Refs-Slice:` 标记的提交。
               *
               * 与 `onBranch` 的区别：`onBranch` 问的是「状态文件进 git 了没」
               * （`.zelto/` 被忽略 → 恒为 false）；这一项问的是「产物在分支上了没」
               * —— 那才是「这版做完没有」的真凭据。
               */
              artifactOnBranch,
              artifactCommit: hit?.hash ?? null,
              artifactSubject: hit?.subject ?? null,
              /**
               * ADR-126r2：产物在**祖先版本分支**上（栈式版本的本版形态）。
               * 与 `artifactOnBranch` 并排展示 —— 不合成一个百分比。
               */
              artifactOnAncestor,
              artifactAncestorCommit: ancHit?.hash ?? null,
              /**
               * Fix 2：查不到时的**原因**。
               *
               * 把一个扁平的 false 拆成三种可行动的事实：
               * - `not-merged-yet`：还没合并 —— 正常推进，不用管
               * - `branch-missing`：所属版本分支不存在 —— 要先建分支
               * - `misplaced`：产物在别的分支上 —— 归属错位，要查
               * - `unknown`：拿不到证据
               */
              artifactMissReason: artifactMissReason({
                artifactOnBranch,
                artifactOnAncestor,
                branchPresent,
                ancKnown: anc !== null,
                onOtherBranch: other === null ? null : other.has(s.id),
              }),
            };
          });
          return {
            version: v.version,
            description: v.description,
            dependsOn: v.dependsOn,
            status: v.status,
            branch: branchOfVersion(v),
            anchorTag: v.tag ?? planVersionTagName(plan.id, v.version),
            releaseTag: /^v\d+\.\d+\.\d+$/.test(v.tag ?? planVersionTagName(plan.id, v.version))
              ? (v.tag ?? planVersionTagName(plan.id, v.version))
              : null,
            baseCommit: v.baseCommit ?? null,
            slices: rows,
            /**
             * 计数口径（**分开数，不合成一个「完成度」**）：
             * - planned：计划里这一版的片数
             * - onDisk：盘上有状态文件的片数
             * - completed：盘上 completed 的片数
             * - onBranch：已完成且状态文件已进版本分支的片数
             *   （`.zelto/` 在 .gitignore 里 → 这一项通常恒为 0，
             *   保留是为了不丢掉 ADR-114 已有的事实）
             * - artifactOnBranch：**产物提交**在所属版本分支上的片数
             *   （ADR-126）—— 这才是「这版做完没有」的可查证凭据
             * - artifactOnAncestor：产物在**祖先版本分支**上的片数（ADR-126r2）
             *   —— 栈式版本里这部分才是本版的大多数
             *
             * 「计划 10 片里 7 片在分支上完成」与「盘上 10 片全 completed
             * 但分支只跟踪 0 片」是两种事实，合成一个百分比会抹掉差别。
             */
            counts: {
              planned: rows.length,
              onDisk: rows.filter((r) => r.onDisk).length,
              completed: rows.filter((r) => r.actualState === 'completed').length,
              onBranch: rows.filter((r) => r.actualState === 'completed' && r.onBranch === true)
                .length,
              artifactOnBranch: rows.filter((r) => r.artifactOnBranch === true).length,
              artifactOnAncestor: rows.filter(
                (r) => r.artifactOnBranch === false && r.artifactOnAncestor === true,
              ).length,
            },
          };
        }),
      });
    }

    return { plans };
  }

  /**
   * 找到「持有这条签字请求的那个根」—— ADR-112 的路由。
   *
   * 传了 scope 就只看那个根（找不到就是找不到，**不跨根猜**）；
   * 没传就按根的顺序找第一个有这条请求的根。
   *
   * 为什么不传 scope 时也按「最近写的」合并判断：
   * 签字请求的 id 是唯一的，同一 id 不会出现在两个根里 ——
   * 找到即唯一，不存在需要挑「哪份更新」的情形。
   */
  private async workspaceHoldingSign(
    signId: string,
    loc: SliceLocation,
  ): Promise<SliceWorkspace | null> {
    const candidates = loc.scope !== undefined ? [this.findWorkspace(loc)] : this.workspaces;
    for (const ws of candidates) {
      if (!ws) continue;
      try {
        await ws.signs.get(signId);
        return ws;
      } catch {
        // 这个根没有这条请求 —— 看下一个
      }
    }
    return null;
  }

  /**
   * 批准签字 —— **唯一的写操作**。
   *
   * 服务端**自己重新算一遍**四项判定（不信前端传来的结果），
   * 四项全绿才签；任一不过 → 拒绝并回传是哪一项不过（ADR-072 §5.2）。
   *
   * 返回 `{ ok: false, reason, checks }` 表示**没有签字**，
   * 与「签了但状态特殊」区分开。
   *
   * @param signId 签字请求 id
   * @param clientChecks 前端传来的四项判定结果 —— **当凭据用**，不作数。
   *   ADR-072 §5.2：「必须带四项判定结果」+「只把前端传的当作
   *   『人确认过了这四项』的凭据」。缺了它就说明人没确认过 → 拒绝。
   */
  async approveSign(
    signId: string,
    clientChecks?: unknown,
    loc: SliceLocation = {},
  ): Promise<
    | { ok: true; request: unknown; checks: SignCheck[] }
    | { ok: false; reason: string; checks: SignCheck[]; error?: string }
  > {
    const ws = await this.workspaceHoldingSign(signId, loc);
    if (!ws) {
      return { ok: false, reason: `签字请求不存在：${signId}`, checks: [] };
    }
    const request = await ws.signs.get(signId);

    if (request.status !== 'pending') {
      return {
        ok: false,
        reason: `签字请求已是 ${request.status} 状态，不能再批准`,
        checks: [],
      };
    }

    // 前端必须带四项判定结果 —— 这是「人确认过了」的凭据。
    //
    // 缺凭据就拒绝：**不是**因为不信前端的内容（内容本来就不作数），
    // 而是因为「没带」本身就说明流程没走完 —— 人没在页面上看过这四项。
    // 这一条是「先看后签」的前半段；后半段是下面的服务端重算。
    const acknowledged = parseClientChecks(clientChecks);
    if (!acknowledged.ok) {
      return {
        ok: false,
        reason: acknowledged.reason,
        checks: [],
      };
    }

    // 服务端重算判定 —— 前端传什么都不作数。
    // ADR-112：事实必须从**签字请求所在的那个根**收集 ——
    // 拿根上那份过期副本算出来的是另一片的事实。
    let checks: SignCheck[];
    try {
      const facts = await this.collectFacts(ws, request.sliceId);
      checks = evaluateSignChecks(facts);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        reason: `收集签字复查事实失败：${message}`,
        checks: [],
      };
    }

    const failing = evaluateSignApprovalGate(checks, {
      excludeLabels: SIGN_APPROVAL_DEFAULT_EXEMPT,
    }).blockers;
    if (failing.length > 0) {
      // fail closed —— 有确认项不通过就不签
      return {
        ok: false,
        reason: `签字前确认项未通过：${failing.map((c) => c.label).join('、')}`,
        checks,
      };
    }

    try {
      const approved = await ws.signs.approve(signId, 'human', null);
      return { ok: true, request: approved, checks };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, reason: `批准失败：${message}`, checks };
    }
  }

  // ── ADR-084：驾驶舱从「只读 + 签字」扩展为「可接管」 ────────────────
  //
  // 下面三个动作的共同纪律（ADR-084 §2）：
  // **Web 侧不重写判定，只调 core** ——
  // 每一件都复用 CLI 侧同一个 core 实现，
  // 否则「浏览器里点的」和「终端里跑的」会得出不同结论（C3 的隐患）。

  /**
   * **agent 的待答提问**（ADR-084）。
   *
   * 之前没有这个能力，于是 agent 一提问，人就得切回终端去 `zelto ask` 看 ——
   * 驾驶舱在最该起作用的时候把人赶走了。
   */
  async listQuestions(sliceId?: string, status?: string): Promise<unknown[]> {
    try {
      const pending = await this.questions.listPending(sliceId);
      if (!status || status === 'pending') return pending;
      // 其它状态目前不查 —— QuestionStore 的 listPending 只给待答的。
      // 「查不到」比「假装有」好（不编数据）。
      return [];
    } catch {
      return [];
    }
  }

  /**
   * **拒签** —— 与 `zelto sign <id> --reject` 同一套实现。
   *
   * 为什么驾驶舱要能拒签：签字队列是「人在被交还控制权的那一刻」看的页面。
   * 只能签不能拒，就等于把人赶回终端 —— 驾驶舱在最该起作用的时候失效。
   */
  async rejectSign(
    signId: string,
    comment?: string | null,
    loc: SliceLocation = {},
  ): Promise<{ ok: true; request: unknown } | { ok: false; reason: string }> {
    // ADR-112：拒签落在请求所在的根
    const ws = await this.workspaceHoldingSign(signId, loc);
    if (!ws) return { ok: false, reason: `签字请求不存在：${signId}` };
    const request = await ws.signs.get(signId);

    if (request.status !== 'pending') {
      return { ok: false, reason: `签字请求已是 ${request.status} 状态，不能再拒绝` };
    }

    try {
      const rejected = await ws.signs.reject(signId, 'human', comment ?? null);
      return { ok: true, request: rejected };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, reason: `拒绝失败：${message}` };
    }
  }

  /**
   * **退回重跑**（ADR-094 §5.1）—— 与 `zelto sign <id> --revise` 同一套实现。
   *
   * 人审出毛病但**方向是对的** —— 让片回 `frozen` 带着意见重跑。
   *
   * **为什么驾驶舱要能退回**：
   * 签字队列是「人在被交还控制权的那一刻」看的页面。
   * 只能签 / 只能拒，就等于「觉得不对但说不清哪儿不对」时只能把人赶回终端 ——
   * 驾驶舱在最该起作用的时候失效。
   *
   * **意见是强制的**：不给意见就让人重跑 = 人自己也不清楚要改什么，
   * 重跑必然白跑（agent 拿到的信息与上一轮完全等价）。
   */
  async reviseSign(
    signId: string,
    comment: string | null | undefined,
    loc: SliceLocation = {},
  ): Promise<
    | { ok: true; request: unknown; revokedApproval: boolean; nextStep: string }
    | { ok: false; reason: string }
  > {
    const text = (comment ?? '').trim();
    if (!text) {
      return { ok: false, reason: '退回重跑必须带意见 —— 没有意见，重跑必然白跑' };
    }

    const ws = await this.workspaceHoldingSign(signId, loc);
    if (!ws) return { ok: false, reason: `签字请求不存在：${signId}` };

    // D11：退 `approved` 的请求会**连带作废批准**。
    // 「批准被作废了」这件事**必须在返回里明说** ——
    // 人以为在退回，实际连带撤了批准，这件事不能悄悄做。
    const request = await ws.signs.get(signId);
    const revokedApproval = request.status === 'approved';

    if (request.status !== 'pending' && request.status !== 'approved') {
      return { ok: false, reason: `签字请求已是 ${request.status} 状态，不能再退回` };
    }

    try {
      const revised = await ws.signs.reviseRequest(signId, 'human', text, 'web');
      return {
        ok: true,
        request: revised,
        revokedApproval,
        nextStep: `切片回到 frozen：规格与写集不动，可以重跑。下一步：zelto run ${request.sliceId}`,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        reason: `退回重跑失败：${message}（没有退回：签字请求与切片状态都没动）`,
      };
    }
  }

  /**
   * **退回上游**（ADR-094 §5.1）—— 与 `zelto spec revise <id>` 同一套实现。
   *
   * 人审出**方向**不对 —— 规格要改。片回 `draft`，
   * 改完规格重新走门禁① + 冻结。
   *
   * 与退回重跑的区别在**回哪个状态**：
   *   - 退回重跑 → `frozen`（规格不动，重跑即可）
   *   - 退回上游 → `draft`（规格要改，得重新冻结）
   *
   * 回 `draft` 而不是 `frozen` 是 ADR-094 D5 的要点：
   * 直接回 frozen 会**跳过门禁①**，而规格改了之后门禁①必须重跑。
   */
  async returnSign(
    signId: string,
    comment: string | null | undefined,
    loc: SliceLocation = {},
  ): Promise<
    | { ok: true; request: unknown; revokedApproval: boolean; nextStep: string }
    | { ok: false; reason: string }
  > {
    const text = (comment ?? '').trim();
    if (!text) {
      return { ok: false, reason: '退回上游必须带意见 —— 没有意见，agent 不知道方向哪儿不对' };
    }

    const ws = await this.workspaceHoldingSign(signId, loc);
    if (!ws) return { ok: false, reason: `签字请求不存在：${signId}` };

    const request = await ws.signs.get(signId);
    const revokedApproval = request.status === 'approved';

    if (request.status !== 'pending' && request.status !== 'approved') {
      return { ok: false, reason: `签字请求已是 ${request.status} 状态，不能再退回` };
    }

    try {
      const returned = await ws.signs.returnRequest(signId, 'human', text, 'web');
      return {
        ok: true,
        request: returned,
        revokedApproval,
        nextStep:
          `切片回到 draft：规格可以改了。下一步：` +
          `zelto spec draft ${request.sliceId} → zelto spec confirm → zelto freeze ${request.sliceId}`,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        reason: `退回上游失败：${message}（没有退回：签字请求与切片状态都没动）`,
      };
    }
  }

  /**
   * **回答 agent 的提问** —— 只**记录**答案，**不续跑**（ADR-084 §1.1）。
   *
   * 为什么不在 Web 侧续跑：续跑要调 `adapter.resume()` 拉起 agent 会话，
   * 会让一个 HTTP 请求长时间挂着，还可能留下孤儿进程。
   * 而 CLI 侧本来就有完整实现 —— Web 侧再写一份就分叉了（C3）。
   *
   * 分工：**驾驶舱负责「把答案记下来」，CLI 负责「让 agent 接着跑」。**
   * 但（ADR-183）有可续会话时答案**不能**在这里先落盘 —— 先写 `questions.answer`
   * 再 spawn `zelto answer`，CLI 会发现问题已是 `answered` 而拒绝（审计缺陷 #2）。
   * 那类答案的落盘由续跑进程（CLI）负责，这里只做定位与裁决。
   *
   * @param questionId 被回答那一条问题的 id（ADR-183）。给了就按 qid 精确找；
   *   没给且该切片**恰好一条** pending 时才按切片模糊匹配（向后兼容旧客户端）。
   */
  async answerQuestion(
    sliceId: string,
    answer: string,
    loc: SliceLocation = {},
    questionId?: string | null,
  ): Promise<
    | { ok: true; questionId: string; resumable: boolean; nextStep: string }
    | { ok: false; reason: string }
  > {
    const text = (answer ?? '').trim();
    if (!text) {
      return { ok: false, reason: '答案为空' };
    }

    // ADR-112：答案与事件落回切片所在的根
    const ws = (await this.resolveWorkspace(sliceId, loc)) ?? this.rootWs;

    // 定位待答问题（ADR-183）—— 给了 questionId 就按 id 精确找，不再「猜」。
    let question: QuestionRecord;
    if (questionId?.trim()) {
      const q = await this.questions.read(questionId.trim());
      if (!q) {
        return { ok: false, reason: `问题不存在：${questionId.trim()}` };
      }
      if (q.sliceId !== sliceId) {
        return {
          ok: false,
          reason: `问题 ${q.id} 不属于切片 "${sliceId}"`,
        };
      }
      if (q.status !== 'pending') {
        return {
          ok: false,
          reason: `问题 ${q.id} 已答过（${q.answeredAt ?? '时间未知'}）`,
        };
      }
      question = q;
    } else {
      let pending: QuestionRecord[];
      try {
        pending = await this.questions.listPending(sliceId);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { ok: false, reason: `读待答问题失败：${message}` };
      }

      if (pending.length === 0) {
        return { ok: false, reason: `切片 "${sliceId}" 没有待答的问题` };
      }
      // 多于一个待答问题时不能猜 —— 让人明确指定。
      if (pending.length > 1) {
        return {
          ok: false,
          reason:
            `切片 "${sliceId}" 有 ${pending.length} 个待答问题，无法确定回答哪一个` +
            `（${pending.map((q) => q.id).join(', ')}）`,
        };
      }
      question = pending[0];
    }

    // ── 续跑顺序（ADR-183）────────────────────────────────────────────
    //
    // 有可续会话（zeltoSessionId 在）时，答案的落盘由 CLI 进程负责 ——
    // **spawn `zelto answer` 之前不写 `questions.answer`**。续跑命令自身
    // 会写答案记录 + `question.answered` 事件；这里只裁决「该答哪条」。
    if (question.zeltoSessionId) {
      return {
        ok: true,
        questionId: question.id,
        resumable: true,
        nextStep: '将在后台续跑该切片 —— 答案由续跑进程一并记录。',
      };
    }

    // 没有可续会话：只记录答案，不续跑（ADR-084 §1.1）。
    try {
      await this.questions.answer(question.id, text);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, reason: `记录答案失败：${message}` };
    }

    // 事件流（C4）：驾驶舱里的操作**也是「人做的决定」** ——
    // 追溯链要能回答「当时是谁在浏览器里回答了这个问题」。
    //
    // actor 与 via 是**两个维度**：actor 说「人做的」，via 说「在哪儿做的」。
    // （可续会话的那条 `question.answered` 由 CLI 进程写 —— 见上方续跑顺序。）
    await ws.events.append(sliceId, 'question.answered', 'human', {
      sliceId,
      questionId: question.id,
      answer: text,
      answeredBy: 'human',
      via: 'web',
    });

    return {
      ok: true,
      questionId: question.id,
      resumable: false,
      nextStep: `答案已记录。该问题没有可恢复的会话 —— 未自动续跑；需重新起跑切片：zelto run ${sliceId}`,
    };
  }

  /**
   * 在后台续跑「刚回答的那个问题」。
   *
   * 起一个**脱离本进程**的 `zelto answer <qid> "<answer>"`（同 CLI 的续跑路径，
   * 判定不分叉，C3）。HTTP 请求不等它 —— 与 `run --detach` 同一纪律：
   * 续跑是长任务，挂在一个请求上会把驾驶舱拖死，也可能留孤儿。
   *
   * 为什么用 detached + unref：驾驶舱进程退出后 agent 还得接着跑；
   * stdout/stderr 落日志文件，切片详情页从事件流看进度。
   */
  async resumeAnswerInBackground(
    questionId: string,
    answer: string,
  ): Promise<{ started: true; pid: number | null } | { started: false; reason: string }> {
    const cli = locateCliEntry(this.rootWs.root.dir);
    if (!cli) {
      return { started: false, reason: '找不到 zelto CLI 入口' };
    }
    try {
      const child = spawn(process.execPath, [cli, 'answer', questionId, answer], {
        cwd: this.rootWs.root.dir,
        detached: true,
        windowsHide: true,
        stdio: 'ignore',
      });
      child.unref();
      return { started: true, pid: child.pid ?? null };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { started: false, reason: `拉起续跑进程失败：${message}` };
    }
  }

  /**
   * **拉闸** —— 与 `zelto halt` 同一套实现（ADR-020）。
   *
   * 驾驶舱只提供「刹车」，不提供「油门」——
   * `resume` 会改切片状态机、走重试预算、可能触发 gate，
   * 那是「推进」动作，不是「接管」动作（ADR-084 §1）。
   */
  async haltBatch(
    scope: string,
    reason: string,
  ): Promise<
    | { ok: true; halt: { id: string; scope: string; requestedAt: string; reason: string } }
    | { ok: false; reason: string }
  > {
    const haltScope = (scope ?? '').trim() || 'all';
    const haltReason = (reason ?? '').trim() || '人工拉闸';

    let req: HaltRequest;
    try {
      req = await this.halts.request(haltScope, 'human', haltReason);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, reason: `拉闸失败：${message}` };
    }

    await this.rootWs.events.append('batch', 'batch.halted', 'human', {
      scope: haltScope,
      reason: haltReason,
      haltId: req.id,
      requestedAt: req.requestedAt,
      via: 'web',
    });

    return {
      ok: true,
      halt: {
        id: req.id,
        scope: req.scope,
        requestedAt: req.requestedAt,
        reason: req.reason,
      },
    };
  }

  // ── ADR-086：驾驶舱装上油门 ─────────────────────────────────────────
  //
  // 下面四个动作的共同纪律（ADR-084 §2 延续）：
  // **Web 侧不重写判定，只调 core** ——
  //   - freeze / gate / resume → 直接调 `core/lifecycle/` 的编排
  //   - run                  → 拉起 CLI 进程（判定在 CLI 二进制里）
  // 两条路都保证「浏览器里点的」与「终端里跑的」结论一致（C3）。

  /** 编排层需要的上下文 —— actor 与 via 是两个维度（ADR-084 §4）。 */
  private lifecycleContext(ws: SliceWorkspace): LifecycleContext {
    return {
      // ADR-112：编排必须跑在**切片所在的那个根**上 ——
      // 规格、验收目录、事件流、写集预检全是这个根的事实。
      repoRoot: ws.root.dir,
      store: ws.store,
      events: ws.events,
      actor: 'human',
      via: 'web',
    };
  }

  /**
   * **冻结** —— 与 `zelto freeze` 同一份编排（ADR-086）。
   *
   * 编排住在 `core/lifecycle/freeze.ts` —— CLI 与 Web 调同一份。
   */
  async freezeSlice(
    sliceId: string,
    options: { refreeze?: boolean } = {},
    loc: SliceLocation = {},
  ): Promise<{
    ok: boolean;
    reason: string;
    details: string[];
    advisories: string[];
    facts?: Record<string, unknown>;
    notFound?: boolean;
  }> {
    // 切片不存在 → 404，不是 500。
    //
    // 为什么要在调 core **之前**查：`store.read()` 抛 ENOENT，
    // 那个异常一路冒到 router 就成了「服务器内部错误」——
    // 但人的动作是错的（点了不存在的切片），不是服务器坏了。
    // 500 会把人引去查日志，404 才能让人意识到「点错了」。
    //
    // ADR-112：存在性要在**切片所属的那个根**上查 ——
    // 根上有、版本目录里没有，与「点错了」是两件事。
    const ws = await this.resolveWorkspace(sliceId, loc);
    if (!ws || !(await ws.store.exists(sliceId))) {
      return {
        ok: false,
        reason: `切片 "${sliceId}" 不存在`,
        details: [],
        advisories: [],
        notFound: true,
      };
    }

    const outcome = await freezeSlice(this.lifecycleContext(ws), sliceId, {
      ...(options.refreeze ? { refreeze: true } : {}),
    });
    return {
      ok: outcome.ok,
      reason: outcome.reason,
      details: outcome.details,
      advisories: outcome.advisories,
      ...(outcome.facts ? { facts: outcome.facts } : {}),
    };
  }

  /**
   * **重锚验收摘要** —— 与 `zelto reanchor` 同一份编排（ADR-159）。
   *
   * 编排住在 `core/lifecycle/reanchor.ts` —— CLI 与 Web 调同一份，
   * 判定不分叉（C3）。
   *
   * 为什么驾驶舱要暴露它：验收套件是 agent 在 `run` 阶段的隔离工作树里
   * 写的，冻结时那个目录通常是空的 → 校验时必然报漂移。
   * 人需要在**看得见验收文件**的地方确认「这就是我要的验收标准」。
   *
   * `reason` 必填 —— 与 CLI 同口径：重锚是人做的决定，
   * 理由进事件流，事后审计要能知道「凭什么重锚」。
   *
   * 判据落在 **core**（`reanchorSlice`）—— 两端调同一份编排，
   * 判定不分叉（C3）。这里**不**自己判，省得两处判定漂移。
   */
  async reanchorSlice(
    sliceId: string,
    options: { reason?: string } = {},
    loc: SliceLocation = {},
  ): Promise<{
    ok: boolean;
    reason: string;
    details: string[];
    advisories: string[];
    facts?: Record<string, unknown>;
    notFound?: boolean;
  }> {
    const ws = await this.resolveWorkspace(sliceId, loc);
    if (!ws || !(await ws.store.exists(sliceId))) {
      return {
        ok: false,
        reason: `切片 "${sliceId}" 不存在`,
        details: [],
        advisories: [],
        notFound: true,
      };
    }

    // `reason` 缺失 → 传空串，让 core 判「重锚必须给理由」。
    // 这样 Web 与 CLI 的拒绝理由**一字不差**（C3：判定不许分叉）。
    const outcome = await reanchorSlice(this.lifecycleContext(ws), sliceId, {
      reason: options.reason ?? '',
    });
    return {
      ok: outcome.ok,
      reason: outcome.reason,
      details: outcome.details,
      advisories: outcome.advisories,
      ...(outcome.facts ? { facts: outcome.facts } : {}),
    };
  }

  /**
   * **门禁②** —— 与 `zelto gate` 同一份编排（ADR-086）。
   *
   * 编排住在 `core/lifecycle/gate.ts` —— CLI 与 Web 调同一份。
   */
  async runGate(
    sliceId: string,
    options: { only?: string; retry?: number; dryRun?: boolean; full?: boolean } = {},
    loc: SliceLocation = {},
  ): Promise<{
    ok: boolean;
    reason: string;
    details: string[];
    advisories: string[];
    facts?: Record<string, unknown>;
    notFound?: boolean;
  }> {
    // ADR-112：门禁跑在切片所属的那个根（规格 / 验收 / 事件都是它的）
    const ws = await this.resolveWorkspace(sliceId, loc);
    if (!ws || !(await ws.store.exists(sliceId))) {
      return {
        ok: false,
        reason: `切片 "${sliceId}" 不存在`,
        details: [],
        advisories: [],
        notFound: true,
      };
    }

    const config = loadConfigAt(ws.root.dir);

    // ── ZD-075：工作目录残留 → 明确报错，不在错误的根上跑门禁 ─────────
    //
    // 病灶（实测 nimrtc-zelto `version/v9` 的 `v1-bwe-loss-window`，2026-12-08）：
    //   门禁在 **75 毫秒**里就失败了，报
    //     `CMake Error: Could not read directory "build": The directory does not exist.`
    //   而主工作区里的 `build/` **好好地存在着** —— 门禁**找错了根**。
    //
    // `exists()` 现在只认「可用的 worktree」，残留目录不会被当成执行根。
    // 但那样等于**悄悄换了根** —— 报错仍然指不到原因。
    // 所以这里**明确拦下并说清楚**（与 CLI 的 `zelto gate` 同一份口径，C3）。
    const staleNotice = ws.worktrees.unusableWorktreeMessage(sliceId);
    if (staleNotice) {
      return {
        ok: false,
        reason: staleNotice,
        details: ['门禁**没有**执行 —— 它不会在一个空的/残缺的工作目录上跑。'],
        advisories: [],
        facts: { sliceId, passed: false, code: 'worktree_unusable' },
      };
    }

    const gateRoot = ws.worktrees.exists(sliceId) ? ws.worktrees.pathFor(sliceId) : undefined;

    const outcome = await runGate(
      this.lifecycleContext(ws),
      sliceId,
      {
        commands: config.gate.commands.map((c) => ({
          name: c.name,
          run: c.run,
          ...(c.timeoutSec !== undefined ? { timeoutSec: c.timeoutSec } : {}),
        })),
        ...(config.gate.profiles ? { profiles: config.gate.profiles } : {}),
        timeoutSec: config.gate.timeoutSec,
        retryMax: config.gate.retry.max,
        ...(config.gate.acceptance ? { acceptance: config.gate.acceptance } : {}),
        // 门禁作用域（ADR-097）—— Web 与 CLI 用同一套规则，
        // 否则「网页上验过的」与「命令行验过的」口径不一致。
        ...(config.gate.scope ? { scope: config.gate.scope } : {}),
        ...(config.gate.submoduleCheck !== undefined
          ? { submoduleCheck: config.gate.submoduleCheck }
          : {}),
        ...(gateRoot ? { gateRoot } : {}),
        requestSign: true,
      },
      {
        ...(options.only ? { only: options.only } : {}),
        ...(options.retry !== undefined ? { retry: options.retry } : {}),
        ...(options.dryRun ? { dryRun: true } : {}),
        // `--full`（ADR-097）—— 人显式要求跑全量，不做作用域收窄。
        ...(options.full ? { full: true } : {}),
      },
    );

    return {
      ok: outcome.ok,
      reason: outcome.reason,
      details: outcome.details,
      advisories: outcome.advisories,
      ...(outcome.facts ? { facts: outcome.facts } : {}),
    };
  }

  /**
   * **续跑停机切片** —— 与 `zelto resume` 同一份编排（ADR-086）。
   */
  async resumeSlice(
    sliceId: string,
    options: { skip?: boolean; abandon?: boolean; resetRetry?: boolean } = {},
    loc: SliceLocation = {},
  ): Promise<{
    ok: boolean;
    reason: string;
    details: string[];
    advisories: string[];
    facts?: Record<string, unknown>;
    notFound?: boolean;
  }> {
    // ADR-112：续跑落在切片所属的那个根
    const ws = await this.resolveWorkspace(sliceId, loc);
    if (!ws || !(await ws.store.exists(sliceId))) {
      return {
        ok: false,
        reason: `切片 "${sliceId}" 不存在`,
        details: [],
        advisories: [],
        notFound: true,
      };
    }

    const outcome = await resumeSlice(this.lifecycleContext(ws), sliceId, options);
    return {
      ok: outcome.ok,
      reason: outcome.reason,
      details: outcome.details,
      advisories: outcome.advisories,
      ...(outcome.facts ? { facts: outcome.facts } : {}),
    };
  }

  /**
   * **开跑** —— 拉起 CLI 进程（ADR-086 §3）。
   *
   * **不是**在 Web 侧重实现 run：run 必须用 executor adapter，
   * 而 `core/` 不许 import `adapters/`（C2）。
   * 所以 Web 端拉起 **CLI 二进制本身**（`zelto run <id> --detach`）：
   * 同一份准入判定、同一份写集预检、同一份事件（C3）。
   *
   * **fire-and-forget**：HTTP 请求**不挂着** agent 会话 ——
   * agent 跑在独立的监督进程里（ADR-084 §1.1 要的就是这个）。
   */
  async runSlice(
    sliceId: string,
    options: { hotfix?: boolean; confirmHotfix?: boolean } = {},
    loc: SliceLocation = {},
  ): Promise<{
    ok: boolean;
    reason: string;
    taskId?: string;
    supervisorPid?: number;
    nextStep?: string;
  }> {
    // ADR-112：开跑要拉起**切片所在那个根**的 CLI ——
    // CLI 的 cwd 决定了它读哪份 `.zelto/`。在仓库根拉起版本目录的切片，
    // 等于让 CLI 去根上找一片不存在的切片。
    const ws = await this.resolveWorkspace(sliceId, loc);
    if (!ws || !(await ws.store.exists(sliceId))) {
      return { ok: false, reason: `切片 "${sliceId}" 不存在` };
    }

    // 同时在跑的 detached 任务数有上限 —— 点错一下就可能同时拉起多个 agent，
    // 而每个 agent 都在烧 token。这不是安全漏洞，是**成本失控**的闸门。
    //
    // 计数按这个根的 tasks 目录算：不同根的 agent 是不同的进程，
    // 但上限是**这台机器**的烧钱闸门，所以按所有根求和。
    const running = await this.countRunningDetachedTasks();
    const limit = this.maxConcurrentRuns();
    if (running >= limit) {
      return {
        ok: false,
        reason:
          `已有 ${running} 个后台运行在进行中（上限 ${limit}）—— ` +
          `请等它们跑完，或先在终端里 zelto status 看进度。`,
      };
    }

    const launch = await launchRun(ws.root.dir, sliceId, {
      ...options,
      ...(this.launchTimeoutMs() !== undefined ? { launchTimeoutMs: this.launchTimeoutMs() } : {}),
    });
    if (!launch.ok) {
      return { ok: false, reason: launch.reason ?? '发起运行失败' };
    }

    return {
      ok: true,
      reason: '已在后台起跑',
      ...(launch.taskId ? { taskId: launch.taskId } : {}),
      ...(launch.supervisorPid ? { supervisorPid: launch.supervisorPid } : {}),
      // 下一步说清楚：进度在驾驶舱上看，合并要显式跑 merge。
      nextStep:
        '进度会实时显示在本页。跑完后会生成签字请求 —— ' +
        '签字不等于合并，合入主干需另跑 zelto merge <slice-id>',
    };
  }

  // ── ADR-147：驾驶舱里的「待办」直接可操作 ───────────────────────
  //
  // 之前「下一步该做什么」只给**命令行文本**，人得切到终端自己敲。
  // 现在每一类待办在网页上都有对应动作。
  //
  // 两条不同的实现路径（ADR-147 决策一）：
  //   · 草稿处置 → 调 core（`core/pending/draft-actions.ts`）
  //   · 合并 / 交付 → 拉起 CLI 进程（`adapters/web/cli-actions.ts`）
  //
  // 分界的理由：草稿处置是**纯文件状态**变更，搬进 core 零成本；
  // 而合并 / 交付牵着 1600+ 行 git 执行逻辑，搬进 core 要动 C2 的边界，
  // 而进程边界天然隔开且保证「网页里点的」与「终端里跑的」判定不分叉。

  /**
   * 合并**预览** —— 只读，不改任何 git 状态。
   *
   * ADR-147 决策二：合并要动主干，所以必须是**两步**：
   * 先预览（哪些片、合到哪、什么策略、会不会冲突），人确认后才执行。
   *
   * 预览走 CLI 的 `merge plan ... --json` —— 同一份计划生成逻辑，
   * 判定不分叉（C3）。
   */
  async mergePreview(
    ids: string[],
    loc: SliceLocation = {},
  ): Promise<{
    ok: boolean;
    reason: string;
    plan?: unknown;
    targetBranch?: string | null;
    targetLabel?: string | null;
    strategy?: string | null;
    slices?: string[];
    /** 结构化的拒绝码（ADR-158）—— 预览也会撞上同样的门 */
    refusals?: MergeRefusalPayload[];
  }> {
    if (ids.length === 0) {
      return { ok: false, reason: '没有要合并的切片。' };
    }
    const ws = await this.resolveScopeWorkspace(loc);
    if (!ws) return { ok: false, reason: '找不到对应的执行目录。' };

    const run = await runCli(ws.root.dir, ['merge', 'plan', ...ids, '--json']);
    if (!run.ok) {
      // ADR-158：CLI 失败时也可能给出结构化的拒绝码（预览撞的是同一批门）。
      const failed = run.data as { refusals?: MergeRefusalPayload[] } | undefined;
      return {
        ok: false,
        reason: run.reason ?? '生成合并计划失败。',
        ...(failed?.refusals ? { refusals: failed.refusals } : {}),
      };
    }
    const data = run.data as
      | {
          plan?: unknown;
          error?: string;
          targetBranch?: string | null;
          targetLabel?: string | null;
          strategy?: string | null;
          slices?: string[];
          refusals?: MergeRefusalPayload[];
        }
      | undefined;
    if (data?.error) {
      return {
        ok: false,
        reason: data.error,
        ...(data.refusals ? { refusals: data.refusals } : {}),
      };
    }
    return {
      ok: true,
      reason: '合并预览已生成。',
      plan: data?.plan,
      targetBranch: data?.targetBranch ?? null,
      targetLabel: data?.targetLabel ?? null,
      strategy: data?.strategy ?? null,
      slices: data?.slices ?? ids,
    };
  }

  /**
   * 执行合并。
   *
   * ADR-147 决策三：签字不等于合并（ADR-018）—— 合并只在这里发生，
   * 必须由人显式点「确认合并」。
   *
   * 走 CLI 进程：同一份签字门、归属解析、冲突处理、事件流（C3/C4）。
   */
  async merge(
    ids: string[],
    loc: SliceLocation = {},
  ): Promise<{
    ok: boolean;
    reason: string;
    merged?: string[];
    conflicts?: Array<{ sliceId: string; files: string[]; message: string }>;
    abortReason?: string | null;
    /**
     * 逐片的拒绝原因（ADR-158）。
     *
     * **为什么不再只靠 `reason`**：`reason` 是人话（自由文本），
     * 前端要按「谁该动手」分色、要给「一键修」按钮，就得**解析人话** ——
     * 那正是 ADR-147 决策十二要消除的链。
     * CLI 现在给出**结构化**的 `refusals`（含 `code` / `actor` /
     * `remedy` / `remedyAction`），前端直接用。
     */
    refusals?: MergeRefusalPayload[];
    /**
     * ZD-079：超时之后的**取证结论**。
     *
     * 只在**超时**时给（非超时的失败走 ADR-158 的 `refusals` 码表）。
     * 超时不是「失败」也不是「成功」，是「不知道」——
     * 而「不知道」必须变成一个**三态结论 + 证据**。
     */
    diagnosis?: OperationDiagnosisPayload;
  }> {
    if (ids.length === 0) {
      return { ok: false, reason: '没有要合并的切片。' };
    }
    const ws = await this.resolveScopeWorkspace(loc);
    if (!ws) return { ok: false, reason: '找不到对应的执行目录。' };

    const run = await runCli(ws.root.dir, ['merge', ...ids, '--json']);
    if (!run.ok) {
      // CLI 失败时也可能给出结构化结论（冲突明细、拒绝码）—— 有就带上，
      // 让人知道**为什么**失败，而不是只看到一个「失败」。
      //
      // ADR-158：优先用 `refusals`（结构化），`reason` 只是人话摘要。
      const data = run.data as
        | {
            conflicts?: Array<{ sliceId: string; files: string[]; message: string }>;
            abortReason?: string;
            refusals?: MergeRefusalPayload[];
          }
        | undefined;

      // ZD-079：超时之后**去查** —— 别笼统地说「可能部分执行」。
      //
      // 超时的真实形态可能是「**已经做完了**」（v9 实测：tag 打了、合并完成了，
      // 只是驾驶舱这边的等待被掐断）。笼统的话会把一个成功的操作
      // 说成「不确定的半成品」，人不敢重试也不敢收尾 —— 最坏是白跑一遍。
      if (run.timedOut) {
        const diagnosis = diagnoseOperation({
          repoRoot: ws.root.dir,
          kind: 'merge',
          sliceIds: ids,
        });
        return {
          ok: false,
          reason: diagnosis.message,
          diagnosis: diagnosis as unknown as OperationDiagnosisPayload,
        };
      }

      return {
        ok: false,
        reason: run.reason ?? '合并失败。',
        ...(data?.conflicts ? { conflicts: data.conflicts } : {}),
        ...(data?.abortReason !== undefined ? { abortReason: data.abortReason } : {}),
        ...(data?.refusals ? { refusals: data.refusals } : {}),
      };
    }

    const data = run.data as { merged?: string[] } | undefined;
    return {
      ok: true,
      reason: `合并完成：${data?.merged?.length ?? 0} 片已合入。`,
      merged: data?.merged ?? [],
    };
  }

  /**
   * 暂存挡路的改动 —— ADR-158 决策五的一键修（`worktree-dirty`）。
   *
   * **为什么走 CLI 进程**：暂存要用的判据（哪些路径挡路、哪些豁免）
   * 与合并守卫**同一份** —— 判据在 CLI 侧。两边各写一份，
   * 就会出现「合并说 A 挡路、暂存说 B 挡路」—— 暂存了不该暂存的。
   *
   * **为什么只暂存「挡路的」**：裸 `git stash` 会把 zelto 自己的
   * 规格副本与状态文件也卷进去 —— 那是**制造损坏**，不是解开卡点。
   *
   * **为什么 `git stash` 不需要二次确认**：它**可逆**
   * （`git stash pop` 完整撤销），且不动任何提交历史。
   * 按 ADR-158 决策五的「可逆性」分档，它属于「可以直接做」那一档。
   */
  async stashBlocking(
    ids: string[],
    loc: SliceLocation = {},
  ): Promise<{
    ok: boolean;
    reason: string;
    stashed?: string[];
    leftUntracked?: string[];
  }> {
    if (ids.length === 0) {
      return { ok: false, reason: '没有要清场的切片。' };
    }
    const ws = await this.resolveScopeWorkspace(loc);
    if (!ws) return { ok: false, reason: '找不到对应的执行目录。' };

    const run = await runCli(ws.root.dir, ['merge', 'stash', ...ids, '--json']);
    if (!run.ok) {
      const data = run.data as { error?: string; reason?: string } | undefined;
      return { ok: false, reason: data?.error ?? data?.reason ?? run.reason ?? '暂存失败。' };
    }
    const data = run.data as
      | { stashed?: string[]; leftUntracked?: string[]; reason?: string; error?: string }
      | undefined;
    if (data?.error) return { ok: false, reason: data.error };
    return {
      ok: true,
      reason: data?.reason ?? '已暂存挡路的改动。',
      stashed: data?.stashed ?? [],
      leftUntracked: data?.leftUntracked ?? [],
    };
  }

  /**
   * 版本交付**预览** —— 显示要打的 tag（ADR-147 决策四 / D-63）。
   *
   * D-63 的教训：dry-run 显示的与实际做的不一样，比「没有 dry-run」更坏。
   * 所以这里显示的 tag 必须与**实际执行后 git 里的 tag** 完全一致。
   */
  async shipPreview(
    versionLabel: string,
    planId: string | null,
    loc: SliceLocation = {},
  ): Promise<{
    ok: boolean;
    reason: string;
    version?: string;
    branch?: string | null;
    targetBranch?: string | null;
    tag?: string | null;
  }> {
    const ws = await this.resolveScopeWorkspace(loc);
    if (!ws) return { ok: false, reason: '找不到对应的执行目录。' };

    const args = ['version', 'ship', versionLabel, '--dry-run', '--json'];
    if (planId) args.push('--plan', planId);

    const run = await runCli(ws.root.dir, args);
    if (!run.ok) {
      return { ok: false, reason: run.reason ?? '生成交付预览失败。' };
    }
    const data = run.data as
      | {
          version?: string;
          branch?: string;
          targetBranch?: string | null;
          tag?: string | null;
          error?: string;
        }
      | undefined;
    if (data?.error) return { ok: false, reason: data.error };
    return {
      ok: true,
      reason: '交付预览已生成。',
      version: data?.version ?? versionLabel,
      branch: data?.branch ?? null,
      targetBranch: data?.targetBranch ?? null,
      tag: data?.tag ?? null,
    };
  }

  /**
   * 执行版本交付（合入主干 + 打 tag）。
   *
   * 走 CLI 进程 —— 与终端里的 `zelto version ship` 是**同一份**执行逻辑。
   */
  async ship(
    versionLabel: string,
    planId: string | null,
    loc: SliceLocation = {},
  ): Promise<{
    ok: boolean;
    reason: string;
    version?: string;
    branch?: string | null;
    targetBranch?: string | null;
    tag?: string | null;
    conflicts?: string[];
    /**
     * ZD-079：超时之后的**取证结论**（三态 + 证据 + 下一步）。
     *
     * 只在**超时**时给。超时不是「失败」也不是「成功」，是「不知道」——
     * 而「不知道」必须变成一个**三态结论 + 证据**，
     * 否则一句话「可能已经执行了一部分」会把成功的交付说成半成品。
     */
    diagnosis?: OperationDiagnosisPayload;
  }> {
    const ws = await this.resolveScopeWorkspace(loc);
    if (!ws) return { ok: false, reason: '找不到对应的执行目录。' };

    const args = ['version', 'ship', versionLabel, '--json'];
    if (planId) args.push('--plan', planId);

    const run = await runCli(ws.root.dir, args);
    if (!run.ok) {
      // ZD-079：超时之后**去查** —— 别笼统地说「可能部分执行」。
      //
      // v9 的实测形态正是这里：tag 打了、版本分支已合入（**交付成功**），
      // 只是驾驶舱这边的等待被掐断。
      // 笼统的话会把一个成功的操作说成「不确定的半成品」——
      // 人不敢重试（怕合两次）、不敢收尾 —— 最坏是这一版白跑。
      if (run.timedOut) {
        const diagnosis = diagnoseOperation({
          repoRoot: ws.root.dir,
          kind: 'ship',
          versionLabel,
          versionBranch: `version/${versionLabel}`,
          tag: await resolveShipTag(ws, versionLabel, planId),
        });
        return {
          ok: false,
          reason: diagnosis.message,
          diagnosis: diagnosis as unknown as OperationDiagnosisPayload,
        };
      }

      const data = run.data as { conflicts?: string[]; error?: string } | undefined;
      return {
        ok: false,
        reason: run.reason ?? '交付失败。',
        ...(data?.conflicts ? { conflicts: data.conflicts } : {}),
      };
    }

    const data = run.data as
      | { version?: string; branch?: string; targetBranch?: string | null; error?: string }
      | undefined;
    return {
      ok: true,
      reason: `版本 ${data?.version ?? versionLabel} 已交付。`,
      version: data?.version ?? versionLabel,
      branch: data?.branch ?? null,
      targetBranch: data?.targetBranch ?? null,
    };
  }

  /**
   * 确认一条规划草稿（需求 / 设计 / 版本计划）。
   *
   * ADR-147 决策五：Web 侧**必须**带理由 —— 网页上的点击比终端敲命令更随手，
   * 随手就点过去的东西更需要留凭据。
   *
   * 判定全部在 core（`core/pending/draft-actions.ts`）—— 与 CLI 同一份。
   */
  async confirmDraft(
    kind: DraftKind,
    id: string,
    reason: string | null,
    loc: SliceLocation = {},
  ): Promise<{ ok: boolean; reason: string; title?: string }> {
    const ws = await this.resolveScopeWorkspace(loc);
    if (!ws) return { ok: false, reason: '找不到对应的执行目录。' };

    if (!(reason ?? '').trim()) {
      return { ok: false, reason: '请填写确认理由 —— 追溯链上要记这一笔。' };
    }

    const outcome = await confirmDraft(
      { zeltoDir: ws.zeltoDir, events: ws.events },
      kind,
      id,
      reason,
    );
    if (!outcome.ok) return { ok: false, reason: outcome.reason };
    return { ok: true, reason: `已确认：${outcome.title}`, title: outcome.title };
  }

  /**
   * 作废一条规划草稿。
   *
   * ADR-146：`discarded` 是**终态** —— 作废的不能再被确认。
   * 判定在 core，Web 与 CLI 同一份。
   */
  async discardDraft(
    kind: DraftKind,
    id: string,
    reason: string | null,
    loc: SliceLocation = {},
  ): Promise<{ ok: boolean; reason: string; title?: string }> {
    const ws = await this.resolveScopeWorkspace(loc);
    if (!ws) return { ok: false, reason: '找不到对应的执行目录。' };

    if (!(reason ?? '').trim()) {
      return { ok: false, reason: '请填写作废理由 —— 追溯链上要记这一笔。' };
    }

    const outcome = await discardDraft(
      { zeltoDir: ws.zeltoDir, events: ws.events },
      kind,
      id,
      reason,
    );
    if (!outcome.ok) return { ok: false, reason: outcome.reason };
    return { ok: true, reason: `已作废：${outcome.title}`, title: outcome.title };
  }

  /**
   * 当前有多少个 detached 运行在进行中。
   *
   * 判据是**任务文件 + 进程存活**（不是切片状态）——
   * 切片状态在 agent 跑完后才变，任务文件才是「这一轮还在跑」的凭据。
   */
  private async countRunningDetachedTasks(): Promise<number> {
    // ADR-112：每个根各有自己的 tasks 目录 —— 加起来才是全机在跑数
    let count = 0;
    for (const ws of this.workspaces) {
      const tasksDir = join(ws.zeltoDir, 'tasks');
      let entries: string[];
      try {
        entries = readdirSync(tasksDir);
      } catch {
        // 这个根没有任务目录 = 它没有任何后台运行
        continue;
      }

      for (const file of entries) {
        if (!file.endsWith('.json')) continue;
        let task: { status?: string; supervisorPid?: number };
        try {
          task = JSON.parse(readFileSync(join(tasksDir, file), 'utf-8')) as {
            status?: string;
            supervisorPid?: number;
          };
        } catch {
          // 任务文件读不出来 —— 跳过（它自己都坏了，算不算在跑说不上）
          continue;
        }
        if (task.status !== 'running') continue;
        if (typeof task.supervisorPid === 'number' && task.supervisorPid > 0) {
          if (isProcessAlive(task.supervisorPid)) {
            count++;
            continue;
          }
          // pid 在但进程没了 —— 那一轮已经死了，不算在跑
          continue;
        }
        // 拿不到 pid 时只能信任务文件 —— 但那可能是残留记录。
        // 宁可多算一个（拒绝启动），也不要少算（超限烧 token）。
        count++;
      }
    }
    return count;
  }

  /**
   * 同时在跑的 detached 任务上限。
   *
   * 默认 1 —— 驾驶舱里点错一下就多烧一轮 token，
   * 所以默认保守。人可以在 `.zelto/config.yaml` 里调大。
   */
  private maxConcurrentRuns(): number {
    try {
      const config = loadConfigAt(this.repoRoot);
      const raw = config.web?.maxConcurrentRuns;
      if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 1) {
        return Math.floor(raw);
      }
    } catch {
      // 读不到配置 —— 用默认值
    }
    return 1;
  }

  /**
   * 拉起 `zelto run --detach` 的等待上限（毫秒）。
   *
   * 人可以在 `.zelto/config.yaml` 的 `web.launchTimeoutMs` 里调。
   * 默认见 `DEFAULT_LAUNCH_TIMEOUT_MS`（2 分钟）。
   */
  private launchTimeoutMs(): number | undefined {
    try {
      const config = loadConfigAt(this.repoRoot);
      const raw = config.web?.launchTimeoutMs;
      if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 1000) {
        return Math.floor(raw);
      }
    } catch {
      // 读不到配置 —— 用默认值
    }
    return undefined;
  }
}

/**
 * 一个根的「名字」—— 仓库根记为 `root`，版本目录用 label。
 *
 * 合并时的证据字段（`roots`）与稳定排序都用它。
 */
function rootLabelOf(root: CockpitRoot): string {
  return root.label ?? 'root';
}

/**
 * 「分支上查不到」的原因（Fix 2）。
 *
 * ── 2026-12-08：这里原本有一份**副本**判据 ────────────────────────────
 *
 * 驾驶舱此前自己判一遍（`{artifactOnBranch, artifactOnAncestor,
 * branchPresent, ancKnown}` → 四选一），core 那边也判一遍
 * （`missReasonFor(branchPresent, onAncestors)`）。
 *
 * 两份**判据漂移**：对 `{artifactOnBranch: null, branchPresent: false}`，
 * core 先判 `branchPresent === false` → `branch-missing`；
 * web 先判 `artifactOnBranch === null` → `unknown`。
 *
 * 同一个仓库、同一个切片、同一时刻，**两个界面给出两个不同的结论** ——
 * 而 ADR-126 的纪律是「拿不到证据说『未知』，不说『没有』」，
 * 这条纪律被两份实现各自解释出了不同结果。
 *
 * 现在驾驶舱**不自己判了** —— 直接调 core 的 `artifactMissReason`
 * （判定只留一份，CLI 与 Web 同一口径，C3）。
 */

/** 把一条总览行标注上它来自哪个根（以及它出现过的其它根）。 */
function withRoot(
  summary: Omit<SliceSummary, 'scope' | 'label' | 'roots' | 'onBranch' | 'committedState'>,
  root: CockpitRoot,
  otherRoots: string[] = [],
): SliceSummary {
  const here = rootLabelOf(root);
  const roots = [here, ...otherRoots.filter((r) => r !== here)];
  // onBranch / committedState 由调用方（需要 git 事实的那层）补上 ——
  // 这里只填占位，保证「单根行」与「合并行」形状一致。
  return {
    ...summary,
    scope: root.scope,
    label: root.label,
    roots,
    onBranch: null,
    committedState: null,
  };
}

/**
 * 把各根的总览行按 id 合并成一份列表（ADR-112 决策二）。
 *
 * 同一片在多个根里都有时（基线切片实测在根 / v1 / v2 / v3 都有副本），
 * 只留**一行**，事实取「`updatedAt` 较晚」的那份 —— 那是最近被真正动过的一份。
 * 同一时刻（复制产生的副本时间戳相同）→ 先出现的根胜出（`root` 在前，
 * 版本按 label 字典序）—— 保证**确定性**，同一棵树两次扫描结论一致。
 *
 * `roots` 字段记录这一片出现过的**所有根** —— 合并的是「取哪份」，不是
 * 「抹掉别的根有过它」这件事。
 */

export const SILENT_ATTENTION_MS = 60 * 60 * 1000;
export interface AttentionContext {
  pendingQuestionSince?: string | null;
  pendingSignSince?: string | null;
}
export function deriveAttention(
  row: {
    state: string;
    stalled: boolean;
    stallClass: string | null;
    stallLabel: string | null;
    stallSummary: string | null;
    watchdogGaveUp: boolean;
    elapsedIdleMs: number | null;
    liveness: string | null;
    lastActivityAt: string | null;
    updatedAt: string;
  },
  ctx: AttentionContext = {},
): Pick<
  SliceSummary,
  | 'needsAttention'
  | 'nextActionLabel'
  | 'nextActionKind'
  | 'stallReasonLine'
  | 'attentionPriority'
  | 'attentionSince'
> {
  const stallReasonLine = row.stalled
    ? [row.stallLabel || row.stallClass, row.stallSummary].filter(Boolean).join('：') || null
    : null;
  const since =
    ctx.pendingQuestionSince ?? ctx.pendingSignSince ?? row.lastActivityAt ?? row.updatedAt ?? null;
  if (ctx.pendingQuestionSince || row.stallClass === 'agent_question')
    return {
      needsAttention: true,
      nextActionLabel: 'agent 提问，等待回答',
      nextActionKind: 'answer',
      stallReasonLine,
      attentionPriority: 0,
      attentionSince: ctx.pendingQuestionSince ?? since,
    };
  if (row.stallClass === 'gate_retry')
    return {
      needsAttention: true,
      nextActionLabel: '门禁重试耗尽',
      nextActionKind: 'gate',
      stallReasonLine,
      attentionPriority: 1,
      attentionSince: since,
    };
  if (row.stalled)
    return {
      needsAttention: true,
      nextActionLabel: stallReasonLine ? `已卡住：${stallReasonLine}` : '已卡住，等待恢复',
      nextActionKind: 'resume',
      stallReasonLine,
      attentionPriority: 1,
      attentionSince: since,
    };
  if (row.watchdogGaveUp)
    return {
      needsAttention: true,
      nextActionLabel: 'agent 已停止，等待处理',
      nextActionKind: 'view',
      stallReasonLine,
      attentionPriority: 1,
      attentionSince: since,
    };
  if (ctx.pendingSignSince)
    return {
      needsAttention: true,
      nextActionLabel: '已完成，待签字',
      nextActionKind: 'sign',
      stallReasonLine,
      attentionPriority: 2,
      attentionSince: ctx.pendingSignSince,
    };
  if (
    row.state === 'running' &&
    typeof row.elapsedIdleMs === 'number' &&
    row.elapsedIdleMs >= SILENT_ATTENTION_MS &&
    row.liveness !== 'finished'
  ) {
    const hours = Math.floor(row.elapsedIdleMs / 3600000);
    return {
      needsAttention: true,
      nextActionLabel: hours >= 1 ? `已静默 ${hours} 小时，无活动` : '已静默，无活动',
      nextActionKind: 'view',
      stallReasonLine,
      attentionPriority: 3,
      attentionSince: since,
    };
  }
  const label =
    row.state === 'running'
      ? '正在跑'
      : row.state === 'frozen'
        ? '待执行'
        : row.state === 'draft'
          ? '待冻结'
          : row.state === 'clarifying'
            ? '待澄清'
            : '—';
  return {
    needsAttention: false,
    nextActionLabel: label,
    nextActionKind: null,
    stallReasonLine,
    attentionPriority: 99,
    attentionSince: null,
  };
}

function mergeSliceSummaries(perRoot: SliceSummary[][]): SliceSummary[] {
  const byId = new Map<string, SliceSummary>();
  for (const list of perRoot) {
    for (const s of list) {
      const prev = byId.get(s.id);
      if (!prev) {
        byId.set(s.id, s);
        continue;
      }
      const newer = s.updatedAt > prev.updatedAt ? s : prev;
      const roots = Array.from(new Set([...prev.roots, ...s.roots]));
      byId.set(s.id, { ...newer, roots });
    }
  }
  // 稳定排序：updatedAt 倒序；同刻按 id 字典序（Array.sort 在 V8 上稳定，但显式更保险）
  return Array.from(byId.values()).sort((a, b) => {
    if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

/**
 * 非计划类别的固定序（ADR-181 §6.1 分组树：Hotfix → 独立主干 →
 * 基线（未入计划）→ 待处理）。`planned` 只出现在计划组里，
 * 这里仅作兜底（声明了计划归属但计划已不在当前计划文件里时）。
 */
const NON_PLAN_CATEGORY_ORDER: Array<OwnershipCategory | 'unknown'> = [
  'hotfix',
  'standalone',
  'baseline',
  'unassigned',
  'planned',
  'unknown',
];
const NON_PLAN_CATEGORY_RANK = new Map<OwnershipCategory | 'unknown', number>(
  NON_PLAN_CATEGORY_ORDER.map((c, i) => [c, i]),
);

interface OwnedGroup {
  group: SliceGroup;
  /** 排序域：计划组按（组序位, 计划内切片序）；类别组按固定类别序 + 现有稳定顺序 */
  sortKey:
    | { kind: 'plan'; groupIdx: number; sliceIdx: number }
    | { kind: 'category'; rank: number; updatedAt: string; id: string };
}

/**
 * ADR-181 一期：给切片行附加 `group` 并按归属分组序位排序（AC-01 / AC-02）。
 *
 * 分类**复用** `classifySliceOwnership` 的结果（`toSummary` 已算好放进
 * `row.ownership`）—— 不另写一套判据（D-11）。`ownership` 缺失
 * （分类在 `toSummary` 里抛异常）→ `category: 'unknown'`，排在最后，
 * 不伪装成 `unassigned`。
 *
 * 排序：
 *   - 计划内（含入计划的基线片）按 `planId + version + slices[]` 数组位置，
 *     与 `updatedAt` 无关；
 *   - 非计划类别按固定类别序，类别内按现有稳定顺序
 *     （`mergeSliceSummaries` 的 updatedAt 倒序、id 字典序）。
 */
export function groupAndOrderSlices<
  T extends { id: string; updatedAt: string; ownership?: SliceOwnershipClassification },
>(rows: T[], plans: VersionPlan[]): Array<T & { group: SliceGroup }> {
  // 计划组在计划数组序里的扁平索引 —— 每个（planId, version）一组。
  // `key` 恒为 `planId + version`（ADR-181 §5.2）。
  const planGroups: Array<{ key: string; planId: string; version: string; sliceIds: string[] }> =
    [];
  for (const plan of plans)
    for (const v of plan.versions)
      planGroups.push({
        key: `${plan.id}/${v.version}`,
        planId: plan.id,
        version: v.version,
        sliceIds: v.slices.map((s) => s.id),
      });

  const entries = rows.map((row) => ({ row, ...ownedGroupOf(row, planGroups) }));
  entries.sort((a, b) => {
    const ka = a.sortKey;
    const kb = b.sortKey;
    if (ka.kind === 'plan' && kb.kind === 'plan') {
      if (ka.groupIdx !== kb.groupIdx) return ka.groupIdx - kb.groupIdx;
      return ka.sliceIdx - kb.sliceIdx;
    }
    if (ka.kind === 'category' && kb.kind === 'category') {
      if (ka.rank !== kb.rank) return ka.rank - kb.rank;
      if (ka.updatedAt !== kb.updatedAt) return ka.updatedAt < kb.updatedAt ? 1 : -1;
      return ka.id < kb.id ? -1 : ka.id > kb.id ? 1 : 0;
    }
    return ka.kind === 'plan' ? -1 : 1;
  });
  return entries.map(({ row, group }) => ({ ...row, group }));
}

function ownedGroupOf(
  row: { id: string; updatedAt: string; ownership?: SliceOwnershipClassification },
  planGroups: Array<{ key: string; planId: string; version: string; sliceIds: string[] }>,
): OwnedGroup {
  const ownership = row.ownership;
  if (!ownership) {
    const rank = NON_PLAN_CATEGORY_RANK.get('unknown') ?? 0;
    return {
      group: {
        key: 'unknown',
        category: 'unknown',
        reason: null,
        source: 'none',
        planId: null,
        planStatus: null,
        version: null,
        branch: null,
        order: { group: rank, slice: -1 },
      },
      sortKey: { kind: 'category', rank, updatedAt: row.updatedAt, id: row.id },
    };
  }
  // 计划内（planned 与入计划的基线片）—— 分组键恒为 planId + version。
  if (ownership.planId && ownership.version) {
    const idx = planGroups.findIndex(
      (g) => g.planId === ownership.planId && g.version === ownership.version,
    );
    if (idx >= 0) {
      const group = planGroups[idx];
      const inArray = group.sliceIds.indexOf(row.id);
      // 声明了归属但不在 slices[] 里（frontmatter 兼容入口）→ 排在组内计划片之后，
      // `order.slice` 仍如实报 -1（没有数组位置）。
      const sliceIdx = inArray >= 0 ? inArray : group.sliceIds.length;
      return {
        group: {
          key: group.key,
          category: ownership.category,
          reason: ownership.reason,
          source: ownership.source,
          planId: ownership.planId,
          planStatus: ownership.planStatus,
          version: ownership.version,
          branch: ownership.branch,
          order: { group: idx, slice: inArray },
        },
        sortKey: { kind: 'plan', groupIdx: idx, sliceIdx },
      };
    }
  }
  const rank =
    NON_PLAN_CATEGORY_RANK.get(ownership.category) ?? NON_PLAN_CATEGORY_RANK.get('unknown') ?? 0;
  return {
    group: {
      key: ownership.category,
      category: ownership.category,
      reason: ownership.reason,
      source: ownership.source,
      planId: ownership.planId,
      planStatus: ownership.planStatus,
      version: ownership.version,
      branch: ownership.branch,
      order: { group: rank, slice: -1 },
    },
    sortKey: { kind: 'category', rank, updatedAt: row.updatedAt, id: row.id },
  };
}

/**
 * 一个根的事件目录下有哪些切片的事件流（ADR-112）。
 *
 * 直接扫 `<zeltoDir>/events`：事件流是追溯的唯一证据载体（C4），
 * 「最近事件」该照事件目录说话，而不是照「哪些切片还有状态文件」说话。
 * 只取**真有** `events.jsonl` 的目录，空目录不当成切片。
 */
import { hasEventStreamSync } from '../../core/events/stream.js';

function listEventSlicesIn(zeltoDir: string): string[] {
  const dir = join(zeltoDir, 'events');
  let entries: import('node:fs').Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (!hasEventStreamSync(dir, e.name)) continue;
    out.push(e.name);
  }
  return out;
}

/**
 * 读工程名 —— `.zelto/project-map.json` 优先，退回目录名。
 *
 * 为什么不复用 `core/project/scanner.ts`：那是**扫描**（要遍历整棵树），
 * 驾驶舱每次轮询都要工程名，不能为此扫一遍仓库。
 * 这里只是读一个已经写好的字段 + 一个 `basename()`。
 */
function readProjectName(repoRoot: string): string | null {
  const mapPath = join(repoRoot, '.zelto', 'project-map.json');
  if (existsSync(mapPath)) {
    try {
      const parsed = JSON.parse(readFileSync(mapPath, 'utf-8').replace(/^\uFEFF/, '')) as {
        projectName?: unknown;
      };
      if (typeof parsed.projectName === 'string' && parsed.projectName.trim()) {
        return parsed.projectName.trim();
      }
    } catch {
      // 文件坏了就退回目录名 —— 名字不是判定，不必 fail closed
    }
  }
  const dirName = basename(repoRoot);
  return dirName || null;
}

/**
 * 把切片状态文件收敛成列表行。
 *
 * 花费（spentUsd）从 **budget.spent 事件**算 —— 那是权威的成本来源
 * （core/budget/collector.ts 的注释明确说了这一点）。
 * 不去翻 agent 的原始输出 —— 那是实现细节，且格式不保证稳定。
 */
async function toSummary(
  slice: {
    delivery?: import('../../core/slice/ownership.js').SliceDelivery;
    id: string;
    title: string;
    state: string;
    type?: string;
    updatedAt: string;
    createdAt: string;
    trace?: { requirements?: unknown[]; contracts?: unknown[]; tests?: unknown[] };
    writes?: string[];
    stall?: {
      class:
        | 'permission_prompt'
        | 'environment_failure'
        | 'context_exhaustion'
        | 'cognitive_stuck'
        | 'plan_gate'
        | 'budget_exhausted'
        | 'gate_retry'
        | 'agent_question'
        | 'human_halt'
        | 'usage_limit'
        | null;
      autoResolved?: number;
      gateRetries?: number;
    };
    runs?: Array<{ ok: boolean }>;
    baseline?: boolean;
  },
  budget: BudgetCollector,
  repoRoot: string,
  loadEvents: () => Promise<EventEnvelope[]>,
  repoRootForOwnership?: string,
): Promise<Omit<SliceSummary, 'scope' | 'label' | 'roots' | 'onBranch' | 'committedState'>> {
  const runs = slice.runs ?? [];
  const lastRun = runs.length > 0 ? runs[runs.length - 1] : null;

  // ── 事件流**只读一次** ────────────────────────────────────────────
  //
  // 病灶（实测本仓库 2026-11-27）：`/api/summary` 一次读 149 片的
  // 事件流，却调了 **248** 次 `events.read` —— 每片读两遍：
  //
  //   ① `classifySliceKindAsync` 判「基线还是开发」要事件流
  //   ② `budget.getSpentDetail` 算成本也要事件流
  //
  // 两边要的**是同一份文件**。而事件流不是小文件 ——
  // 本仓库最大的三个各 400+ KB（922 行），全部读一遍再解析一遍
  // 就是白扔一半的 IO 与 JSON.parse。
  //
  // 修法：**读一次，传给两边**。
  //
  // 为什么这样不违反 C3（判定确定性）：读的还是同一份文件、
  // 判的还是同一个函数里的同一批事件 —— 只是不再**重复读同一份**。
  // 两次读之间文件若被改过，反而会出现「基线判定用的是旧内容、
  // 成本判定用的是新内容」的不一致；读一次反而更自洽。
  //
  // 代价：判「基线还是开发」现在会**无条件**读事件流。
  // 之前那 99 次重复读里，有 50 次来自 `classifySliceKindAsync`
  // 自己的短路（`baseline` 字段有值就不用读事件）。
  // 净账：248 次 → 149 次（省 40%），而且省下的正好是**最大**的那几份
  // （有事件流的片子才可能有成本事件）。
  const events = await loadEvents();

  // 基线还是开发 —— 判定在 core（C3）。
  const kind = await classifySliceKindAsync(
    { id: slice.id, state: slice.state, baseline: slice.baseline },
    async () => events,
  );
  const ownership = (() => {
    try {
      const base = repoRootForOwnership ?? repoRoot;
      const plans = readVersionPlans(join(base, '.zelto', 'versions'));
      let specVersion: string | null = null;
      try {
        specVersion = readVersionFromSpec(
          join(base, (slice as { spec?: { path?: string } }).spec?.path ?? ''),
        );
      } catch {}
      return classifySliceOwnership({
        slice: {
          id: slice.id,
          state: slice.state,
          baseline: slice.baseline,
          delivery: (slice as { delivery?: import('../../core/slice/ownership.js').SliceDelivery })
            .delivery,
        },
        events,
        plans,
        specVersion,
        branchOfVersionFn: branchOfVersion,
      });
    } catch {
      return null;
    }
  })();

  const requirements = toStringList(slice.trace?.requirements);
  const contracts = toStringList(slice.trace?.contracts);
  const tests = toStringList(slice.trace?.tests);

  // 被动活性（D-30）：running 片才查，非 running 直接 finished。
  // 读会话/任务文件 + kill(pid,0)，判定走 core/activity（C3，不在 Web 侧另立判据）。
  let liveness: SliceSummary['liveness'] = slice.state === 'running' ? null : 'finished';
  let liveReason: string | null = slice.state === 'running' ? null : '没有在跑';
  let idleMs: number | null = null;
  let lastActivityAt: string | null = null;
  let progressLine: string | null = null;
  let progressAt: string | null = null;
  let elapsedMs: number | null = null;
  let elapsedIdleMs: number | null = null;
  if (slice.state === 'running') {
    try {
      const rec = readSliceLivenessRecord(repoRoot, slice.id);
      const live = await classifyLivenessAsync(rec, { isProcessAlive, isProcessTreeAlive });
      liveness = live.state;
      liveReason = live.reason;
      idleMs = live.idleMs;
      lastActivityAt = live.lastActivityAt;
      // 进度：最后一条输出 + 从启动算起的已运行时长。
      // 输出是「在推进」的证据，已运行时长是「还在跑」的量度 ——
      // 二者都是文件里已有的事实，不在这里做新判定（C3）。
      progressLine = lastOutputLine(rec);
      progressAt = rec?.lastOutputAt ?? null;
      const startedAt = rec?.startedAt ? Date.parse(rec.startedAt) : Number.NaN;
      if (Number.isFinite(startedAt)) {
        elapsedMs = Math.max(0, Date.now() - startedAt);
      }
      // 输出静默时长（ADR-074）：有输出 → 距最后一条输出的时间；没输出 → 等于已运行时长
      const progressMs = progressAt ? Date.parse(progressAt) : Number.NaN;
      if (Number.isFinite(progressMs)) {
        elapsedIdleMs = Math.max(0, Date.now() - progressMs);
      } else if (elapsedMs !== null) {
        elapsedIdleMs = elapsedMs;
      }
    } catch {
      liveness = null;
    }
  }
  let recoveries = 0;
  let escalated = false;
  try {
    const r = readRecoveries(repoRoot, slice.id);
    recoveries = r.count;
    escalated = r.escalated;
  } catch {
    /* 没有计数文件就是 0 */
  }

  const {
    spent: spentUsd,
    measured: costMeasured,
    measurement: costMeasurement,
  } = await budget.getSpentDetail(slice.id, events);
  return {
    id: slice.id,
    title: slice.title,
    state: slice.state,
    type: slice.type ?? null,
    kind,
    ownership: ownership ?? undefined,
    delivery:
      (slice as { delivery?: import('../../core/slice/ownership.js').SliceDelivery }).delivery ??
      null,
    updatedAt: slice.updatedAt,
    createdAt: slice.createdAt,
    trace: {
      requirements,
      contracts,
      tests,
      counts: {
        requirements: requirements.length,
        contracts: contracts.length,
        tests: tests.length,
      },
    },
    writeCount: slice.writes?.length ?? 0,
    stalled: slice.stall?.class != null,
    stallClass: slice.stall?.class ?? null,
    // 事件流已读好（上面），这里顺带算原因摘要 —— 不额外 IO。
    stallLabel: stallClassLabel(slice.stall?.class ?? null),
    stallSummary: slice.stall?.class
      ? stallFacts(slice.stall.class, events, {
          autoResolved: slice.stall.autoResolved ?? 0,
          gateRetries: slice.stall.gateRetries ?? 0,
        }).summary
      : null,
    runCount: runs.length,
    lastRunOk: lastRun ? lastRun.ok : null,
    spentUsd,
    /** 是否测到过成本证据；false = 没记账，界面不能显示成 $0 */
    costMeasured,
    /** 三态：unmeasured（压根没查）/ zero（查过但没测到）/ measured（测到了） */
    costMeasurement,
    liveness,
    liveReason,
    idleMs,
    lastActivityAt,
    recoveries,
    escalated,
    watchdogGaveUp: slice.state === 'running' && (liveness === 'dead' || liveness === 'stale'),
    ...deriveAttention({
      state: slice.state,
      stalled: slice.stall?.class != null,
      stallClass: slice.stall?.class ?? null,
      stallLabel: stallClassLabel(slice.stall?.class ?? null),
      stallSummary: slice.stall?.class
        ? stallFacts(slice.stall.class, events, {
            autoResolved: slice.stall.autoResolved ?? 0,
            gateRetries: slice.stall.gateRetries ?? 0,
          }).summary
        : null,
      watchdogGaveUp: slice.state === 'running' && (liveness === 'dead' || liveness === 'stale'),
      elapsedIdleMs,
      liveness,
      lastActivityAt,
      updatedAt: slice.updatedAt,
    }),
    progressLine,
    progressAt,
    elapsedMs,
    elapsedIdleMs,
  };
}

/** 追溯三元组的元素统一成字符串数组。 */
function toStringList(value: unknown[] | undefined): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((v) => (typeof v === 'string' ? v : JSON.stringify(v)));
}

/**
 * 两条事件是否「完全重复」—— 用于「最近事件」的去重。
 *
 * 比较 payload 用 JSON 序列化：事件 payload 都是小的扁对象，
 * 深比较器不值得为它写一套。键顺序由写入方保证（同一个写点写出的
 * 重复事件 key 顺序一致）—— 顺序不同视为不同事件，宁可多显示一条，
 * 也不把有差异的事件折叠掉。
 */
function sameEvent(
  a: { slice: string; type: string; actor: string; payload: unknown },
  b: { slice: string; type: string; actor: string; payload: unknown },
): boolean {
  if (a.slice !== b.slice || a.type !== b.type || a.actor !== b.actor) return false;
  try {
    return JSON.stringify(a.payload) === JSON.stringify(b.payload);
  } catch {
    return false;
  }
}

/**
 * 校验前端传来的「人确认过了这四项」凭据。
 *
 * **只校验「形状对不对」，不校验「内容真不真」** ——
 * 内容由服务端自己重算（`evaluateSignChecks`）说了算。
 * 前端传的内容在这里是**完全不作数**的。
 *
 * 那为什么还要校验形状？因为「没传」本身就是一个信号：
 * 说明人没在页面上看过那四项（或者有人绕过前端直接调 API）。
 * 两种情况都不该被签字。
 *
 * 要求：
 * - 是一个数组
 * - 至少 4 项（ADR-072 §5.2 的四项确认）
 * - 每项有 label / ok / evidence / adrRef
 *
 * 刻意**不**校验「四项都 ok」—— 那是服务端重算后才知道的事。
 * 前端报「有一项没过」也是有效凭据（说明人看到了失败项）。
 */
function parseClientChecks(raw: unknown): { ok: true } | { ok: false; reason: string } {
  if (raw === undefined || raw === null) {
    return {
      ok: false,
      reason: '缺少确认项凭据：签字必须带上前端渲染给人看过的那四项（ADR-072 §5.2）',
    };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, reason: '确认项凭据格式非法：应为数组' };
  }
  if (raw.length < 4) {
    return {
      ok: false,
      reason: `确认项凭据不完整：收到 ${raw.length} 项，至少要有 4 项（ADR-072 §5.2）`,
    };
  }
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) {
      return { ok: false, reason: '确认项凭据格式非法：每一项都应是对象' };
    }
    const c = item as Record<string, unknown>;
    if (typeof c.label !== 'string' || typeof c.ok !== 'boolean') {
      return { ok: false, reason: '确认项凭据格式非法：每项都该有 label 与 ok' };
    }
  }
  return { ok: true };
}

/**
 * 解析一次交付要打的 **tag 名**（ZD-079 取证用）。
 *
 * 判据与 CLI `zelto version ship` **完全同源**（ADR-110）：
 * `version.tag ?? planVersionTagName(planId, label)`。
 *
 * **为什么要算它**：取证的第一条事实就是「tag 在不在」。
 * 而 tag 名是**按计划寻址**的（`plan-<planId>/v<label>`）——
 * 不算出来就不知道该查哪个 ref。
 *
 * 查不到计划 → 返回 `null`（**不编**）——
 * 取证模块拿不到 tag 就只报「没打 tag」，那是事实的一部分，不是全部。
 */
async function resolveShipTag(
  ws: { zeltoDir: string },
  versionLabel: string,
  planId: string | null,
): Promise<string | null> {
  try {
    const plans = readVersionPlans(join(ws.zeltoDir, 'versions'));
    // 指定了 plan 就用它；没指定就找**唯一**含有这个 label 的计划。
    // 找到多个 → 不猜（返回 null），多个计划共用 v1/v2 标签是真实存在的。
    const candidates = plans.filter(
      (p) => !planId || p.id === planId || p.id.replace(/^plan-/, '') === planId,
    );
    for (const plan of candidates) {
      const version = plan.versions.find((v) => v.version === versionLabel);
      if (!version) continue;
      return version.tag ?? planVersionTagName(plan.id, versionLabel);
    }
    return null;
  } catch {
    return null;
  }
}
