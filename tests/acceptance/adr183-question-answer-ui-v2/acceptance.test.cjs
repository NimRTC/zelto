// 验收测试 —— 切片 adr183-question-answer-ui-v2（驾驶舱按条回答提问）
//
// 对应规格 `specs/slices/adr183-question-answer-ui-v2.md` 的 AC-01 ～ AC-04。
//
// 三条 AC 都在**进程边界**上：起真实 WebServer、发真实 HTTP 请求、
// 读真实落盘的问题记录。被测的是**真构建产物** `dist/adapters/web/`（先构建）。
//
// 两条纪律：
//   - **真实进程 / 真实请求**：不 mock 判定，也不在测试里重抄实现。
//   - **断言不依赖未入库的本地状态**：临时目录里自己造切片与问题记录，
//     跑完删掉。`.zelto/` 在 .gitignore 里，依赖它的断言在 CI 上必红。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const { assertNoWriteSetViolation } = require('../write-set-guard.cjs');

// 本片写集（规格「范围」—— 状态文件与这里必须一致）
const WRITE_SET = [
  'src/adapters/web/api.ts',
  'src/adapters/web/router.ts',
  'src/adapters/web/frontend/app.js',
  'tests/web-cockpit-actions.test.ts',
  'tests/acceptance/adr183-question-answer-ui-v2/acceptance.test.cjs',
];

/** 动态 import 一个 dist 模块（本文件是 CJS，dist 是 ESM）。 */
function importDist(...segments) {
  return import(pathToFileURL(path.join(ROOT, 'dist', ...segments)).href);
}

/** 临时项目目录（带 .zelto 基本目录），用完删掉。 */
function tempProject(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `zelto-acc-${tag}-`));
  for (const d of ['slices', 'events', 'locks', 'halts', 'questions']) {
    fs.mkdirSync(path.join(dir, '.zelto', d), { recursive: true });
  }
  return dir;
}

/** 造一片切片状态文件。传 `slice.id` 必填，其余字段可覆盖默认值。 */
function writeSlice(root, slice) {
  const now = new Date().toISOString();
  fs.writeFileSync(
    path.join(root, '.zelto', 'slices', `${slice.id}.json`),
    JSON.stringify({
      title: `验收切片 ${slice.id}`,
      state: 'frozen',
      type: 'feature',
      writes: ['src/**'],
      trace: { requirements: [], contracts: [], tests: [] },
      runs: [],
      createdAt: now,
      updatedAt: now,
      ...slice,
    }),
    'utf-8',
  );
}

/** 造一条问题记录（QuestionStore 的存储格式：`.zelto/questions/<id>.json`）。 */
function writeQuestion(root, q) {
  fs.writeFileSync(
    path.join(root, '.zelto', 'questions', `${q.id}.json`),
    JSON.stringify(q),
    'utf-8',
  );
}

/** 读一条问题记录（断言「落盘成什么样」用 —— 不能只信响应）。 */
function readQuestion(root, id) {
  return JSON.parse(fs.readFileSync(path.join(root, '.zelto', 'questions', `${id}.json`), 'utf-8'));
}

/**
 * 起真实 WebServer，往回调里塞一个 `{ request, base, token }` 句柄。
 *
 * `beforeStart` 在 `new WebServer(...)` **之前**执行 —— 需要给
 * `WebApi.prototype` 打桩（AC-02 的续跑记录器）时用，因为服务器构造时
 * 就 `new WebApi(repoRoot)` 了，桩必须早于它。
 */
async function withServer(repoRoot, fn, beforeStart) {
  const { WebServer } = await importDist('adapters', 'web', 'index.js');
  if (beforeStart) await beforeStart();
  const server = new WebServer({ port: 0, repoRoot });
  await server.start();
  try {
    await fn({
      base: server.url,
      token: server.sessionToken,
      async request(method, p, body) {
        const res = await fetch(`${server.url}${p}`, {
          method,
          headers: {
            'Content-Type': 'application/json',
            'X-Zelto-Token': server.sessionToken,
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await res.text();
        let json;
        try {
          json = JSON.parse(text);
        } catch {
          json = { raw: text };
        }
        return { status: res.status, body: json };
      },
    });
  } finally {
    await server.stop();
  }
}

// ─── AC-01 按条回答 ─────────────────────────────────────────────────────────

test('AC-01 按条回答：带 questionId 只回答指定那条，另一条仍是 pending；不带 qid 被拒', async () => {
  const tmp = tempProject('adr183-answer');
  try {
    writeSlice(tmp, { id: 'slice-a' });
    const now = new Date().toISOString();
    writeQuestion(tmp, {
      id: 'q-multi-1',
      sliceId: 'slice-a',
      question: '第一个问题？',
      status: 'pending',
      askedAt: now,
      adapterName: 'claude-agent',
    });
    writeQuestion(tmp, {
      id: 'q-multi-2',
      sliceId: 'slice-a',
      question: '第二个问题？',
      status: 'pending',
      askedAt: now,
      adapterName: 'claude-agent',
    });

    await withServer(tmp, async ({ request }) => {
      // 不带 qid，两条 pending → 不能猜，409 + 明说「无法确定回答哪一个」
      const noQid = await request('POST', '/api/slices/slice-a/answer', { answer: 'x' });
      assert.equal(noQid.status, 409, JSON.stringify(noQid.body));
      assert.match(String(noQid.body.reason ?? noQid.body.error), /无法确定回答哪一个/);

      // 带 qid → 只回答指定的那一条
      const withQid = await request('POST', '/api/slices/slice-a/answer', {
        answer: '答第一条',
        questionId: 'q-multi-1',
      });
      assert.equal(withQid.status, 200, JSON.stringify(withQid.body));
      assert.equal(withQid.body.ok, true);
      assert.equal(withQid.body.questionId, 'q-multi-1');

      // 答案确实只落在 q-multi-1 —— 另一条仍是 pending
      const answeredRec = readQuestion(tmp, 'q-multi-1');
      assert.equal(answeredRec.status, 'answered', '指定那条必须被回答');
      assert.equal(answeredRec.answer, '答第一条');
      const otherRec = readQuestion(tmp, 'q-multi-2');
      assert.equal(otherRec.status, 'pending', '未指定那条必须保持 pending');
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── AC-02 续跑顺序 ─────────────────────────────────────────────────────────

test('AC-02 续跑顺序：可续会话的答案不先落盘，后台续跑命令确实被调用', async () => {
  const tmp = tempProject('adr183-resume');
  try {
    writeSlice(tmp, { id: 'slice-a' });
    writeQuestion(tmp, {
      id: 'q-resume-1',
      sliceId: 'slice-a',
      question: '要续跑的？',
      status: 'pending',
      askedAt: new Date().toISOString(),
      zeltoSessionId: 'sess-resume-1',
      agentSessionId: 'ag-sess-1',
      adapterName: 'claude-agent',
    });

    // 续跑命令换成记录器：断言「确实被调用」就断言这份记录。
    // 不真起子进程 —— 它会往临时目录写东西、并在清理时抢文件锁
    // （Windows 上表现为 EPERM）。
    const resumeCalls = [];
    const { WebApi } = await importDist('adapters', 'web', 'index.js');
    const original = WebApi.prototype.resumeAnswerInBackground;

    await withServer(
      tmp,
      async ({ request }) => {
        const res = await request('POST', '/api/slices/slice-a/answer', {
          answer: '续跑它',
          questionId: 'q-resume-1',
        });
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.equal(res.body.ok, true);
        assert.equal(res.body.questionId, 'q-resume-1');
        assert.equal(res.body.resume.started, true, '带会话的问题必须真的走后台续跑');

        // 续跑命令确实被调用 —— 且带对了问题 id 与答案
        assert.equal(resumeCalls.length, 1, '后台续跑命令必须被调用');
        assert.equal(resumeCalls[0].questionId, 'q-resume-1');
        assert.equal(resumeCalls[0].answer, '续跑它');

        // 不会先写答案 —— 问题记录仍 pending（答案由续跑进程落盘；
        // 先写 `questions.answer` 会让 `zelto answer` 因「已答」而拒绝）
        const rec = readQuestion(tmp, 'q-resume-1');
        assert.equal(rec.status, 'pending', 'Web 不能先写答案，否则 CLI 会因「已答」而拒绝');
        assert.ok(!('answer' in rec), 'Web 不能先写答案 —— 记录里不能出现 answer 字段');
      },
      () => {
        WebApi.prototype.resumeAnswerInBackground = async (questionId, answer) => {
          resumeCalls.push({ questionId, answer });
          return { started: true, pid: 424242 };
        };
      },
    );

    WebApi.prototype.resumeAnswerInBackground = original;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── AC-03 去回答按钮 ───────────────────────────────────────────────────────

test('AC-03 去回答按钮：agent_question 挂起片的主动作是 answer，前端渲染「去回答」', async () => {
  const tmp = tempProject('adr183-action');
  try {
    writeSlice(tmp, {
      id: 'slice-q',
      title: '提问切片',
      state: 'running',
      stall: { class: 'agent_question', autoResolved: 0, gateRetries: 0 },
    });
    writeQuestion(tmp, {
      id: 'q-attn',
      sliceId: 'slice-q',
      question: '继续吗？',
      status: 'pending',
      askedAt: new Date().toISOString(),
      zeltoSessionId: 'sess-q',
      adapterName: 'claude-agent',
    });

    // ① API 信号：总览行把主动作标成 answer（去回答），不是 resume。
    await withServer(tmp, async ({ request }) => {
      const res = await request('GET', '/api/slices');
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const rows = res.body;
      const row = rows.find((r) => r.id === 'slice-q');
      assert.ok(row, '提问挂起的切片必须出现在总览里');
      assert.equal(row.stallClass, 'agent_question');
      assert.equal(row.nextActionKind, 'answer', '提问挂起片的主动作必须是 answer（去回答）');
      assert.notEqual(row.nextActionKind, 'resume', '绝不能是 resume');
      assert.match(String(row.nextActionLabel ?? ''), /提问/);
    });

    // ② 前端产物：**实际发布**的 app.js 里，回答入口存在、
    // 续跑按钮对 agent_question 不渲染。
    const frontend = fs.readFileSync(
      path.join(ROOT, 'dist', 'adapters', 'web', 'frontend', 'app.js'),
      'utf-8',
    );
    assert.match(frontend, /去回答/, '主动作按钮文案「去回答」必须存在');
    assert.match(
      frontend,
      /questionId\s*:\s*questionId/,
      'doAnswer 提交必须携带被回答那一条的 questionId',
    );
    assert.match(
      frontend,
      /stallClass\s*!==\s*'agent_question'/,
      'agent_question 挂起片不得渲染「续跑」按钮（ADR-183 缺陷 #3）',
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── AC-04 测试覆盖 ─────────────────────────────────────────────────────────

test('AC-04 测试覆盖：web-cockpit-actions.test.ts 覆盖上述三条且真的走续跑路径', () => {
  const src = fs.readFileSync(path.join(ROOT, 'tests', 'web-cockpit-actions.test.ts'), 'utf-8');

  // 三条 AC 都被覆盖（用例名带 AC 编号）
  assert.match(src, /AC-01[^\n]*按条回答/, '必须覆盖 AC-01 按条回答');
  assert.match(src, /AC-02[^\n]*续跑顺序/, '必须覆盖 AC-02 续跑顺序');
  assert.match(
    src,
    /AC-03[^\n]*提问挂起|AC-03[^\n]*去回答|AC-03[^\n]*主动作/,
    '必须覆盖 AC-03 主动作',
  );

  // 不再靠「不带 zeltoSessionId」绕开续跑路径：
  // 续跑用例里造的问题**带着** zeltoSessionId，且断言续跑命令调用记录。
  assert.match(
    src,
    /zeltoSessionId:\s*'[^']+'/,
    '续跑用例必须真的带可续会话（不能靠省略 zeltoSessionId 绕开续跑路径）',
  );
  assert.match(src, /resumeCalls/, '续跑命令的调用必须被记录下来再断言');
  assert.match(src, /resumeCalls\[0\]\.questionId/, '必须断言续跑命令带对了问题 id');
});

// ─── 写集边界（ADR-075）─────────────────────────────────────────────────────

test('写集边界：本片变更只落在写集内（ADR-075）', () => {
  // ② 产物检查：用状态读 —— 与「是否已合并 / 合并策略」无关。
  for (const p of WRITE_SET) {
    assert.ok(fs.existsSync(path.join(ROOT, p)), `写集内文件必须在树上：${p}`);
  }

  // ① 越界检查：用历史读 —— 归属判据（ADR-160）。
  assertNoWriteSetViolation({
    suite: 'adr183-question-answer-ui-v2',
    sliceId: 'adr183-question-answer-ui-v2',
    writeSet: WRITE_SET,
  });
});
