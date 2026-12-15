// 从快照续跑是否安全（v1-halt-snapshot-core）
//
// ── 为什么判定要收敛成一个函数 ──────────────────────────────────────────
// 规格「风险」里点名：安全判断规则不明确时，误判「安全」会从错误位置恢复，
// 误判「不安全」会非必要地全量重跑。两边的代价不对称：
//   - 误判安全 → agent 从错误位置接着跑，可能覆盖已完成的产出（危险）；
//   - 误判不安全 → 多跑一遍（浪费，但不坏）。
// 所以默认**倒向全量重跑**：只有每条前置条件都被证实，才判「安全」。
//
// 一个函数、一份判据、一处修改点 —— 将来需求补齐要调规则时只改这里。
//
// ── 输入全是事实，不读盘 ────────────────────────────────────────────────
// 判据只做纯计算（C3）：调用方把文件里读到的事实传进来，
// 这样同一个判据能被 CLI、Web 与测试复用，结果还完全可复现。
//
// C1: 不写状态
// C2: 只用 Node 内置（这里甚至不用）
// C3: 纯计算，不调模型、不触网

import type { HaltSnapshot } from './snapshot-types.js';

/** 续跑的两种结论。 */
export type ResumeDecision = 'resume-from-snapshot' | 'full-rerun';

/**
 * 会话续接能力的上限（与 `core/ports/executor.ts` 的 `sessionContinuation` 同口径）。
 *
 * - `load-resume`：真续（`session/resume` 或 `session/load`），上下文在；
 * - `new-session`：只能 `session/new`，**上下文丢了**（ADR-140）；
 * - `unknown`：不知道（老适配器 / 读不到）。
 */
export type SessionContinuation = 'load-resume' | 'new-session' | 'unknown';

/** 判定要用到的事实 —— 全部由调用方从文件里读出来。 */
export interface ResumeSafetyFacts {
  /** 读到的快照（没有 / 损坏 / 版本不认识都是 null） */
  snapshot: HaltSnapshot | null;
  /** 切片当前状态（frozen / running / completed / abandoned …） */
  sliceState: string;
  /**
   * agent 进程是否还活着。
   * `undefined` = **不知道**（没有 pid、没有预约、查不到进程表）。
   */
  processAlive: boolean | undefined;
  /** 会话续接能力 */
  sessionContinuation: SessionContinuation;
  /** 快照里的工作目录是否还在 */
  worktreeExists: boolean | null;
  /** 快照那一轮在事件流里的结论（run.finished / run.aborted） */
  runConclusion: { type: 'run.finished' | 'run.aborted'; at: string | null } | null;
  /** 事件流里出现过的最大的 runId（用来识别「快照之后又跑过一轮」） */
  latestRunId: string | null;
}

/** 判定的可调参数（规格要求预留配置接口）。 */
export interface ResumeSafetyOptions {
  /**
   * 只有会话真的能续（`load-resume`）才从快照续。
   *
   * 默认 `true`：`new-session` 时续跑会**静默丢上下文**（ADR-140），
   * 那比全量重跑更糟 —— 人看到的却是「续跑成功」。
   */
  requireSessionContinuation?: boolean;
  /**
   * 进程存活未知时是否仍尝试续跑。
   *
   * 默认 `false`（fail closed）：不知道有没有 agent 在跑，
   * 就从快照续跑，可能与活着的 agent 抢同一个工作目录。
   */
  resumeWhenProcessUnknown?: boolean;
}

/** 判定结论 + 逐条理由。 */
export interface ResumeJudgment {
  decision: ResumeDecision;
  /** 为什么是这个结论 —— 判「不安全」时逐条列出，绝不只说「不安全」 */
  reasons: string[];
  /** 判「安全」时可带的提示（不阻断） */
  advisories: string[];
  /** 依据的快照 id（没有快照为 null） */
  snapshotId: string | null;
}

/** 切片状态里还能续跑的（completed / abandoned 没什么可续的）。 */
const RESUMABLE_STATES = new Set(['frozen', 'running']);

/**
 * 判定「能不能从快照续跑」。
 *
 * 判据（任一不满足 → 全量重跑，并给出理由）：
 *  1. 有快照，且快照属于这个切片；
 *  2. 切片处于可续的状态（frozen / running）；
 *  3. **没有活着的 agent 进程**（活着就从快照续 = 两个 agent 抢同一个目录）；
 *  4. 快照里有会话 id（续跑必须续同一个会话，ADR-140）；
 *  5. 会话可以真续（不是 `new-session` / `unknown`，见选项）；
 *  6. 快照里的工作目录还在；
 *  7. 快照那一轮**没有**结论（有结论说明这一轮已经结束了，没有可续的位置）；
 *  8. 快照之后没有跑过新的一轮（`latestRunId` 与快照的不是同一轮时也不续）。
 */
export function judgeResume(
  facts: ResumeSafetyFacts,
  options: ResumeSafetyOptions = {},
): ResumeJudgment {
  const reasons: string[] = [];
  const advisories: string[] = [];
  const snapshot = facts.snapshot;

  const rerun = (reason: string, more: string[] = []): ResumeJudgment => ({
    decision: 'full-rerun',
    reasons: [reason, ...more],
    advisories,
    snapshotId: snapshot?.id ?? null,
  });

  // 1. 有快照，且属于这个切片
  if (!snapshot) {
    return rerun('没有可用的拉闸快照（没有 / 损坏 / 版本不认识）');
  }
  if (snapshot.sliceId !== snapshot.position.sliceId) {
    return rerun(
      `快照内容自相矛盾（sliceId ${snapshot.sliceId} ≠ position.sliceId ${snapshot.position.sliceId}）`,
    );
  }

  // 2. 切片状态可续
  if (!RESUMABLE_STATES.has(facts.sliceState)) {
    return rerun(`切片处于 ${facts.sliceState}，不是可续的状态（frozen / running）`);
  }

  // 3. 没有活着的 agent 进程
  if (facts.processAlive === true) {
    return rerun('agent 进程还活着 —— 从快照续跑会与它抢同一个工作目录');
  }
  if (facts.processAlive === undefined && options.resumeWhenProcessUnknown !== true) {
    return rerun('无法确认 agent 进程是否还活着（没有 pid / 预约）—— 不知道就不续');
  }

  // 4. 快照里有会话 id
  if (!snapshot.position.sessionId) {
    return rerun('快照里没有会话 id —— 无法续同一个会话（ADR-140）');
  }

  // 5. 会话可以真续
  if (options.requireSessionContinuation !== false) {
    if (facts.sessionContinuation === 'new-session') {
      return rerun('会话续不上（只能 session/new）—— 续跑会静默丢上下文，不如全量重跑');
    }
    if (facts.sessionContinuation === 'unknown') {
      return rerun('不知道会话能否续接（老适配器 / 读不到能力声明）');
    }
  } else if (facts.sessionContinuation !== 'load-resume') {
    advisories.push(
      `会话续接能力为 ${facts.sessionContinuation} —— 续跑可能丢失上下文（人已显式要求忽略）`,
    );
  }

  // 6. 工作目录还在
  if (facts.worktreeExists === false) {
    return rerun(`快照里的工作目录已经不在了：${snapshot.position.cwd ?? '(未记录)'}`);
  }
  if (facts.worktreeExists === null) {
    return rerun('快照里没有记录工作目录 —— 无法确认续跑该在哪个目录进行');
  }

  // 7. 快照那一轮没有结论
  if (facts.runConclusion) {
    return rerun(
      `快照对应的运行已有结论（${facts.runConclusion.type}${facts.runConclusion.at ? ` @ ${facts.runConclusion.at}` : ''}）` +
        ' —— 没有可续的执行位置',
    );
  }

  // 8. 快照之后没有跑过新的一轮
  if (
    facts.latestRunId !== null &&
    snapshot.position.runId !== null &&
    facts.latestRunId !== snapshot.position.runId
  ) {
    return rerun(
      `快照之后又跑过新的一轮（快照 ${snapshot.position.runId}，最新 ${facts.latestRunId}）` +
        ' —— 快照里的执行位置已过期',
    );
  }

  reasons.push(
    `快照完整且对得上（会话 ${snapshot.position.sessionId}，运行 ${snapshot.position.runId ?? '(未记录)'}）`,
    '没有活着的 agent 进程，会话可续，工作目录在，这一轮还没有结论',
  );
  return { decision: 'resume-from-snapshot', reasons, advisories, snapshotId: snapshot.id };
}
