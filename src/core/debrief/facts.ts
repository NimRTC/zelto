// 复盘事实的**提取**（ADR-175 D3 / D4）
//
// 这一层只做一件事：把事件流里**已经在的事实**（门禁结果、停机分类、
// 退回、越界、写入放行）摊平成一批扁平的记录。**不做任何判定** ——
// 判定全部在 `insights.ts`（同样是纯函数）。
//
// ── 为什么事实与判定分开 ─────────────────────────────────────────────
//
// 判据会被反复调（ADR-175 §4.1 的教训：初稿判据在本仓 44/51 次门禁上恒真，
// 是在真实数据上跑了一遍才发现的）。事实提取若能单测，
// 调阈值就只需要重跑纯函数，不必构造一遍事件流。
//
// C2: 只用 Node 内置；不 import adapters/
// C3: 纯函数 —— 入参是已读好的事件，不出网、不读时钟

// 例外说明（P2-2）：耗时样本按「并发口径」分组时，`gateMode` 取自事件 payload
// 里的 `via`（自动门禁写 `auto-gate:serial|parallel`）。并发时同一条命令会
// 与别的门禁抢 CPU/磁盘，耗时不可比；混在一起算 p90 会让 `gate-slow` 两边都判错。

import type { EventEnvelope } from '../events/stream.js';

/** 一条门禁命令的结果（一行 `gate.result.results[]`）。 */
export interface GateCommandRun {
  command: string;
  passed: boolean;
  durationMs: number | null;
  /**
   * 这条样本的并发口径（取自 `gate.result` 的 `via`）：
   * `'parallel'` = 并行批次收尾时并发跑的门禁；`'serial'` = 前台单片串行；
   * `null` = 老事件，没有口径。
   *
   * 为什么必须分开：门禁并发后同一命令的耗时分布是两种（并发时互相抢 CPU/磁盘），
   * 混在一起算 p90 会让 `gate-slow` 的基线既不代表串行也不代表并发。
   */
  gateMode: 'serial' | 'parallel' | null;
  /**
   * 失败的**用例名**（ZD-027 的结构化失败清单）。
   *
   * 空数组有两种含义，调用方必须分开：
   * - 命令**通过** → 本来就没有失败用例（正常）；
   * - 命令**失败**但清单为空 → **证据缺失**（老事件早于 ZD-027），
   *   此时不许拿它去比「失败用例名集合」（ADR-175 §4.2）。
   */
  failureNames: string[];
}

/** 一次门禁执行（一条 `gate.result` 事件）。 */
export interface GateRun {
  sliceId: string;
  ts: string;
  /**
   * 运行代 —— `run.started` / `run.resumed` 各推进一次。
   *
   * 为什么需要：`gate-flaky` 判的是「**同一次运行里**同一命令既过又败」。
   * 跨运行的过→败是正常的（改了代码），不是抖动。没有这个代际号，
   * 判据会把「一次正常的返工」误判成「门禁不稳定」。
   */
  runGeneration: number;
  passed: boolean;
  commands: GateCommandRun[];
  /** 切片级验收的结论（`acceptance.status`）；老事件没有这个字段时为 null。 */
  acceptanceStatus: string | null;
  /** 门禁命令里是否有一条名字含 `acceptance` 且通过了（ADR-033 的回退口径）。 */
  acceptanceRanViaCommand: boolean;
}

/** 一次停机（`stall.classified`）。 */
export interface StallFact {
  sliceId: string;
  ts: string;
  stallClass: string;
}

/** 一次退回（`sign.revised` / `sign.returned`）。 */
export interface SignLoopFact {
  sliceId: string;
  ts: string;
  type: 'sign.revised' | 'sign.returned';
}

/** 一次越界记录（`policy.violation` 且 `violations` 非空）。 */
export interface ViolationFact {
  sliceId: string;
  ts: string;
  paths: string[];
}

/** 一次被放行的写入（`policy.decision` + `decision: 'allow'` + `targets`）。 */
export interface WriteFact {
  sliceId: string;
  ts: string;
  path: string;
}

/** 摊平后的全部事实。 */
export interface DebriefFacts {
  gateRuns: GateRun[];
  stalls: StallFact[];
  signLoops: SignLoopFact[];
  violations: ViolationFact[];
  writes: WriteFact[];
}

/** `gate.result` payload 里用到的字段形态（与 `core/gate/types.ts` 对齐）。 */
interface GateResultPayloadLike {
  passed?: boolean;
  acceptance?: { status?: string } | null;
  /** 门禁是从哪儿发起的（`cli` / `web` / `auto-gate:serial` / `auto-gate:parallel`） */
  via?: string;
  results?: Array<{
    command?: string;
    passed?: boolean;
    durationMs?: number;
    failures?: Array<{ test?: string }>;
  }>;
}

/** 从 `via` 取并发口径。只有 `auto-gate:*` 才说明是自动门禁的哪条路径。 */
function gateModeFrom(via: unknown): 'serial' | 'parallel' | null {
  if (via === 'auto-gate:parallel') return 'parallel';
  if (via === 'auto-gate:serial') return 'serial';
  return null;
}

/**
 * 「验收专用」事件与紧随其后的命令结果之间允许的最大间隔（毫秒）。
 *
 * 实测两条相距 1–2ms（`runAcceptance` 在命令结果之后立刻 append）。
 * 没有时间窗时，一条**孤立**的验收事件会被任意远之后的下一条命令结果
 * 认领成「同一次门禁」—— 跨了 run.started 也照认，于是下一轮的 `passed`
 * 被上一轮的残留污染。窗口给到 10 秒：远大于实测，又远小于任何两次门禁的间隔。
 */
export const ACCEPTANCE_PAIR_WINDOW_MS = 10_000;

/** 解析事件时间戳；缺失或坏值 → null（无法比较 = 不合并）。 */
function tsMs(ts: string): number | null {
  if (!ts) return null;
  const ms = Date.parse(ts);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * 从一批事件里提取事实。
 *
 * @param eventsBySlice 切片 id → 该片的事件（**按文件顺序**，即写入顺序）
 *
 * 为什么按文件顺序而不重新按 ts 排序：`run.started` 与 `gate.result`
 * 的先后关系是**写入顺序**决定的；ts 在跨进程写入时可能相同或回退，
 * 拿 ts 重排会把「先跑后改」颠倒过来，代际号就错位了。
 */
export function collectFacts(eventsBySlice: Map<string, EventEnvelope[]>): DebriefFacts {
  const gateRuns: GateRun[] = [];
  const stalls: StallFact[] = [];
  const signLoops: SignLoopFact[] = [];
  const violations: ViolationFact[] = [];
  const writes: WriteFact[] = [];

  for (const [sliceId, events] of eventsBySlice) {
    let runGeneration = 0;
    /**
     * 上一条 `gate.result` 是不是「验收专用」的那条（无命令、只有 `acceptance`）。
     *
     * 为什么需要：一次门禁会写 **两条** `gate.result` ——
     * 一条是命令结果（`results[]`），另一条单独承载切片级验收
     * （`src/core/gate/executor.ts` 的 `runAcceptance` 自己 append 一条）。
     * 实测本仓 190 条 `gate.result` 里有 **54 条**是这种「验收专用」，两者相距 1–2ms。
     *
     * 不合并的后果（实测）：验收那条 `passed: true` 会被当成一次**独立且通过的门禁**，
     * 于是 `retry-wasted` 的「连续失败」被打断 —— 排除验收事件后，
     * 本仓的相邻单调对从 1 组涨到 4 组，其中两组还带真实失败清单。
     * 判据没报错，只是把「浪费」看成了「没有浪费」。
     */
    let pendingAcceptance: { status: string | null; ts: string } | null = null;
    for (const e of events) {
      switch (e.type) {
        case 'run.started':
        case 'run.resumed':
          runGeneration += 1;
          // 新一轮开始：上一轮残留的挂起验收不许被这一轮的命令结果认领。
          // （代际号变了，但挂起项本身不会自己消失 —— 必须显式清。）
          pendingAcceptance = null;
          break;
        case 'gate.result': {
          const payload = (e.payload ?? {}) as GateResultPayloadLike;
          const commands: GateCommandRun[] = [];
          const gateMode = gateModeFrom(payload.via);
          for (const r of payload.results ?? []) {
            if (typeof r?.command !== 'string') continue;
            // `durationMs` 只认有限非负数 —— 负数/NaN 是坏数据，
            // 拿它去比 p90 会得出「这次特别快」的假结论。
            const duration =
              typeof r.durationMs === 'number' && Number.isFinite(r.durationMs) && r.durationMs >= 0
                ? r.durationMs
                : null;
            const names: string[] = [];
            for (const f of r.failures ?? []) {
              const name = typeof f?.test === 'string' ? f.test.trim() : '';
              if (name) names.push(name);
            }
            commands.push({
              command: r.command,
              passed: r.passed === true,
              durationMs: duration,
              // 排序 + 去重：判据比的是「集合」，不是顺序。
              failureNames: [...new Set(names)].sort(),
              gateMode,
            });
          }
          const acceptanceStatus =
            typeof payload.acceptance?.status === 'string' ? payload.acceptance.status : null;
          const ts = typeof e.ts === 'string' ? e.ts : '';

          // ── 验收专用事件：挂起，等紧跟其后的那条命令结果 ────────────
          if (commands.length === 0 && acceptanceStatus !== null) {
            // 前一条挂起还没被认领 —— 说明它不是「成对写入」的那一半
            // （比如更老的事件格式）。不许静默丢掉：它作为独立运行保留，
            // 否则「验收失败但不影响任何判据」就成了新的静默。
            if (pendingAcceptance) {
              gateRuns.push({
                sliceId,
                ts: pendingAcceptance.ts,
                runGeneration,
                passed: pendingAcceptance.status === 'passed',
                commands: [],
                acceptanceStatus: pendingAcceptance.status,
                acceptanceRanViaCommand: false,
              });
            }
            pendingAcceptance = { status: acceptanceStatus, ts };
            break;
          }

          // ── 命令结果：若有挂起的验收，把它并进来（同一次门禁）────────
          //
          // 判定「同一次」的口径是「相邻」而不是「同一个 id」—— 事件里
          // 没有能把两者配对的稳定字段（`run` 是 null，`runSeq` 每次自增）。
          // 实测两条相距 1–2ms 且 runSeq 连续，相邻是唯一可用的口径。
          //
          // `passed` 取**两者都会通过才算通过**：验收失败会让门禁失败
          // （`executor.ts` 里 `acceptance.status === 'failed'` 会把 passed 置 false），
          // 但老事件的命令结果可能写在自己那条上，取合取两种格式都对。
          //
          // 只在**时间窗内**才认领：挂起的验收若离这条命令结果太远，
          // 它就不是「成对写入」的那一半（流被截断、老格式、跨轮残留），
          // 按孤立事件处理 —— 留痕，但不污染这一轮。
          const pendingTs = pendingAcceptance ? tsMs(pendingAcceptance.ts) : null;
          const cmdTs = tsMs(ts);
          const withinWindow =
            pendingAcceptance !== null &&
            (pendingTs === null ||
              cmdTs === null ||
              cmdTs - pendingTs <= ACCEPTANCE_PAIR_WINDOW_MS);
          const pairedAcceptance = withinWindow ? pendingAcceptance : null;
          if (pendingAcceptance && !pairedAcceptance) {
            gateRuns.push({
              sliceId,
              ts: pendingAcceptance.ts,
              runGeneration,
              passed: pendingAcceptance.status === 'passed',
              commands: [],
              acceptanceStatus: pendingAcceptance.status,
              acceptanceRanViaCommand: false,
            });
          }
          const mergedAcceptance = pairedAcceptance?.status ?? acceptanceStatus;
          pendingAcceptance = null;
          const acceptanceRanViaCommand = commands.some(
            (c) => c.passed && c.command.includes('acceptance'),
          );
          gateRuns.push({
            sliceId,
            ts,
            runGeneration,
            passed: payload.passed === true && mergedAcceptance !== 'failed',
            commands,
            acceptanceStatus: mergedAcceptance,
            acceptanceRanViaCommand,
          });
          break;
        }
        case 'stall.classified': {
          const cls = String(e.payload?.class ?? e.payload?.stallClass ?? '').trim();
          if (cls) {
            stalls.push({ sliceId, ts: typeof e.ts === 'string' ? e.ts : '', stallClass: cls });
          }
          break;
        }
        case 'sign.revised':
        case 'sign.returned':
          signLoops.push({
            sliceId,
            ts: typeof e.ts === 'string' ? e.ts : '',
            type: e.type,
          });
          break;
        case 'policy.violation': {
          const raw = e.payload?.violations;
          const paths = Array.isArray(raw)
            ? [...new Set(raw.filter((p): p is string => typeof p === 'string' && p.trim() !== ''))]
            : [];
          if (paths.length > 0) {
            violations.push({ sliceId, ts: typeof e.ts === 'string' ? e.ts : '', paths });
          }
          break;
        }
        case 'policy.decision': {
          if (String(e.payload?.decision ?? '') !== 'allow') break;
          const targets = e.payload?.targets;
          if (!Array.isArray(targets)) break;
          for (const t of targets) {
            const p = typeof t === 'string' ? t.trim() : '';
            if (p) writes.push({ sliceId, ts: typeof e.ts === 'string' ? e.ts : '', path: p });
          }
          break;
        }
        default:
          break;
      }
    }

    // 流末尾还挂着的验收事件 —— 它是「这条流最后一次门禁只写了验收、
    // 没写命令结果」（少见，但事件流可能被截断，或老格式如此）。
    // 保留为独立运行，理由与循环内那条相同：不许静默吞掉证据。
    if (pendingAcceptance) {
      gateRuns.push({
        sliceId,
        ts: pendingAcceptance.ts,
        runGeneration,
        passed: pendingAcceptance.status === 'passed',
        commands: [],
        acceptanceStatus: pendingAcceptance.status,
        acceptanceRanViaCommand: false,
      });
      pendingAcceptance = null;
    }
  }

  // 排序只为**稳定**（Map 的插入序虽然稳定，但调用方传入的键序不该影响输出）。
  return {
    gateRuns: sortBy(gateRuns, (r) => [r.sliceId, r.ts, String(r.runGeneration)]),
    stalls: sortBy(stalls, (s) => [s.sliceId, s.ts, s.stallClass]),
    signLoops: sortBy(signLoops, (s) => [s.sliceId, s.ts, s.type]),
    violations: sortBy(violations, (v) => [v.sliceId, v.ts, v.paths.join(',')]),
    writes: sortBy(writes, (w) => [w.sliceId, w.ts, w.path]),
  };
}

/** 按一组键稳定排序（键全等时保留原序，保证同输入同输出）。 */
function sortBy<T>(items: T[], keysOf: (item: T) => string[]): T[] {
  return items
    .map((item, index) => ({ item, index, keys: keysOf(item) }))
    .sort((a, b) => {
      for (let i = 0; i < Math.max(a.keys.length, b.keys.length); i += 1) {
        const ka = a.keys[i] ?? '';
        const kb = b.keys[i] ?? '';
        if (ka < kb) return -1;
        if (ka > kb) return 1;
      }
      return a.index - b.index;
    })
    .map((x) => x.item);
}

/**
 * 一组数值的 p90（最近秩法）。
 *
 * @returns 空数组返回 null —— 「测不到」不是「0」。
 */
export function percentile90(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil(0.9 * sorted.length));
  return sorted[Math.min(sorted.length - 1, rank - 1)];
}

/**
 * 耗时样本的分组键：**命令 × 并发口径**。
 *
 * 门禁并发之后，同一条命令的耗时是两种分布（并发时互相抢 CPU/磁盘）：
 * 串行 20s 与「并发 4 份时的 60s」放在一起算 p90，基线既不代表串行也不代表并发，
 * `gate-slow` 会两边都判错。老事件没有口径 → 归到 `unknown` 一组（仍可比较）。
 */
export function durationHistoryKey(
  command: string,
  gateMode: 'serial' | 'parallel' | null,
): string {
  return `${gateMode ?? 'unknown'}\u0000${command}`;
}

/** 统计每条命令的历史耗时样本（跨切片、按并发口径分开，用于 `gate-slow` 的基线）。 */
export function commandDurationHistory(facts: DebriefFacts): Map<string, number[]> {
  const history = new Map<string, number[]>();
  for (const run of facts.gateRuns) {
    for (const c of run.commands) {
      if (c.durationMs === null) continue;
      const key = durationHistoryKey(c.command, c.gateMode);
      const list = history.get(key) ?? [];
      list.push(c.durationMs);
      history.set(key, list);
    }
  }
  return history;
}
