// 验收测试 —— v2-contract-evolution：契约演进检查强化
//
// 对应 specs/slices/v2-contract-evolution.md 的四条验收标准。
// 判据都在**运行时**验证：要么直接驱动核心判定（`diffSchemas` /
// `appendContractBreakingEvent`），要么跑真实 CLI 进程（`dist/cli/index.js`）。
//
// 临时目录每次 `mkdtemp` 唯一生成，不与其他会话互踩（AGENTS.md：
// 固定名 tmpdir 会被并发进程互踩，造成随机红）。
//
// 一点口径说明（AC4 的「放宽枚举」）：
// 按 ADR-036 的方向语义，enum 新增取值属于「放宽 = 读取方破坏」
// （新数据可能带旧程序不认的值）——它**不是**非破坏性变更。
// 所以 AC4 的非破坏用例以「新增可选字段（开放契约）」为代表，
// 枚举放宽的判定在 AC1 的用例里另行断言。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawnSync } = require('node:child_process');

// 门禁②在 worktree 里跑，而 worktree 没有 dist/ —— 向上查找到含 dist/cli/index.js 的主仓。
function findRepoRoot(start) {
  let dir = start;
  for (let i = 0; i < 8; i++) {
    if (fs.existsSync(path.join(dir, 'dist', 'cli', 'index.js'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return start;
}
const REPO = findRepoRoot(path.resolve(__dirname, '..', '..', '..'));
const CLI = path.join(REPO, 'dist', 'cli', 'index.js');

// dist 是 ESM 产物 —— .cjs 里没有顶层 await，用「按需动态 import + 缓存」。
let coreContractsMod = null;
async function getCoreContracts() {
  if (!coreContractsMod) {
    coreContractsMod = await import(
      pathToFileURL(path.join(REPO, 'dist', 'core', 'contracts', 'index.js')).href
    );
  }
  return coreContractsMod;
}
let eventsMod = null;
async function getEventsMod() {
  if (!eventsMod) {
    eventsMod = await import(
      pathToFileURL(path.join(REPO, 'dist', 'core', 'events', 'stream.js')).href
    );
  }
  return eventsMod;
}
let auditMod = null;
async function getAuditMod() {
  if (!auditMod) {
    auditMod = await import(
      pathToFileURL(path.join(REPO, 'dist', 'core', 'audit', 'trail.js')).href
    );
  }
  return auditMod;
}

// ─── 临时项目与 CLI 驱动 ───────────────────────────────────────────────────

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'zelto-contract-ev-'));
}

function runCli(cwd, ...args) {
  const r = spawnSync('node', [CLI, ...args], { cwd, encoding: 'utf8', timeout: 30000 });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function writeJson(p, value) {
  fs.writeFileSync(p, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function writeSchema(dir, name, schema) {
  writeJson(path.join(dir, 'contracts', 'schemas', name), schema);
}

// 建一个临时项目：放一份契约 → 用 `zelto contract baseline` 记成基线。
function setupProject(schema) {
  const dir = makeTempDir();
  fs.mkdirSync(path.join(dir, 'contracts', 'schemas'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.zelto'), { recursive: true });
  writeSchema(dir, 'demo.json', schema);
  const r = runCli(dir, 'contract', 'baseline');
  if (r.status !== 0) throw new Error(`contract baseline 失败：${r.stderr || r.stdout}`);
  return dir;
}

// ─── 样例契约 ───────────────────────────────────────────────────────────────

// V1：开放契约（无 additionalProperties 限制），必填 id，enum 两项。
const SCHEMA_V1 = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  title: 'demo',
  type: 'object',
  required: ['id'],
  properties: {
    id: { type: 'string' },
    mode: { type: 'string', enum: ['fast', 'slow'] },
  },
};

// V2：相对 V1 是「写入方破坏」—— 新增必填 owner + enum 收缩
const SCHEMA_V2 = {
  ...SCHEMA_V1,
  required: ['id', 'owner'],
  properties: {
    ...SCHEMA_V1.properties,
    owner: { type: 'string' },
    mode: { type: 'string', enum: ['fast'] },
  },
};

// V3：相对 V1 是「非破坏」—— 只新增可选字段（旧契约允许额外字段）
const SCHEMA_V3 = {
  ...SCHEMA_V1,
  properties: {
    ...SCHEMA_V1.properties,
    nickname: { type: 'string' },
  },
};

// ─── AC1：契约变更被正确识别 ───────────────────────────────────────────────

test('契约变更被正确识别：字段增删、类型变更、必填性变更、枚举收缩等都被判成对应的变更类型', async () => {
  const { diffSchemas, countBreaking } = await getCoreContracts();

  const assertKind = (before, after, expectedKind, opts = {}) => {
    const changes = diffSchemas(before, after);
    const hit = changes.find((c) => c.kind === expectedKind);
    assert.ok(hit, `应有 ${expectedKind}，实际只有 [${changes.map((c) => c.kind).join(', ')}]`);
    // 每条结果都是结构化三元组 { path, kind, breaking }
    assert.equal(typeof hit.path, 'string');
    assert.equal(typeof hit.kind, 'string');
    assert.equal(typeof hit.breaking, 'boolean');
    if (opts.breaking !== undefined) assert.equal(hit.breaking, opts.breaking);
    if (opts.pathIncludes) {
      assert.ok(
        hit.path.includes(opts.pathIncludes),
        `${expectedKind} 的 path 应含 ${opts.pathIncludes}，实际 ${hit.path}`,
      );
    }
    return hit;
  };

  // 字段增：开放契约里新增可选字段 —— 不误报（非破坏）
  assert.equal(
    countBreaking(
      diffSchemas(
        { type: 'object', properties: { a: { type: 'string' } } },
        { type: 'object', properties: { a: { type: 'string' }, b: { type: 'string' } } },
      ),
    ),
    0,
  );

  // 字段删：新契约封闭 → 写入方破坏；新契约仍开放 → 非破坏
  assertKind(
    { type: 'object', properties: { a: { type: 'string' }, b: { type: 'string' } } },
    { type: 'object', properties: { a: { type: 'string' } }, additionalProperties: false },
    'property_removed',
    { breaking: true, pathIncludes: 'b' },
  );
  assertKind(
    { type: 'object', properties: { a: { type: 'string' }, b: { type: 'string' } } },
    { type: 'object', properties: { a: { type: 'string' } } },
    'property_removed',
    { breaking: false, pathIncludes: 'b' },
  );

  // 类型变更：string → number（两侧都动，兼容性无法确定）
  assertKind({ type: 'string' }, { type: 'number' }, 'type_changed', { breaking: true });

  // 必填性变更：新增必填 → 写入方破坏；取消必填 → 读取方破坏
  assertKind(
    { type: 'object', properties: { a: { type: 'string' } } },
    { type: 'object', required: ['a'], properties: { a: { type: 'string' } } },
    'required_added',
    { breaking: true, pathIncludes: 'a' },
  );
  assertKind(
    { type: 'object', required: ['a'], properties: { a: { type: 'string' } } },
    { type: 'object', properties: { a: { type: 'string' } } },
    'required_removed',
    { breaking: true, pathIncludes: 'a' },
  );

  // 枚举收缩 → 写入方破坏；枚举放宽 → 读取方破坏（ADR-036）
  assertKind({ enum: ['a', 'b'] }, { enum: ['a'] }, 'enum_value_removed', {
    breaking: true,
    pathIncludes: '.enum',
  });
  assertKind({ enum: ['a'] }, { enum: ['a', 'b'] }, 'enum_value_added', {
    breaking: true,
    pathIncludes: '.enum',
  });
});

test('契约变更被正确识别：zelto contract check --json 对每种变更各给一条结构化结果', () => {
  const dir = setupProject(SCHEMA_V1);
  try {
    writeSchema(dir, 'demo.json', SCHEMA_V2);
    const r = runCli(dir, 'contract', 'check', '--json');
    assert.equal(r.status, 1, r.stderr);
    const parsed = JSON.parse(r.stdout);
    assert.equal(parsed.data.checks.length, 1);
    const changes = parsed.data.checks[0].changes;
    assert.ok(changes.length >= 2, `应至少两条变更，实际 ${changes.length}`);
    for (const c of changes) {
      assert.equal(typeof c.path, 'string');
      assert.equal(typeof c.kind, 'string');
      assert.equal(typeof c.breaking, 'boolean');
    }
    const kinds = changes.map((c) => c.kind);
    assert.ok(kinds.includes('required_added'), `应有 required_added，实际 [${kinds}]`);
    assert.ok(kinds.includes('enum_value_removed'), `应有 enum_value_removed，实际 [${kinds}]`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─── AC2：破坏性变更产生明确事件 ───────────────────────────────────────────

test('破坏性变更产生明确事件：事件流追加 contract.breaking 事件（含变更清单），审计摘要点名路径', async () => {
  const { appendContractBreakingEvent, diffSchemas } = await getCoreContracts();
  const { EventStream } = await getEventsMod();
  const { AuditTrail } = await getAuditMod();
  const dir = makeTempDir();
  try {
    const stream = new EventStream(path.join(dir, 'events'));
    const changes = diffSchemas(SCHEMA_V1, SCHEMA_V2);
    assert.ok(
      changes.some((c) => c.breaking),
      '前置：V2 相对 V1 必须有破坏性变化',
    );

    await appendContractBreakingEvent(stream, {
      changes,
      baselineUpdatedAt: '2026-01-01T00:00:00.000Z',
    });

    const evts = await stream.read('contracts');
    const breaking = evts.filter((e) => e.type === 'contract.breaking');
    assert.equal(breaking.length, 1, '应恰好追加一条 contract.breaking');
    const payload = breaking[0].payload;
    assert.equal(payload.count, changes.filter((c) => c.breaking).length);
    assert.ok(Array.isArray(payload.changes) && payload.changes.length > 0);
    assert.ok(
      payload.changes.some((c) => c.breaking === true),
      '变更清单里应含破坏性条目',
    );

    const audit = new AuditTrail(stream);
    const report = await audit.forSlice('contracts');
    const entry = report.entries[0];
    assert.ok(entry, 'contract.breaking 事件应产生审计条目');
    assert.notEqual(entry.summary, 'Event: contract.breaking', '摘要不应退化成语兜底');
    assert.ok(entry.summary.includes('owner'), `摘要应点名具体字段，实际：${entry.summary}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('破坏性变更产生明确事件：contract.breaking 已注册进事件类型契约', async () => {
  const { EVENT_TYPES } = await getEventsMod();
  assert.ok(EVENT_TYPES.includes('contract.breaking'), 'EVENT_TYPES 必须含 contract.breaking');
  const schema = JSON.parse(
    fs.readFileSync(path.join(REPO, 'contracts', 'schemas', 'event-envelope.json'), 'utf8'),
  );
  const enumValues = schema.properties.type.enum;
  assert.ok(Array.isArray(enumValues), 'event-envelope.json 的 type.enum 必须是数组');
  assert.ok(enumValues.includes('contract.breaking'), '契约 enum 必须声明 contract.breaking');
});

test('破坏性变更产生明确事件：zelto events <id> 能读到 contract.breaking 事件', async () => {
  const { appendContractBreakingEvent, diffSchemas } = await getCoreContracts();
  const { EventStream } = await getEventsMod();
  const dir = makeTempDir();
  try {
    // 让 zelto events 认得出 id：注册切片文件 + 事件目录
    fs.mkdirSync(path.join(dir, '.zelto', 'slices'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.zelto', 'events'), { recursive: true });
    writeJson(path.join(dir, '.zelto', 'slices', 'contracts.json'), { id: 'contracts' });

    const stream = new EventStream(path.join(dir, '.zelto', 'events'));
    const changes = diffSchemas(SCHEMA_V1, SCHEMA_V2);
    await appendContractBreakingEvent(stream, { changes, baselineUpdatedAt: null });

    const r = runCli(dir, 'events', 'contracts', '--json');
    assert.equal(r.status, 0, r.stderr);
    const parsed = JSON.parse(r.stdout);
    assert.ok(Array.isArray(parsed.events));
    assert.ok(
      parsed.events.some((e) => e.type === 'contract.breaking'),
      'zelto events 应能读到 contract.breaking',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─── AC3：门禁反馈 ──────────────────────────────────────────────────────────

test('门禁反馈：存在破坏性变更时命令以非零退出码结束，并打印点名具体字段的变更摘要', () => {
  const dir = setupProject(SCHEMA_V1);
  try {
    writeSchema(dir, 'demo.json', SCHEMA_V2);
    const r = runCli(dir, 'contract', 'check');
    assert.equal(r.status, 1, '存在破坏性变更时退出码必须非零');
    const output = r.stdout + r.stderr;
    assert.ok(output.includes('owner'), `摘要应点名具体字段 owner，实际输出：${output}`);
    assert.ok(output.includes('写入方破坏'), `应说清破坏方向，实际输出：${output}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─── AC4：非破坏性变更不误报 ───────────────────────────────────────────────

test('非破坏性变更不误报：新增可选字段、放宽枚举等通过，退出码 0', () => {
  const dir = setupProject(SCHEMA_V1);
  try {
    // 相对 V1 只新增可选字段（开放契约）—— 旧数据与旧程序都不受影响
    writeSchema(dir, 'demo.json', SCHEMA_V3);
    const r = runCli(dir, 'contract', 'check');
    assert.equal(r.status, 0, `非破坏性变更应退出码 0，实际输出：${r.stdout + r.stderr}`);
    assert.ok(
      r.stdout.includes('没有检出破坏性契约变化'),
      `应打印通过摘要，实际输出：${r.stdout + r.stderr}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('非破坏性变更不误报：开放契约里删除可选字段的声明不判破坏', () => {
  const dir = setupProject({
    type: 'object',
    properties: { a: { type: 'string' }, b: { type: 'string' } },
  });
  try {
    writeSchema(dir, 'demo.json', {
      type: 'object',
      properties: { a: { type: 'string' } },
    });
    const r = runCli(dir, 'contract', 'check', '--json');
    assert.equal(
      r.status,
      0,
      `删除可选字段（开放契约）应退出码 0，实际输出：${r.stdout + r.stderr}`,
    );
    const parsed = JSON.parse(r.stdout);
    assert.equal(parsed.data.breaking, 0, '不应有破坏性计数');
    const change = parsed.data.checks[0].changes.find((c) => c.kind === 'property_removed');
    assert.ok(change, '应报告 property_removed（非破坏）');
    assert.equal(change.breaking, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
