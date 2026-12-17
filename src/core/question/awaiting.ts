// 「这一轮还在等人回答」—— 提问回路的判据（C3：纯计算，只读已读入的文件事实）
//
// ── 病灶（实测 adr181-a-server-ownership-metadata，2026-12-17）────────────
//
// 时间线（事件流 runSeq 129→134）：
//   01:44  起跑，runId = adr181-a-…#2026-12-17T01:44:02Z
//   02:16  agent 退出，提问登记、切片挂起（agent_question）、预约释放、
//          监督进程退出。这一轮**没有** run.finished（挂起路径在结论之前返回）。
//   03:30  某个入口（status / reap / resume 都会调）跑了孤儿收尾补写：
//          它只问「这一轮有没有结论」→ 没有 → 当成没人管的孤儿 →
//          重放 finishRun → 同一份会话输出被再解析一次 →
//          **同一条问题登记了第二遍**（q-…1797478217005）。
//
// 于是驾驶舱报「有 2 个待答问题，无法确定回答哪一个」。
//
// ── 关键：挂起的那一轮「没有结论」是设计，不是缺陷 ─────────────────────
//
// `zelto answer` 的续跑归属（ADR-130，`resumeRunIdForAnswer`）正是靠
// 「没有结论 + 停在 agent_question」认定「这一轮在等这次回答」。
// 「没有结论」因此**不能**被读成「没人收尾」。
//
// ── 判据 ────────────────────────────────────────────────────────────────
//
// 人还欠这一轮一个回答 ⇔ 这一轮起跑之后登记的问题里，有一条**没被消费**：
//   - status = pending                     → 还没人答
//   - status = answered 且没有对应的 run.resumed（payload.questionId）→
//     答了但答案还没送到 agent
//
// `since`（这一轮起跑时刻）是不可少的：更早轮次遗留的 pending 问题
// 不该把后来的孤儿收尾永久堵住。

import type { QuestionRecord } from './types.js';

/** 事件里可能放 payload 的位置（与 run-conclusion.ts 同口径）。 */
type EventLike = { type?: unknown; payload?: unknown; data?: unknown };

function payloadOf(evt: EventLike): Record<string, unknown> {
  const raw = evt.payload ?? evt.data;
  if (raw && typeof raw === 'object') return raw as Record<string, unknown>;
  return {};
}

/** 已被 `run.resumed` 消费掉的问题 id（答案真的送到了 agent）。 */
function consumedQuestionIds(events: ReadonlyArray<unknown>): Set<string> {
  const consumed = new Set<string>();
  for (const raw of events) {
    if (!raw || typeof raw !== 'object') continue;
    const evt = raw as EventLike;
    if (evt.type !== 'run.resumed') continue;
    const qid = payloadOf(evt).questionId;
    if (typeof qid === 'string' && qid.length > 0) consumed.add(qid);
  }
  return consumed;
}

/**
 * 这一轮是否还在等人回答。
 *
 * @param questions 该切片的问题记录（QuestionStore.listBySlice）
 * @param events    该切片的事件流（EventStream.read）
 * @param since     这一轮的起跑时刻（ISO）。给了就只看它之后登记的问题；
 *                  不给则看全部 —— 调用方拿不到起跑时刻时才这么做。
 */
export function isRunAwaitingHumanAnswer(
  questions: ReadonlyArray<QuestionRecord>,
  events: ReadonlyArray<unknown>,
  since?: string | null,
): boolean {
  if (questions.length === 0) return false;
  const consumed = consumedQuestionIds(events);
  const sinceMs = since ? Date.parse(since) : Number.NaN;

  for (const q of questions) {
    if (Number.isFinite(sinceMs)) {
      const askedMs = Date.parse(q.askedAt);
      if (!Number.isFinite(askedMs) || askedMs < sinceMs) continue;
    }
    if (q.status === 'pending') return true;
    if (q.status === 'answered' && !consumed.has(q.id)) return true;
  }
  return false;
}
