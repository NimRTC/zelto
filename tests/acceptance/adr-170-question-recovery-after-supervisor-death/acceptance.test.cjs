// 验收测试 —— adr-170：监督进程死亡后恢复登记 agent 提问。真断言，无 todo/skip。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const DIST = path.join(ROOT, 'dist');

const { recoverQuestionsFromSessions } = require(
  path.join(DIST, 'core', 'question', 'recovery.js'),
);
const { QuestionStore } = require(path.join(DIST, 'core', 'question', 'store.js'));
const { parseQuestion } = require(path.join(DIST, 'core', 'question', 'protocol.js'));
const { findDeadSlices } = require(path.join(DIST, 'core', 'stall', 'reap.js'));

const OUTPUT = [
  'blocked',
  '<<<ZELTO_QUESTION',
  'type: blocker',
  'question: May I modify examples/demo-p2p/demo-p2p.cpp?',
  'options: yes | no',
  '>>>',
].join('\n');

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zelto-acc170-'));
  return { dir, store: new QuestionStore({ baseDir: path.join(dir, 'questions') }) };
}

test('监督死后已落盘的提问能恢复登记，字段与正常路径同构', async () => {
  const { dir, store } = tmpStore();
  try {
    const found = await recoverQuestionsFromSessions(store, [
      {
        sessionId: 'sess-1',
        sliceId: 'b1',
        output: [OUTPUT],
        agentSessionId: 'a1',
        adapterName: 'claude-agent-sdk',
      },
    ]);
    const parsed = parseQuestion(OUTPUT);
    assert.equal(found.length, 1);
    assert.equal(found[0].newlyRaised, true);
    assert.equal(found[0].record.type, parsed.type);
    assert.equal(found[0].record.question, parsed.question);
    assert.deepEqual(found[0].record.options, parsed.options);
    assert.equal(found[0].record.severity, 'blocking');
    assert.equal(found[0].record.status, 'pending');
    assert.equal((await store.listPending('b1')).length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('恢复登记幂等：重复扫描不重复登记', async () => {
  const { dir, store } = tmpStore();
  try {
    const s = { sessionId: 'sess-2', sliceId: 'b1', output: [OUTPUT] };
    const first = await recoverQuestionsFromSessions(store, [s]);
    const second = await recoverQuestionsFromSessions(store, [s]);
    assert.equal(first[0].newlyRaised, true);
    assert.equal(second[0].newlyRaised, false);
    assert.equal(second[0].record.id, first[0].record.id);
    assert.equal((await store.listBySlice('b1')).length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('无标记不编造问题', async () => {
  const { dir, store } = tmpStore();
  try {
    const found = await recoverQuestionsFromSessions(store, [
      { sessionId: 'sess-3', sliceId: 'b1', output: ['done'] },
    ]);
    assert.equal(found.length, 0);
    assert.equal((await store.listBySlice('b1')).length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('恢复命中的 agent_question 切片不被 reap 判 dead', () => {
  const base = {
    title: 'x',
    state: 'running',
    version: 'v1',
    createdAt: new Date().toISOString(),
    baseline: false,
    hotfix: false,
    spec: { path: 'specs/slices/x.md', frozenHash: null, frozenAt: null, draftedAt: null },
    writes: [],
    requirements: [],
    trace: { requirements: [] },
    runs: [],
    gates: [],
    lastRunAt: null,
  };
  const dead = findDeadSlices([
    { ...base, id: 'b1', stall: { class: 'agent_question', autoResolved: 0, gateRetries: 0 } },
    { ...base, id: 'b2', stall: { class: 'environment_failure', autoResolved: 0, gateRetries: 0 } },
  ]);
  assert.deepEqual(
    dead.map((d) => d.sliceId),
    ['b2'],
  );
});

test('接线：退出边界登记在审计之前，reap/resume/ask 前置扫描，恢复逻辑不触网', () => {
  const finish = fs.readFileSync(
    path.join(ROOT, 'src', 'cli', 'commands', 'run-finish.ts'),
    'utf-8',
  );
  assert.ok(finish.indexOf('退出边界提问登记') < finish.indexOf('── 2. 写集审计'));
  assert.ok(finish.includes('detectQuestion(sliceId, adapter, sessionId)'));
  const infoHelp = fs.readFileSync(
    path.join(ROOT, 'src', 'cli', 'commands', 'info-help.ts'),
    'utf-8',
  );
  assert.ok(infoHelp.includes('scanAndRecoverAllQuestions()'));
  assert.ok(infoHelp.includes('scanAndRecoverSliceQuestions(id)'));
  const questionCmd = fs.readFileSync(
    path.join(ROOT, 'src', 'cli', 'commands', 'question.ts'),
    'utf-8',
  );
  assert.ok(questionCmd.includes('scanAndRecoverSliceQuestions(sliceFilter)'));
  const recovery = fs.readFileSync(
    path.join(ROOT, 'src', 'core', 'question', 'recovery.ts'),
    'utf-8',
  );
  assert.ok(!/llm|fetch\(|https?/.test(recovery));
  const sdk = fs.readFileSync(
    path.join(ROOT, 'src', 'adapters', 'claude-agent-sdk', 'index.ts'),
    'utf-8',
  );
  assert.ok(sdk.includes('persistSession'));
});
