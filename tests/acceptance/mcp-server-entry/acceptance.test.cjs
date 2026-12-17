// 验收测试 —— slice: mcp-server-entry
//
// 测的是 `dist/cli/index.js` 这个真实 CLI 进程（`zelto mcp serve`）。
// 每个用例都起一个真实 MCP 服务器子进程，用 newline-delimited JSON-RPC
// 走一遍协议，再断言文件系统里的状态与事件。全部在系统临时目录里做，
// 不碰仓库的任何状态文件。
//
// 覆盖 AC-01..AC-06：
//   AC-01 握手完成、tools/list 可调、stdin 关闭即退出（不留 daemon）
//   AC-02 只读工具与 CLI --json 同口径，且不写任何文件
//   AC-03 submit_review 与 zelto sign --request 同一份实现
//   AC-04 工具白名单：无 merge / approve / bypass，有 request_merge
//   AC-05 MCP 层不做自己的写集/门禁/策略判定（源码审阅）
//   AC-06 serve 不拉起后台进程（源码审阅 + AC-01 的退出码）
//   R3   create_session 走 core/lifecycle 冻结编排（与 zelto freeze 同一份）

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const readline = require('node:readline');
const { pathToFileURL } = require('node:url');

// ─── 仓库定位 ────────────────────────────────────────────────────────────────

const ROOT = path.resolve(__dirname, '..', '..', '..');

function findRepoRoot(start) {
  const cli = path.join(start, 'dist', 'cli', 'index.js');
  if (fs.existsSync(cli)) return start;
  const parent = path.dirname(start);
  if (parent === start) throw new Error(`找不到 dist/cli/index.js（从 ${start} 向上找）`);
  return findRepoRoot(parent);
}

const REPO = findRepoRoot(ROOT);
const CLI = path.join(REPO, 'dist', 'cli', 'index.js');

function importDist(...segments) {
  return import(pathToFileURL(path.join(REPO, 'dist', ...segments)).href);
}

// ─── 工具函数 ─────────────────────────────────────────────────────────────────

function runCli(args, cwd) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 60000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.status !== 0) {
    throw new Error(`zelto ${args.join(' ')} 退出码 ${res.status}：${res.stderr ?? res.stdout}`);
  }
  return { out: res.stdout, err: res.stderr };
}

function tempProject(tag) {
  const dir = path.join(
    os.tmpdir(),
    `zelto-mcp-${tag}-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
  );
  fs.mkdirSync(path.join(dir, '.zelto', 'slices'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.zelto', 'events'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.zelto', 'locks'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.zelto', 'questions'), { recursive: true });
  return dir;
}

/** 写一份「正统形态」的切片状态文件（store.read 归一化后原样返回）。 */
function writeSlice(root, id, overrides = {}) {
  const now = '2026-12-14T00:00:00.000Z';
  const slice = {
    id,
    title: `验收切片 ${id}`,
    state: 'frozen',
    type: 'feature',
    writes: ['src/**'],
    trace: { requirements: ['实现 src/** 下的功能'], contracts: [], tests: [] },
    stall: { class: null, autoResolved: 0, gateRetries: 0 },
    baseCommit: null,
    drift: { detected: false, reason: null, at: null },
    traceWaiver: null,
    baseline: false,
    clarifyRounds: 0,
    runs: [],
    createdAt: now,
    updatedAt: now,
    spec: {
      path: `specs/slices/${id}.md`,
      frozenHash: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
      frozenAt: now,
      boundaryHash: null,
      acceptanceDigest: null,
      acceptanceDigestAt: null,
    },
    acceptance: { dir: `tests/acceptance/${id}/`, oracleSrc: null },
    ...overrides,
  };
  fs.writeFileSync(
    path.join(root, '.zelto', 'slices', `${id}.json`),
    JSON.stringify(slice, null, 2),
  );
  return slice;
}

function writeEvents(root, id, events) {
  const dir = path.join(root, '.zelto', 'events', id);
  fs.mkdirSync(dir, { recursive: true });
  const text = `${events.map((e) => JSON.stringify(e)).join('\n')}\n`;
  fs.writeFileSync(path.join(dir, 'events.jsonl'), text);
}

/** 记录整个目录树里每个文件的字节数 —— 用于「只读查询不写文件」。 */
function snapshotFiles(root) {
  const out = {};
  const walk = (dir, prefix) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, rel);
      else out[rel] = fs.statSync(full).size;
    }
  };
  walk(root, '');
  return out;
}

function parseEventLog(root, id) {
  const file = path.join(root, '.zelto', 'events', id, 'events.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf-8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

// ─── MCP 客户端 ──────────────────────────────────────────────────────────────

function startMcp(cwd) {
  const child = spawn(process.execPath, [CLI, 'mcp', 'serve'], {
    cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rl = readline.createInterface({ input: child.stdout });
  const pending = new Map();
  let nextId = 1;

  rl.on('line', (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.id !== undefined && msg.id !== null && pending.has(msg.id)) {
      const { resolve, timer } = pending.get(msg.id);
      clearTimeout(timer);
      pending.delete(msg.id);
      resolve(msg);
    }
  });

  function request(method, params) {
    return new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP 请求 ${method}（id ${id}）超时`));
      }, 20000);
      pending.set(id, { resolve, reject, timer });
      try {
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err);
      }
    });
  }

  function notify(method, params) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  function close() {
    try {
      child.stdin.end();
    } catch {
      /* 子进程已退出 */
    }
  }

  const exited = new Promise((resolve) => {
    child.on('exit', (code, signal) => resolve({ code, signal }));
    child.on('error', (err) => {
      // spawn 失败也要让 await exited 回来，而不是悬住
      for (const { reject, timer } of pending.values()) {
        clearTimeout(timer);
        reject(err);
      }
      pending.clear();
      resolve({ code: null, signal: null });
    });
  });

  return { child, request, notify, close, exited };
}

// ─── AC-01 ────────────────────────────────────────────────────────────────────

test('AC-01 握手完成、tools/list 可用、stdin 关闭即退出（不留 daemon）', async () => {
  const tmp = tempProject('ac01');
  const m = startMcp(tmp);
  try {
    // 客户端带旧版本 —— 服务器必须回自己支持的版本（协议协商归服务器）
    const init = await m.request('initialize', { protocolVersion: '2024-11-05' });
    assert.equal(init.result.protocolVersion, '2025-06-18');
    assert.equal(init.result.capabilities.tools.listChanged, false);
    assert.equal(init.result.serverInfo.name, 'zelto-mcp');
    assert.ok(
      typeof init.result.serverInfo.version === 'string' &&
        init.result.serverInfo.version.length > 0,
    );

    m.notify('notifications/initialized', {});

    const tools = await m.request('tools/list', {});
    assert.ok(Array.isArray(tools.result.tools));
    assert.ok(tools.result.tools.length >= 10, `工具数应 >= 10，实际 ${tools.result.tools.length}`);
  } finally {
    m.close();
  }

  const { code, signal } = await m.exited;
  assert.equal(signal, null, `进程不应被信号杀死，实际 ${signal}`);
  assert.equal(code, 0, 'stdin 关闭后进程必须以 0 退出（无后台残留）');

  fs.rmSync(tmp, { recursive: true, force: true });
});

// ─── AC-02 ────────────────────────────────────────────────────────────────────

test('AC-02 只读工具与 CLI --json 同口径，且不写任何文件', async () => {
  const tmp = tempProject('ac02');
  const id = 's-ac02-1';
  writeSlice(tmp, id);
  writeEvents(tmp, id, [
    {
      ts: '2026-12-14T00:00:00.000Z',
      runSeq: 1,
      slice: id,
      run: null,
      type: 'spec.frozen',
      actor: 'human',
      payload: { sliceId: id },
    },
    {
      ts: '2026-12-14T00:00:01.000Z',
      runSeq: 2,
      slice: id,
      run: null,
      type: 'run.finished',
      actor: 'zelto',
      payload: { sliceId: id },
    },
  ]);

  const before = snapshotFiles(tmp);

  const m = startMcp(tmp);
  let mcpSlicesData;
  let mcpEvtData;
  try {
    const tools = await m.request('tools/list', {});
    const names = tools.result.tools.map((t) => t.name);
    for (const required of [
      'list_slices',
      'get_slice',
      'list_events',
      'get_audit',
      'list_stalls',
      'get_budget',
    ]) {
      assert.ok(names.includes(required), `tools/list 必须包含 ${required}`);
    }

    const slices = await m.request('tools/call', { name: 'list_slices', arguments: {} });
    assert.equal(slices.result.isError, undefined);
    mcpSlicesData = JSON.parse(slices.result.content[0].text);
    assert.equal(mcpSlicesData.total, 1);
    assert.equal(mcpSlicesData.slices[0].id, id);

    const one = await m.request('tools/call', { name: 'get_slice', arguments: { slice_id: id } });
    assert.equal(JSON.parse(one.result.content[0].text).id, id);

    const evts = await m.request('tools/call', {
      name: 'list_events',
      arguments: { slice_id: id },
    });
    mcpEvtData = JSON.parse(evts.result.content[0].text);
    assert.equal(mcpEvtData.sliceId, id);
    assert.equal(mcpEvtData.total, 2);
    assert.equal(mcpEvtData.events.length, 2);

    const audit = await m.request('tools/call', { name: 'get_audit', arguments: { slice_id: id } });
    assert.equal(audit.result.isError, undefined);

    const stalls = await m.request('tools/call', { name: 'list_stalls', arguments: {} });
    assert.ok(Array.isArray(JSON.parse(stalls.result.content[0].text)));

    const budget = await m.request('tools/call', { name: 'get_budget', arguments: {} });
    const budgetData = JSON.parse(budget.result.content[0].text);
    assert.equal(typeof budgetData.spentUsd, 'number');
    assert.ok(Array.isArray(budgetData.topSpenders));

    // 未知切片 → 明确报错（isError），不是静默空
    const missing = await m.request('tools/call', {
      name: 'get_slice',
      arguments: { slice_id: 's-no-such' },
    });
    assert.equal(missing.result.isError, true);
  } finally {
    m.close();
  }
  await m.exited;

  // 只读查询全程没有写任何文件（事件流文件字节数原样）
  const after = snapshotFiles(tmp);
  assert.deepEqual(after, before, '只读工具不能写任何文件');

  // 与 CLI --json 同口径：
  //  - events：扁平 { sliceId, total, displayed, events }，逐字一致
  //  - slices：CLI 走 f.data 信封 { data: {...} }，信封内的 slices 与 MCP 同一份数据
  const cliEvents = JSON.parse(runCli(['events', id, '--json'], tmp).out.trim());
  assert.deepEqual(cliEvents, mcpEvtData, 'list_events 必须与 zelto events --json 同口径');

  const cliSlices = JSON.parse(runCli(['slices', '--json'], tmp).out.trim());
  assert.deepEqual(
    cliSlices.data.slices,
    mcpSlicesData.slices,
    'list_slices 必须与 zelto slices --json 同口径',
  );
  assert.equal(cliSlices.data.total, mcpSlicesData.total);

  fs.rmSync(tmp, { recursive: true, force: true });
});

// ─── AC-03 ────────────────────────────────────────────────────────────────────

test('AC-03 submit_review 与 zelto sign --request 同一份实现', async () => {
  const tmp = tempProject('ac03');
  const id = 's-ac03-1';
  writeSlice(tmp, id);

  const m = startMcp(tmp);
  let mcpData;
  try {
    const res = await m.request('tools/call', {
      name: 'submit_review',
      arguments: { slice_id: id },
    });
    assert.equal(
      res.result.isError,
      undefined,
      `submit_review 不应报错：${res.result.content[0].text}`,
    );
    mcpData = JSON.parse(res.result.content[0].text);
    assert.equal(mcpData.ok, true);
    assert.equal(mcpData.sliceId, id);
    assert.equal(mcpData.status, 'pending');
    // ADR-184：发起者是 MCP 客户端（agent），不是人。
    assert.equal(mcpData.requestedBy, 'mcp-client');
  } finally {
    m.close();
  }
  await m.exited;

  // 状态文件：.zelto/locks/sign-<id>-<ts>.json 的字段形态
  const lockFiles = fs
    .readdirSync(path.join(tmp, '.zelto', 'locks'))
    .filter((f) => f.startsWith('sign-') && f.endsWith('.json'));
  assert.equal(lockFiles.length, 1, `应恰好生成一个 sign lock 文件，实际 ${lockFiles.length}`);
  const lock = JSON.parse(
    fs.readFileSync(path.join(tmp, '.zelto', 'locks', lockFiles[0]), 'utf-8'),
  );
  assert.equal(lock.sliceId, id);
  assert.equal(lock.status, 'pending');
  // ADR-184：requestedBy 是 mcp-client，不是 human。
  assert.equal(lock.requestedBy, 'mcp-client');
  assert.equal(lock.decidedAt, null);
  assert.equal(lock.decidedBy, null);
  assert.equal(lock.comment, null);

  // 事件流：sign.requested，payload 指向 lock id
  const evts = parseEventLog(tmp, id);
  assert.ok(
    evts.some((e) => e.type === 'sign.requested' && e.payload && e.payload.signId === lock.id),
    '必须追加 sign.requested 事件并指向生成的 lock',
  );

  // 等价性：直调 dist 里同一份 core 实现（SignManager.request(id, 'mcp-client')）——
  // 这正是 MCP 工具路径里调的那个函数。两次请求的 lock 字段逐一对比
  // （id 与 requestedAt 是每次请求独有的，排除）。
  // ADR-184 之后 requestedBy 是 'mcp-client'（原来写 'human'）。
  const { SignManager } = await importDist('core', 'gate', 'sign.js');
  const { SliceStore } = await importDist('core', 'slice', 'store.js');
  const { EventStream } = await importDist('core', 'events', 'stream.js');

  const tmp2 = tempProject('ac03b');
  writeSlice(tmp2, id);
  const store2 = new SliceStore(path.join(tmp2, '.zelto', 'slices'));
  const events2 = new EventStream(path.join(tmp2, '.zelto', 'events'));
  const signer = new SignManager(path.join(tmp2, '.zelto'), events2, store2);
  const req = await signer.request(id, 'mcp-client');

  const lock2 = JSON.parse(
    fs.readFileSync(path.join(tmp2, '.zelto', 'locks', `${req.id}.json`), 'utf-8'),
  );

  const strip = (r) => {
    const rest = { ...r };
    delete rest.id;
    delete rest.requestedAt;
    return rest;
  };
  assert.deepEqual(
    strip(lock),
    strip(lock2),
    'MCP submit_review 与 SignManager.request 必须产出同形态的 lock',
  );

  fs.rmSync(tmp2, { recursive: true, force: true });
  fs.rmSync(tmp, { recursive: true, force: true });
});

// ─── AC-04 ────────────────────────────────────────────────────────────────────

test('AC-04 工具白名单：无 merge / approve / bypass，有 request_merge', async () => {
  const tmp = tempProject('ac04');
  const m = startMcp(tmp);
  let names;
  try {
    const tools = await m.request('tools/list', {});
    names = tools.result.tools.map((t) => t.name);
  } finally {
    m.close();
  }
  await m.exited;
  fs.rmSync(tmp, { recursive: true, force: true });

  for (const expected of [
    'list_slices',
    'get_slice',
    'list_events',
    'get_audit',
    'list_stalls',
    'get_budget',
    'create_session',
    'submit_review',
    'answer_question',
    'request_merge',
  ]) {
    assert.ok(names.includes(expected), `缺少工具 ${expected}`);
  }

  const forbidden = [/^merge/, /^approve/, /^bypass/, /^sign$/];
  for (const name of names) {
    for (const re of forbidden) {
      assert.ok(!re.test(name), `不许暴露工具 ${name}（R4：合并/批准/绕过只能在终端做）`);
    }
  }
  assert.ok(names.includes('request_merge'), 'request_merge 存在且是唯一被允许的合并侧入口');
});

// ─── AC-05 ────────────────────────────────────────────────────────────────────

test('AC-05 MCP 层不做自己的写集/门禁/策略判定（源码审阅）', () => {
  const mcpDir = path.join(REPO, 'src', 'adapters', 'mcp');
  const files = ['protocol.ts', 'tools.ts', 'server.ts', 'index.ts'].map((f) =>
    path.join(mcpDir, f),
  );
  for (const file of files) {
    assert.ok(fs.existsSync(file), `${file} 必须存在`);
    const src = fs.readFileSync(file, 'utf-8');
    // 不许 import 判定所在的核心域 —— 判定只能在调用方（core）那侧发生
    assert.ok(
      !/from\s+['"][^'"]*(core\/policy|core\/sched|\/llm|hook\/)[^'"]*['"]/.test(src),
      `${path.basename(file)} 不得 import policy/sched/llm/hook（判定分叉）`,
    );
    // 不许自写判定函数名
    for (const word of ['evaluateWriteSet', 'gateEngine', 'checkPolicy', 'allowToolCall']) {
      assert.ok(!src.includes(word), `${path.basename(file)} 不得自实现 ${word}`);
    }
  }

  // 写工具必须指向既有 core 实现（R3 / R5）
  const toolsSrc = fs.readFileSync(path.join(mcpDir, 'tools.ts'), 'utf-8');
  assert.match(toolsSrc, /freezeSlice/, 'create_session 必须调 core/lifecycle 的冻结编排');
  assert.match(toolsSrc, /SignManager/, 'submit_review 必须调 core/gate 的 SignManager');
  assert.match(toolsSrc, /QuestionStore/, 'answer_question 必须走 core/question 的 QuestionStore');
  assert.match(
    toolsSrc,
    /core\/budget|BudgetCollector/,
    'get_budget 必须走 core/budget 的 BudgetCollector',
  );
  assert.match(
    toolsSrc,
    /core\/stall|stallFacts|isSliceStalled/,
    'list_stalls 必须走 core/stall 的既有判定',
  );
  assert.match(
    toolsSrc,
    /merge\.planned/,
    'request_merge 复用既有 merge.planned 事件类型（不加新契约）',
  );
});

// ─── AC-06 ────────────────────────────────────────────────────────────────────

test('AC-06 serve 不拉起后台进程（源码审阅；运行时退出码见 AC-01）', () => {
  const files = [
    path.join(REPO, 'src', 'adapters', 'mcp', 'protocol.ts'),
    path.join(REPO, 'src', 'adapters', 'mcp', 'tools.ts'),
    path.join(REPO, 'src', 'adapters', 'mcp', 'server.ts'),
    path.join(REPO, 'src', 'adapters', 'mcp', 'index.ts'),
    path.join(REPO, 'src', 'cli', 'commands', 'mcp.ts'),
  ];
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf-8');
    assert.ok(
      !/(^|[^.\w])(exec|execSync|spawn|spawnSync|fork)\s*\(/.test(src),
      `${path.basename(file)} 不得拉起子进程（C1：不常驻、不留后台）`,
    );
  }
});

// ─── R3 create_session ────────────────────────────────────────────────────────

test('R3 create_session 创建切片 + 规格 + 冻结（与 zelto create/freeze 同一份编排）', async () => {
  const tmp = tempProject('cs');
  const m = startMcp(tmp);
  let data;
  try {
    const res = await m.request('tools/call', {
      name: 'create_session',
      arguments: {
        id: 's-cs-1',
        title: 'MCP 会话',
        writes: ['src/mcp-session/**'],
        requirements: ['实现 MCP 会话创建并跑通验收测试'],
      },
    });
    assert.equal(
      res.result.isError,
      undefined,
      `create_session 不应报错：${res.result.content[0].text}`,
    );
    data = JSON.parse(res.result.content[0].text);
    assert.equal(data.ok, true);
    assert.equal(data.state, 'frozen');
    assert.ok(data.frozenHash, '冻结哈希必须物化');

    // 失败路径：缺 requirements → 明确报错，且不残留任何状态
    const bad = await m.request('tools/call', {
      name: 'create_session',
      arguments: { id: 's-cs-2', title: '缺需求', writes: ['src/x/**'] },
    });
    assert.equal(bad.result.isError, true);
    assert.match(JSON.parse(bad.result.content[0].text).error, /requirements/);
  } finally {
    m.close();
  }
  await m.exited;

  // 状态文件：frozen + 追溯已物化 + spec 哈希已钉
  const sliceFile = JSON.parse(
    fs.readFileSync(path.join(tmp, '.zelto', 'slices', 's-cs-1.json'), 'utf-8'),
  );
  assert.equal(sliceFile.state, 'frozen');
  assert.deepEqual(sliceFile.trace.requirements, ['实现 MCP 会话创建并跑通验收测试']);
  assert.ok(sliceFile.spec.frozenHash);
  assert.ok(sliceFile.spec.frozenAt);

  // 规格文件：freeze 的哈希基线必须是真的（fail closed）
  const specPath = path.join(tmp, 'specs', 'slices', 's-cs-1.md');
  assert.ok(fs.existsSync(specPath), '规格文件必须生成');
  const specText = fs.readFileSync(specPath, 'utf-8');
  assert.match(specText, /## 验收标准/);
  assert.match(specText, /src\/mcp-session\/\*\*/);

  // 失败路径不残留切片状态
  assert.ok(
    !fs.existsSync(path.join(tmp, '.zelto', 'slices', 's-cs-2.json')),
    '失败不能残留切片状态',
  );

  // 事件流：spec.drafted（create 侧）→ spec.frozen（freeze 侧）
  const evts = parseEventLog(tmp, 's-cs-1');
  assert.ok(
    evts.some((e) => e.type === 'spec.drafted'),
    '必须追加 spec.drafted 事件',
  );
  assert.ok(
    evts.some((e) => e.type === 'spec.frozen'),
    '必须追加 spec.frozen 事件',
  );

  fs.rmSync(tmp, { recursive: true, force: true });
});

// ─── answer_question / request_merge 冒烟 ─────────────────────────────────────

test('answer_question 与 request_merge 只走既有实现、只记事件', async () => {
  const tmp = tempProject('wm');
  const id = 's-wm-1';
  writeSlice(tmp, id);

  // 先造一个待答问题（与 QuestionStore 契约一致的文件形态）
  const qid = 's-wm-1-clarify-1';
  fs.mkdirSync(path.join(tmp, '.zelto', 'questions'), { recursive: true });
  fs.writeFileSync(
    path.join(tmp, '.zelto', 'questions', `${qid}.json`),
    JSON.stringify(
      {
        id: qid,
        sliceId: id,
        question: '验收标准是否覆盖了边界情况？',
        status: 'pending',
        askedAt: '2026-12-14T00:00:00.000Z',
        answeredAt: null,
        answer: null,
        askedBy: 'zelto',
      },
      null,
      2,
    ),
  );

  const m = startMcp(tmp);
  let ansData;
  let mergeData;
  try {
    const ans = await m.request('tools/call', {
      name: 'answer_question',
      arguments: { slice_id: id, answer: '已覆盖' },
    });
    assert.equal(
      ans.result.isError,
      undefined,
      `answer_question 不应报错：${ans.result.content[0].text}`,
    );
    ansData = JSON.parse(ans.result.content[0].text);
    assert.equal(ansData.ok, true);
    assert.equal(ansData.questionId, qid);

    const merge = await m.request('tools/call', {
      name: 'request_merge',
      arguments: { slice_id: id, reason: '验收通过' },
    });
    assert.equal(merge.result.isError, undefined);
    mergeData = JSON.parse(merge.result.content[0].text);
    assert.equal(mergeData.ok, true);
    assert.equal(mergeData.sliceId, id);
  } finally {
    m.close();
  }
  await m.exited;

  // 问题被回答落盘
  const qFile = JSON.parse(
    fs.readFileSync(path.join(tmp, '.zelto', 'questions', `${qid}.json`), 'utf-8'),
  );
  assert.equal(qFile.answer, '已覆盖');
  assert.equal(qFile.status, 'answered');

  // merge.planned 事件（既有类型）被追加，payload 明说「仅请求、未执行」
  const evts = parseEventLog(tmp, id);
  const mergeEvent = evts.find((e) => e.type === 'merge.planned');
  assert.ok(mergeEvent, '必须追加 merge.planned 事件');
  assert.deepEqual(mergeEvent.payload.slices, [id]);
  assert.equal(mergeEvent.payload.executed, false);
  assert.equal(mergeEvent.payload.strategy, 'requested-via-mcp');

  // answer_question 也记 question.answered 事件
  assert.ok(evts.some((e) => e.type === 'question.answered' && e.payload.questionId === qid));

  // 事件里没有任何 merge.executed / 批准类事件 —— MCP 只请求、不执行
  assert.ok(!evts.some((e) => e.type === 'merge.completed'), 'MCP 不能产生 merge.completed');
  assert.ok(
    !evts.some((e) => /sign\.(approved|rejected)/.test(e.type)),
    'MCP 不能产生批准/拒绝事件',
  );

  // ADR-184（AC-07）：MCP 写工具的事件 actor 是 mcp-client，不是 human。
  for (const e of evts.filter(
    (x) => x.type === 'question.answered' || x.type === 'merge.planned',
  )) {
    assert.equal(e.actor, 'mcp-client', `${e.type} 的 actor 必须是 mcp-client，实际 ${e.actor}`);
    assert.equal(e.payload.via, 'mcp', 'via 仍是 mcp（actor 与 via 是两个维度）');
  }
  assert.equal(
    evts.find((e) => e.type === 'question.answered').payload.answeredBy,
    'mcp-client',
    'answeredBy 也必须是 mcp-client',
  );

  fs.rmSync(tmp, { recursive: true, force: true });
});

// ─── AC-07 调用者归因 ─────────────────────────────────────────────────────────

test('AC-07 写工具归因为 mcp-client，caller 来自 initialize 的 clientInfo', async () => {
  const tmp = tempProject('ac07');
  const id = 's-ac07-1';
  writeSlice(tmp, id);

  const m = startMcp(tmp);
  try {
    // 先握手，带上 clientInfo —— 归因要靠它
    await m.request('initialize', {
      protocolVersion: '2025-06-18',
      clientInfo: { name: 'cursor-acceptance', version: '9.9.9' },
    });
    m.notify('notifications/initialized', {});

    const res = await m.request('tools/call', {
      name: 'request_merge',
      arguments: { slice_id: id, reason: 'AC-07' },
    });
    assert.equal(res.result.isError, undefined, res.result.content[0].text);
  } finally {
    m.close();
  }
  await m.exited;

  const evts = parseEventLog(tmp, id);
  const mergeEvent = evts.find((e) => e.type === 'merge.planned');
  assert.ok(mergeEvent, '必须追加 merge.planned 事件');
  assert.equal(mergeEvent.actor, 'mcp-client', 'actor 必须是 mcp-client，不能谎称 human');
  assert.deepEqual(
    mergeEvent.payload.caller,
    { name: 'cursor-acceptance', version: '9.9.9' },
    'clientInfo 必须记进 payload.caller',
  );

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('AC-07 没有 clientInfo 时不编造 caller 字段', async () => {
  const tmp = tempProject('ac07b');
  const id = 's-ac07b-1';
  writeSlice(tmp, id);

  const m = startMcp(tmp);
  try {
    // 握手但不给 clientInfo
    await m.request('initialize', { protocolVersion: '2025-06-18' });
    m.notify('notifications/initialized', {});
    const res = await m.request('tools/call', {
      name: 'request_merge',
      arguments: { slice_id: id },
    });
    assert.equal(res.result.isError, undefined, res.result.content[0].text);
  } finally {
    m.close();
  }
  await m.exited;

  const mergeEvent = parseEventLog(tmp, id).find((e) => e.type === 'merge.planned');
  assert.ok(mergeEvent);
  assert.equal(mergeEvent.actor, 'mcp-client');
  assert.equal(
    'caller' in mergeEvent.payload,
    false,
    '客户端没说身份时不能编造 caller（缺字段 ≠ unknown）',
  );

  fs.rmSync(tmp, { recursive: true, force: true });
});
