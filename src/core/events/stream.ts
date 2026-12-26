// Event stream — append-only, typed events
// See docs/zelto-技术架构.md §5.3

/**
 * 全部事件类型。
 *
 * 为什么是「一个数组 + 一个派生类型」而不是「一个手写的联合类型」：
 * 事件类型是契约（`contracts/schemas/event-envelope.json` 的 enum 是真源），
 * 这份清单要同时被三处使用 ——
 *
 * 1. `EventType` 联合类型（派生自它，编译期给全链路类型检查）；
 * 2. 审计摘要表 `core/audit/trail.ts`（键类型是 `Record<EventType, ...>`，
 *    少写一种事件就**编译不过**，不必等到运行时才发现审计退化成 `Event: X`）；
 * 3. 契约一致性测试（枚举它，与 schema 的 enum 对账）。
 *
 * 以前它是一个手写的联合类型，于是加事件类型的人只改联合类型，
 * schema 与摘要表就悄悄漂移 —— ADR-036 加的 4 个事件类型从未进过 schema enum，
 * 直到这次补齐才发现「代码能发、契约不认」。
 * 改成数组派生之后，漂移在编译期或测试期就会暴露。
 */
export const EVENT_TYPES = [
  'slice.state.changed',
  'slice.baseline_registered',
  'slice.drift_detected',
  'slice.hotfix',
  // ADR-181: ownership assignment/change trail (append-only)
  'slice.ownership_declared',
  'project.policy_migrated',
  'spec.drafted',
  'spec.checked',
  // ADR-122 决策 3：写集边界变更留痕（append-only，不改不删）
  'spec.writeset.changed',
  'spec.frozen',
  'boundary.rehashed',
  // ADR-159：验收摘要被**人**重锚（验收套件在冻结之后落地，由人确认一次）
  'acceptance.reanchored',
  'clarify.question',
  'clarify.answer',
  'run.started',
  'run.resumed',
  'run.stalled',
  'run.finished',
  'run.aborted',
  'policy.decision',
  'policy.anchor_mismatch',
  'policy.violation',
  'reservation.acquired',
  'reservation.released',
  'gate.executed',
  'gate.result',
  'gate.retry',
  'stall.classified',
  'question.raised',
  'question.answered',
  'budget.spent',
  'llm.called',
  'queue.enqueued',
  'queue.dequeued',
  'sign.requested',
  'sign.approved',
  'sign.rejected',
  'sign.revoked',
  'batch.halted',
  // ADR-174 §3.2：批次续跑（人显式触发，不是自动的）
  'batch.resumed',
  'merge.completed',
  'merge.planned',
  'merge.phase_complete',
  'merge.conflict',
  // ADR-158 决策六：拒绝也写事件 —— 「压根没开始合」与「合的时候撞了」
  // 是**不同的事实**，事后审计必须分得清。
  'merge.refused',
  'merge.stale_base',
  'sched.admitted',
  'sched.blocked',
  'worktree.created',
  'worktree.removed',
  'worktree.base_resolved',
  'coord.dep_added',
  'coord.phase_ready',
  'coord.phase_complete',
  'coord.cycle_detected',
  'artifact.conflict_detected',
  'version.accepted',
  'version.delivered',
  'version.adopted',
  // ADR-073：切片合并后由 merge 同步版本计划状态（in_progress → integrated）
  'version.integrated',
  'draft.created',
  'draft.revised',
  'draft.confirmed',
  // ADR-146 决策五：草稿「作废」是**人做的决定**，决定要留痕（C4）。
  'draft.discarded',
  'contract.evolution_checked',
  'contract.baseline_updated',
  // ADR-036 补充（v2-contract-evolution）：检出破坏性契约变化时追加，
  // 载荷带变更清单 —— 与 evolution_checked 分开，是「有破坏」这个事实的留痕。
  'contract.breaking',
  'version.regression_recorded',
  'version.regression_detected',
  // ADR-057：规格符合性检查（Spec 轴）与词汇表检查
  'spec.conformance_checked',
  'glossary.updated',
  'glossary.usage_checked',
  // ADR-094：人类门三动作（退回重跑 / 退回上游）与 GitHub 追溯链 PR
  'sign.revised',
  'sign.returned',
  'sign.state_mismatch',
  'forge.pr_opened',
  // ADR-148：追认 —— 「代码已经落地，但治理记录没跟上」。
  //
  // **不含「验收通过」这层意思** —— 它记的是「产物在目标上，此前没记录，
  // 现在补记」。审计时不能把它读成「门禁通过了」。
  'slice.retrospected',
  // ADR-175：复盘结论回流（debrief）—— 生成 / 采纳 / 拒绝都留痕。
  //
  // 草稿可被重新生成覆盖（不是 append-only），**事件才是**：
  // 哪份草稿生成过、哪条建议被采纳/拒绝过，全靠这三条。
  'debrief.generated',
  'debrief.accepted',
  'debrief.rejected',
  // ADR-187：每日自进化闭环 —— 扫描 / 人批准 / 规格漂移 / 批次计划 / 停在待签字
  'evolve.scanned',
  'evolve.candidate_approved',
  'evolve.spec_drift',
  'evolve.run_planned',
  'evolve.run_finished',
  // ADR-188：资源租约的回收 —— 「把别人手上的占位收走」是这套东西里
  // 唯一有副作用的动作，必须留痕（谁收的、凭什么收、收的是什么）。
  //
  // 只记回收，不记 acquire / release：租约文件本身就是状态真源（C1），
  // 每次拿与还没必要上事件流，回收才需要事后可追。
  'lease.reclaimed',
  // ADR-189：跨后端改绑（配额墙 / 认知卡壳）。记「建与用」两件事：
  // 建的时候是人做的决定，用的时候是机器执行的后果 —— 两者分开才追得清
  // 「这次到底是换了后端，还是只是原地又试了一遍」。
  'rebind.created',
  'rebind.consumed',
  // ADR-190：跨窗口 / 跨模型交接单生成。草稿可再生成（不是 append-only），
  // 「生成过」这件事是。
  'handoff.generated',
] as const;

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_EVENT_ARCHIVE_THRESHOLD_BYTES, planArchiveSplit } from '../archive/split.js';
import {
  appendChainedEvent,
  canonicalEventContent,
  eventFilePath,
  sha256Hex,
  stableStringify,
} from './chain.js';
import { acquireEventLock } from './lock.js';

export type EventType = (typeof EVENT_TYPES)[number];

export interface EventEnvelope {
  ts: string;
  runSeq: number;
  slice: string;
  run: string | null;
  type: EventType;
  actor: string;
  payload: Record<string, unknown>;
  /** 前一个已上链事件的 hash；创世事件为 null；老事件缺省（ADR-100）。 */
  prevHash?: string | null;
  /** 本事件的 SHA-256 链哈希；老事件缺省（ADR-100）。新写入必带。 */
  hash?: string;
}

/** 链校验逐行结果（ADR-100 §4）。 */
export interface ChainFailure {
  index: number;
  runSeq: number | null;
  reason: string;
  /**
   * 该断点所在事件的时间戳（ADR-149 决策五）。
   *
   * **为什么加它**：修好之后，历史那 10 片仍然是 `broken`（ADR-100 §5
   * 「历史追补：本次不做」）。人看到还是 BROKEN 会以为没修好。
   * 带上时间就能一眼分辨「这条断链是历史遗留」还是「现在还在产生」。
   */
  ts?: string;
}

/**
 * 链校验的**三态**结论（ADR-105）。
 *
 * 为什么不是布尔：布尔把「链完好」和「压根没有链可验」压成同一个 `true`。
 * 一个用来证明「证据没被动过」的命令，分不清「验过了」和「没东西可验」——
 * 外部读者据此判断就会踩空：把「无链」读成「验过了」。
 *
 * - `ok`：链完整（至少有一个已上链事件，且逐行校验通过）。
 * - `broken`：断链（哈希对不上 / 链中间出现未上链事件 / 链尾链接断裂）。
 * - `no-chain`：**没有已上链事件**（流不存在、流为空、或全是上链前的老格式事件）。
 *   —— 按 ADR-100 §3「不误报被篡改」，它**不是**失败，但它也**不是**「验过了」。
 */
export type ChainStatus = 'ok' | 'broken' | 'no-chain';

export interface ChainVerdict {
  /**
   * 是否「链完好」。
   *
   * **注意这是 `status !== 'broken'` 的便捷视图，不是三态本身** ——
   * `no-chain` 时它也是 `true`（不判假），但它**不表示「验过了」**。
   * 要区分「验过了」与「没东西可验」，必须读 `status`。
   *
   * 保留这个字段是为了不破坏既有调用方（`audit.ts` 的退出码、
   * 验收断言），但**新代码一律读 `status`**。
   */
  ok: boolean;
  /**
   * 三态结论（ADR-105）。`ok` 字段由它派生：`status !== 'broken'`。
   *
   * `no-chain` 表示「没有已上链事件可验」—— 流不存在 / 流为空 /
   * 全是上链前的老格式事件。按 ADR-100 §3 不判假（不是 `broken`），
   * 但**不等于「验过了」**。
   */
  status: ChainStatus;
  /** 参与哈希校验的事件数（带 hash 的）。 */
  checked: number;
  /** 上链前老事件数（不带 hash 的前缀，直接跳过，不判假）。 */
  unchained: number;
  failures: ChainFailure[];
  /** 链尾 hash（无已上链事件时为 null）。 */
  head: string | null;
  /**
   * 最早断点的时间戳（ADR-149 决策五）。
   *
   * **为什么加它**：修好 hook 之后，历史那 10 片仍然是 `broken`
   * （ADR-100 §5「历史追补：本次不做」）。
   * 人看到还是 BROKEN 会以为没修好 —— 有了这个时间就能一眼分辨
   * 「这条断链是历史遗留」还是「现在还在产生」。
   */
  earliestBreakTs: string | null;
}

/**
 * 事件上链前的规范内容（ADR-100 §3）。
 *
 * 固定字段序：ts, runSeq, slice, run, type, actor, payload, prevHash。
 * `hash` 自身不参与自哈希 —— 否则成循环定义。
 *
 * **实现搬到 `chain.ts` 了**（ADR-149 决策一）：上链必须只有一份实现 ——
 * 两份实现迟早漂移，而漂移的表现是「算不出同一个 hash」，
 * 那比没有哈希链更糟（它会让真篡改混进假断链里）。
 * 这里保留 re-export，让既有调用方不必改 import。
 */
export { canonicalEventContent, stableStringify };

/**
 * 去掉行首的 BOM（U+FEFF）。
 *
 * Windows 上很常见（PowerShell 5.1 的 `Set-Content -Encoding UTF8`、
 * 记事本、部分编辑器）。仓库里的既有惯例：
 * `core/design/store.ts`、`core/version/branch.ts`、`core/version/store.ts`、
 * `core/contracts/baseline.ts`、`core/regression/baseline.ts`、
 * `core/review/revisions.ts` —— 全是「读时容错、写时不动」。
 *
 * 为什么不能靠 `trim()` 顺手解决：
 * `trim()` 确实会把 U+FEFF 去掉（它属于 JS 的 WhiteSpace），
 * 但 `JSON.parse` **不接受**带 BOM 的字符串 —— 它不是 JSON 语法的一部分。
 * 所以必须显式剥掉，不能指望 trim 顺手带过。
 *
 * 注意：只剥**行首**。BOM 出现在文件开头（第一行）时，
 * 逐行剥就够了；出现在中间的行首则同样是「外部工具追加的痕迹」，一并容错。
 */
function stripBom(line: string): string {
  return line.charCodeAt(0) === 0xfeff ? line.slice(1) : line;
}

/**
 * 同步读取整条逻辑流（归档 + 活动）—— 同步读者专用。
 *
 * 直读活动文件的读者在归档后会静默丢历史（成本看板、归因、交付诊断等），
 * 这些读者多为同步函数，无法改 async 调 `read()`，故提供同一口径同步版：
 * 归档在前、活动在后，按 hash 去重（归档崩溃窗口的重复拷贝只留第一份），
 * 与 `read()` / `verifyChain` 的容错与去重口径一致。
 */

/** 归档崩溃窗口里同一事件可能在归档与活动各一份 —— 按 hash 去重。 */
function dedupeKey(line: string): string {
  try {
    const e = JSON.parse(stripBom(line)) as { hash?: unknown };
    if (typeof e.hash === 'string' && e.hash) return `h:${e.hash}`;
  } catch {
    /* 解析不了的行原样留着（由调用方跳过），去重键用整行 */
  }
  return `l:${line}`;
}

/** 某条流的归档或活动文件是否存在任一。 */
export function hasEventStreamSync(eventsDir: string, sliceId: string): boolean {
  return (
    existsSync(join(eventsDir, sliceId, 'events.jsonl')) ||
    existsSync(join(eventsDir, sliceId, 'archive', 'events.jsonl'))
  );
}

/** 读整条逻辑流的行（归档 + 活动，按 hash 去重，保序）；坏行跳过。 */
export function readEventLinesSync(eventsDir: string, sliceId: string): string[] {
  const files = [
    join(eventsDir, sliceId, 'archive', 'events.jsonl'),
    join(eventsDir, sliceId, 'events.jsonl'),
  ];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const file of files) {
    let content: string;
    try {
      content = readFileSync(file, 'utf-8');
    } catch {
      continue;
    }
    for (const line of content.split('\n')) {
      if (!line.trim()) continue;
      const key = dedupeKey(line);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(line);
    }
  }
  return out;
}

/** 读整条逻辑流并解析为对象（归档 + 活动，按 hash 去重，坏行跳过）。 */
export function readEventsSync<T = Record<string, unknown>>(
  eventsDir: string,
  sliceId: string,
): T[] {
  const out: T[] = [];
  for (const line of readEventLinesSync(eventsDir, sliceId)) {
    try {
      out.push(JSON.parse(stripBom(line)) as T);
    } catch {
      /* 坏行跳过 —— 与 read() 一致 */
    }
  }
  return out;
}

export class EventStream {
  /** append 成功后的旁路监听器（通知等）—— 显式注册，不 monkey-patch prototype。 */
  private readonly appendListeners: Array<(e: EventEnvelope) => Promise<void> | void> = [];
  /** 注册 append 旁路监听器；返回注销函数。监听器抛错不影响事件落盘。 */
  onAppend(listener: (e: EventEnvelope) => Promise<void> | void): () => void {
    this.appendListeners.push(listener);
    return () => {
      const i = this.appendListeners.indexOf(listener);
      if (i >= 0) this.appendListeners.splice(i, 1);
    };
  }
  private readonly baseDir: string;
  private readonly archiveThresholdBytes: number;
  private seq: number = 0;

  constructor(baseDir: string, options: { archiveThresholdBytes?: number } = {}) {
    this.baseDir = baseDir;
    this.archiveThresholdBytes =
      options.archiveThresholdBytes ?? DEFAULT_EVENT_ARCHIVE_THRESHOLD_BYTES;
    // Restore last sequence number from existing files to survive restarts
    this.restoreSeq().catch(() => {
      /* non-fatal */
    });
  }

  private async restoreSeq(): Promise<void> {
    const { readdir, readFile } = await import('node:fs/promises');
    const { join } = await import('node:path');
    try {
      const entries = await readdir(this.baseDir, { withFileTypes: true });
      let maxSeq = 0;
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const eventFile = join(this.baseDir, entry.name, 'events.jsonl');
        try {
          const content = await readFile(eventFile, 'utf-8');
          const trimmed = content.trimEnd();
          const lastNewline = trimmed.lastIndexOf('\n');
          const lastLine = lastNewline >= 0 ? trimmed.slice(lastNewline + 1) : trimmed;
          if (lastLine) {
            // 同样要剥 BOM —— 否则带 BOM 的事件文件读不出 runSeq，
            // 重启后序号会从头开始，与既有事件撞号（C4 的追溯链会乱）
            const last = JSON.parse(stripBom(lastLine));
            if (typeof last.runSeq === 'number' && last.runSeq > maxSeq) {
              maxSeq = last.runSeq;
            }
          }
        } catch {
          // Skip unreadable files
        }
      }
      if (maxSeq > 0) {
        this.seq = maxSeq + 1;
      }
    } catch {
      // Directory may not exist yet
    }
  }

  async append(
    sliceId: string,
    type: EventType,
    actor: string,
    payload: Record<string, unknown>,
    runId: string | null = null,
  ): Promise<EventEnvelope> {
    const { mkdir } = await import('node:fs/promises');
    const { join } = await import('node:path');

    const dir = join(this.baseDir, sliceId);
    await mkdir(dir, { recursive: true });

    // 走**共享上链原语**（ADR-149 决策一）。
    //
    // 为什么不再在这里自己算 hash：
    // 事件写入曾经有三条路（core / hook / claude-agent-sdk），
    // 其中两条不上链 —— hook 每写一条就在链中间插一条没 hash 的事件，
    // 链从此 broken。现在三条路共用这一份实现，
    // 「正确的做法」是唯一能走通的做法。
    //
    // **为什么 runSeq 由原语按文件事实发**（决策三）：
    // 原来的 `this.seq++` 靠内存计数器，而 `restoreSeq()` 是
    // fire-and-forget —— 新进程首次 append 时计数器还没被 restore 覆盖，
    // 发出 runSeq=1，与文件里已有的号撞了。实测复现：7,1,9。
    const envelope = appendChainedEvent({
      eventFile: join(dir, 'events.jsonl'),
      slice: sliceId,
      type,
      actor,
      payload,
      run: runId,
    });

    // 内存计数器同步跟上（它只用于观测，不参与发号判定）。
    this.seq = Math.max(this.seq, envelope.runSeq);

    // 事件归档（ADR-174 §3.5）：活动文件超过阈值时把旧段搬进归档文件。
    // 追加后检查 —— 归档失败不阻断写入（下一次追加再试）。
    await this.maybeArchive(sliceId);

    for (const listener of [...this.appendListeners]) {
      try {
        await listener(envelope as EventEnvelope);
      } catch {
        /* 旁路失败不影响事件本身（C4：事件已落盘） */
      }
    }
    return envelope as EventEnvelope;
  }

  /**
   * 从持久化存储按写入顺序读回整条链（ADR-100：`loadChain`）。
   * 就是 `read` —— 保留独立命名，给 `audit verify` 一个只读入口语义。
   */
  async loadChain(sliceId: string): Promise<EventEnvelope[]> {
    return this.read(sliceId);
  }

  /**
   * 逐行校验哈希链（ADR-100 §4），只读、不写文件。
   *
   * 规则：
   * - 不带 hash 的老事件前缀直接跳过（`unchained` 计数），不判假；
   * - 第一个带 hash 的事件 prevHash 必须为 null（创世），否则断链；
   * - 每个带 hash 事件：复算 hash 必须一致，且 prevHash 必须等于上一个已上链 hash；
   * - 空 hash / 非法值直接判失败（不允许空串绕过）。
   *
   * **结论是三态**（ADR-105）：`ok` / `broken` / `no-chain`。
   * `no-chain` = 压根没有已上链事件可验（流不存在 / 流为空 / 全是老格式事件）。
   * 它**不是** `broken`（不误报被篡改），但也**不是**「验过了」——
   * 布尔 `ok` 会把这两者压平，所以额外给了 `status`。
   */
  async verifyChain(sliceId: string): Promise<ChainVerdict> {
    const chain = await this.read(sliceId);
    const failures: ChainFailure[] = [];
    let checked = 0;
    let unchained = 0;
    let lastHash: string | null = null;
    let seenChained = false;

    const seenChainHashes = new Set<string>();
    for (let i = 0; i < chain.length; i += 1) {
      const e = chain[i];
      // 按 hash 去重：归档崩溃窗口的重复拷贝不是断链证据，跳过第二份。
      if (typeof e.hash === 'string' && e.hash) {
        if (seenChainHashes.has(e.hash)) continue;
        seenChainHashes.add(e.hash);
      }
      const ts = typeof e.ts === 'string' ? e.ts : undefined;
      if (typeof e.hash !== 'string' || !e.hash) {
        // 老事件：还没上链。链开始前跳过；链中间出现视为缺失（断链证据）。
        if (!seenChained) {
          unchained += 1;
          continue;
        }
        failures.push({
          index: i,
          runSeq: typeof e.runSeq === 'number' ? e.runSeq : null,
          reason: '事件缺失 hash（链中间出现未上链事件）',
          ts,
        });
        continue;
      }
      seenChained = true;
      checked += 1;
      const expectedPrev = lastHash;
      const actualPrev = e.prevHash ?? null;
      if (actualPrev !== expectedPrev) {
        failures.push({
          index: i,
          runSeq: typeof e.runSeq === 'number' ? e.runSeq : null,
          reason: `prevHash 对不上：期望 ${expectedPrev ?? 'null'}，实际 ${actualPrev ?? 'null'}`,
          ts,
        });
        // 断链后仍继续复算，让报告一次说清所有断点。
        lastHash = e.hash;
        continue;
      }
      const { hash, ...rest } = e;
      void hash;
      const recomputed = await sha256Hex(
        canonicalEventContent(rest as Omit<EventEnvelope, 'hash'>),
      );
      if (recomputed !== e.hash) {
        failures.push({
          index: i,
          runSeq: typeof e.runSeq === 'number' ? e.runSeq : null,
          reason: `hash 对不上：文件记 ${e.hash}，复算 ${recomputed}`,
          ts,
        });
      }
      lastHash = e.hash;
    }

    // 三态结论（ADR-105）：
    //   broken  —— 有断点（哈希对不上 / 链中间出现未上链事件）
    //   no-chain —— 一个已上链事件都没有（流不存在 / 流为空 / 全是老格式事件）
    //   ok      —— 有已上链事件且逐行校验通过
    //
    // `ok` 字段保持向后兼容：它等于 `status !== 'broken'`，
    // 所以「无链」仍然是「不判假」（ADR-100 §3），但**读 `status` 才分得清
    // 「验过了」与「没东西可验」**。
    const status: ChainStatus = failures.length > 0 ? 'broken' : checked === 0 ? 'no-chain' : 'ok';

    // 最早断点时间（ADR-149 决策五）—— 让人能分辨「历史遗留」与「还在产生」。
    let earliestBreakTs: string | null = null;
    for (const f of failures) {
      if (!f.ts) continue;
      if (earliestBreakTs === null || f.ts < earliestBreakTs) earliestBreakTs = f.ts;
    }

    return {
      ok: status !== 'broken',
      status,
      checked,
      unchained,
      failures,
      head: lastHash,
      earliestBreakTs,
    };
  }

  async read(sliceId: string): Promise<EventEnvelope[]> {
    const { readFile } = await import('node:fs/promises');
    const { join } = await import('node:path');

    // 读取跨「归档文件 + 活动文件」（ADR-174 §3.5）：
    // 归档先（旧事件），活动文件后（新事件），拼接回逻辑上的整条流。
    const dir = join(this.baseDir, sliceId);
    const files = [join(dir, 'archive', 'events.jsonl'), join(dir, 'events.jsonl')];

    const out: EventEnvelope[] = [];
    // 归档崩溃窗口去重：归档已追加但活动还没收尾时，同一事件在两份文件各一份。
    // 按 hash 只保留第一份（归档在前 = 原始位置），坏行/老事件（无 hash）不去重。
    const seenHashes = new Set<string>();
    for (const file of files) {
      try {
        const content = await readFile(file, 'utf-8');
        for (const line of content.split('\n')) {
          if (!line.trim()) continue;
          try {
            // Windows 编辑器可能带 BOM —— 去掉再解析。
            //
            // 为什么这层容错是必须的：事件流是 C4 说的「追溯的唯一证据载体」，
            // 一行读不懂就被静默丢掉，等于**证据凭空消失**。
            // 实测：带 BOM 的 events.jsonl 首行整行解析失败，
            // `gate.result` 事件被丢掉 → 签字页的「验收真跑过」判据误判为不过。
            //
            // 仓库惯例是「读时容错、写时不动」（core/design/store.ts、
            // core/version/branch.ts 等 8 处都是这个写法）：
            // 工具没资格改文件的编码标记。
            const parsed = JSON.parse(stripBom(line)) as EventEnvelope;
            if (typeof parsed.hash === 'string' && parsed.hash) {
              if (seenHashes.has(parsed.hash)) continue;
              seenHashes.add(parsed.hash);
            }
            out.push(parsed);
          } catch {
            // 单行解析失败 —— 跳过（与归档/活动文件都不存在时的空结果一致）
          }
        }
      } catch {
        // 文件不存在（无归档 / 无事件）—— 跳过
      }
    }
    return out;
  }

  /**
   * 活动事件文件超过阈值时，把旧段搬进归档文件（ADR-174 §3.5）。
   *
   * 归档不删事件（C4）：先**追加**归档段，再**收尾**活动文件 ——
   * 崩溃在任意一步的最坏结果是事件重复（可被 verifyChain 检出），
   * 绝不是删除。
   *
   * 在事件锁内进行：归档与追加都改 `events.jsonl`，
   * 与「读链尾 → 算 hash → 写」同一个临界区语义，串行不打架。
   */
  private async maybeArchive(sliceId: string): Promise<void> {
    const { appendFile, mkdir, readFile, rename, stat, writeFile } = await import(
      'node:fs/promises'
    );
    const { dirname, join } = await import('node:path');

    const eventFile = eventFilePath(this.baseDir, sliceId);

    // 锁外先看大小 —— 大概率不需要归档，省一次锁。
    try {
      const st = await stat(eventFile);
      if (!st.isFile() || st.size <= this.archiveThresholdBytes) return;
    } catch {
      return;
    }

    const handle = acquireEventLock(eventFile, { timeoutMs: 5_000 });
    if (!handle) return;

    try {
      // 锁内重读：归档临界区 = 读活动 → 追加归档 → 收尾活动。
      const content = await readFile(eventFile, 'utf-8');
      const plan = planArchiveSplit(content, this.archiveThresholdBytes);
      if (!plan) return;

      const archiveFile = join(this.baseDir, sliceId, 'archive', 'events.jsonl');
      await mkdir(dirname(archiveFile), { recursive: true });
      // 幂等：崩溃在「已追加归档、未收尾活动」之间时，plan.archive 里有的行
      // 归档文件里已有 —— 再追加会产生重复事件。先按 hash 过滤掉已归档的行。
      let archiveToAppend = plan.archive;
      try {
        const existing = await readFile(archiveFile, 'utf-8');
        const existingHashes = new Set<string>();
        for (const l of existing.split('\n')) {
          try {
            const h = (JSON.parse(l) as { hash?: unknown }).hash;
            if (typeof h === 'string' && h) existingHashes.add(h);
          } catch {
            /* 老行无 hash，不去重 */
          }
        }
        if (existingHashes.size > 0) {
          archiveToAppend = plan.archive
            .split('\n')
            .filter((l) => {
              if (!l.trim()) return false;
              try {
                const h = (JSON.parse(l) as { hash?: unknown }).hash;
                return !(typeof h === 'string' && h && existingHashes.has(h));
              } catch {
                return true;
              }
            })
            .join('\n');
          if (archiveToAppend) archiveToAppend += '\n';
        }
      } catch {
        /* 归档文件还不存在 → 全量追加 */
      }
      if (archiveToAppend) await appendFile(archiveFile, archiveToAppend, 'utf-8');

      // 用临时文件 + rename 收尾活动文件 —— rename 原子替换，
      // 读者不会看到半截文件。
      const tmp = `${eventFile}.arch-tmp`;
      await writeFile(tmp, plan.active, 'utf-8');
      await rename(tmp, eventFile);
    } catch {
      // 归档失败不阻断事件写入 —— 下一次 append 再试。
      // 归档是纯优化（收住活动文件大小），失败只损失优化，不伤追溯。
    } finally {
      handle.release();
    }
  }

  /**
   * 列出**所有**事件归属键（事件目录名）。
   *
   * 为什么需要它：`gate-slow` 的基线是「该命令的跨切片历史」（ADR-175 D12）。
   * 基线若只从 scope 内取，scope 只选出一片时样本必然 < 5 —— 判据永不触发。
   * `tests/debrief-insights.test.ts` 有一条专门断言「基线必须跨切片取」，
   * 但它把 scope 外的事实**直接喂给**纯函数，因而抓不到「生产路径只读了
   * scope 内」这个偏差。这个方法就是修复那条偏差用的：
   * 调用方据此读全量事实来算基线。
   *
   * 目录名即归属键（C1：状态只在文件里，不另建索引）。
   *
   * ── 只返回**真的有事件流**的目录 ────────────────────────────────
   *
   * `.zelto/events/` 下还住着 `locks/`、`snapshots/`、`test-run/` 这类
   * 非切片目录（实测本仓 254 个目录里 5 个是这种）。它们没有
   * `events.jsonl`，把它们当成归属键去 `read()` 只会得到空数组 ——
   * 代价是多读一轮盘，而收益为零。基线本来也只关心有门禁事件的流。
   */
  async listStreamIds(): Promise<string[]> {
    const { readdir, stat } = await import('node:fs/promises');
    const { join } = await import('node:path');
    try {
      const entries = await readdir(this.baseDir, { withFileTypes: true });
      const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
      const present = await Promise.all(
        dirs.map(async (name) => {
          try {
            const s = await stat(join(this.baseDir, name, 'events.jsonl'));
            return s.isFile() ? name : null;
          } catch {
            return null;
          }
        }),
      );
      return present.filter((n): n is string => n !== null).sort();
    } catch {
      return [];
    }
  }
}
