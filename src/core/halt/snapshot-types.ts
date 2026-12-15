// 拉闸快照的类型定义（v1-halt-snapshot-core）
//
// 快照回答的是「拉闸时现场是什么样」：跑到哪了（执行位置）、用的是哪个
// agent 会话、以及 stdout/stderr 的尾部证据（离线复现要看最后几行）。
//
// ── 为什么类型单独一个文件 ──────────────────────────────────────────────
// 与 `core/stall/types.ts` 同一个理由：类型的真源只有一处，
// 计算模块（`snapshot.ts`）反过来依赖它，方向单一不成环。
//
// ── 为什么快照里有 `schemaVersion` ─────────────────────────────────────
// 快照会长期留在盘上（人处理完才删），而代码会演进。
// 读的时候必须能判断「这份是哪个版本的形状」—— 版本不认识就**不解释**，
// 交给续跑判定回退全量重跑，而不是按今天的字段去猜老文件。
//
// ── 字段可缺省，且「缺省」有语义 ────────────────────────────────────────
// 老会话文件 / 老事件没有 runId、没有 agent 侧会话 id。
// 这类字段一律 `| null`，并且**缺失就是 null**，绝不用今天的值补齐：
// 「不知道」与「知道是 X」在续跑判定里结论完全不同（见 `judgeResume`）。
//
// C1: 纯类型声明，状态只落在文件里
// C3: 不调模型、不触网
// C6: core/ 内，不依赖 adapters/

/**
 * 快照格式版本。
 *
 * 读快照时精确比对：不等于它就当作不认识（`readHaltSnapshot` 返回 null）。
 * 不做「向后兼容地猜」—— 快照是续跑的依据，猜错的代价是从错误位置恢复。
 */
export const HALT_SNAPSHOT_SCHEMA_VERSION = 1;

/** 快照所在的相对目录（相对 `.zelto`）。 */
export const HALT_SNAPSHOT_DIR = 'halt-snapshots';

/** stdout / stderr 尾部证据的默认保留量。 */
export const DEFAULT_TAIL_MAX_LINES = 50;
export const DEFAULT_TAIL_MAX_CHARS = 8000;

/** 一条被截下来的输出行。 */
export interface OutputTailLine {
  /** 这一行在原输出里的序号（从 1 开始） */
  seq: number;
  /** 原样的一行（不含换行符） */
  text: string;
}

/**
 * 一个输出流的尾部证据。
 *
 * `truncated` 必须显式记录：只保留最后 N 行时，人要知道「更早的部分没了」。
 * 悄悄截断会让人以为这就是全部输出。
 */
export interface OutputTail {
  /** 保留下来的尾部行（按出现顺序） */
  lines: OutputTailLine[];
  /** 是否发生过截断（原输出比保留的多） */
  truncated: boolean;
  /** 原输出的总行数（能数出来时；数不出来为 null） */
  totalLines: number | null;
  /** 原输出的总字节数（能算出来时；算不出来为 null） */
  totalBytes: number | null;
}

/** 执行位置 —— 「跑到哪了」。 */
export interface ExecutionPosition {
  /** 切片 id */
  sliceId: string;
  /** 这一轮的运行身份（ADR-129）；老会话没有则为 null */
  runId: string | null;
  /**
   * zelto 会话 id（`.zelto/sessions/<id>.json` 的那个 id）。
   *
   * 它是**续跑的锚点**：续跑必须续同一个会话（ADR-140）。
   */
  sessionId: string | null;
  /** agent 侧会话 id（Claude 的 session uuid / Cursor 的 chat id） */
  agentSessionId: string | null;
  /** agent 实际工作目录（续跑必须用同一个） */
  cwd: string | null;
  /** 执行阶段（若记录过；ADR-143 的启动阶段） */
  startupPhase: string | null;
  /** 拉闸时该会话的最后活动时刻（ISO） */
  lastActivityAt: string | null;
  /** 拉闸时该会话的最后一条输出时间（ISO） */
  lastOutputAt: string | null;
  /** 已缓冲的 agent 输出块数（不是内容，内容进尾部证据） */
  outputChunks: number;
}

/** 拉闸的原因与来源。 */
export interface HaltCause {
  /** 人写的原因 */
  reason: string;
  /** 拉闸作用域（'all' / 批次键） */
  scope: string | null;
  /** 谁喊的停 */
  requestedBy: string;
  /** 暂停请求 id（`HaltStore.request` 产出的那个） */
  haltId: string | null;
}

/** 一份拉闸快照。 */
export interface HaltSnapshot {
  schemaVersion: number;
  /** 快照 id（确定性：由切片 + 会话 + 时刻派生，不使用随机数） */
  id: string;
  sliceId: string;
  /** 快照时刻（ISO） */
  capturedAt: string;
  cause: HaltCause;
  position: ExecutionPosition;
  /** stdout 尾部证据 */
  stdout: OutputTail;
  /** stderr 尾部证据 */
  stderr: OutputTail;
  /**
   * 快照自身的完整性摘要（与事件哈希链同款的规范化算法）。
   *
   * 它**不是**安全凭据（防不了主动篡改），只防「写坏了 / 读错了」：
   * 内容与摘要对不上就整份不认。
   */
  digest: string;
}

/** 采集快照的入参。 */
export interface CaptureHaltSnapshotOptions {
  /** 项目根（由调用方传；core 不绑定 cwd） */
  repoRoot: string;
  /** 人写的原因 */
  reason: string;
  scope?: string | null;
  requestedBy?: string;
  haltId?: string | null;
  /** 尾部证据的保留上限（行 / 字符），缺省用 DEFAULT_TAIL_* */
  tailMaxLines?: number;
  tailMaxChars?: number;
  /** 快照时刻（注入是为了可测；缺省现在） */
  now?: string;
}

/** 一个正在运行的会话的现场（CLI 层从会话文件发现，交给 core 采集）。 */
export interface HaltLiveRun {
  sliceId: string;
  sessionId: string | null;
  runId?: string | null;
  agentSessionId?: string | null;
  cwd?: string | null;
  startupPhase?: string | null;
  lastActivityAt?: string | null;
  lastOutputAt?: string | null;
  /** 会话文件里累积的输出块（用来截尾部证据） */
  output?: string[];
  /** stderr 证据（会话文件里没有分流的 stderr 时为 null） */
  stderr?: string | null;
}

/** 采集结果。 */
export interface CaptureHaltSnapshotResult {
  /** 写出的快照；没有可采集的现场时为 null */
  snapshot: HaltSnapshot | null;
  /** 快照落盘的绝对路径（snapshot 为 null 时也是 null） */
  path: string | null;
  /** 没采集到时说明为什么（采集到时为 null） */
  reason: string | null;
}
