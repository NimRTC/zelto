// 收尾看门狗（ADR-164 / ADR-125 §2）——「监督进程自己卡在收尾的哪一步」
//
// 病灶（ZD-058 登记，ADR-125 第二节「待做」）：
//
//   ADR-125 第一节修的是「收尾**完成之后**挂住」（心跳 unref + 3 秒强制退出）。
//   第二节说的是另一件事：「收尾**过程中**挂住」——
//   实测（2026-12-08）确认：**第二节整段没实现**。
//
//   证据：
//     - `finishRun` 全程无任何超时（`grep timeout|Promise.race` → 零命中）；
//     - ADR-125 承诺的 `lastProgressAt` → 全仓零命中；
//     - 收尾流水线没有任何阶段记录 → 「最后一条进度事件」无从取；
//     - `task-watchdog` 的判据是「主管 pid 不在」→
//       收尾挂住时主管**还活着** → 判据不成立 → 什么都不发生。
//
//   现状：收尾挂住 → 主管进程还活着但不动 → 人只能自己看日志。
//
// ── 本模块解决什么 ─────────────────────────────────────────────────────
//
//   给「收尾流水线」一个**阶段**概念 + 一个**纯函数**判据：
//   「当前阶段停了多久？超过这一阶段的阈值没有？」
//
//   判据纯计算、只读入参 → C3。
//   阶段推进由调用方（cli/）记进已有的主管心跳文件 → C1（状态只在文件里）。
//   处置（写事件 + 退出）由调用方做 → C4。
//
// ── 为什么阈值要**分阶段**（ADR-164 决策 4）─────────────────────────
//
//   ADR-125 §2 原文说用 `GATE_TIMEOUT`（配置里的 `gate.timeoutSec`）。
//   但**门禁那一阶段本来就能跑满** `gate.timeoutSec`
//   （`core/gate/executor.ts` 的 `setTimeout(timeoutSec * 1000)`），
//   而且门禁会**重试**（`gate.retry.max`）——
//   所以门禁阶段的实际耗时上限是 `timeoutSec × (1 + retry.max)`。
//
//   直接照抄 `gate.timeoutSec` → **误杀正在正常跑门禁的收尾**。
//   那比挂住更糟：挂住只是浪费时间，误杀是**把好产物判成失败**。
//
// ── C2：本文件属于 core/，只用 Node 内置。
// ── C3：确定性 —— 不调模型、不触网、纯计算。

/**
 * 收尾流水线的阶段。
 *
 * 为什么要有阶段概念：ADR-125 §2 的判据是「**最后一条进度事件**距今超过阈值」，
 * 但「进度事件」必须能回答「**卡在哪一步**」——
 * 而收尾里唯一带阶段语义的事件是 `gate.executed` / `gate.result`，
 * 它们只覆盖门禁这一步。记账、审计、停机、状态迁移、结算全都没有。
 *
 * 阶段名会写进 `run.aborted` 的 payload（`finishPhase` 字段），
 * 所以**不要改名** —— 改了，历史事件里的阶段名就对不上了。
 */
export type FinishPhase =
  /** 记运行记录（写切片文件） */
  | 'record'
  /** 写集审计（含 git 调用、可能跑验收采集产物） */
  | 'audit'
  /** 停机分类 + 状态迁移 */
  | 'settle'
  /** 状态迁移到 frozen + 花费结算 */
  | 'transit'
  /** 门禁②（可能重试） */
  | 'gate'
  /** 签字请求 */
  | 'sign'
  /** 收尾完成 */
  | 'done';

/** 阶段顺序（用于判断「卡在第几步」）。 */
const PHASE_ORDER: FinishPhase[] = ['record', 'audit', 'settle', 'transit', 'gate', 'sign', 'done'];

/**
 * 各阶段的**超时阈值倍数**（相对 `gate.timeoutSec`）。
 *
 * 为什么用倍数而不是绝对毫秒：门槛要跟着配置走（`gate.timeoutSec` 默认 120 秒，
 * 可配 10~3600 秒）。写死绝对值会跟配置脱节。
 *
 * 每个倍数的理由：
 * - `record` / `settle` / `transit` / `sign`：写文件 + 写事件。
 *   事件流锁默认 5 秒超时（`core/events/lock.ts`），陈旧锁 30 秒自愈 ——
 *   这些阶段正常是**毫秒级**，1 倍门槛（= 一个门禁超时）已经极宽松。
 * - `audit`：要调 git（`core/sched/audit.ts` 的 `execFileSync`，自带 60 秒超时），
 *   失败路径还要跑验收（`core/progress/collect.ts`，**120 秒**）。
 *   所以给 2 倍 —— 但验收那 120 秒是它自己的上限，仍在 2 倍之内。
 * - `gate`：门禁命令本身就跑满 `timeoutSec`，还会重试 `retry.max` 次。
 *   **必须**留够 `1 + retry.max` 的余量 —— 照抄 `timeoutSec` 会误杀正常门禁。
 */
export const PHASE_TIMEOUT_MULTIPLIER: Record<FinishPhase, number> = {
  record: 1,
  audit: 2,
  settle: 1,
  transit: 1,
  gate: 3,
  sign: 1,
  done: 1,
};

/**
 * 一次收尾看门狗的判定输入。
 */
export interface FinishWatchdogInput {
  /** 当前阶段 */
  phase: FinishPhase;
  /** 进入当前阶段的时刻（毫秒时间戳） */
  phaseSince: number;
  /** 现在（毫秒时间戳）—— 注入是为了可测 */
  now: number;
  /** 基础门槛（配置里的 `gate.timeoutSec`，秒） */
  timeoutSec: number;
  /** 门禁最大重试次数（`gate.retry.max`）—— 门禁阶段要留够余量 */
  gateRetryMax?: number;
}

/**
 * 一次收尾看门狗的判定结论。
 */
export type FinishWatchdogDecision =
  /** 没超时 —— 继续收尾 */
  | { action: 'none'; thresholdMs: number; elapsedMs: number }
  /** 超时了 —— 主动退出并写 `run.aborted` */
  | {
      action: 'abort';
      thresholdMs: number;
      elapsedMs: number;
      /** 超时的是哪个阶段 */
      phase: FinishPhase;
      /** 卡了多久（毫秒） */
      stuckMs: number;
    };

/**
 * 求某个阶段的超时门槛（毫秒）。
 *
 * 门禁阶段要按 `1 + retry.max` 放行 —— 见 `PHASE_TIMEOUT_MULTIPLIER` 的说明。
 */
export function finishPhaseThresholdMs(
  phase: FinishPhase,
  timeoutSec: number,
  gateRetryMax = 0,
): number {
  const base = Math.max(1, timeoutSec) * 1000;
  const multiplier = PHASE_TIMEOUT_MULTIPLIER[phase] ?? 1;
  // 门禁阶段：命令本身就可能跑满 timeoutSec，还要乘上重试次数
  const retryFactor = phase === 'gate' ? 1 + Math.max(0, gateRetryMax) : 1;
  return base * multiplier * retryFactor;
}

/**
 * 判定收尾是否卡住。
 *
 * 纯函数（C3）：输入只有阶段、进入时刻、现在、门槛 —— 不读文件、不碰进程表。
 *
 * 「卡住」的判据：**当前阶段**停了超过这一阶段的门槛。
 *
 * 为什么按「当前阶段」而不是「总收尾时长」：
 *   总时长判据会把「门禁跑了 3 分钟」判成卡住 —— 而那是**正常**的。
 *   阶段判据问的是「**这一步**停了多久」，那才是卡住。
 *
 * @param input 判定输入
 */
export function decideFinishWatchdog(input: FinishWatchdogInput): FinishWatchdogDecision {
  const thresholdMs = finishPhaseThresholdMs(input.phase, input.timeoutSec, input.gateRetryMax);
  const elapsedMs = Math.max(0, input.now - input.phaseSince);

  if (elapsedMs > thresholdMs) {
    return {
      action: 'abort',
      thresholdMs,
      elapsedMs,
      phase: input.phase,
      stuckMs: elapsedMs,
    };
  }
  return { action: 'none', thresholdMs, elapsedMs };
}

/**
 * 阶段推进 → 更新阶段状态。
 *
 * 返回**新**的阶段与时刻 —— 不就地改（纯函数，便于测）。
 *
 * 「推进」的定义：进入一个**不同**的阶段就算推进。
 * 同阶段内反复写同一个阶段**不算**推进 —— 否则一个死循环里的阶段
 * 能靠反复写自己骗过看门狗。
 */
export function advanceFinishPhase(
  current: { phase: FinishPhase; since: number },
  next: FinishPhase,
  now: number,
): { phase: FinishPhase; since: number } {
  if (next === current.phase) return { phase: current.phase, since: current.since };
  return { phase: next, since: now };
}

/**
 * 阶段在流水线里的序号（用于报告「卡在第几步」）。
 */
export function finishPhaseIndex(phase: FinishPhase): number {
  const idx = PHASE_ORDER.indexOf(phase);
  return idx < 0 ? PHASE_ORDER.length : idx;
}

/**
 * 人能看的阶段名（中文）—— 写进 `run.aborted` 的 payload 时用。
 */
export function finishPhaseLabel(phase: FinishPhase): string {
  const labels: Record<FinishPhase, string> = {
    record: '记账',
    audit: '写集审计',
    settle: '停机分类',
    transit: '状态迁移与花费结算',
    gate: '门禁②',
    sign: '签字请求',
    done: '收尾完成',
  };
  return labels[phase] ?? phase;
}
