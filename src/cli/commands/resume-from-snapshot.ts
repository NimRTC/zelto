// 拉闸后从快照续跑（优化 #2 / ADR-020）
//
// `core/lifecycle` 的 `planResume` 已经会判「从快照续 / 全量重跑」，
// `resume-guard.ts` 也会读事实；但 `zelto resume` 处理器此前**没有调它们** ——
// 判定写好了却没人执行，等于拉闸快照白采。这里把判定接到真实的续跑动作上。
//
// 安全边界（C3/C9）：
//   - 判定只读（planResumeForSlice 不写状态），不安全就交回人，不偷偷全量重跑；
//   - 真续必须装写集守卫（installResumeGuard），拿不到预约就 fail closed；
//   - 续跑段用 adapter.continueSession（不是 answer 的 resume()），
//     语义是「从卡住的地方继续」，而不是「回答问题」。
//
// C1: 状态只在文件里；C4: 续跑动作写 run.resumed 事件。

import type { EventStream } from '../../core/events/stream.js';
import type { ResumePlan } from '../../core/lifecycle/resume.js';
import type { ExecutorAdapter } from '../../core/ports/executor.js';
import type { SliceStore } from '../../core/slice/store.js';
import { classifyStall } from '../../core/stall/index.js';
import {
  collectSessionContinuation,
  installResumeGuard,
  planResumeForSlice,
} from './resume-guard.js';
import { autoGateAfterRun, markSliceStalled } from './run-support.js';
import { enforceWriteSet } from './runtime-guard.js';
import { createExecutorAdapter, loadConfig, resolveAgentCommand } from './shared.js';

export interface ResumeFromSnapshotContext {
  sliceId: string;
  projectRoot: string;
  zeltoDir: string;
  store: SliceStore;
  events: EventStream;
  existingWorktreePath: (id: string) => string | null;
  loadConfigFn?: () => ReturnType<typeof loadConfig>;
  createAdapterFn?: (adapterName: string, command: string, workDir: string) => ExecutorAdapter;
  /**
   * 可注入的副作用入口（测试用）。
   *
   * 这里的三个入口都会装钩子 / 跑门禁 / 读 git，不适合在单测里真跑；
   * 生产路径仍走默认实现，注入只替换执行边界，不改判定与状态迁移顺序。
   */
  installResumeGuardFn?: typeof installResumeGuard;
  autoGateAfterRunFn?: typeof autoGateAfterRun;
}

export interface ResumeFromSnapshotResult {
  /** 判定结论（给 CLI 打印理由用） */
  plan: ResumePlan;
  /** 实际动作 */
  action: 'continued' | 'full-rerun';
  /** 人话说明 */
  message: string;
  /** 续跑后的会话 id（只有 action==='continued' 时有） */
  sessionId?: string;
}

/**
 * 规划一次续跑，但**不执行**。
 *
 * 单独暴露是为了让 CLI 在任何路径上都能先把「为什么从这里续」说清楚，
 * 也便于测试只验判定、不真的起 agent。
 */
export async function planHaltResume(
  ctx: Pick<ResumeFromSnapshotContext, 'sliceId' | 'projectRoot' | 'zeltoDir'>,
): Promise<ResumePlan> {
  return planResumeForSlice({
    sliceId: ctx.sliceId,
    projectRoot: ctx.projectRoot,
    zeltoDir: ctx.zeltoDir,
    sessionContinuation: collectSessionContinuation(ctx.projectRoot),
  });
}

/**
 * 从拉闸快照续跑。
 *
 * **只在判定为 `resume-from-snapshot` 时起 agent**；其余情况返回
 * `full-rerun` 并附逐条理由，CLI 据此提示人自己决定要不要重跑 ——
 * 判定层从不替人做「全量重跑」这个动作。
 */
export async function resumeFromHaltSnapshot(
  ctx: ResumeFromSnapshotContext,
  opts?: { runId?: string | null; plan?: ResumePlan },
): Promise<ResumeFromSnapshotResult> {
  const plan = opts?.plan ?? (await planHaltResume(ctx));
  if (plan.judgment.decision !== 'resume-from-snapshot' || !plan.sessionId || !plan.cwd) {
    return {
      plan,
      action: 'full-rerun',
      message: `不续快照：${plan.summary}`,
    };
  }

  const cfg = (ctx.loadConfigFn ?? loadConfig)();
  const adapterName = cfg.agent.adapter ?? 'claude-agent';
  const command = resolveAgentCommand(adapterName, undefined, cfg);
  const makeAdapter =
    ctx.createAdapterFn ??
    ((name: string, cmd: string, workDir: string) =>
      createExecutorAdapter(name, cmd, undefined, workDir, ctx.projectRoot));
  const adapter = makeAdapter(adapterName, command, plan.cwd);

  if (!adapter.metadata.capabilities.resume || typeof adapter.continueSession !== 'function') {
    return {
      plan,
      action: 'full-rerun',
      message: `不能从快照续：适配器 ${adapter.name} 不支持续会话；${plan.summary}`,
    };
  }

  // C9 主防线：续跑前必须重新装运行时守卫。拿不到预约就拒绝 ——
  // 不能让 agent 在没有逐写判定的状态下继续写文件。
  const guard = await (ctx.installResumeGuardFn ?? installResumeGuard)({
    sliceId: ctx.sliceId,
    adapterType: adapterName,
    projectRoot: ctx.projectRoot,
  });

  let sessionId: string;
  try {
    const continued = await adapter.continueSession(
      plan.sessionId,
      '从拉闸快照恢复：检查当前 worktree，接着上次中断的位置继续完成这个切片。' +
        '不要重做已经完成的部分。',
      opts?.runId ? { runId: opts.runId } : undefined,
    );
    sessionId = continued.sessionId;
  } catch (err) {
    await guard.release();
    const msg = err instanceof Error ? err.message : String(err);
    return { plan, action: 'full-rerun', message: `快照续跑失败：${msg}（守卫已释放）` };
  }

  await ctx.events.append(ctx.sliceId, 'run.resumed', 'zelto', {
    sliceId: ctx.sliceId,
    resolution: 'halt_snapshot',
    haltSnapshotId: plan.snapshot?.id ?? null,
    originalSessionId: plan.sessionId,
    sessionId,
  });

  // 不能把 agent 丢在后台就返回 —— 那正是本仓反复踩的「孤儿 agent」：
  // 守卫还装着、没人 waitForExit、没人写结论、切片永远卡 running。
  // 所以这里同步等它结束，然后按 question.ts 同款收尾：释放守卫 → 记账 →
  // 写集审计（兜住绕过钩子的写入）→ 状态迁移 → 门禁 → 签字请求。
  const exitCode = await adapter.waitForExit(sessionId);
  await guard.release();
  await ctx.store.recordRun(ctx.sliceId, { ok: exitCode === 0, exitCode, phase: 'resume' });

  const withinBounds = await enforceWriteSet(ctx.sliceId, guard);
  if (exitCode !== 0) {
    await ctx.events.append(ctx.sliceId, 'run.aborted', 'zelto', {
      sliceId: ctx.sliceId,
      exitCode,
      ...(opts?.runId ? { runId: opts.runId } : {}),
      resolution: 'halt_snapshot',
    });
    await markSliceStalled(
      ctx.sliceId,
      classifyStall({
        type: 'build_failure',
        message: `Agent exited with code ${exitCode ?? 'signal'} after halt-snapshot resume`,
        attempts: 1,
      }),
      { exitCode, reason: 'agent failed after halt-snapshot resume' },
    );
    return {
      plan,
      action: 'continued',
      sessionId,
      message: `快照续跑结束但 agent 失败（退出码 ${exitCode ?? 'signal'}）—— 切片已退回 frozen，请人工处理。`,
    };
  }
  if (!withinBounds.ok) {
    return {
      plan,
      action: 'continued',
      sessionId,
      message: `快照续跑写集越界：${withinBounds.violations.join(', ')} —— 切片已退回 frozen，请扩写集后重跑。`,
    };
  }

  const current = await ctx.store.read(ctx.sliceId);
  current.stall.class = null;
  await ctx.store.write(current);
  await ctx.store.transit(ctx.sliceId, 'RUN_FINISH');
  await ctx.events.append(ctx.sliceId, 'run.finished', 'zelto', {
    sliceId: ctx.sliceId,
    exitCode: 0,
    resolution: 'halt_snapshot',
    ...(opts?.runId ? { runId: opts.runId } : {}),
  });
  await (ctx.autoGateAfterRunFn ?? autoGateAfterRun)(ctx.sliceId);

  return {
    plan,
    action: 'continued',
    sessionId,
    message: `${plan.summary} —— agent 已结束，门禁与签字请求已按正常收尾走完。`,
  };
}
