// 验收测试 —— 切片 v1-halt-snapshot-core：拉闸快照核心
//
// 规格里没有编号验收标准（AC-xx），验收口径来自「目的」「风险」与切片标题：
//
//   目的    —— 拉闸时捕获执行位置、会话标识、stdout/stderr 尾部证据，形成
//             可恢复的快照；安全时从快照恢复，否则显式全量重跑。
//   风险 1  —— 验收模糊：快照格式与安全判定必须收敛成单一函数、可配置。
//   风险 2  —— 恢复安全规则不明确：误判「安全」会从错误位置恢复，
//             误判「不安全」会非必要全量重跑 → 判据倒向全量重跑，且逐条说理由。
//   风险 3  —— 尾部证据边界：按行截取、记录流标识与截断事实。
//   风险 4  —— 与既有 lifecycle 兼容：只读参考，不改既有 resume 语义。
//
// 本片是**核心能力**，CLI 接线在后续切片（v2-halt-resume-cli）：
// 所以这里直接动态 import `dist/` 里的 core 产物做行为断言，
// 外加源码层面的依赖方向 / 确定性守护。
//
// 全部用例都是真断言（无 todo / skip）。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

// ─── 定位仓库根（dist/cli/index.js 所在处）───────────────────────────────────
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
const ROOT = findRepoRoot(path.resolve(__dirname, '..', '..', '..'));

function distModule(...parts) {
  return pathToFileURL(path.join(ROOT, 'dist', ...parts, 'index.js')).href;
}

let haltApi;
let lifecycleApi;
test('dist 产物可加载：core/halt 与 core/lifecycle 导出本片能力', async () => {
  haltApi = await import(distModule('core', 'halt'));
  lifecycleApi = await import(distModule('core', 'lifecycle'));

  for (const name of [
    'captureHaltSnapshot',
    'readHaltSnapshot',
    'listHaltSnapshots',
    'haltSnapshotPath',
    'makeHaltSnapshot',
    'verifyHaltSnapshot',
    'computeSnapshotDigest',
    'judgeResume',
    'captureTail',
    'splitLines',
    'joinOutputChunks',
    'HALT_SNAPSHOT_SCHEMA_VERSION',
    'HALT_SNAPSHOT_DIR',
  ]) {
    assert.equal(typeof haltApi[name] !== 'undefined', true, `core/halt 应导出 ${name}`);
  }
  assert.equal(typeof lifecycleApi.planResume, 'function', 'core/lifecycle 应导出 planResume');
});

// ─── 1. 尾部证据：按行截取、两道上限、截断必须显式 ─────────────────────────
test('captureTail：保留最后 N 行并标记截断', () => {
  const text = Array.from({ length: 10 }, (_, i) => `line-${i + 1}`).join('\n');
  const tail = haltApi.captureTail(text, 3, 8000);

  assert.deepEqual(
    tail.lines.map((l) => l.text),
    ['line-8', 'line-9', 'line-10'],
    '保留的是尾部（最新的）三行',
  );
  assert.equal(tail.lines[0].seq, 8, 'seq 是在原输出里的行号，不是数组下标');
  assert.equal(tail.truncated, true, '截掉了前面的行必须说出来');
  assert.equal(tail.totalLines, 10);
  assert.equal(tail.totalBytes, Buffer.byteLength(text, 'utf-8'));
});

test('captureTail：字符上限也生效，且不切半行', () => {
  const text = ['aaaa', 'bbbb', 'cccc', 'dddd'].join('\n');
  const tail = haltApi.captureTail(text, 100, 9); // 9 字符 ≈ 两行 + 换行
  assert.equal(tail.truncated, true);
  assert.deepEqual(
    tail.lines.map((l) => l.text),
    ['cccc', 'dddd'],
    '从尾部往前保留，每行都完整',
  );
  assert.ok(tail.lines.reduce((n, l) => n + l.text.length, 0) <= 9, '保留内容不超过字符上限');
});

test('captureTail：空输入得到空尾部，不抛错', () => {
  for (const input of ['', null, undefined]) {
    const tail = haltApi.captureTail(input);
    assert.deepEqual(tail.lines, []);
    assert.equal(tail.truncated, false);
    assert.equal(tail.totalLines, 0);
  }
});

test('splitLines：CRLF / LF / 单独 CR 都按行切，末尾换行不产生空行', () => {
  assert.deepEqual(haltApi.splitLines('a\r\nb\nc\rd\n'), ['a', 'b', 'c', 'd']);
  assert.deepEqual(haltApi.splitLines(''), []);
});

// ─── 2. 快照：摘要可核对，改一个字节就整份不认 ──────────────────────────────
function sampleSnapshot() {
  const stdout = haltApi.captureTail('hello\nworld\n', 50, 8000);
  return haltApi.makeHaltSnapshot({
    sliceId: 'demo-slice',
    capturedAt: '2026-12-15T12:00:00.000Z',
    cause: { reason: '测试', scope: 'all', requestedBy: 'human', haltId: 'halt-1' },
    position: {
      sliceId: 'demo-slice',
      runId: 'demo-slice#2026-12-15T12:00:00Z',
      sessionId: 'sess-1',
      agentSessionId: null,
      cwd: 'C:/work/demo',
      startupPhase: null,
      lastActivityAt: '2026-12-15T11:59:00.000Z',
      lastOutputAt: null,
      outputChunks: 2,
    },
    stdout,
    stderr: haltApi.captureTail('', 50, 8000),
  });
}

test('快照摘要：原样读回通过，篡改任一字段就拒绝', () => {
  const snap = sampleSnapshot();

  assert.equal(haltApi.verifyHaltSnapshot(snap)?.id, snap.id, '原样应通过');
  assert.equal(haltApi.verifyHaltSnapshot(JSON.parse(JSON.stringify(snap)))?.id, snap.id);

  const tampered = JSON.parse(JSON.stringify(snap));
  tampered.position.sessionId = 'sess-2';
  assert.equal(haltApi.verifyHaltSnapshot(tampered), null, '改了会话就整份不认');

  const badVersion = JSON.parse(JSON.stringify(snap));
  badVersion.schemaVersion = 999;
  assert.equal(haltApi.verifyHaltSnapshot(badVersion), null, '版本不认识就不解释');

  assert.equal(haltApi.verifyHaltSnapshot(null), null);
  assert.equal(haltApi.verifyHaltSnapshot({}), null);
});

test('快照 id 是确定性的（同一输入同一 id，不含随机数）', () => {
  const a = sampleSnapshot();
  const b = sampleSnapshot();
  assert.equal(a.id, b.id);
  assert.ok(a.id.includes('demo-slice') && a.id.includes('sess-1'), `id 应可读：${a.id}`);
});

// ─── 3. 采集与读取：落文件、一个切片一份、坏文件不猜 ────────────────────────
test('captureHaltSnapshot → readHaltSnapshot 往返；坏文件/版本不符返回 null', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zelto-halt-snap-'));
  try {
    const zeltoDir = path.join(dir, '.zelto');
    const result = await haltApi.captureHaltSnapshot(
      zeltoDir,
      {
        sliceId: 'slice-a',
        sessionId: 'sess-a',
        runId: 'slice-a#2026-12-15T12:00:00Z',
        cwd: dir,
        output: ['first chunk\n', 'second chunk\n'],
        stderr: 'warn: something\n',
      },
      { repoRoot: dir, reason: '人喊停', scope: 'all', now: '2026-12-15T12:00:01.000Z' },
    );

    assert.ok(result.snapshot, '应采集到快照');
    assert.equal(result.path, haltApi.haltSnapshotPath(zeltoDir, 'slice-a'));
    assert.ok(fs.existsSync(result.path), '快照应落盘');

    const read = await haltApi.readHaltSnapshot(zeltoDir, 'slice-a');
    assert.ok(read, '读回应成功');
    assert.equal(read.position.sessionId, 'sess-a');
    assert.equal(read.position.outputChunks, 2);
    assert.deepEqual(
      read.stdout.lines.map((l) => l.text),
      ['first chunk', 'second chunk'],
    );
    assert.deepEqual(
      read.stderr.lines.map((l) => l.text),
      ['warn: something'],
      'stderr 与 stdout 分开记录',
    );

    // 坏 JSON → null（不猜）
    fs.writeFileSync(path.join(zeltoDir, 'halt-snapshots', 'slice-b.json'), '{not json');
    assert.equal(await haltApi.readHaltSnapshot(zeltoDir, 'slice-b'), null);

    // 版本不认识 → null
    const onDisk = JSON.parse(fs.readFileSync(result.path, 'utf-8'));
    onDisk.schemaVersion = 42;
    fs.writeFileSync(result.path, JSON.stringify(onDisk));
    assert.equal(await haltApi.readHaltSnapshot(zeltoDir, 'slice-a'), null);

    // 没有文件 → null
    assert.equal(await haltApi.readHaltSnapshot(zeltoDir, 'slice-missing'), null);

    assert.deepEqual(await haltApi.listHaltSnapshots(zeltoDir), ['slice-a', 'slice-b']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─── 4. 安全判断：只有全部条件被证实才续，否则逐条说原因 ───────────────────
function safeFacts(overrides = {}) {
  const snap = sampleSnapshot();
  return {
    snapshot: snap,
    sliceState: 'frozen',
    processAlive: false,
    sessionContinuation: 'load-resume',
    worktreeExists: true,
    runConclusion: null,
    latestRunId: snap.position.runId,
    ...overrides,
  };
}

test('judgeResume：全部条件满足才判从快照续跑', () => {
  const j = haltApi.judgeResume(safeFacts());
  assert.equal(j.decision, 'resume-from-snapshot');
  assert.equal(j.snapshotId, sampleSnapshot().id);
  assert.deepEqual(j.advisories, []);
});

test('judgeResume：任一条件不满足都回退全量重跑，并给出具体理由', () => {
  const cases = [
    [{ snapshot: null }, /没有可用的拉闸快照/],
    [{ sliceState: 'completed' }, /不是可续的状态/],
    [{ processAlive: true }, /agent 进程还活着/],
    [{ processAlive: undefined }, /无法确认 agent 进程/],
    [{ sessionContinuation: 'new-session' }, /只能 session\/new/],
    [{ sessionContinuation: 'unknown' }, /不知道会话能否续接/],
    [{ worktreeExists: false }, /工作目录已经不在了/],
    [{ worktreeExists: null }, /没有记录工作目录/],
    [{ runConclusion: { type: 'run.finished', at: '2026-12-15T12:01:00.000Z' } }, /已有结论/],
    [{ latestRunId: 'demo-slice#2026-12-15T13:00:00Z' }, /快照之后又跑过新的一轮/],
  ];
  for (const [override, pattern] of cases) {
    const j = haltApi.judgeResume(safeFacts(override));
    assert.equal(j.decision, 'full-rerun', `应回退：${JSON.stringify(override)}`);
    assert.ok(
      j.reasons.some((r) => pattern.test(r)),
      `理由应说清原因（${pattern}），实际：${j.reasons.join(' / ')}`,
    );
  }
});

test('judgeResume：判据可配置，默认对「不知道」fail closed', () => {
  const unknown = haltApi.judgeResume(safeFacts({ processAlive: undefined }));
  assert.equal(unknown.decision, 'full-rerun', '默认不知道就不续');

  const relaxed = haltApi.judgeResume(safeFacts({ processAlive: undefined }), {
    resumeWhenProcessUnknown: true,
  });
  assert.equal(relaxed.decision, 'resume-from-snapshot', '显式放宽时才续');

  const noSessionRequirement = haltApi.judgeResume(
    safeFacts({ sessionContinuation: 'new-session' }),
    { requireSessionContinuation: false },
  );
  assert.equal(noSessionRequirement.decision, 'resume-from-snapshot');
  assert.ok(
    noSessionRequirement.advisories.some((a) => /可能丢失上下文/.test(a)),
    '放宽也要提示上下文风险',
  );
});

// ─── 5. 续跑规划：读快照 + 切片状态 + 事件流，产出可执行结论 ────────────────
test('planResume：没有快照 → 显式全量重跑', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zelto-resume-plan-'));
  try {
    const zeltoDir = path.join(dir, '.zelto');
    const { SliceStore } = await import(
      pathToFileURL(path.join(ROOT, 'dist', 'core', 'slice', 'index.js')).href
    );
    const { EventStream } = await import(
      pathToFileURL(path.join(ROOT, 'dist', 'core', 'events', 'index.js')).href
    );
    const store = new SliceStore(path.join(zeltoDir, 'slices'));
    const events = new EventStream(path.join(zeltoDir, 'events'));
    const slice = store.create('slice-r', '续跑测试');
    slice.state = 'frozen';
    await store.write(slice);

    const plan = await lifecycleApi.planResume('slice-r', {
      zeltoDir,
      store,
      events,
      processAlive: false,
      sessionContinuation: 'load-resume',
    });
    assert.equal(plan.judgment.decision, 'full-rerun');
    assert.equal(plan.sessionId, null);
    assert.match(plan.summary, /全量重跑/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('planResume：快照安全时给出要续的会话与目录', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zelto-resume-plan-'));
  try {
    const zeltoDir = path.join(dir, '.zelto');
    const { SliceStore } = await import(
      pathToFileURL(path.join(ROOT, 'dist', 'core', 'slice', 'index.js')).href
    );
    const { EventStream } = await import(
      pathToFileURL(path.join(ROOT, 'dist', 'core', 'events', 'index.js')).href
    );
    const store = new SliceStore(path.join(zeltoDir, 'slices'));
    const events = new EventStream(path.join(zeltoDir, 'events'));
    const slice = store.create('slice-s', '续跑测试');
    slice.state = 'frozen';
    await store.write(slice);

    const workdir = path.join(dir, 'agent-workdir');
    fs.mkdirSync(workdir, { recursive: true });

    await haltApi.captureHaltSnapshot(
      zeltoDir,
      {
        sliceId: 'slice-s',
        sessionId: 'sess-s',
        runId: 'slice-s#2026-12-15T12:00:00Z',
        cwd: workdir,
        output: ['doing work\n'],
      },
      { repoRoot: dir, reason: '拉闸' },
    );

    const plan = await lifecycleApi.planResume('slice-s', {
      zeltoDir,
      store,
      events,
      processAlive: false,
      sessionContinuation: 'load-resume',
    });
    assert.equal(plan.judgment.decision, 'resume-from-snapshot');
    assert.equal(plan.sessionId, 'sess-s');
    assert.equal(plan.cwd, workdir);
    assert.match(plan.summary, /从快照续跑/);
    assert.ok(plan.snapshot, '结论里应带上快照');

    // 工作目录没了 → 回退
    fs.rmSync(workdir, { recursive: true, force: true });
    const plan2 = await lifecycleApi.planResume('slice-s', {
      zeltoDir,
      store,
      events,
      processAlive: false,
      sessionContinuation: 'load-resume',
    });
    assert.equal(plan2.judgment.decision, 'full-rerun');
    assert.ok(plan2.judgment.reasons.some((r) => /工作目录已经不在了/.test(r)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('planResume：切片那一轮已有结论 → 不续', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zelto-resume-plan-'));
  try {
    const zeltoDir = path.join(dir, '.zelto');
    const { SliceStore } = await import(
      pathToFileURL(path.join(ROOT, 'dist', 'core', 'slice', 'index.js')).href
    );
    const { EventStream } = await import(
      pathToFileURL(path.join(ROOT, 'dist', 'core', 'events', 'index.js')).href
    );
    const store = new SliceStore(path.join(zeltoDir, 'slices'));
    const events = new EventStream(path.join(zeltoDir, 'events'));
    const slice = store.create('slice-c', '续跑测试');
    slice.state = 'frozen';
    await store.write(slice);

    const runId = 'slice-c#2026-12-15T12:00:00Z';
    await haltApi.captureHaltSnapshot(
      zeltoDir,
      { sliceId: 'slice-c', sessionId: 'sess-c', runId, cwd: dir, output: [] },
      { repoRoot: dir, reason: '拉闸' },
    );
    await events.append('slice-c', 'run.finished', 'zelto', { runId, exitCode: 0 });

    const plan = await lifecycleApi.planResume('slice-c', {
      zeltoDir,
      store,
      events,
      processAlive: false,
      sessionContinuation: 'load-resume',
    });
    assert.equal(plan.judgment.decision, 'full-rerun');
    assert.ok(plan.judgment.reasons.some((r) => /已有结论/.test(r)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─── 6. 不变量守护：依赖方向 + 确定性（源码级）──────────────────────────────
test('src/core/halt 不 import adapters，也不发起网络/模型调用', () => {
  const haltDir = path.join(ROOT, 'src', 'core', 'halt');
  const files = fs.readdirSync(haltDir).filter((f) => f.endsWith('.ts'));
  assert.ok(files.length >= 4, `core/halt 下应有多个 .ts 文件，实际 ${files.join(', ')}`);

  for (const file of files) {
    const src = fs.readFileSync(path.join(haltDir, file), 'utf-8');
    assert.ok(
      !/from\s+['"][^'"]*adapters\//.test(src),
      `${file} 不得 import adapters/（依赖方向单向向下，C2/C6）`,
    );
    assert.ok(
      !/\bfetch\s*\(|node:https?|node:net|node:dgram/.test(src),
      `${file} 不得发起网络请求（C3）`,
    );
    assert.ok(!/from\s+['"][^'"]*\/llm\//.test(src), `${file} 不得依赖 llm/（C3：判定不调模型）`);
  }
});

test('src/core/lifecycle/resume.ts 只在 core 内、判定不调模型', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'core', 'lifecycle', 'resume.ts'), 'utf-8');
  assert.ok(!/from\s+['"][^'"]*adapters\//.test(src), '不得 import adapters/');
  assert.ok(!/from\s+['"][^'"]*\/llm\//.test(src), '不得依赖 llm/');
  assert.ok(/judgeResume/.test(src), '续跑判定必须委托给 judgeResume（单一判定点）');
  assert.ok(/readHaltSnapshot/.test(src), '必须从快照读现场');
});

// ─── 7. 写集边界（ADR-075）────────────────────────────────────────────────
//
// ① 越界检查（历史）：本片产出的改动必须落在写集内。
// ② 产物检查（状态）：写集内的交付物必须在盘上。
//
// 本工作目录是**共享**的（同一 release plan 的多个切片一起开发），
// 所以未跟踪文件里必然有别的切片的规格/验收产物。越界检查只看
// 「本片会产出的区域」：`src/` 与 `tests/acceptance/v1-halt-snapshot-core/`。
const WRITE_SET = [
  'src/core/halt/',
  'src/core/lifecycle/resume.ts',
  'src/core/lifecycle/index.ts',
  'tests/acceptance/v1-halt-snapshot-core/',
];

function isAllowed(rel) {
  const normalized = rel.replace(/\\/g, '/');
  return WRITE_SET.some((p) => normalized === p || normalized.startsWith(p));
}

function gitOut(args) {
  const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  return (r.stdout || '').split(/\r?\n/).filter(Boolean);
}

test('v1-halt-snapshot-core: 写集边界 —— 改动都在写集内，交付物都在盘上', () => {
  // ── ② 产物检查（状态读）──────────────────────────────────────────────
  for (const deliverable of [
    'src/core/halt/snapshot.ts',
    'src/core/halt/snapshot-types.ts',
    'src/core/halt/snapshot-digest.ts',
    'src/core/halt/safe-resume.ts',
    'src/core/halt/tails.ts',
    'src/core/halt/index.ts',
    'src/core/lifecycle/resume.ts',
    'src/core/lifecycle/index.ts',
    'tests/acceptance/v1-halt-snapshot-core/acceptance.test.cjs',
  ]) {
    assert.ok(fs.existsSync(path.join(ROOT, deliverable)), `${deliverable} 应在盘上`);
  }

  // ── ① 越界检查（历史读）：三处并起来判 ──────────────────────────────
  //
  // 本工作目录**与别的切片共享**（AGENTS.md：工作树里有什么，取决于别人
  // 做到哪了）。所以「工作区未提交差异」里必然有别人的改动，无法归因给本片：
  // 这里只把**落在本片写集区域内**的未提交改动算进来。
  // 本片真正产出的东西由第 2 步（自己的提交）严格核对，那才是可归因的历史。
  const changed = new Set();

  // 1. 工作区未提交差异（只取写集区域内的）
  for (const f of gitOut(['diff', 'HEAD', '--name-only'])) {
    if (isAllowed(f)) changed.add(f);
  }

  // 2. 本片自己产出的提交（trailer 可能被 cmd.exe 吞掉，所以标题也认）
  const log = spawnSync('git', ['log', '--format=%H%x00%s%x00%b%x00', 'HEAD'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  const parts = (log.stdout || '').split('\x00');
  for (let i = 0; i + 2 < parts.length; i += 3) {
    const sha = parts[i];
    const subject = parts[i + 1];
    const body = parts[i + 2];
    const own =
      /^feat\(v1-halt-snapshot-core\):/.test(subject) ||
      /Refs-Slice:\s*v1-halt-snapshot-core/.test(body);
    if (!own) continue;
    for (const f of gitOut(['diff', '--name-only', `${sha}^`, sha])) changed.add(f);
  }

  // 3. 未跟踪文件（只取本片会产出的区域，共享工作目录里别的切片的产物不算）
  for (const f of gitOut(['ls-files', '--others', '--exclude-standard'])) {
    if (f.startsWith('src/') || f.startsWith('tests/acceptance/v1-halt-snapshot-core/')) {
      changed.add(f);
    }
  }

  const outside = [...changed].filter((f) => !isAllowed(f));
  assert.deepEqual(outside, [], `以下改动越出写集：${outside.join(', ')}`);
});
