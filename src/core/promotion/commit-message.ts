// Promote 提交信息的固定键值格式（spec 风险 4）
//
// 提交信息是 promote 在 git 侧的唯一自证 —— `git show -s --format=%B`
// 解析它就能拿到事件引用与证据哈希：
//
//   Event-Ref      <sliceId>#<runSeq>    事件引用（streamId + 事件序号）
//   Evidence-Hash  sha256:<hex>          盘上写集的证据哈希
//   Refs-Slice     <sliceId>             仓库的 Conventional Commits trailer
//
// 键固定、值可解析 —— 自测口径（风险 4）就是「提交信息能被解析回
// 事件引用与证据哈希」。

export const COMMIT_EVENT_REF_KEY = 'Event-Ref';
export const COMMIT_EVIDENCE_KEY = 'Evidence-Hash';
export const COMMIT_SLICE_KEY = 'Refs-Slice';

export interface PromoteMessage {
  sliceId: string;
  /** `<sliceId>#<runSeq>` */
  eventRef: string;
  /** `sha256:<hex>` */
  evidenceHash: string;
}

export function buildPromoteMessage(message: PromoteMessage): string {
  return [
    `Promote slice ${message.sliceId}`,
    '',
    `${COMMIT_EVENT_REF_KEY}: ${message.eventRef}`,
    `${COMMIT_EVIDENCE_KEY}: ${message.evidenceHash}`,
    `${COMMIT_SLICE_KEY}: ${message.sliceId}`,
  ].join('\n');
}

/** 事件引用 —— `<streamId>#<runSeq>`（事件序号的唯一标识）。 */
export function eventRef(streamId: string, runSeq: number): string {
  return `${streamId}#${runSeq}`;
}

export function parseEventRef(ref: string): { streamId: string; runSeq: number } | null {
  const m = /^([A-Za-z0-9_-]+)#(\d+)$/.exec(ref.trim());
  if (!m) return null;
  return { streamId: m[1], runSeq: Number(m[2]) };
}

/** 从 `git show -s --format=%B` 的输出里解析 promote 提交信息。 */
export function parsePromoteMessage(message: string): PromoteMessage | null {
  const eventRefMatch = new RegExp(`^${COMMIT_EVENT_REF_KEY}:\\s*(\\S+)$`, 'm').exec(message);
  const evidenceMatch = new RegExp(`^${COMMIT_EVIDENCE_KEY}:\\s*(sha256:[0-9a-f]{64})$`, 'm').exec(
    message,
  );
  const sliceMatch = new RegExp(`^${COMMIT_SLICE_KEY}:\\s*(\\S+)$`, 'm').exec(message);
  if (!eventRefMatch || !evidenceMatch || !sliceMatch) return null;
  return {
    sliceId: sliceMatch[1],
    eventRef: eventRefMatch[1],
    evidenceHash: evidenceMatch[1],
  };
}
