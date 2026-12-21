// 高可用拉闸 —— 编排「终止进程 + 回退切片 + 写 run.aborted」
//
// 为什么有这个文件（v1-halt）：`zelto halt` 原来只写暂停请求，等正在跑的
// 批次在安全点自己收手。批次活着且健康时没问题；批次死了 / 卡住 / 没在
// 轮询时，拉闸就只是「写了一纸没人执行的命令」。
//
// 这里的编排把「停掉正在跑的 agent」这件事从批次手里接过来：
//   1. 终止每个还在跑的 agent 进程树；
//   2. 把被打断的切片退回 frozen（准入只认 frozen，退回去才能再跑）；
//   3. 在事件流里写 `run.aborted` —— 这一轮有结论了，人回看时不会只见
//      `run.started` 而不知去向。
//
// C2: core/ 内只用 Node 内置，**不 import adapters/** ——
//     进程终止能力由 CLI 层注入（v1-halt 风险 3：依赖方向单向向下）。
// C3: 判定确定 —— 只看文件状态与进程生死，没有模型参与
// C4: 每个动作写 append-only 事件

import type { EventStream } from '../events/stream.js';
import type { SliceStore } from '../slice/store.js';
import { rollbackHaltedSlice } from './rollback.js';

/** 注入的进程终止能力返回的结构（CLI 层从 `adapters/process-tree` 拿同一形状）。 */
export interface ProcessTerminationResult {
  pid: number;
  wasAlive: boolean;
  terminated: boolean;
  killed: boolean;
}

/** 一个「正在跑的 agent 运行」—— CLI 层从会话文件发现，交给 core 编排。 */
export interface HaltAbortTarget {
  sliceId: string;
  /** 要终止的进程树根 pid */
  pid: number;
  sessionId: string | null;
  /** 这一轮的 runId（ADR-129）—— 老会话没有，可空 */
  runId?: string | null;
}

export interface HaltAbortOptions {
  reason: string;
  scope?: string;
  actor?: string;
  /**
   * 拉闸现场（快照尾部证据）—— 由 CLI 在快照落盘后注入。
   *
   * core 不读 `.zelto/halt-snapshots` 之外的状态、也不猜现场：
   * 拿不到就写「没有现场」，绝不编一条 stdout。
   */
  sceneForSlice?: (sliceId: string) => Record<string, unknown> | null;
  /** 快照**将会**落到的路径（拉取现场证据时由 CLI 提供，确定性推导，不读盘）。 */
  snapshotPathForSlice?: (sliceId: string) => string | null;
}

export interface HaltAbortOutcome {
  sliceId: string;
  from: string;
  to: string;
  reverted: boolean;
  /** 进程终止结果；没有可终止的 pid 时为 null */
  termination: ProcessTerminationResult | null;
  /** 是否写入了 run.aborted */
  aborted: boolean;
}

function dedupeBySlice(targets: HaltAbortTarget[]): HaltAbortTarget[] {
  const seen = new Set<string>();
  const out: HaltAbortTarget[] = [];
  for (const t of targets) {
    if (seen.has(t.sliceId)) continue;
    seen.add(t.sliceId);
    out.push(t);
  }
  return out;
}

/**
 * 拉闸的编排主体。
 *
 * 幂等（v1-halt 风险 2）：重复拉闸时——
 * - 已死的进程在 `terminate` 里被 `wasAlive` 挡住，不会二次终止；
 * - 已回退的切片 `rollbackHaltedSlice` 不再迁移；
 * - 只有「真的回退了」或「真的终止了活进程」才写 `run.aborted`，
 *   第二次拉闸没有新的终止也没有新的回退 → 不产生重复事件。
 */
export async function abortHaltedRuns(
  store: SliceStore,
  events: EventStream,
  liveRuns: HaltAbortTarget[],
  options: HaltAbortOptions,
  terminate: (pid: number) => Promise<ProcessTerminationResult>,
): Promise<HaltAbortOutcome[]> {
  const actor = options.actor ?? 'human';
  const targets = dedupeBySlice(liveRuns);
  const targetBySlice = new Map(targets.map((t) => [t.sliceId, t]));

  // 1. 终止进程树 —— 并行（拉闸是紧急动作，不能逐个串行等宽限期）
  const terminations = new Map<string, ProcessTerminationResult>();
  await Promise.all(
    targets.map(async (t) => {
      try {
        terminations.set(t.sliceId, await terminate(t.pid));
      } catch {
        // 终止失败也记录结果 —— 「杀不动」是事实，不能当没发生过
        terminations.set(t.sliceId, {
          pid: t.pid,
          wasAlive: false,
          terminated: false,
          killed: false,
        });
      }
    }),
  );

  // 2. 所有 running 切片 —— 没有 live 会话的（批次死在开跑前）也要退 frozen
  const runningIds: string[] = [];
  for (const id of await store.list()) {
    const slice = await store.read(id).catch(() => null);
    if (slice?.state === 'running') runningIds.push(id);
  }

  // 3. 受影响集合 = 有 live 进程的切片 ∪ running 切片（排序保证事件顺序确定）
  const affected = [...new Set([...targets.map((t) => t.sliceId), ...runningIds])].sort();

  // 4. 逐片：回退 + 写 run.aborted。单片失败不阻断其它片。
  const outcomes: HaltAbortOutcome[] = [];
  for (const sliceId of affected) {
    const outcome: HaltAbortOutcome = {
      sliceId,
      from: 'unknown',
      to: 'unknown',
      reverted: false,
      termination: terminations.get(sliceId) ?? null,
      aborted: false,
    };
    try {
      const rollback = await rollbackHaltedSlice(store, events, sliceId, {
        reason: options.reason,
        scope: options.scope,
        actor,
      });
      outcome.from = rollback.from;
      outcome.to = rollback.to;
      outcome.reverted = rollback.reverted;

      const termination = terminations.get(sliceId) ?? null;
      const target = targetBySlice.get(sliceId);
      const shouldAbort = outcome.reverted || termination?.wasAlive === true;
      if (shouldAbort) {
        await events.append(sliceId, 'run.aborted', actor, {
          sliceId,
          reason: options.reason,
          scope: options.scope ?? null,
          sessionId: target?.sessionId ?? null,
          runId: target?.runId ?? null,
          pid: termination?.pid ?? null,
          wasAlive: termination?.wasAlive ?? false,
          terminated: termination?.terminated ?? false,
          killed: termination?.killed ?? false,
          stateFrom: rollback.from,
          stateTo: rollback.to,
          ...(options.sceneForSlice?.(sliceId) ?? {}),
          ...(options.snapshotPathForSlice
            ? { haltSnapshotPath: options.snapshotPathForSlice(sliceId) }
            : {}),
        });
        outcome.aborted = true;
      }
    } catch {
      // 事件写失败 / 状态机异常 —— 保留 outcome，不阻断其它片
    }
    outcomes.push(outcome);
  }

  return outcomes;
}
