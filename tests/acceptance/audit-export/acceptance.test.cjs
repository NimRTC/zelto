// slice/audit-export 验收：audit export 只读导出事件流
//
// 覆盖 AC-01～AC-06（specs/slices/audit-export.md）：
//   AC-01 三种范围（--slice / --version / --all）各自可用；都不给 → 用法错误
//   AC-02 原样保留：行数与事件文件一致、字段逐一相同（--all 无过滤时）、有摘要字段
//   AC-03 过滤：--since / --until（含端点）/ --type（可重复，OR）
//   AC-04 只读：导出前后事件文件哈希不变
//   AC-05 链状态：--verify 三态（ok / broken / no-chain），断链不拒绝导出、输出头标注
//   AC-06 脱敏：credential 类事件不含明文载荷
//
// ── 为什么全部用「自建临时项目」而不是仓库里的本地事件流 ──────────────────
//
// 与 v1-audit-verify-command 同一条纪律：`.zelto/` 在 `.gitignore` 里、
// 干净检出与 CI 上根本不存在可依赖的本地事件。判据不该依赖**未入库的本地状态**
// —— 那不是判据，那是运气。所以这里在临时目录里自己写事件流、自己算 hash，
// 让 CLI 去导出，断言只依赖被测逻辑。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..', '..');
// 门禁②在 worktree 里跑（cwd = worktree），而 worktree 没有 dist/ ——
// CLI 二进制只在主仓。向上查找到含 dist/cli/index.js 的主仓（C3：纯路径探测）。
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
const REPO = findRepoRoot(ROOT);
const CLI = path.join(REPO, 'dist', 'cli', 'index.js');
const STREAM_DIST = path.join(REPO, 'dist', 'core', 'events', 'stream.js');

const sha256Hex = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

/**
 * 跑 CLI。
 *
 * `cwd` 必须是临时项目根 —— `.zelto/` 是相对 cwd 解析的，
 * 导出的对象是「cwd 那个项目」的事件流（C4）。
 */
function runCli(args, cwd = REPO) {
  try {
    const out = execFileSync(process.execPath, [CLI, ...args], {
      cwd,
      encoding: 'utf8',
      timeout: 30000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { exit: 0, out };
  } catch (e) {
    return { exit: e.status ?? 1, out: (e.stdout || '') + (e.stderr || '') };
  }
}

/** jsonl 输出按行拆（空行不算），返回解析后的记录数组。 */
function parseExportLines(out) {
  return out
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l));
}

/**
 * 建一个验收项目：4 个切片 + 1 份版本计划。
 *
 *   s1  3 条真实格式链（slice.state.changed → gate.result → slice.state.changed）
 *   s2  1 条老格式未上链事件（sign.approved）—— 链校验判 no-chain
 *   s3  1 条 credential 类事件（payload 含明文秘密）—— 应被脱敏
 *   s4  2 条链、中间 hash 被篡改 —— 链校验判 broken
 *
 * 版本计划 v1 含 [s1, s2]，用于 --version。
 *
 * 链用 `dist/core/events/stream.js` 导出的 `canonicalEventContent` 算 hash ——
 * 与 `EventStream.append` 用的是**同一份**规范（ADR-100 §3），
 * 造出来的是真链，不是「看着像链」。
 */
function buildExportProject() {
  const { canonicalEventContent } = require(STREAM_DIST);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zelto-audit-export-'));
  const eventsRoot = path.join(root, '.zelto', 'events');

  const writeSlice = (sliceId, envelopes) => {
    const dir = path.join(eventsRoot, sliceId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'events.jsonl'),
      `${envelopes.map((e) => JSON.stringify(e)).join('\n')}\n`,
      'utf8',
    );
  };

  // s1：真实格式链（hash 由共享规范算出）
  const s1Specs = [
    {
      ts: '2026-01-01T00:00:00.000Z',
      type: 'slice.state.changed',
      payload: { from: 'new', to: 'running' },
    },
    {
      ts: '2026-01-02T00:00:00.000Z',
      type: 'gate.result',
      payload: { passed: true, totalDurationMs: 120 },
    },
    {
      ts: '2026-01-03T00:00:00.000Z',
      type: 'slice.state.changed',
      payload: { from: 'running', to: 'completed' },
    },
  ];
  const s1 = [];
  let prevHash = null;
  s1Specs.forEach((spec, i) => {
    const base = {
      ts: spec.ts,
      runSeq: i + 1,
      slice: 's1',
      run: 'run-1',
      type: spec.type,
      actor: 'human',
      payload: spec.payload,
      prevHash,
    };
    const hash = sha256Hex(canonicalEventContent(base));
    s1.push({ ...base, hash });
    prevHash = hash;
  });
  writeSlice('s1', s1);

  // s2：老格式（无 hash）—— no-chain
  const s2 = [
    {
      ts: '2026-01-05T00:00:00.000Z',
      runSeq: 1,
      slice: 's2',
      run: 'run-2',
      type: 'sign.approved',
      actor: 'human',
      payload: { sliceId: 's2' },
    },
  ];
  writeSlice('s2', s2);

  // s3：credential 类事件 —— 载荷含明文秘密，导出必须脱敏
  const s3 = [
    {
      ts: '2026-01-06T00:00:00.000Z',
      runSeq: 1,
      slice: 's3',
      run: 'run-3',
      type: 'credential.issued',
      actor: 'automation',
      payload: { key: 'SUPER_SECRET_PLAINTEXT_abc123', scope: 'registry' },
    },
  ];
  writeSlice('s3', s3);

  // s4：链中间 hash 被篡改 —— broken
  const s4 = [];
  let prev4 = null;
  for (let i = 1; i <= 2; i++) {
    const base = {
      ts: `2026-01-10T00:00:0${i}.000Z`,
      runSeq: i,
      slice: 's4',
      run: 'run-4',
      type: 'slice.state.changed',
      actor: 'human',
      payload: { n: i },
      prevHash: prev4,
    };
    const hash = sha256Hex(canonicalEventContent(base));
    s4.push({ ...base, hash });
    prev4 = hash;
  }
  s4[1].hash = '0'.repeat(64);
  writeSlice('s4', s4);

  // 版本计划：v1 含 [s1, s2]
  const versionsDir = path.join(root, '.zelto', 'versions');
  fs.mkdirSync(versionsDir, { recursive: true });
  fs.writeFileSync(
    path.join(versionsDir, 'plan-test.json'),
    JSON.stringify({
      id: 'plan-test',
      designId: 'd',
      title: 't',
      status: 'confirmed',
      createdAt: '2026-01-01T00:00:00.000Z',
      confirmedAt: '2026-01-01T00:00:00.000Z',
      versions: [
        {
          version: 'v1',
          dependsOn: [],
          description: 'd',
          status: 'in_progress',
          integrationTestDir: '.',
          slices: [
            { id: 's1', module: 'm', title: 't', writes: [], specPath: '' },
            { id: 's2', module: 'm', title: 't', writes: [], specPath: '' },
          ],
        },
      ],
    }),
    'utf8',
  );

  // 读回每个切片的规范内容 —— 给验收断言当基准（与导出同源，都来自同一文件）。
  const readSlice = (sliceId) =>
    fs
      .readFileSync(path.join(eventsRoot, sliceId, 'events.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  return {
    root,
    eventsRoot,
    s1: readSlice('s1'),
    s2: readSlice('s2'),
    s3: readSlice('s3'),
    s4: readSlice('s4'),
  };
}

/** 一条导出记录必须原样保留原信封的每个字段（可多出摘要字段）。 */
function assertEnvelopePreserved(record, envelope) {
  for (const key of Object.keys(envelope)) {
    // R5：credential 类事件的载荷被脱敏占位替代，不做原样比对（其余字段仍须原样）。
    if (key === 'payload' && /credential/i.test(envelope.type)) continue;
    assert.deepEqual(record[key], envelope[key], `字段 ${key} 必须原样保留`);
  }
  assert.ok(
    typeof record.summary === 'string' && record.summary.length > 0,
    '每条导出记录都须有非空摘要字段',
  );
}

// ─── AC-01 范围选择 ──────────────────────────────────────────────────────

test('AC-01 三种范围各自可用；都不给时报用法错误', () => {
  const { root, s1, s2, s3, s4 } = buildExportProject();
  try {
    // --all：全部 4 片，7 条事件
    const all = runCli(['audit', 'export', '--all'], root);
    assert.equal(all.exit, 0, `--all 应成功，输出：${all.out}`);
    const allRecords = parseExportLines(all.out);
    assert.equal(allRecords.length, 7, '--all 应导出全部 7 条事件');

    // --slice <id>：只导出该片
    const slice = runCli(['audit', 'export', '--slice', 's1'], root);
    assert.equal(slice.exit, 0, `--slice s1 应成功，输出：${slice.out}`);
    const sliceRecords = parseExportLines(slice.out);
    assert.equal(sliceRecords.length, s1.length, '--slice s1 应导出 s1 的全部事件');
    for (const r of sliceRecords) assert.equal(r.slice, 's1', '不得混入其它切片的事件');

    // --version <label>：按计划顺序导出该版本全部切片
    const ver = runCli(['audit', 'export', '--version', 'v1'], root);
    assert.equal(ver.exit, 0, `--version v1 应成功，输出：${ver.out}`);
    const verRecords = parseExportLines(ver.out);
    assert.equal(verRecords.length, s1.length + s2.length, 'v1 应导出 s1+s2 的全部事件');
    assert.deepEqual(
      verRecords.map((r) => r.slice),
      ['s1', 's1', 's1', 's2'],
      '版本导出应按计划顺序输出切片',
    );

    // 都不给 → 用法错误（退出码 1）
    const none = runCli(['audit', 'export'], root);
    assert.equal(none.exit, 1, '不指定范围必须报错');
    assert.match(none.out, /必须指定一种范围/);

    // --version 不存在 → 报错
    const missing = runCli(['audit', 'export', '--version', 'v99'], root);
    assert.equal(missing.exit, 1, '不存在的版本必须报错');
    assert.match(missing.out, /不在任何版本计划里/);

    void s3;
    void s4;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('AC-01 三种范围互斥：--slice 与 --all 一起给 → 错误', () => {
  const { root } = buildExportProject();
  try {
    const r = runCli(['audit', 'export', '--slice', 's1', '--all'], root);
    assert.equal(r.exit, 1, '互斥范围必须报错');
    assert.match(r.out, /互斥/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ─── AC-02 原样保留 ──────────────────────────────────────────────────────

test('AC-02 --all 无过滤：行数与事件文件一致，字段逐一相同，且有摘要字段', () => {
  const { root, s1, s2, s3, s4 } = buildExportProject();
  try {
    const r = runCli(['audit', 'export', '--all'], root);
    assert.equal(r.exit, 0);
    const records = parseExportLines(r.out);

    // 行数 = 各事件文件行数之和（7）
    const total = [s1, s2, s3, s4].reduce((n, arr) => n + arr.length, 0);
    assert.equal(records.length, total, '导出行数必须与事件文件行数一致');

    // 顺序：切片目录名排序 [s1, s2, s3, s4]，片内按文件写入顺序
    const allEvents = [...s1, ...s2, ...s3, ...s4];
    for (let i = 0; i < records.length; i++) {
      assertEnvelopePreserved(records[i], allEvents[i]);
    }

    // 摘要字段有内容（复用 trail.ts 的摘要表）
    assert.equal(records[0].summary, 'State changed: new → running');
    assert.equal(records[1].summary, 'Gate result: PASSED (120ms)');
    assert.equal(records[2].summary, 'State changed: running → completed');
    assert.equal(records[3].summary, 'Sign approved');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('AC-02 --format json：单个 JSON 数组，记录与原事件同字段', () => {
  const { root, s1, s2, s3, s4 } = buildExportProject();
  try {
    const r = runCli(['audit', 'export', '--all', '--format', 'json'], root);
    assert.equal(r.exit, 0, `--format json 应成功，输出：${r.out.slice(0, 200)}`);
    const arr = JSON.parse(r.out); // 单个 JSON 文档必须可整体解析
    assert.ok(Array.isArray(arr), '--format json 必须是单个 JSON 数组');
    const total = [s1, s2, s3, s4].reduce((n, a) => n + a.length, 0);
    assert.equal(arr.length, total);
    assertEnvelopePreserved(arr[0], s1[0]);
    assert.equal(arr[0].summary, 'State changed: new → running');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ─── AC-03 过滤 ─────────────────────────────────────────────────────────

test('AC-03 --since：边界含端点', () => {
  const { root } = buildExportProject();
  try {
    const r = runCli(['audit', 'export', '--all', '--since', '2026-01-02'], root);
    assert.equal(r.exit, 0);
    const records = parseExportLines(r.out);
    // Jan 1 的 slice.state.changed 被排除，Jan 2 的 gate.result（边界）保留
    assert.equal(records.length, 6);
    assert.ok(
      !records.some((rec) => rec.ts === '2026-01-01T00:00:00.000Z'),
      '早于 since 的事件必须排除',
    );
    assert.ok(
      records.some((rec) => rec.ts === '2026-01-02T00:00:00.000Z'),
      '等于 since 的事件必须保留（含端点）',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('AC-03 --until：边界含端点', () => {
  const { root } = buildExportProject();
  try {
    const r = runCli(['audit', 'export', '--all', '--until', '2026-01-02'], root);
    assert.equal(r.exit, 0);
    const records = parseExportLines(r.out);
    assert.equal(records.length, 2);
    assert.ok(
      records.some((rec) => rec.ts === '2026-01-01T00:00:00.000Z'),
      '早于 until 的事件保留',
    );
    assert.ok(
      records.some((rec) => rec.ts === '2026-01-02T00:00:00.000Z'),
      '等于 until 的事件必须保留（含端点）',
    );
    assert.ok(
      !records.some((rec) => rec.ts === '2026-01-03T00:00:00.000Z'),
      '晚于 until 的事件必须排除',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('AC-03 --type 可重复（OR）：只导出命中的事件类型', () => {
  const { root } = buildExportProject();
  try {
    const r = runCli(
      ['audit', 'export', '--all', '--type', 'gate.result', '--type', 'sign.approved'],
      root,
    );
    assert.equal(r.exit, 0);
    const records = parseExportLines(r.out);
    assert.equal(records.length, 2);
    assert.deepEqual(
      records.map((rec) => rec.type).sort(),
      ['gate.result', 'sign.approved'],
      '两个 --type 取并集',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ─── AC-04 只读 ─────────────────────────────────────────────────────────

test('AC-04 只读：导出前后事件文件哈希不变、目录不变', () => {
  const { root, eventsRoot } = buildExportProject();
  try {
    const files = ['s1', 's2', 's3', 's4'].map((id) => path.join(eventsRoot, id, 'events.jsonl'));
    const before = files.map((f) => sha256Hex(fs.readFileSync(f, 'utf8')));
    const dirBefore = ['s1', 's2', 's3', 's4'].map((id) =>
      fs.readdirSync(path.join(eventsRoot, id)).sort(),
    );

    runCli(['audit', 'export', '--all', '--verify'], root);

    const after = files.map((f) => sha256Hex(fs.readFileSync(f, 'utf8')));
    assert.deepEqual(after, before, '导出不得改动任何事件文件');
    const dirAfter = ['s1', 's2', 's3', 's4'].map((id) =>
      fs.readdirSync(path.join(eventsRoot, id)).sort(),
    );
    assert.deepEqual(dirAfter, dirBefore, '导出不得新增/删除文件');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ─── AC-05 链状态 ───────────────────────────────────────────────────────

test('AC-05 --verify 完整链 → 输出头标注 ok，事件照常导出', () => {
  const { root } = buildExportProject();
  try {
    const r = runCli(['audit', 'export', '--verify', '--slice', 's1'], root);
    assert.equal(r.exit, 0, '链校验不阻断导出');
    const lines = r.out.split('\n').filter((l) => l.trim().length > 0);
    assert.equal(lines.length, 4, '1 行链头 + 3 行事件');
    const header = JSON.parse(lines[0]);
    assert.ok(header.chain, 'jsonl 输出头必须标注链状态');
    assert.equal(header.chain[0].slice, 's1');
    assert.equal(header.chain[0].verdict.status, 'ok');
    assert.equal(header.chain[0].verdict.ok, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('AC-05 --verify 断链 → 不拒绝导出、输出头标注 broken', () => {
  const { root, s4 } = buildExportProject();
  try {
    const r = runCli(['audit', 'export', '--verify', '--slice', 's4'], root);
    assert.equal(r.exit, 0, '断链不得拒绝导出（R4）');
    const lines = r.out.split('\n').filter((l) => l.trim().length > 0);
    assert.equal(lines.length, s4.length + 1, '链头 + 全部事件仍导出');
    const header = JSON.parse(lines[0]);
    assert.equal(header.chain[0].slice, 's4');
    assert.equal(header.chain[0].verdict.status, 'broken');
    assert.equal(header.chain[0].verdict.ok, false);
    assert.ok(header.chain[0].verdict.failures.length >= 1, '断链必须报出断点');
    // 事件一行不落（含被篡改的那条 —— 导出不改写事件）
    for (let i = 0; i < s4.length; i++) {
      const rec = JSON.parse(lines[i + 1]);
      assertEnvelopePreserved(rec, s4[i]);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('AC-05 --verify 无链 → 输出头标注 no-chain，不判假也不阻断导出', () => {
  const { root } = buildExportProject();
  try {
    const r = runCli(['audit', 'export', '--verify', '--slice', 's2'], root);
    assert.equal(r.exit, 0);
    const lines = r.out.split('\n').filter((l) => l.trim().length > 0);
    assert.equal(lines.length, 2, '链头 + 1 行事件');
    const header = JSON.parse(lines[0]);
    assert.equal(header.chain[0].verdict.status, 'no-chain');
    assert.equal(header.chain[0].verdict.ok, true, '无链不判假（ADR-100 §3）');
    assert.equal(header.chain[0].verdict.checked, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('AC-05 --verify --format json → 单个 JSON 对象 {chain, events}，链在输出头', () => {
  const { root, s1 } = buildExportProject();
  try {
    const r = runCli(['audit', 'export', '--verify', '--format', 'json', '--slice', 's1'], root);
    assert.equal(r.exit, 0);
    const doc = JSON.parse(r.out);
    assert.ok(Array.isArray(doc.chain), '须有 chain 数组');
    assert.ok(Array.isArray(doc.events), '须有 events 数组');
    assert.equal(doc.chain[0].slice, 's1');
    assert.equal(doc.chain[0].verdict.status, 'ok');
    assert.equal(doc.events.length, s1.length);
    assertEnvelopePreserved(doc.events[0], s1[0]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ─── AC-06 脱敏 ─────────────────────────────────────────────────────────

test('AC-06 credential 类事件：不导出明文载荷，只导出元数据与脱敏占位', () => {
  const { root, s3 } = buildExportProject();
  try {
    const r = runCli(['audit', 'export', '--all'], root);
    assert.equal(r.exit, 0);
    // 明文秘密与载荷元数据都不得出现在任何输出里
    assert.ok(!r.out.includes('SUPER_SECRET_PLAINTEXT_abc123'), '明文秘密不得导出');
    assert.ok(!r.out.includes('registry'), '载荷元数据不得导出');
    const cred = parseExportLines(r.out).find((rec) => rec.slice === 's3');
    assert.ok(cred, 'credential 事件的元数据仍要导出');
    assert.deepEqual(cred.payload, { redacted: true }, '明文载荷必须换成脱敏占位');
    // 元数据保留
    assert.equal(cred.ts, s3[0].ts);
    assert.equal(cred.runSeq, s3[0].runSeq);
    assert.equal(cred.type, s3[0].type);
    assert.equal(cred.actor, s3[0].actor);
    assert.equal(cred.summary, 'Event: credential.issued');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
