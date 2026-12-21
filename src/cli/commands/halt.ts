// zelto halt —— 拉闸
//
// 「高速」必须有刹车。现在 zelto 只有被动停机（agent 自己挂了、被 hook 拦了），
// 批次跑偏时人只能 Ctrl-C —— 进程一死，半成品 worktree、写集预约、
// 切片状态全留在盘上，恢复得全靠手工。
//
// `zelto halt` 让批次**主动**停下来：
//   1. 人喊停 → 写一份暂停请求到 `.zelto/halts/<scope>.json`（C1：状态只在文件里）
//   2. 正在跑的批次在安全点上读到它 → 不再启动新的 agent，
//      已经跑起来的 agent 被停掉（adapter.stop），现场保留
//   3. 人处理完 → `zelto halt --clear` 解除 → 重新跑批次继续
//
// 为什么要「文件 + 安全点」而不是「信号」：
//   - zelto 不常驻（AGENTS.md 禁区：常驻 daemon），两个进程之间没有通道
//   - 杀掉正在写的 agent 会留下半截文件；安全点停手能把现场交回给人
//
// C3: 判定确定 —— 读文件、比对作用域，没有模型参与
// C4: 每个动作写事件（拉闸、解除都留痕）

import { resolve } from 'node:path';
import { terminateProcessTree } from '../../adapters/process-tree.js';
import { type PersistentSessionData, SessionStore } from '../../adapters/session-store.js';
import { loadConfig } from '../../core/config/loader.js';
import type {
  CaptureHaltSnapshotOptions,
  HaltAbortOutcome,
  HaltAbortTarget,
  HaltLiveRun,
  HaltRollbackResult,
} from '../../core/halt/index.js';
import {
  abortHaltedRuns,
  captureHaltSnapshot,
  captureTail,
  findStuckRunningSlices,
  HaltStore,
  rollbackHaltedSlices,
} from '../../core/halt/index.js';
import { DEFAULT_HALT_TTL_MS } from '../../core/halt/store.js';
import { isProcessAlive, ReservationStore } from '../../core/sched/index.js';
import { events, existingWorktreePath, register, store, ZELTO_DIR } from './shared.js';

/**
 * 这个 halt store 用哪个默认 TTL。
 *
 * 优先级：`--ttl`（本次拉闸）> `config.yaml` 的 `haltTtlSec` > 30 分钟。
 *
 * 为什么要有配置项（ZD-023 剩余问题）：TTL 硬编码时，
 * 有人想「我这一轮暂停要留 2 小时」没有出口 ——
 * `HaltStore.request()` 支持传 TTL 参数，但 CLI 从来没暴露过。
 */
function defaultTtlMs(): number {
  try {
    const cfg = loadConfig();
    if (cfg.haltTtlSec !== undefined) {
      // `0` = 永不过期（人显式要的）
      return cfg.haltTtlSec === 0 ? 0 : cfg.haltTtlSec * 1000;
    }
  } catch {
    // 配置读不出来 → 退回默认（不因为配置坏了就拉不了闸）
  }
  return DEFAULT_HALT_TTL_MS;
}

function haltStore(ttlMs?: number): HaltStore {
  return new HaltStore(ZELTO_DIR, ttlMs ?? defaultTtlMs());
}

/** 打印现场：哪些切片在跑、预约还在谁手上、worktree 在哪 */
async function printScene(): Promise<void> {
  const ids = await store.list();
  const reservations = new ReservationStore(resolve(process.cwd(), '.zelto', 'locks'));
  const active = await reservations.active().catch(() => []);

  console.log('现场：');

  let printed = 0;
  for (const id of ids) {
    const slice = await store.read(id).catch(() => null);
    if (!slice) continue;

    const worktree = existingWorktreePath(id);
    const held = active.find((r) => r.sliceId === id);
    const interesting = slice.state === 'running' || Boolean(worktree) || Boolean(held);
    if (!interesting) continue;

    printed++;
    console.log(`  ${id} — ${slice.state}`);
    if (worktree) console.log(`    worktree:  ${worktree}`);
    if (held) console.log(`    预约:       ${held.writes.join(', ') || '(空)'}`);
    if (slice.state === 'running') {
      console.log(
        '    ⚠️  running 状态的切片不会自动回退 —— 人工确认后 zelto resume 或 zelto abandon',
      );
    }
  }

  if (printed === 0) {
    console.log('  （没有正在跑的切片，也没有未释放的预约）');
  }
}

/**
 * 从会话文件里找出「正在跑的 agent 运行」。
 *
 * 判据（确定性，C3）：会话状态是 `running`，对应的切片状态是 `running`，
 * 且进程还活着（`pid` 或 `agentPid`）。
 *
 * 只认「切片在 running」的会话：已回退 / 已完成切片的会话是陈旧残留，
 * 它的 pid 可能已被系统复用 —— 杀它会误伤无辜进程。
 */
async function discoverLiveAgentRuns(): Promise<HaltAbortTarget[]> {
  const sessionStore = new SessionStore(process.cwd());
  const targets: HaltAbortTarget[] = [];

  for (const sessionId of sessionStore.list()) {
    const session: PersistentSessionData | null = sessionStore.load(sessionId);
    if (session?.status !== 'running') continue;

    const slice = await store.read(session.sliceId).catch(() => null);
    if (slice?.state !== 'running') continue;

    const pid = livePidOf(session);
    if (!pid) continue;

    targets.push({
      sliceId: session.sliceId,
      pid,
      sessionId,
      runId: session.runId ?? null,
    });
  }

  return targets;
}

/** 会话里那个还活着的进程根 pid：先包装进程，再 agent 进程。 */
function livePidOf(session: PersistentSessionData): number | null {
  if (session.pid && isProcessAlive(session.pid)) return session.pid;
  if (session.agentPid && isProcessAlive(session.agentPid)) return session.agentPid;
  return null;
}

/** 一次拉闸快照的采集结果（给人看 / 给 --json 用）。 */
export interface HaltSnapshotReport {
  sliceId: string;
  /** 快照 id；没采到时为 null */
  snapshotId: string | null;
  /** 快照落盘的绝对路径；没采到时为 null */
  path: string | null;
  /** 没采到时说明为什么（采到时为 null） */
  reason: string | null;
}

/** 采集快照的入参：快照本身的选项 + 落点 + 可注入的只读依赖（测试用）。 */
export interface HaltSnapshotCaptureOptions extends CaptureHaltSnapshotOptions {
  /** `.zelto` 目录（绝对路径） */
  zeltoDir: string;
  /** 读会话文件；缺省读 `<repoRoot>/.zelto/sessions` */
  loadSession?: (sessionId: string) => PersistentSessionData | null;
  /** 会话里没有 cwd 时的回退（切片 worktree 路径） */
  worktreePathOf?: (sliceId: string) => string | null;
}

/**
 * 为**被拉闸处置过**的活运行逐片采集快照（v2-halt-resume-cli）。
 *
 * 只对 `liveRuns` 里的切片采（那是「拉闸时真有一个 run 在跑」的事实），
 * 且只在该片确实有处置结果时采 —— 没有活运行就没有现场，
 * **不伪造**一份空快照（否则续跑会把它当成「有现场」）。
 *
 * 尽力而为：单片失败只记录原因，绝不抛错阻断拉闸。
 * 原子落盘由 core 的 `captureHaltSnapshot` 负责（C1：状态只在文件里）。
 */
export async function captureSnapshotsForAborted(
  liveRuns: HaltAbortTarget[],
  outcomes: HaltAbortOutcome[],
  options: HaltSnapshotCaptureOptions,
): Promise<HaltSnapshotReport[]> {
  const outcomeBySlice = new Map(outcomes.map((o) => [o.sliceId, o]));
  const loadSession =
    options.loadSession ??
    ((sessionId: string) => new SessionStore(options.repoRoot).load(sessionId));
  const seen = new Set<string>();
  const reports: HaltSnapshotReport[] = [];

  for (const target of liveRuns) {
    if (seen.has(target.sliceId)) continue;
    seen.add(target.sliceId);

    // 没有被处置过 = 这一片没有可记录的拉闸现场。
    if (!outcomeBySlice.has(target.sliceId)) continue;

    const session = target.sessionId ? loadSession(target.sessionId) : null;
    const run: HaltLiveRun = {
      sliceId: target.sliceId,
      sessionId: target.sessionId ?? session?.sessionId ?? null,
      runId: target.runId ?? session?.runId ?? null,
      agentSessionId: session?.agentSessionId ?? null,
      cwd: session?.cwd ?? options.worktreePathOf?.(target.sliceId) ?? null,
      startupPhase: session?.startupPhase ?? null,
      lastActivityAt: session?.lastActivityAt ?? null,
      lastOutputAt: session?.lastOutputAt ?? null,
      output: session?.output ?? [],
      // 会话文件里没有分流的 stderr → 如实为 null（不伪造）
      stderr: null,
    };

    try {
      const captured = await captureHaltSnapshot(options.zeltoDir, run, options);
      reports.push({
        sliceId: target.sliceId,
        snapshotId: captured.snapshot?.id ?? null,
        path: captured.path,
        reason: captured.reason,
      });
    } catch (err) {
      // 快照失败不阻断拉闸：现场留不下，刹车也得先踩住。
      reports.push({
        sliceId: target.sliceId,
        snapshotId: null,
        path: null,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return reports;
}

/**
 * 把刚落盘的快照并入 abortOutcomes —— 事件载荷里要能离线复现现场。
 *
 * 只标记「采到了」的结果：采不到的不伪造，也不改变原有 result 形状。
 */
function withSnapshotIds(
  outcomes: HaltAbortOutcome[],
  reports: HaltSnapshotReport[],
): HaltAbortOutcome[] {
  const bySlice = new Map(reports.map((r) => [r.sliceId, r.snapshotId]));
  return outcomes.map((o) => {
    const snapshotId = bySlice.get(o.sliceId);
    return snapshotId ? { ...o, haltSnapshotId: snapshotId } : o;
  });
}

/** 打印终止 + 回退的结果（给人看现场交回得干不干净）。 */
function printAbortOutcomes(outcomes: HaltAbortOutcome[]): void {
  if (outcomes.length === 0) return;
  console.log('拉闸处置：');
  for (const o of outcomes) {
    const term = o.termination;
    const killed =
      term?.wasAlive === true
        ? term.killed
          ? '已终止（进程树）'
          : '终止信号已发但仍在存活'
        : '无存活进程';
    console.log(`  ${o.sliceId}: ${o.from} → ${o.to}（${killed}）`);
  }
}

/** 打印快照采集结果：落点要可复制、失败要说原因（不静默）。 */
function printSnapshotReports(reports: HaltSnapshotReport[]): void {
  if (reports.length === 0) return;
  console.log('');
  console.log('拉闸快照：');
  for (const r of reports) {
    if (r.path) {
      console.log(`  ${r.sliceId}: ${r.path}`);
    } else {
      console.log(`  ${r.sliceId}: 未采集（${r.reason ?? '未知原因'}）`);
    }
  }
}

/**
 * 把「卡在 running」的切片强制回退。
 *
 * 场景：批次进程崩了 / 被 Ctrl-C 杀了 —— 切片永远卡在 `running`，
 * 准入只认 `frozen`，于是它再也跑不了，只能手工 abandon。
 *
 * 判定标准是确定性的（C3）：状态是 `running`，且持有预约的进程已经死了。
 * 批次还活着时不动 —— 不能跟正在跑的批次抢切片。
 */
async function rollbackStuckSlices(reason: string, scope: string): Promise<HaltRollbackResult[]> {
  const reservations = new ReservationStore(resolve(process.cwd(), '.zelto', 'locks'));
  const all = await reservations.list().catch(() => []);
  const stuck = await findStuckRunningSlices(store, all);

  if (stuck.length === 0) return [];

  return rollbackHaltedSlices(store, events, stuck, {
    reason,
    scope,
    actor: 'human',
  });
}

register('halt', async (args) => {
  const isJson = args.includes('--json');
  const halts = haltStore();

  // ── zelto halt --help：用法说明 ─────────────────────────────────────
  // 不拦住的话 `--help` 会被当成一次真的拉闸 —— 拉闸是副作用动作，
  // 不能被一个只是想看说明的参数触发。
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: zelto halt [--scope <scope>] [--reason <text>] [--ttl <sec>]');
    console.log('       zelto halt --list                       查看当前暂停请求');
    console.log('       zelto halt --clear [--scope <scope>]    解除暂停（不带 scope 时解除全部）');
    console.log(
      '       zelto halt --rollback [--reason <text>] 回退卡在 running 的切片（批次已崩时用）',
    );
    console.log('');
    console.log('Scopes: all（所有批次）| batch（zelto run --parallel）| version-<label>');
    console.log('');
    console.log('拉闸时（v1-halt）：正在跑的 agent 进程会被终止（进程树），');
    console.log('被打断的切片退回 frozen，事件流写入 run.aborted —— 不依赖批次是否健康。');
    console.log('');
    console.log('有效期：默认 30 分钟。过期后不再拦住新工作（但仍会停下当时正在跑的活）。');
    console.log('过期不等于解除 —— 请求仍在盘上，要彻底清掉请用 --clear。');
    console.log('');
    console.log('--ttl <sec>：本次拉闸的有效期（秒）。0 = 永不过期。');
    console.log('            不给时用 config.yaml 的 haltTtlSec，都没有则 30 分钟。');
    return 0;
  }

  // ── fail closed：未知参数直接拒绝，绝不默认拉闸 ─────────────────────
  // 拉闸是状态型副作用（写 .zelto/halts/ + batch.halted 事件）。
  // 未识别的参数（拼写错误、多余的位置参数、缺值的 --scope/--reason）
  // 必须返回非零退出码且不产生任何副作用，而不是按 scope=all 执行。
  const KNOWN_VALUE_FLAGS = new Set(['--scope', '--reason', '--ttl']);
  const KNOWN_BOOL_FLAGS = new Set(['--list', '--clear', '--rollback', '--json']);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (KNOWN_VALUE_FLAGS.has(a)) {
      const v = args[i + 1];
      if (v === undefined || v.startsWith('--')) {
        console.error(`halt: ${a} 缺少取值`);
        console.error(
          'Usage: zelto halt [--scope <scope>] [--reason <text>] [--ttl <sec>] [--json]',
        );
        return 1;
      }
      i++;
      continue;
    }
    if (KNOWN_BOOL_FLAGS.has(a)) continue;
    if (a.startsWith('-')) {
      console.error(`halt: 未识别的参数 ${a}`);
      console.error('Usage: zelto halt [--scope <scope>] [--reason <text>]');
      console.error('       zelto halt --list | --clear [--scope <scope>] | --rollback');
      return 1;
    }
    console.error(`halt: 未识别的参数 ${a}`);
    console.error('Usage: zelto halt [--scope <scope>] [--reason <text>]');
    console.error('       zelto halt --list | --clear [--scope <scope>] | --rollback');
    return 1;
  }

  // 模式互斥：--list / --clear / --rollback 一次只能用一个
  const modeCount =
    (args.includes('--list') ? 1 : 0) +
    (args.includes('--clear') ? 1 : 0) +
    (args.includes('--rollback') ? 1 : 0);
  if (modeCount > 1) {
    console.error('halt: --list、--clear、--rollback 一次只能用一个');
    return 1;
  }

  // ── zelto halt --list：看当前暂停请求 ───────────────────────────────
  if (args.includes('--list')) {
    const list = await halts.list();
    if (isJson) {
      console.log(JSON.stringify({ halts: list }, null, 2));
      return 0;
    }
    if (list.length === 0) {
      console.log('没有暂停请求（批次在正常跑）。');
      return 0;
    }
    console.log('暂停请求：');
    for (const h of list) {
      const expired = halts.isExpired(h);
      console.log(`  ${h.scope} — ${h.requestedAt.slice(0, 19)} by ${h.requestedBy}`);
      if (h.reason) console.log(`    原因: ${h.reason}`);
      // 有效期要说清楚：过期之后它**不再拦新工作**，
      // 但**仍然会停下正在跑的活**（人喊停就是喊停）。
      if (h.expiresAt) {
        console.log(
          `    有效期: 至 ${h.expiresAt.slice(0, 19)}` +
            (expired ? '（已过期 —— 不再拦新工作，但仍会停下正在跑的活）' : ''),
        );
      } else {
        console.log('    有效期: 永不过期');
      }
    }
    return 0;
  }

  // ── zelto halt --clear：解除暂停 ────────────────────────────────────
  // 不带 --scope 时解除全部 —— 「全部停」之后要恢复，逐个 scope 去解容易漏
  if (args.includes('--clear')) {
    const scopeIdx = args.indexOf('--scope');
    const hasScope = scopeIdx >= 0;
    const scope = hasScope ? args[scopeIdx + 1] : null;

    if (hasScope && scope) {
      const removed = await halts.clear(scope);
      if (isJson) {
        console.log(JSON.stringify({ scope, cleared: removed }));
        return 0;
      }
      if (!removed) {
        console.log(`没有 scope="${scope}" 的暂停请求（可能已经解除了）。`);
        return 0;
      }
      console.log(`✅ 已解除暂停（scope: ${scope}）`);
      console.log('   重新跑批次即可继续：zelto run --parallel <ids>');
      return 0;
    }

    const removed = await halts.clearAll();
    if (isJson) {
      console.log(JSON.stringify({ cleared: removed.map((r) => r.scope) }));
      return 0;
    }
    if (removed.length === 0) {
      console.log('没有暂停请求（批次在正常跑）。');
      return 0;
    }
    console.log(`✅ 已解除全部暂停（${removed.map((r) => r.scope).join('、')}）`);
    console.log('   重新跑批次即可继续：zelto run --parallel <ids>');
    return 0;
  }

  // ── zelto halt --rollback：回退卡在 running 的切片 ─────────────────
  //
  // 批次进程崩了 / 被 Ctrl-C 杀了的时候，切片永远卡在 `running`，
  // 准入只认 `frozen`，它就再也跑不了。这里把它们强制回退。
  //
  // 不写暂停请求：这些切片对应的批次已经死了，再喊停没有意义，
  // 反而会把后续的批次也挡住。
  if (args.includes('--rollback')) {
    const scopeIdx = args.indexOf('--scope');
    const scope = scopeIdx >= 0 ? args[scopeIdx + 1] : 'all';
    const reasonIdx = args.indexOf('--reason');
    const reason = reasonIdx >= 0 ? args[reasonIdx + 1] : '回退卡死的切片';

    const results = await rollbackStuckSlices(reason, scope);

    if (isJson) {
      console.log(JSON.stringify({ rolledBack: results, reason, scope }, null, 2));
      return 0;
    }

    if (results.length === 0) {
      console.log('没有卡在 running 的切片（批次还活着，或都已处理）。');
      return 0;
    }

    console.log(`↩️  已回退 ${results.length} 个卡在 running 的切片（原因: ${reason}）`);
    for (const r of results) {
      if (r.reverted) {
        console.log(`  ${r.sliceId}: ${r.from} → ${r.to}（stall: human_halt）`);
      } else {
        console.log(`  ${r.sliceId}: 状态未变（${r.from}），已标记 stall: human_halt`);
      }
    }
    console.log('');
    console.log('继续跑：zelto resume <id> → zelto run <id>');
    console.log('写集预约仍保留（C9）：确认现场后再 zelto reservation release <id>。');
    return 0;
  }

  // ── zelto halt：拉闸 ────────────────────────────────────────────────
  const scopeIdx = args.indexOf('--scope');
  const scope = scopeIdx >= 0 ? args[scopeIdx + 1] : 'all';
  const reasonIdx = args.indexOf('--reason');
  const reason = reasonIdx >= 0 ? args[reasonIdx + 1] : '人工拉闸';

  // ── --ttl：本次拉闸的有效期（秒）───────────────────────────────────
  //
  // ZD-023 剩余问题：TTL 硬编码 30 分钟，CLI 从来没暴露过出口。
  // 现在有三级来源：`--ttl` > `config.yaml` 的 `haltTtlSec` > 30 分钟。
  //
  // 判据：**必须是**一个非负整数秒。
  // - 负数 → 报错（那不是「更短的 TTL」，是笔误）
  // - 非数字 → 报错
  // - `0` → 永不过期（人显式要的）
  const ttlIdx = args.indexOf('--ttl');
  let ttlMs: number | undefined;
  if (ttlIdx >= 0) {
    const raw = args[ttlIdx + 1];
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isFinite(parsed) || parsed < 0 || String(parsed) !== raw.trim()) {
      console.error(`halt: --ttl 需要一个非负整数秒，收到 "${raw}"`);
      console.error('  0 = 永不过期');
      return 1;
    }
    ttlMs = parsed === 0 ? 0 : parsed * 1000;
  }

  const req = await halts.request(scope, 'human', reason, ttlMs);

  await events.append('batch', 'batch.halted', 'human', {
    scope,
    reason,
    haltId: req.id,
    requestedAt: req.requestedAt,
    // 把有效期一起记进事件 —— 事后回看时能一眼看出「这次拉闸打算管多久」
    //（ZD-023 剩余问题 1：事件流里分不清「人真的喊停」与「读到陈旧请求」）。
    expiresAt: req.expiresAt,
  });

  // ── 高可用拉闸（v1-halt）：主动终止 + 回退 + 写 run.aborted ──────────
  //
  // 原来拉闸只写暂停请求，靠正在跑的批次在安全点自己收手 —— 批次活着且
  // 健康时够用；批次死了 / 卡住 / 没在轮询时，拉闸就成了「一纸没人执行的
  // 命令」。这里把「停掉正在跑的 agent」从批次手里接过来：终止进程树、
  // 切片退回 frozen、事件流写 run.aborted —— 不依赖批次的健康状态，
  // 即使其他模块异常，人也能通过这条独立的 halt 路径收回控制权。
  //
  // 幂等：重复拉闸时，已死的进程不会二次终止，已回退的切片不再迁移，
  // 也不会重复写 run.aborted。
  const liveRuns = await discoverLiveAgentRuns();
  const sessionStore = new SessionStore(process.cwd());
  const abortOutcomes = await abortHaltedRuns(
    store,
    events,
    liveRuns,
    {
      reason,
      scope,
      actor: 'human',
      // 现场证据与快照路径都写进 run.aborted —— 事件流离机导出后仍能复现
      // 「当时最后几行输出是什么、快照落在哪」（优化 #2 / ADR-020）。
      sceneForSlice: (sliceId) => {
        const target = liveRuns.find((r) => r.sliceId === sliceId);
        const session = target?.sessionId ? sessionStore.load(target.sessionId) : null;
        const stdout = captureTail(session?.output?.join('') ?? '', 20, 4000);
        return {
          haltStdoutTail: stdout.lines.map((l) => l.text),
          haltTailTruncated: stdout.truncated,
          haltCapturedAt: session?.lastActivityAt ?? null,
        };
      },
      snapshotPathForSlice: (sliceId) => resolve(ZELTO_DIR, 'halt-snapshots', `${sliceId}.json`),
    },
    terminateProcessTree,
  );

  // ── 拉闸快照（v2-halt-resume-cli）：现场要能被续跑读回 ────────────────
  //
  // 只对被**真正处置过**的切片采快照（有终止结果或确实回退过的）：
  // 没有存活 run 就没有现场可存 —— 空场景下不伪造一份空快照，
  // 否则续跑会把它当成「有现场」而误以为可以续。
  const snapshotResults = await captureSnapshotsForAborted(liveRuns, abortOutcomes, {
    zeltoDir: ZELTO_DIR,
    repoRoot: process.cwd(),
    reason,
    scope,
    haltId: req.id,
    worktreePathOf: existingWorktreePath,
  });

  // 把快照 id 并进处置结果：events 载荷与 JSON 输出都能回答
  // 「这一片的拉闸现场存在哪」，人离机复盘不用先翻目录。
  const sceneAnnotated = withSnapshotIds(abortOutcomes, snapshotResults);

  if (isJson) {
    console.log(
      JSON.stringify(
        {
          halted: true,
          aborted: sceneAnnotated,
          snapshots: snapshotResults,
          ...req,
        },
        null,
        2,
      ),
    );
    return 0;
  }

  console.log(`⏸️  已拉闸（scope: ${scope}）`);
  console.log(`   原因: ${reason}`);
  if (req.expiresAt) {
    console.log(
      `   有效期: 至 ${req.expiresAt.slice(0, 19)}（过期后不再拦新工作，但仍会停下正在跑的活）`,
    );
  } else {
    console.log('   有效期: 永不过期');
  }
  console.log('');
  await printScene();
  console.log('');
  printAbortOutcomes(abortOutcomes);
  if (abortOutcomes.length > 0) {
    console.log('正在跑的 agent 进程已被终止（进程树），被打断的切片已退回 frozen。');
  } else {
    console.log(
      '正在跑的批次会在下一个安全点停下来（不再启动新的 agent，已跑的 agent 会被停掉）。',
    );
  }
  // 拉闸快照：现场落点要说清楚，续跑/事后复现都靠它（v2-halt-resume-cli）
  printSnapshotReports(snapshotResults);
  console.log(`处理完之后：zelto halt --clear${scope === 'all' ? '' : ` --scope ${scope}`}`);

  // 顺带留一份快照：现场要能被事后回看（C4）
  try {
    const { captureSnapshot } = await import('./snapshot.js');
    const snap = await captureSnapshot();
    console.log('');
    console.log(`   现场快照: ${snap.id}`);
  } catch {
    // 快照失败不阻断拉闸
  }

  return 0;
});
