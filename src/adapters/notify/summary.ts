// 消息内容 —— 直接复用 core/pending 的判定（AC-03），不另写一份。

import { join } from 'node:path';
import { type EventEnvelope, EventStream } from '../../core/events/stream.js';
import { SignManager } from '../../core/gate/sign.js';
import { buildBranchIndex } from '../../core/git/facts.js';
import {
  collectPendingFacts,
  PENDING_KIND_LABEL,
  type PendingItem,
  type PendingSource,
  rankPending,
} from '../../core/pending/index.js';
import { SliceStore } from '../../core/slice/store.js';
import { WorktreeManager } from '../../core/worktree/index.js';
import type { NotifyMessage } from './types.js';

const ZELTO_DIR = '.zelto';

/** 事件类型 → 类别标签（无 core/pending 命中的兜底措辞）。 */
const EVENT_LABEL: Record<string, string> = {
  'sign.requested': '待签字',
  'stall.classified': '停机待处理',
  'batch.halted': '拉闸',
  'gate.result': '门禁失败',
  'version.delivered': '版本交付',
};

/**
 * 构造与 CLI 侧同一份的 pending 收集上下文。
 *
 * 为什么在 adapter 里重建而不复用 `cli/commands/shared.ts` 的单例：
 * 分层方向是 cli → adapters → core，adapter 不许 import cli。
 * 这里直接用 core 模块在项目根上建一份只读收集（C3：只读文件与 git）。
 */
export function buildPendingSource(root: string): PendingSource {
  const zeltoDir = join(root, ZELTO_DIR);
  const store = new SliceStore(join(zeltoDir, 'slices'));
  const events = new EventStream(join(zeltoDir, 'events'));
  const signManager = new SignManager(zeltoDir, events, store);
  const manager = new WorktreeManager(root);

  return {
    store,
    events,
    repoRoot: root,
    worktreePath: (id) => (manager.hasDirectory(id) ? manager.pathFor(id) : null),
    branchFor: (id) => manager.branchFor(id),
    versionsDir: join(zeltoDir, 'versions'),
    zeltoDir,
    listSliceIds: () => store.list(),
    readSlice: (id) => store.read(id),
    listSignRequests: () => signManager.list(),
    branchFacts: async () => buildBranchIndex(root),
  };
}

/**
 * 由一条触发事件生成消息。
 *
 * 优先用 core/pending 的判定（AC-03）：收集待办 → 按事件类型匹配
 * 对应的待办条目，把它的话原样带进消息。没有匹配条目时（比如空项目里
 * 的 batch.halted）退回事件自身的摘要 —— 通知仍然发出，内容不猜。
 *
 * 永不抛错：pending 收集失败时退回事件摘要，通知路径不能把异常带出去（R4）。
 */
export async function buildSummary(envelope: EventEnvelope, root: string): Promise<NotifyMessage> {
  try {
    const source = buildPendingSource(root);
    const facts = await collectPendingFacts(source);
    const items = rankPending(facts);
    const hit = findPendingItem(items, envelope);
    if (hit) {
      return {
        eventType: envelope.type,
        slice: envelope.slice,
        ts: envelope.ts,
        label: PENDING_KIND_LABEL[hit.kind],
        title: hit.title,
        prepare: hit.prepare,
        action: hit.action,
        reason: hit.reason,
      };
    }
  } catch {
    // 收集失败 → 退回事件摘要（通知路径不阻塞、不抛）
  }
  return fallbackSummary(envelope);
}

/** 按事件类型在待办清单里找匹配条目。 */
function findPendingItem(items: PendingItem[], envelope: EventEnvelope): PendingItem | null {
  const bySlice = items.filter((it) => it.id === envelope.slice);

  if (envelope.type === 'sign.requested') {
    return bySlice.find((it) => it.kind === 'sign') ?? null;
  }
  if (envelope.type === 'stall.classified') {
    return bySlice.find((it) => it.kind === 'stalled') ?? bySlice[0] ?? null;
  }
  if (envelope.type === 'version.delivered') {
    const version = envelope.payload?.version;
    if (typeof version === 'string') {
      const v = items.find((it) => it.kind === 'version' && it.id === version);
      if (v) return v;
    }
    return bySlice[0] ?? null;
  }
  // batch.halted / gate.result（失败）：没有专属类别，按切片 id 匹配即可
  return bySlice[0] ?? null;
}

/** 事件自身摘要（无 core/pending 命中时的兜底）。 */
function fallbackSummary(envelope: EventEnvelope): NotifyMessage {
  const p = envelope.payload ?? {};
  const label = EVENT_LABEL[envelope.type] ?? 'zelto 通知';
  const title =
    typeof p.reason === 'string' && p.reason
      ? p.reason
      : typeof p.sliceId === 'string' && p.sliceId
        ? `切片 ${p.sliceId} ${label}`
        : `${envelope.slice} ${label}`;
  return {
    eventType: envelope.type,
    slice: envelope.slice,
    ts: envelope.ts,
    label,
    title,
    prepare: '查看事件流了解详情',
    action: `zelto events ${envelope.slice}`,
    reason: `事件 ${envelope.type}（${envelope.slice}）`,
  };
}
