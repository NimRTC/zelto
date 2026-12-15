// 验收测试 —— 切片 v2-halt-resume-cli：拉闸快照落盘 + 续跑规划守卫
//
// 验收口径直接来自规格的 7 条验收标准（AC1–AC7）：
//
//   AC1  halt 落盘快照：有活会话时采集，快照可被 readHaltSnapshot 读回、摘要通过。
//   AC2  无活运行时 halt 不伪造快照：临时仓里跑 `zelto halt`，快照目录为空、退出 0。
//   AC3  规划守卫对「无快照」判全量重跑：full-rerun / sessionId null / summary 含「全量重跑」。
//   AC4  规划守卫不写状态：调用前后切片与事件文件的内容哈希不变。
//   AC5  全部安全事实满足才续；任一事实不安全（进程存活未知）→ 回退全量重跑。
//   AC6  既有行为无破坏：installResumeGuard 可导入且签名不变；halt --help/--list 退出 0。
//   AC7  变更只落在写集内：halt.ts、resume-guard.ts（交付物在盘且可导入）。
//
// 全部用例都是真断言（无 todo / skip）。
//
// 真实进程依赖的说明：AC1 走的是**导出的快照采集函数**，它只读会话文件、
// 不查也不杀进程（pid 只作为会话记录里的一个字段被记录），所以不依赖
// 真实存活进程，任何平台都能跑。AC2/AC6 的 `zelto halt` 子进程里没有
// 活会话，因此也不会终止任何真实进程。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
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
const CLI_SCRIPT = path.join(ROOT, 'dist', 'cli', 'index.js');

function distModule(...parts) {
  return pathToFileURL(path.join(ROOT, 'dist', ...parts, 'index.js')).href;
}

/** 指向一个具体的产物文件（不是目录下的 index.js）。 */
function distFile(...parts) {
  const last = parts[parts.length - 1];
  return pathToFileURL(path.join(ROOT, 'dist', ...parts.slice(0, -1), `${last}.js`)).href;
}

// ─── 临时仓库辅助 ──────────────────────────────────────────────────────────
function tempRepo(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const zeltoDir = path.join(dir, '.zelto');
  fs.mkdirSync(path.join(zeltoDir, 'slices'), { recursive: true });
  fs.mkdirSync(path.join(zeltoDir, 'events'), { recursive: true });
  fs.mkdirSync(path.join(zeltoDir, 'sessions'), { recursive: true });
  return { dir, zeltoDir };
}

/** 递归哈希一个目录（相对路径 + 内容），用来断言「只读」。 */
function hashDir(dir) {
  const hash = crypto.createHash('sha256');
  const walk = (current) => {
    if (!fs.existsSync(current)) return;
    for (const entry of fs
      .readdirSync(current, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        hash.update(path.relative(dir, full).replace(/\\/g, '/'));
        hash.update(fs.readFileSync(full));
      }
    }
  };
  walk(dir);
  return hash.digest('hex');
}

/** 跑真实 CLI（cwd = 临时仓）。 */
function zelto(cwd, ...args) {
  return spawnSync(process.execPath, [CLI_SCRIPT, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 120000,
  });
}

let haltApi;
let resumeGuardApi;
let lifecycleApi;
let sliceApi;
let eventsApi;

test('dist 产物可加载：本片交付物都导出且可导入', async () => {
  haltApi = await import(distFile('cli', 'commands', 'halt'));
  resumeGuardApi = await import(distFile('cli', 'commands', 'resume-guard'));
  lifecycleApi = await import(distModule('core', 'lifecycle'));
  sliceApi = await import(distModule('core', 'slice'));
  eventsApi = await import(distModule('core', 'events'));

  assert.equal(typeof haltApi.captureSnapshotsForAborted, 'function');
  assert.equal(typeof resumeGuardApi.installResumeGuard, 'function');
  assert.equal(typeof resumeGuardApi.planResumeForSlice, 'function');
  assert.equal(typeof resumeGuardApi.collectProcessAlive, 'function');
  assert.equal(typeof resumeGuardApi.collectSessionContinuation, 'function');
  assert.equal(typeof lifecycleApi.planResume, 'function');
});

// ─── AC1：halt 落盘快照（可读回 + 摘要校验通过）─────────────────────────────
test('AC1 halt 对有活会话的切片落盘快照，readHaltSnapshot 读回且摘要通过', async () => {
  const { dir, zeltoDir } = tempRepo('zelto-v2-ac1-');
  try {
    // 会话记录：status running，pid 用本进程（活着的 pid 可注入；
    // 采集路径不查也不杀它，所以这里不依赖真实进程的存活语义）。
    const sessionId = 'sess-ac1';
    const runId = 'slice-ac1#2026-12-16T00:00:00Z';
    const workdir = path.join(dir, 'agent-workdir');
    fs.mkdirSync(workdir, { recursive: true });
    fs.writeFileSync(
      path.join(zeltoDir, 'sessions', `${sessionId}.json`),
      JSON.stringify(
        {
          sessionId,
          sliceId: 'slice-ac1',
          agentCommand: 'node fake-agent',
          startedAt: new Date().toISOString(),
          status: 'running',
          exitCode: null,
          timeoutMs: null,
          retryCount: 0,
          maxRetries: 2,
          prompt: 'fake-bundle.json',
          output: ['doing work\n', 'more work\n'],
          pid: process.pid,
          agentPid: process.pid,
          agentSessionId: 'agent-sess-ac1',
          cwd: workdir,
          resumedFrom: null,
          runId,
        },
        null,
        2,
      ),
    );

    const liveRuns = [{ sliceId: 'slice-ac1', pid: process.pid, sessionId, runId }];
    const outcomes = [
      {
        sliceId: 'slice-ac1',
        from: 'running',
        to: 'frozen',
        reverted: true,
        termination: { pid: process.pid, wasAlive: true, terminated: true, killed: true },
        aborted: true,
      },
    ];

    const reports = await haltApi.captureSnapshotsForAborted(liveRuns, outcomes, {
      zeltoDir,
      repoRoot: dir,
      reason: 'AC1 拉闸',
      scope: 'all',
      haltId: 'halt-ac1',
    });

    assert.equal(reports.length, 1);
    assert.ok(reports[0].path, `应报告快照路径，实际：${JSON.stringify(reports[0])}`);
    assert.equal(reports[0].path, path.join(zeltoDir, 'halt-snapshots', 'slice-ac1.json'));
    assert.ok(fs.existsSync(reports[0].path), '快照文件应落盘');

    const haltCore = await import(distModule('core', 'halt'));
    const read = await haltCore.readHaltSnapshot(zeltoDir, 'slice-ac1');
    assert.ok(read, 'readHaltSnapshot 应读回（摘要校验通过才非 null）');
    assert.equal(read.id, reports[0].snapshotId);
    assert.equal(read.position.sessionId, sessionId);
    assert.equal(read.position.runId, runId);
    assert.equal(read.position.cwd, workdir);
    assert.equal(read.position.agentSessionId, 'agent-sess-ac1');
    assert.deepEqual(
      read.stdout.lines.map((l) => l.text),
      ['doing work', 'more work'],
    );
    assert.equal(read.cause.haltId, 'halt-ac1');

    // 没有活运行（或没有处置结果）→ 不写任何快照文件。
    const before = fs.readdirSync(path.join(zeltoDir, 'halt-snapshots')).sort();
    const none = await haltApi.captureSnapshotsForAborted([], [], {
      zeltoDir,
      repoRoot: dir,
      reason: '空场景',
    });
    assert.deepEqual(none, []);
    const noOutcome = await haltApi.captureSnapshotsForAborted(liveRuns, [], {
      zeltoDir,
      repoRoot: dir,
      reason: '没有处置结果',
    });
    assert.deepEqual(noOutcome, []);
    assert.deepEqual(fs.readdirSync(path.join(zeltoDir, 'halt-snapshots')).sort(), before);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─── AC2：无活运行时 halt 不伪造快照 ───────────────────────────────────────
test('AC2 空场景下 zelto halt 不新建快照文件且退出 0', () => {
  const { dir, zeltoDir } = tempRepo('zelto-v2-ac2-');
  try {
    const r = zelto(dir, 'halt', '--scope', 'all', '--reason', 'AC2', '--ttl', '60', '--json');
    assert.equal(r.status, 0, `halt 应退出 0：${r.stdout}\n${r.stderr}`);

    const out = JSON.parse(r.stdout);
    assert.equal(out.halted, true);
    assert.deepEqual(out.aborted, []);
    assert.deepEqual(out.snapshots, [], '没有活运行就不该有快照报告');

    const snapshotDir = path.join(zeltoDir, 'halt-snapshots');
    const files = fs.existsSync(snapshotDir) ? fs.readdirSync(snapshotDir) : [];
    assert.deepEqual(files, [], `不应新建任何快照文件，实际：${files.join(', ')}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─── 规划用的临时仓：切片 + 事件流 ─────────────────────────────────────────
async function seedSlice(zeltoDir, id, state = 'frozen') {
  const store = new sliceApi.SliceStore(path.join(zeltoDir, 'slices'));
  const events = new eventsApi.EventStream(path.join(zeltoDir, 'events'));
  const slice = store.create(id, `${id} 测试切片`);
  slice.state = state;
  await store.write(slice);
  return { store, events };
}

// ─── AC3：无快照 → 全量重跑 ────────────────────────────────────────────────
test('AC3 规划守卫对「无快照」判全量重跑并给出理由', async () => {
  const { dir, zeltoDir } = tempRepo('zelto-v2-ac3-');
  try {
    await seedSlice(zeltoDir, 'slice-plan-3');

    const plan = await resumeGuardApi.planResumeForSlice({
      sliceId: 'slice-plan-3',
      zeltoDir,
      projectRoot: dir,
      processAlive: false,
      sessionContinuation: 'load-resume',
    });

    assert.equal(plan.judgment.decision, 'full-rerun');
    assert.equal(plan.sessionId, null);
    assert.match(plan.summary, /全量重跑/);
    assert.ok(plan.judgment.reasons.length > 0, '回退必须带理由');
    assert.ok(
      plan.judgment.reasons.some((r) => /没有可用的拉闸快照/.test(r)),
      `理由应说清「没有可用快照」，实际：${plan.judgment.reasons.join(' / ')}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─── AC4：规划守卫不写状态 ─────────────────────────────────────────────────
test('AC4 规划守卫只读：调用前后切片与事件文件哈希不变', async () => {
  const { dir, zeltoDir } = tempRepo('zelto-v2-ac4-');
  try {
    const { events } = await seedSlice(zeltoDir, 'slice-plan-4');
    await events.append('slice-plan-4', 'run.started', 'zelto', { runId: 'run-4' });

    const slicesBefore = hashDir(path.join(zeltoDir, 'slices'));
    const eventsBefore = hashDir(path.join(zeltoDir, 'events'));

    const plan = await resumeGuardApi.planResumeForSlice({
      sliceId: 'slice-plan-4',
      zeltoDir,
      projectRoot: dir,
      processAlive: false,
      sessionContinuation: 'load-resume',
    });
    // 调用两次也一样（幂等只读）。
    await resumeGuardApi.planResumeForSlice({
      sliceId: 'slice-plan-4',
      zeltoDir,
      projectRoot: dir,
    });
    assert.ok(plan.summary.length > 0);

    assert.equal(hashDir(path.join(zeltoDir, 'slices')), slicesBefore, '切片文件不得被改');
    assert.equal(hashDir(path.join(zeltoDir, 'events')), eventsBefore, '事件文件不得被写');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─── AC5：全部安全事实满足才续；任一事实不安全就回退 ──────────────────────
test('AC5 安全事实齐备才判从快照续，进程存活未知则回退全量重跑', async () => {
  const { dir, zeltoDir } = tempRepo('zelto-v2-ac5-');
  try {
    const sliceId = 'slice-plan-5';
    await seedSlice(zeltoDir, sliceId);

    const workdir = path.join(dir, 'agent-workdir');
    fs.mkdirSync(workdir, { recursive: true });
    const runId = `${sliceId}#2026-12-16T00:00:00Z`;
    const sessionId = 'sess-plan-5';

    const haltApiCore = await import(distModule('core', 'halt'));
    await haltApiCore.captureHaltSnapshot(
      zeltoDir,
      { sliceId, sessionId, runId, cwd: workdir, output: ['partial\n'] },
      { repoRoot: dir, reason: 'AC5 拉闸' },
    );

    // 第一组：可续状态、进程已死、会话可真续、工作目录存在、
    // 无 run 结论、快照为当轮 → 从快照续。
    const safe = await resumeGuardApi.planResumeForSlice({
      sliceId,
      zeltoDir,
      projectRoot: dir,
      processAlive: false,
      sessionContinuation: 'load-resume',
      worktreeExists: true,
    });
    assert.equal(safe.judgment.decision, 'resume-from-snapshot', safe.summary);
    assert.equal(safe.sessionId, sessionId, '续跑必须续快照里的那个会话');
    assert.equal(safe.cwd, workdir);
    assert.ok(safe.snapshot, '结论里应带快照');

    // 第二组：进程存活**未知**（不注入事实、仓里也没有任何 pid 可查）
    // → fail closed，回退全量重跑。
    const unknown = await resumeGuardApi.planResumeForSlice({
      sliceId,
      zeltoDir,
      projectRoot: dir,
      sessionContinuation: 'load-resume',
      worktreeExists: true,
    });
    assert.equal(unknown.judgment.decision, 'full-rerun');
    assert.equal(unknown.sessionId, null);
    assert.ok(
      unknown.judgment.reasons.some((r) => /无法确认 agent 进程/.test(r)),
      `应说明「进程存活未知」，实际：${unknown.judgment.reasons.join(' / ')}`,
    );

    // 只读收集器对「没有任何 pid」的切片也必须返回「不知道」，而不是猜「死了」。
    assert.equal(await resumeGuardApi.collectProcessAlive(dir, sliceId), undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─── AC6：既有行为无破坏 ───────────────────────────────────────────────────
test('AC6 installResumeGuard 签名不变；halt --help / --list 行为不变', () => {
  assert.equal(typeof resumeGuardApi.installResumeGuard, 'function');
  assert.equal(
    resumeGuardApi.installResumeGuard.length,
    1,
    'installResumeGuard 仍只接受一个 options 参数',
  );

  const { dir } = tempRepo('zelto-v2-ac6-');
  try {
    const help = zelto(dir, 'halt', '--help');
    assert.equal(help.status, 0, `halt --help 应退出 0：${help.stderr}`);
    assert.match(help.stdout, /Usage: zelto halt/);

    const list = zelto(dir, 'halt', '--list');
    assert.equal(list.status, 0, `halt --list 应退出 0：${list.stderr}`);
    assert.match(list.stdout, /没有暂停请求/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─── AC7：写集边界（ADR-075）───────────────────────────────────────────────
//
// ① 越界检查（历史）：本片自己产出的提交只能动写集里的文件。
// ② 产物检查（状态）：写集内的交付物必须在盘上。
//
// 本工作目录是**共享**的（同一 release plan 的多个切片一起开发）：
// 别的切片的未提交改动无法归因给本片，所以工作区那一侧只看
// 本片写集所在的区域；可归因的严格判据是「本片自己的提交」。
const WRITE_SET = [
  'src/cli/commands/halt.ts',
  'src/cli/commands/resume-guard.ts',
  'tests/acceptance/v2-halt-resume-cli/',
];

function isAllowed(rel) {
  const normalized = rel.replace(/\\/g, '/');
  return WRITE_SET.some((p) => normalized === p || normalized.startsWith(p));
}

/** 工作区一侧只看这些区域（共享目录里别处的改动不归本片）。 */
function isInAttributableArea(rel) {
  const normalized = rel.replace(/\\/g, '/');
  return (
    isAllowed(normalized) ||
    normalized.startsWith('src/cli/commands/') ||
    normalized.startsWith('tests/acceptance/v2-halt-resume-cli/')
  );
}

function gitOut(args) {
  const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  return (r.stdout || '').split(/\r?\n/).filter(Boolean);
}

test('AC7 写集边界：改动只落在写集内，交付物在盘且可导入', async () => {
  // ── ② 产物检查（状态读）──────────────────────────────────────────────
  for (const deliverable of [
    'src/cli/commands/halt.ts',
    'src/cli/commands/resume-guard.ts',
    'tests/acceptance/v2-halt-resume-cli/acceptance.test.cjs',
  ]) {
    assert.ok(fs.existsSync(path.join(ROOT, deliverable)), `${deliverable} 应在盘上`);
  }

  // ── ① 越界检查（历史读）─────────────────────────────────────────────
  const outside = new Set();

  // 1. 工作区未提交差异（只取可归因区域内的）
  for (const f of gitOut(['diff', 'HEAD', '--name-only'])) {
    if (isInAttributableArea(f) && !isAllowed(f)) outside.add(f);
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
      /^feat\(v2-halt-resume-cli\):/.test(subject) || /Refs-Slice:\s*v2-halt-resume-cli/.test(body);
    if (!own) continue;
    for (const f of gitOut(['diff', '--name-only', `${sha}^`, sha])) {
      if (!isAllowed(f)) outside.add(f);
    }
  }

  // 3. 未跟踪文件（只看可归因区域）
  for (const f of gitOut(['ls-files', '--others', '--exclude-standard'])) {
    if (isInAttributableArea(f) && !isAllowed(f)) outside.add(f);
  }

  assert.deepEqual([...outside], [], `以下改动越出写集：${[...outside].join(', ')}`);
});
