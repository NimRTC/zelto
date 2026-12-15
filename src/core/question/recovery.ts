// Question recovery after supervisor death — ADR-170 decision two.
//
// Pure file/file deterministic logic (C3): given persisted session output and
// the persisted question queue, decide whether a question still needs to be
// registered. No model, no network, no in-memory state (C1).

import { parseQuestion } from './protocol.js';
import type { QuestionStore } from './store.js';
import type { ParsedQuestion, QuestionRecord } from './types.js';

/** Minimal shape of a persisted agent session file (`.zelto/sessions/<id>.json`). */
export interface RecoverableSessionData {
  sessionId: string;
  sliceId: string;
  output?: string[];
  agentSessionId?: string | null;
  adapterName?: string | null;
}

/** Parse a question out of persisted output chunks, if one is present. */
export function recoverableQuestionFromOutput(
  output: string[] | string | undefined,
): ParsedQuestion | null {
  if (!output) return null;
  const text = Array.isArray(output) ? output.join('') : output;
  return parseQuestion(text);
}

/**
 * Whether this exact question from this exact session is already in the queue.
 * Identity is (zeltoSessionId, type, question text) — all persisted fields,
 * so a re-scan after a crash is idempotent without any memory (ADR-170).
 */
export function isAlreadyRegistered(
  existing: QuestionRecord[],
  sessionId: string,
  parsed: ParsedQuestion,
): QuestionRecord | null {
  return (
    existing.find(
      (r) =>
        r.zeltoSessionId === sessionId && r.type === parsed.type && r.question === parsed.question,
    ) ?? null
  );
}

export interface RecoverQuestionResult {
  record: QuestionRecord;
  /** true = newly raised by this scan; false = already on disk. */
  newlyRaised: boolean;
  parsed: ParsedQuestion;
}

/**
 * Register the question contained in one persisted session, unless the queue
 * already holds it. Returns null when the output carries no marker —
 * recovery never invents a question.
 */
export async function recoverQuestionFromSession(
  store: QuestionStore,
  data: RecoverableSessionData,
): Promise<RecoverQuestionResult | null> {
  const parsed = recoverableQuestionFromOutput(data.output);
  if (!parsed) return null;

  const existing = await store.listBySlice(data.sliceId);
  const found = isAlreadyRegistered(existing, data.sessionId, parsed);
  if (found) return { record: found, newlyRaised: false, parsed };

  const record = await store.raise({
    sliceId: data.sliceId,
    parsed,
    zeltoSessionId: data.sessionId,
    agentSessionId: data.agentSessionId ?? null,
    adapterName: data.adapterName ?? null,
  });
  return { record, newlyRaised: true, parsed };
}

/**
 * Scan many persisted sessions (e.g. every session file of one slice, or of
 * the whole project) and recover any unregistered question. Deterministic:
 * sessions are processed in the order given; callers sort by startedAt.
 */
export async function recoverQuestionsFromSessions(
  store: QuestionStore,
  sessions: RecoverableSessionData[],
): Promise<
  Array<{ sliceId: string; sessionId: string; record: QuestionRecord; newlyRaised: boolean }>
> {
  const out: Array<{
    sliceId: string;
    sessionId: string;
    record: QuestionRecord;
    newlyRaised: boolean;
  }> = [];
  for (const data of sessions) {
    const r = await recoverQuestionFromSession(store, data);
    if (r) {
      out.push({
        sliceId: data.sliceId,
        sessionId: data.sessionId,
        record: r.record,
        newlyRaised: r.newlyRaised,
      });
    }
  }
  return out;
}
