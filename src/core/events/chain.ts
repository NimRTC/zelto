// 事件上链的**共享原语**（ADR-149 决策一、二）
//
// 为什么要有这个模块：事件写入原本有**三条互不相通的路**，
// 其中两条**不上链** ——
//
//   core/events/stream.ts   EventStream.append        ✅ 上链
//   hook/pretool.ts          appendDecisionEvent      ❌ 裸 appendFileSync
//   adapters/claude-agent-sdk  consumeGenerator        ❌ 自己造信封
//
// 于是 hook 每写一条事件就在链中间插一条没有 hash 的事件，
// 链从此 `broken`（ADR-100 §3 的判定完全正确 —— 它如实报告了）。
// 实测 223 片里 10 片 broken，未上链事件 100% 是 `policy.decision`、
// actor 100% 是 `hook`。
//
// 「约定式一致性」挡不住这件事：ADR-014 写 hook 时哈希链还不存在，
// ADR-100 加哈希链时没回头看 hook。**这是时间上的必然失败。**
// 所以必须让「正确的做法」是唯一能走通的做法 —— 一份实现，三方共用。
//
// C2: core/ 零第三方运行时依赖 —— 只用 Node 内置。
// C3: 纯计算 + 文件读写，不调模型、不触网。
// C1: 状态只在文件里 —— 事件仍只落在 events.jsonl。
//
// **可独立编译**：hook 允许依赖本模块（ADR-149 决策二，窄依赖）。
// 所以本模块**不得**反向 import `src/hook/` 或 `src/adapters/`。

import { createHash } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { acquireEventLock, type LockOptions } from './lock.js';

// ── 事件信封 ────────────────────────────────────────────────────────────────

/**
 * 事件信封。
 *
 * **为什么在这里再定义一份**而不是从 `stream.ts` import：
 * `stream.ts` 依赖 `EventType`（70 种事件的联合类型），
 * 而 hook 只写 `policy.decision` 一种 —— 让 hook 拖进整个 70 种的联合类型
 * 没有意义，还会让「hook 只依赖一个窄模块」这条约束名存实亡。
 *
 * **两份定义不许漂移**：`tests/event-chain-unified.test.ts` 的验收标准 11
 * 会断言两者字段一致。
 */
export interface ChainEnvelope {
  ts: string;
  runSeq: number;
  slice: string;
  run: string | null;
  type: string;
  actor: string;
  payload: Record<string, unknown>;
  /** 前一个已上链事件的 hash；创世事件为 null（ADR-100）。 */
  prevHash?: string | null;
  /** 本事件的 SHA-256 链哈希（ADR-100）。 */
  hash?: string;
}

// ── 规范内容与哈希（ADR-100 §3，字段序固定不变）──────────────────────────

/**
 * 递归稳定序列化：对象键排序，数组保序。
 *
 * 为什么必须稳定：同一事件在写入时与 verify 时各算一次 hash，
 * `JSON.stringify` 的键序若随插入序漂移，同一内容会算出不同 hash，
 * 链校验必误报。规则固定写死，不随调用方传入序变化（ADR-100 §3）。
 */
export function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(',')}]`;
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * 事件上链前的规范内容（ADR-100 §3）。
 *
 * 固定字段序：ts, runSeq, slice, run, type, actor, payload, prevHash。
 * `hash` 自身不参与自哈希 —— 否则成循环定义。
 */
export function canonicalEventContent(e: Omit<ChainEnvelope, 'hash'>): string {
  return stableStringify({
    actor: e.actor,
    payload: e.payload,
    prevHash: e.prevHash ?? null,
    run: e.run,
    runSeq: e.runSeq,
    slice: e.slice,
    ts: e.ts,
    type: e.type,
  });
}

/** SHA-256 十六进制摘要。 */
export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

// ── 读事件文件 ──────────────────────────────────────────────────────────────

/** 去掉行首的 BOM（U+FEFF）。 */
function stripBom(line: string): string {
  return line.charCodeAt(0) === 0xfeff ? line.slice(1) : line;
}

/**
 * 读一个事件文件的全部行。
 *
 * C4 要求事件流是「追溯的唯一证据载体」。所以：
 * - **文件不存在**：返回空数组（还没有任何事件，正常）；
 * - **单行解析失败**：由 `readEventRecords` 跳过，不在这里处理；
 * - **文件存在但读不出来**（权限、IO 错误、磁盘抖动）：**抛错**。
 *
 * 为什么读失败不能吞成空数组：`appendChainedEvent` 在锁内用本函数读链尾，
 * 读失败返回 `[]` → 新事件的 `prevHash` 变 null → 链被自己的写入弄断，
 * 而命令还返回成功。宁可当场失败，也不许静默制造断链。
 */
export function readEventLines(eventFile: string): string[] {
  if (!existsSync(eventFile)) return [];
  const content = readFileSync(eventFile, 'utf-8');
  return content
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map(stripBom);
}

/**
 * 修复事件文件的**不完全尾行**（torn tail）—— 追加前必须做。
 *
 * 为什么必须有：进程在写一行时被 SIGKILL / 磁盘写满（ENOSPC），文件末尾会留下
 * 半行 JSON。`readEventRecords` 读的时候会跳过它，看着无害；但**下一次追加**
 * 是 `appendFileSync`，它直接接在半行后面 —— 新事件与半截旧行拼成一行，
 * 于是**新事件自己变成不可解析**。链尾是从最后一个有效事件算的，`prevHash` 还对，
 * 但那条新事件从追溯链上凭空消失，而 C4 说事件是追溯的唯一证据载体。
 *
 * 判据：文件应以 `\n` 结尾（写入永远带换行）。不以换行结尾时看最后一段：
 * - 能解析成 JSON 对象 → 是完整的一行、只是缺换行 → **补一个换行**（不丢数据）；
 * - 解析不了 → 是写到一半的行 → 截到最后一个换行处（半行本来就不是事件）。
 *
 * **必须在锁内调用**（与「读链尾 → 算 hash → 写」同一个临界区），
 * 否则两个进程会同时截断同一个文件。
 */
export function repairEventTail(eventFile: string): 'none' | 'truncated' | 'newline' {
  if (!existsSync(eventFile)) return 'none';
  const buf = readFileSync(eventFile);
  if (buf.length === 0) return 'none';
  const lastNewline = buf.lastIndexOf(0x0a);
  if (lastNewline === buf.length - 1) return 'none';

  const tail = stripBom(buf.subarray(lastNewline + 1).toString('utf-8'));
  let tailIsComplete = false;
  try {
    const parsed = JSON.parse(tail) as unknown;
    tailIsComplete = parsed !== null && typeof parsed === 'object';
  } catch {
    tailIsComplete = false;
  }

  if (tailIsComplete) {
    // 完整的一行、只是缺换行：补上，别把好数据截掉。
    appendFileSync(eventFile, '\n', 'utf-8');
    return 'newline';
  }

  // 半行：截到最后一个换行（没有换行 → 截成空文件）。
  const fd = openSync(eventFile, 'r+');
  try {
    ftruncateSync(fd, lastNewline + 1);
  } finally {
    closeSync(fd);
  }
  return 'truncated';
}

/** 读事件文件并解析成对象（读不懂的行跳过）。 */
export function readEventRecords(eventFile: string): ChainEnvelope[] {
  const out: ChainEnvelope[] = [];
  for (const line of readEventLines(eventFile)) {
    try {
      const parsed = JSON.parse(line) as ChainEnvelope;
      if (parsed && typeof parsed === 'object') out.push(parsed);
    } catch {
      // 读不懂就跳过 —— 见上
    }
  }
  return out;
}

/**
 * 链尾 hash —— 最后一个**已上链**事件的 hash。
 *
 * 为什么只认已上链的：老事件（ADR-100 之前）没有 hash，
 * 拿它们的 hash 当链尾等于把没上链的东西当成链的一部分。
 */
export function findChainTail(events: ChainEnvelope[]): string | null {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const h = events[i].hash;
    if (typeof h === 'string' && h) return h;
  }
  return null;
}

/**
 * 文件里已用的最大 `runSeq`。
 *
 * **为什么必须读文件而不是靠内存计数器**（ADR-149 决策三）：
 * `runSeq` 的唯一价值是「唯一标识一条事件」。
 * 一个在**进程重启后就会撞号**的计数器，恰恰在最需要它的场景
 * （长时间运行 + 重启续跑）失效。
 *
 * **为什么扫全部行而不只看最后一行**：
 * 事件可能被 hook（不走上链）插入在中间，最后一行的号未必是最大的。
 */
export function findMaxRunSeq(events: ChainEnvelope[]): number {
  let max = 0;
  for (const e of events) {
    if (typeof e.runSeq === 'number' && e.runSeq > max) max = e.runSeq;
  }
  return max;
}

// ── 构造上链信封 ────────────────────────────────────────────────────────────

export interface BuildEnvelopeInput {
  slice: string;
  type: string;
  actor: string;
  payload: Record<string, unknown>;
  run?: string | null;
  /** 已有的事件（含链尾与最大 runSeq）—— 由调用方在锁内读出。 */
  existing: ChainEnvelope[];
  /** 时间戳（毫秒），默认现在。 */
  now?: number;
  /** 显式指定 runSeq；不给就按「文件最大号 + 1」发。 */
  runSeq?: number;
}

/**
 * 构造一条**已上链**的事件信封（不落盘）。
 *
 * **必须在锁内调用**（决策三之二）：临界区要覆盖
 * 「读链尾 → 算 hash → 写」整体。只锁写入而锁外算 hash，
 * 两个进程会算出同一个 `prevHash` —— 链照样断。
 *
 * @param existing 同一个事件文件里**已读出**的事件
 */
export function buildChainedEnvelope(input: BuildEnvelopeInput): ChainEnvelope {
  const existing = input.existing;
  const prevHash = findChainTail(existing);
  const runSeq = input.runSeq ?? findMaxRunSeq(existing) + 1;
  const base: Omit<ChainEnvelope, 'hash'> = {
    ts: new Date(input.now ?? Date.now()).toISOString(),
    runSeq,
    slice: input.slice,
    run: input.run ?? null,
    type: input.type,
    actor: input.actor,
    payload: input.payload,
    prevHash,
  };
  const hash = sha256Hex(canonicalEventContent(base));
  return { ...base, hash };
}

// ── 追加（带锁）─────────────────────────────────────────────────────────────

export interface AppendEventInput {
  /** 事件文件路径。 */
  eventFile: string;
  slice: string;
  type: string;
  actor: string;
  payload: Record<string, unknown>;
  run?: string | null;
  /** 锁选项（超时、陈旧阈值）。 */
  lock?: LockOptions;
  /** 拿不到锁时的处置：'throw' 抛错，'return-null' 返回 null。默认 'throw'。 */
  onLockTimeout?: 'throw' | 'return-null';
  /** 时间戳（毫秒），默认现在。 */
  now?: number;
}

/**
 * 追加一条**已上链**的事件 —— 事件写入的**唯一真源**（ADR-149 决策一）。
 *
 * 这是 hook、`EventStream.append`、以及未来的适配器**共用**的那一条路。
 * 谁绕过它写事件，谁就会在链中间插进一条没有 hash 的事件。
 *
 * @returns 写入的信封；拿不到锁且 `onLockTimeout === 'return-null'` 时返回 null
 */
export function appendChainedEvent(
  input: AppendEventInput & { onLockTimeout?: 'throw' },
): ChainEnvelope;
export function appendChainedEvent(
  input: AppendEventInput & { onLockTimeout: 'return-null' },
): ChainEnvelope | null;
export function appendChainedEvent(input: AppendEventInput): ChainEnvelope | null {
  const onLockTimeout = input.onLockTimeout ?? 'throw';

  const handle = acquireEventLock(input.eventFile, input.lock ?? {});
  if (!handle) {
    if (onLockTimeout === 'return-null') return null;
    throw new Error(`事件写入失败：拿不到事件流锁（${input.eventFile}）`);
  }

  try {
    // ── 临界区开始 ────────────────────────────────────────────────
    // 三步整体（决策三之二）：读链尾 → 算 hash → 写。
    try {
      mkdirSync(dirname(input.eventFile), { recursive: true });
    } catch {
      // 建不出来会在 append 时报错
    }
    // 先修不完全尾行：半行 JSON 会让本次追加粘在它后面，新事件自己变成不可解析
    // （见 repairEventTail 的注释）。必须在读链尾之前做。
    // 修不了（权限、只读盘）时退一步：追加前先补一个换行，
    // 半行仍旧坏着，但**新事件**保持可解析（不被粘进坏行）。
    let needsLeadingNewline = false;
    try {
      repairEventTail(input.eventFile);
    } catch {
      needsLeadingNewline = true;
    }
    const existing = readEventRecords(input.eventFile);
    const envelope = buildChainedEnvelope({
      slice: input.slice,
      type: input.type,
      actor: input.actor,
      payload: input.payload,
      run: input.run ?? null,
      existing,
      now: input.now,
    });
    appendFileSync(
      input.eventFile,
      `${needsLeadingNewline ? '\n' : ''}${JSON.stringify(envelope)}\n`,
      'utf-8',
    );
    return envelope;
    // ── 临界区结束 ────────────────────────────────────────────────
  } finally {
    handle.release();
  }
}

/**
 * 事件文件路径 —— `.zelto/events/<slice>/events.jsonl`。
 *
 * **为什么放在这里**：hook 与 `EventStream` 必须指向**同一个**文件，
 * 否则两条路写的是两个文件，链还是断的。
 */
export function eventFilePath(eventsDir: string, sliceId: string): string {
  return join(eventsDir, sliceId, 'events.jsonl');
}
