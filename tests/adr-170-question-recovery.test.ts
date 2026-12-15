// ADR-170 regression tests — supervisor death must not lose agent questions.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { parseQuestion } from '../src/core/question/protocol.js';
import { recoverQuestionsFromSessions } from '../src/core/question/recovery.js';
import { QuestionStore } from '../src/core/question/store.js';
import type { SliceData } from '../src/core/slice/store.js';
import { findDeadSlices } from '../src/core/stall/reap.js';

const QUESTION_OUTPUT = [
  'I am blocked on the fixture.',
  '<<<ZELTO_QUESTION',
  'type: blocker',
  'question: May I modify examples/demo-p2p/demo-p2p.cpp?',
  'options: yes | no',
  '>>>',
].join('\n');

function minimalSlice(id: string, stallClass: SliceData['stall']['class']): SliceData {
  return {
    id,
    title: id,
    state: 'running',
    version: 'v1',
    createdAt: new Date().toISOString(),
    baseline: false,
    hotfix: false,
    stall: { class: stallClass, autoResolved: 0, gateRetries: 0 },
    spec: { path: `specs/slices/${id}.md`, frozenHash: null, frozenAt: null, draftedAt: null },
    writes: [],
    requirements: [],
    trace: { requirements: [] },
    runs: [],
    gates: [],
    lastRunAt: null,
  } as unknown as SliceData;
}

describe('ADR-170 · question recovery after supervisor death', () => {
  it('recovers a persisted question into the queue (same parsed fields as normal path)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'zelto-adr170-'));
    try {
      const store = new QuestionStore({ baseDir: join(dir, 'questions') });
      const found = await recoverQuestionsFromSessions(store, [
        {
          sessionId: 'sess-1',
          sliceId: 'b1',
          output: [QUESTION_OUTPUT],
          agentSessionId: 'agent-1',
          adapterName: 'claude-agent-sdk',
        },
      ]);
      assert.equal(found.length, 1);
      assert.equal(found[0].newlyRaised, true);
      const parsed = parseQuestion(QUESTION_OUTPUT);
      assert.ok(parsed);
      assert.equal(found[0].record.type, parsed.type);
      assert.equal(found[0].record.question, parsed.question);
      assert.deepEqual(found[0].record.options, parsed.options);
      assert.equal(found[0].record.severity, 'blocking');
      assert.equal(found[0].record.status, 'pending');
      assert.equal(found[0].record.zeltoSessionId, 'sess-1');
      const pending = await store.listPending('b1');
      assert.equal(pending.length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is idempotent: rescanning the same session does not duplicate', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'zelto-adr170-'));
    try {
      const store = new QuestionStore({ baseDir: join(dir, 'questions') });
      const session = { sessionId: 'sess-2', sliceId: 'b1', output: [QUESTION_OUTPUT] };
      const first = await recoverQuestionsFromSessions(store, [session]);
      const second = await recoverQuestionsFromSessions(store, [session]);
      assert.equal(first[0].newlyRaised, true);
      assert.equal(second[0].newlyRaised, false);
      assert.equal(second[0].record.id, first[0].record.id);
      assert.equal((await store.listBySlice('b1')).length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not invent a question when no marker is present', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'zelto-adr170-'));
    try {
      const store = new QuestionStore({ baseDir: join(dir, 'questions') });
      const found = await recoverQuestionsFromSessions(store, [
        { sessionId: 'sess-3', sliceId: 'b1', output: ['all done, no question'] },
      ]);
      assert.equal(found.length, 0);
      assert.equal((await store.listBySlice('b1')).length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('recovered agent_question slices are not reaped as dead', () => {
    const recovered = minimalSlice('b1', 'agent_question');
    const genuinelyDead = minimalSlice('b2', 'environment_failure');
    const clean = minimalSlice('b3', null);
    const dead = findDeadSlices([recovered, genuinelyDead, clean]);
    assert.deepEqual(
      dead.map((d) => d.sliceId),
      ['b2'],
    );
  });

  it('wiring: finishRun registers at the exit boundary before audit/settle, and reap/resume/ask scan', () => {
    const root = process.cwd();
    const finish = readFileSync(join(root, 'src/cli/commands/run-finish.ts'), 'utf-8');
    const step0 = finish.indexOf('退出边界提问登记');
    const audit = finish.indexOf('── 2. 写集审计');
    assert.ok(
      step0 !== -1 && audit !== -1 && step0 < audit,
      'question registration must precede write-set audit',
    );
    assert.ok(finish.includes('detectQuestion(sliceId, adapter, sessionId)'));
    const infoHelp = readFileSync(join(root, 'src/cli/commands/info-help.ts'), 'utf-8');
    assert.ok(infoHelp.includes('scanAndRecoverAllQuestions()'), 'reap must scan');
    assert.ok(infoHelp.includes('scanAndRecoverSliceQuestions(id)'), 'resume must scan');
    const questionCmd = readFileSync(join(root, 'src/cli/commands/question.ts'), 'utf-8');
    assert.ok(questionCmd.includes('scanAndRecoverSliceQuestions(sliceFilter)'), 'ask must scan');
    // C3: recovery logic must not call a model / network.
    const recovery = readFileSync(join(root, 'src/core/question/recovery.ts'), 'utf-8');
    assert.ok(!/llm|fetch\(|https?/.test(recovery), 'recovery must stay deterministic file-only');
    assert.ok(existsSync(join(root, 'src/core/question/recovery.ts')));
  });
});
