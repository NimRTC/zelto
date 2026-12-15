// 待办事实的收集 —— CLI 与 Web 驾驶舱共用
//
// 「判定」在 `rank.ts`；这里只做**收集**（读文件、读 git），
// 把事实填进 `PendingFacts`。
//
// **为什么要分两层**：
//   - 收集需要上下文（哪些根、哪个仓库、哪些 store）—— 各调用方不一样；
//   - 判定与排序是纯计算 —— 各调用方必须一致。
//
// 分层的另一层好处：**Web 驾驶舱是多根的**（仓库根 + 每个版本集成目录），
// 它可以对每个根各收一次事实再合并；CLI 只收仓库根那份。
// 收法不同，但**排完序的结果口径一致**（同一份 `rank.ts`）。
//
// C3：只读文件与 git，不调模型、不触网。

import type { SignRequest } from '../gate/sign.js';
import type { BranchIndex } from '../git/facts.js';
import type { SliceData } from '../slice/store.js';
import { collectPlanningDrafts } from './drafts.js';
import { collectMergeCandidates, type MergeCandidateSource } from './merge-candidates.js';
import { collectAutoResolved, collectLongRunning, collectVersionTodos } from './slice-state.js';
import {
  emptyPendingFacts,
  type PendingActionKind,
  type PendingFact,
  type PendingFacts,
} from './types.js';

/** 收集所需的依赖（注入 —— core/ 不认识全局单例）。 */
export interface PendingSource extends MergeCandidateSource {
  /** 列出切片 id */
  listSliceIds(): Promise<string[]>;
  /** 读切片 */
  readSlice(id: string): Promise<SliceData>;
  /** 列出签字请求（全部状态） */
  listSignRequests(): Promise<SignRequest[]>;
  /**
   * agent 自动重试上限（`config.yaml` 的 `agent.maxRetries`）。
   *
   * 「自动恢复过」待办只在预算耗尽时报（见 `collectAutoResolved`）——
   * 阈值必须与真正消耗预算的那段代码同源，不能在前端或 core 里写死。
   */
  maxRetries?(): Promise<number>;
  /**
   * 一次问清全部分支事实 —— 存在哪些分支、哪些已合入 HEAD。
   *
   * **为什么不给「一个分支一个问」的接口**：
   * 真实仓库里有上百个切片，逐片问 git = 几百次子进程启动，
   * 实测 `zelto next` 要跑 60 多秒，Web 驾驶舱的待办接口直接超时。
   * 批量化后是一次 `for-each-ref` + 一次 `branch --merged`（C3 不变 —— 仍然是 git 事实，只是问法批量化）。
   *
   * 返回的索引**会被复用于合并候选判定** —— 同一轮里只建一次。
   */
  branchFacts(): Promise<BranchIndex>;
}

/**
 * 收集全部待办事实。
 *
 * 只读 —— 不改状态、不发请求、不触网（C3）。
 */
export async function collectPendingFacts(source: PendingSource): Promise<PendingFacts> {
  const facts = emptyPendingFacts();

  // ── 停机 ────────────────────────────────────────────────────────────────
  //
  // 判据：切片状态文件里的 `stall.class !== null`。
  // 人被交还控制权的那一刻，最该看见的就是它。
  // 分支索引与切片读取互不依赖 —— 同时起（git 三次调用与读盘重叠），
  // 不再串行等完切片才开始问 git。
  const branchIndexPromise = source.branchFacts();
  const ids = await source.listSliceIds();
  const readResults = await Promise.all(
    ids.map(async (id) => {
      try {
        return [id, await source.readSlice(id)] as const;
      } catch {
        return null;
      }
    }),
  );
  const slices = new Map<string, SliceData>();
  for (const r of readResults) if (r) slices.set(r[0], r[1]);

  for (const [id, slice] of slices) {
    if (slice.stall.class === null) continue;
    facts.stalled.push({
      id,
      title: slice.title,
      prepare: '处理停机现场',
      action: `zelto stall ${id}`,
      // 停机片的动作是「恢复以便重跑」—— `resume`（ZD-078）。
      // 这一条是 `resume` **唯一**正确的用途：判据是「停过机」。
      actionKind: 'resume',
      reason: `停机分类 ${slice.stall.class}`,
      at: slice.updatedAt,
    });
  }

  // ── 规划草稿 ────────────────────────────────────────────────────────────
  //
  // require / design / plan 三类未确认的草稿 —— 上游没确认，下游跑了也白跑。
  // 收集用 core 里那三个 store（`core/pending/drafts.ts`）。
  for (const d of await collectPlanningDrafts(source.zeltoDir)) {
    facts.drafts.push({
      id: d.id,
      title: d.title,
      prepare: '看完再确认',
      action: `zelto ${d.kind} show ${d.id}`,
      // `then` 是**领域字段**（「做完第一步，接着做这一步」），不是 Promise 的
      // thenable —— 这条记录会被当 Promise 用吗？不会：它是纯数据，
      // 全程同步读取，不进任何 `await`/`.then()` 链。
      // biome-ignore lint/suspicious/noThenProperty: 领域字段「紧接着的第二步」，非 thenable
      then: `zelto ${d.kind} confirm ${d.id}`,
      reason: `${d.kind} 草稿还没确认 —— 上游没确认，下游跑了也白跑`,
      // ADR-147：种类随事实一起给 —— 驾驶舱据此调处置端点，
      // 不许从 id 反推（那是靠猜）。
      draftKind: d.kind,
    });
  }

  // ── 签字请求相关（待签 / 待重跑 / 待发签）─────────────────────────────
  const signRequests = await source.listSignRequests();
  const latest = latestSignRequestPerSlice(signRequests);

  // 待重跑 —— 人刚说过「要改」，还没改。
  for (const req of latest.values()) {
    if (req.status !== 'revised' && req.status !== 'returned') continue;

    const slice = slices.get(req.sliceId);
    if (!slice) continue;

    // 状态与请求状态**必须对得上** —— 对不上说明中间有人动过
    // （比如退完之后又跑了），那就交给别的分支处理，别在这里报。
    const expected = req.status === 'revised' ? 'frozen' : 'draft';
    if (slice.state !== expected) continue;

    facts.rerun.push({
      id: req.sliceId,
      title: slice.title,
      prepare:
        req.status === 'revised'
          ? '人要求修改 —— 带着评审意见重跑'
          : '退回上游 —— 先改规格，再冻结重跑',
      action:
        req.status === 'revised'
          ? `zelto run ${req.sliceId}`
          : `zelto check ${req.sliceId} && zelto freeze ${req.sliceId}`,
      // ZD-078：分类是「退回待重跑」，但**动作**不是「续跑」。
      //
      // 「退回待重跑」是**人说了要改**（`sign --revise`）——
      // 这片**从来没停机过**（`stall.class === null`），
      // 而 `resume` 的判据恰恰是「停过机」→ 走 resume **必然失败**。
      //
      // 所以这里必须把动作**显式**说出来：
      //   - `revised` → 重跑（`run`）—— 带着评审意见再跑一遍；
      //   - `returned` → 冻结（`freeze`）—— 改完规格重新钉基线
      //     （`zelto check && zelto freeze` 的两段里，
      //      冻结端点自己做写集与追溯预检，前端没有、也不该有「check」端点）。
      //
      // 前端**不许**从 `kind` 反推动作（ADR-147 同一条纪律）。
      actionKind: req.status === 'revised' ? 'run' : 'freeze',
      reason: '人说了要改，但还没改 —— 每多放一天就多错一天',
      at: req.decidedAt ?? req.requestedAt,
    });
  }

  // 待签字 —— 排队最久的先办。
  const pending = [...latest.values()]
    .filter((req) => req.status === 'pending')
    .sort((a, b) => new Date(a.requestedAt).getTime() - new Date(b.requestedAt).getTime());
  for (const req of pending) {
    facts.sign.push({
      id: req.sliceId,
      title: slices.get(req.sliceId)?.title ?? req.sliceId,
      prepare: '评审后签字',
      action: `zelto sign ${req.sliceId} --approve`,
      reason: '门禁过了，等人签字',
      at: req.requestedAt,
    });
  }

  // ── 待合并 ──────────────────────────────────────────────────────────────
  //
  // 与 `zelto merge` 取同一个来源（`collectMergeCandidates`）——
  // 两处判据必须一致，否则人看到「待合并」却合不了。
  //
  // 分支索引**建一次**，合并候选与「待发签」共用 —— 两次建索引
  // 就是两次多余的 git 往返。
  const branchIndex = await branchIndexPromise;
  const candidates = await collectMergeCandidates(source, undefined, branchIndex);
  for (const cand of candidates) {
    facts.merge.push({
      id: cand.id,
      title: slices.get(cand.id)?.title ?? cand.id,
      prepare: '合入主干',
      action: `zelto merge ${cand.id}`,
      reason: '已签字，等着合进目标',
    });
  }

  // ── 待发起签字 ──────────────────────────────────────────────────────────
  //
  // 门禁过了，但这个切片没有可用的签字请求：
  //   - 从没签过（签字请求没落盘）
  //   - 签过又被撤销（ADR-021）—— 批准作废了，得重新走一次
  //
  // 这类切片若不捞出来，就永远躺在 `completed` 里没人看见。
  //
  // 但只在切片真的还留着分支时才报：那说明它的产物还在树上、等着进主干。
  // 分支没了的切片有两种 —— 早就合进主干的，以及接管既有项目时生成的基线切片
  // （`project scan` 把已有代码映射成切片，本来就没有分支）。这两种都不该
  // 出现在待办里，否则历史切片会把待办列表淹掉。
  //
  // **分支判据走批量索引**（一次 `for-each-ref` + 一次 `branch --merged`
  // 答完全部切片）—— 逐片问 git 在真实仓库里要跑 60 多秒。
  for (const [id, slice] of slices) {
    if (slice.state !== 'completed') continue;

    const req = latest.get(id);
    if (req && (req.status === 'pending' || req.status === 'approved')) continue;

    const branch = source.branchFor(id);
    if (!branchIndex.branches.has(branch)) continue;
    if (branchIndex.mergedIntoHead.has(branch)) continue;

    facts.requestSign.push({
      id,
      title: slice.title,
      prepare: req ? '重新发起签字（上一份已被撤销）' : '发起签字请求',
      action: `zelto sign ${id} --approve`,
      reason: '门禁过了，却连签字请求都没发起',
      at: slice.updatedAt,
    });
  }

  // ── 版本级 / 自动恢复 / 长跑 ───────────────────────────────────────────
  //
  // 三者都只依赖切片状态文件与版本计划文件 —— 判据在 `core/pending/slice-state.ts`。
  const sliceStates = new Map<string, string>();
  for (const [id, slice] of slices) sliceStates.set(id, slice.state);

  // 版本分支存在性用已建好的批量索引回答，不再逐版本同步 spawn git
  // （同步 spawn 会卡住事件循环；索引里本地 + 远端两集合与原判据同口径）。
  facts.version.push(
    ...(await collectVersionTodos(
      source.versionsDir,
      sliceStates,
      (branch) => branchIndex.branches.has(branch) || branchIndex.remoteBranches.has(branch),
    )),
  );
  facts.autoResolved.push(
    ...collectAutoResolved(slices.values(), source.maxRetries ? await source.maxRetries() : 2),
  );
  facts.longRunning.push(...collectLongRunning(slices.values()));

  // ── 还没开始的活（按切片状态兜底）────────────────────────────────────
  //
  // **放在最后**：正在顺利跑的东西不值得占注意力。
  // 只有「没有更该做的事」时，这些才浮上来。
  //
  // 已被别的类别报过的切片不再重复列 ——
  // 那一条的提示更准（带着「人说了什么」的上下文），
  // 泛泛的「Execute slice」反而把那条信息盖掉了。
  const reported = new Set<string>([
    ...facts.stalled.map((f) => f.id),
    ...facts.rerun.map((f) => f.id),
    ...facts.sign.map((f) => f.id),
    ...facts.requestSign.map((f) => f.id),
    ...facts.merge.map((f) => f.id),
  ]);

  facts.sliceState.push(...collectSliceStateTodos(slices, reported));

  return facts;
}

/**
 * 「还没开始的活」这一类待办 —— 按切片状态兜底。
 *
 * **放在最后**：正在顺利跑的东西不值得占注意力。
 * 只有「没有更该做的事」时，这些才浮上来。
 *
 * 已被别的类别报过的切片不再重复列 ——
 * 那一条的提示更准（带着「人说了什么」的上下文），
 * 泛泛的「Execute slice」反而把那条信息盖掉了。
 *
 * 单独导出是为了**能单独测它**（ADR-148 的验收标准 8）：
 * 追认一片切片之后，它必须从这一类里消失。
 *
 * @param slices 全部切片
 * @param reported 已被别的类别报过的切片 id —— 这些不再重复列
 */
export function collectSliceStateTodos(
  slices: Map<string, SliceData>,
  reported: Set<string> = new Set(),
): PendingFact[] {
  const out: PendingFact[] = [];
  for (const [id, slice] of slices) {
    if (reported.has(id)) continue;
    const action = SLICE_STATE_ACTION[slice.state];
    if (!action) continue;
    out.push({
      id,
      title: slice.title,
      prepare: SLICE_STATE_PREPARE[slice.state] ?? '看看这片',
      action: action.replaceAll('<id>', id),
      // ZD-078：动作类型随事实一起给 —— 前端据此选端点。
      // `clarifying` / `running` 没有对应端点 → 不给（前端不许自己猜）。
      ...(SLICE_STATE_ACTION_KIND[slice.state]
        ? { actionKind: SLICE_STATE_ACTION_KIND[slice.state] }
        : {}),
      reason: `切片状态 ${slice.state}`,
      at: slice.updatedAt,
    });
  }
  return out;
}

/** 切片状态 → 该敲的命令（`null` = 这个状态不需要人管）。 */
const SLICE_STATE_ACTION: Record<string, string | undefined> = {
  draft: 'zelto check <id> && zelto freeze <id>',
  clarifying: 'zelto clarify <id>',
  frozen: 'zelto run <id> --dry-run',
  running: 'zelto events <id>',
};

/**
 * 切片状态 → 动作类型（驾驶舱据此选端点）。
 *
 * 与 `SLICE_STATE_ACTION` **必须一一对应** ——
 * 命令里含哪个动作，类型就是哪个（ZD-078）。
 *
 * `clarifying`（答问）与 `running`（看事件）没有对应端点 →
 * 不给类型。前端遇到没有 `actionKind` 的待办**不许**自己挑一个端点。
 */
const SLICE_STATE_ACTION_KIND: Record<string, PendingActionKind | undefined> = {
  draft: 'freeze',
  frozen: 'run',
};

/** 切片状态 → 这一步在做什么。 */
const SLICE_STATE_PREPARE: Record<string, string | undefined> = {
  draft: '检查并冻结规格',
  clarifying: '回答澄清问题',
  frozen: '执行切片',
  running: '盯一下执行进度',
};

/**
 * 取出每个切片「最新的一条」签字请求。
 *
 * 一个切片可能有多条签字请求（重签、撤销后再签）。判据只看最新那条——
 * 否则撤销过一次的切片会同时出现在「已签字」和「待签字」两处。
 *
 * `list()` 按 requestedAt 倒序，所以首个命中的就是最新的。
 */
export function latestSignRequestPerSlice(requests: SignRequest[]): Map<string, SignRequest> {
  const latest = new Map<string, SignRequest>();
  for (const req of requests) {
    if (!latest.has(req.sliceId)) latest.set(req.sliceId, req);
  }
  return latest;
}
