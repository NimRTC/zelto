// 验收测试 —— 切片 v1-halt：高可用拉闸
//
// 规格里没有编号验收标准（AC-xx），验收口径来自「目的」与三条「风险」：
//
//   目的    —— 可靠、可恢复、幂等的拉闸入口；拉闸后正在跑的 agent 进程
//             真正退出、对应切片退回 frozen、事件流写入 run.aborted；
//             core/halt 不依赖 adapters，进程终止由 cli/halt.ts 调
//             adapters/process-tree.ts 完成；其他模块异常时人仍能靠
//             独立 halt 路径收回控制权。
//   风险 1  —— 进程树终止不彻底 → 完整终止策略 + 返回终止结果供记录
//   风险 2  —— 事件流写入失败 → 幂等写入、可重复回放、不产生重复终止副作用
//   风险 3  —— core/halt 依赖方向 → 终止能力由 CLI 层注入，核心只编排与记录
//
// 全部用例都是真断言（无 todo / skip），跑的是 `dist/cli/index.js` 这个真实
// CLI 进程。临时目录用 mkdtemp（自带随机后缀，多进程并发不互踩）。
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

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

const BASE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'zelto-v1-halt-acc-'));
const SLICES_DIR = path.join(BASE_DIR, '.zelto', 'slices');
const SESSIONS_DIR = path.join(BASE_DIR, '.zelto', 'sessions');
const EVENTS_DIR = path.join(BASE_DIR, '.zelto', 'events');
const HALTS_DIR = path.join(BASE_DIR, '.zelto', 'halts');

// ─── 跑真实 CLI（cwd = 沙箱根）─────────────────────────────────────────────
function zelto(...args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_SCRIPT, ...args], {
      cwd: BASE_DIR,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('close', (code) => resolve({ stdout, stderr, code: code ?? 1 }));
    child.on('error', reject);
  });
}

// ─── 读事件流 ───────────────────────────────────────────────────────────────
function readEvents(sliceId) {
  const eventsFile = path.join(EVENTS_DIR, sliceId, 'events.jsonl');
  if (!fs.existsSync(eventsFile)) return [];
  return fs
    .readFileSync(eventsFile, 'utf-8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function readSlice(id) {
  return JSON.parse(fs.readFileSync(path.join(SLICES_DIR, `${id}.json`), 'utf-8'));
}

// ─── 造切片状态文件（绕过 CLI，直接落盘）──────────────────────────────────
function createSliceFile(id, overrides = {}) {
  const now = new Date().toISOString();
  const slice = {
    id,
    title: overrides.title ?? `v1-halt 测试切片 ${id}`,
    state: overrides.state ?? 'running',
    spec: {
      path: `specs/slices/${id}.md`,
      frozenHash: 'sha256:test',
      frozenAt: now,
      boundaryHash: null,
      acceptanceDigest: null,
      acceptanceDigestAt: null,
    },
    acceptance: { dir: `tests/acceptance/${id}/`, oracleSrc: null },
    baseCommit: null,
    drift: { detected: false, reason: null, at: null },
    trace: { requirements: [], contracts: [], tests: [] },
    traceWaiver: null,
    baseline: true,
    writes: [],
    runs: [],
    stall: overrides.stall ?? { class: null, autoResolved: 0, gateRetries: 0 },
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
  fs.writeFileSync(path.join(SLICES_DIR, `${id}.json`), JSON.stringify(slice, null, 2));
}

// ─── 造会话文件（PersistentSessionData 形状）──────────────────────────────
function createSessionFile(sessionId, sliceId, pid, runId) {
  const data = {
    sessionId,
    sliceId,
    agentCommand: 'node test-agent',
    startedAt: new Date().toISOString(),
    status: 'running',
    exitCode: null,
    timeoutMs: null,
    retryCount: 0,
    maxRetries: 2,
    prompt: 'fake-bundle.json',
    output: [],
    pid,
    agentPid: pid,
    agentSessionId: null,
    cwd: BASE_DIR,
    resumedFrom: null,
    runId: runId ?? null,
  };
  fs.writeFileSync(path.join(SESSIONS_DIR, `${sessionId}.json`), JSON.stringify(data, null, 2));
}

// ─── 起一个「停不下来」的 agent 替身（一直挂着）────────────────────────────
function spawnDummyAgent() {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
  });
  return child;
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/** 轮询等一个进程死透（taskkill 之后进程句柄释放有延迟）。 */
function waitForDeath(pid, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    const end = Date.now() + 50;
    while (Date.now() < end) {
      /* busy-wait 50ms */
    }
  }
  return !isProcessAlive(pid);
}

// ─── git 辅助（写集边界断言用，ADR-075）──────────────────────────────────
function gitOut(args) {
  const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  return (r.stdout || '').split(/\r?\n/).filter(Boolean);
}

function gitLsFiles() {
  return new Set(gitOut(['ls-files']));
}

// ─── 全局 setup / teardown ─────────────────────────────────────────────────
before(() => {
  fs.mkdirSync(SLICES_DIR, { recursive: true });
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });
  fs.mkdirSync(EVENTS_DIR, { recursive: true });
});

after(() => {
  fs.rmSync(BASE_DIR, { recursive: true, force: true });
});

// ─── 1. 拉闸入口：可靠、留痕、幂等写请求 ──────────────────────────────────
//
// 目的第一条：可靠、可恢复、幂等的拉闸入口。入口的「可靠」= 一次
// `zelto halt` 就落一份暂停请求（C1：状态只在文件里），并在事件流里留痕。
test('v1-halt: zelto halt 落盘暂停请求并在事件流写 batch.halted', async () => {
  const { stdout, stderr, code } = await zelto(
    'halt',
    '--scope',
    'all',
    '--reason',
    '人工介入',
    '--ttl',
    '3600',
  );
  assert.equal(code, 0, `halt 应退出 0：${stdout}\n${stderr}`);

  const reqPath = path.join(HALTS_DIR, 'all.json');
  assert.ok(fs.existsSync(reqPath), `暂停请求应落在 ${reqPath}`);

  const req = JSON.parse(fs.readFileSync(reqPath, 'utf-8'));
  assert.equal(req.scope, 'all');
  assert.equal(req.reason, '人工介入');
  assert.equal(req.requestedBy, 'human');
  assert.ok(req.expiresAt, '给了 --ttl 就应有 expiresAt');
  assert.ok(
    Date.parse(req.expiresAt) > Date.parse(req.requestedAt),
    'expiresAt 应在 requestedAt 之后',
  );

  const batchEvents = readEvents('batch');
  const haltedEvents = batchEvents.filter((e) => e.type === 'batch.halted');
  assert.equal(haltedEvents.length, 1, '事件流应恰有一条 batch.halted');
  assert.equal(haltedEvents[0].payload.scope, 'all');
  assert.equal(haltedEvents[0].payload.reason, '人工介入');
});

// ─── 2. 活 agent 进程被终止，切片退回 frozen，事件流写 run.aborted ───────
//
// 目的第二条 + 风险 1：拉闸后正在跑的 agent 进程**真正退出**（进程树终止、
// 返回终止结果）、对应切片退回 frozen、事件流写入 run.aborted。
// 用例里的进程是一个真的子进程（node setInterval），halt 必须把它杀掉。
test('v1-halt: 拉闸终止活 agent 进程、切片退回 frozen、写 run.aborted', async () => {
  const child = spawnDummyAgent();
  try {
    assert.ok(isProcessAlive(child.pid), 'agent 替身进程必须先活着');

    createSliceFile('slice-run-1', {
      title: '正在跑的切片',
      state: 'running',
    });
    createSessionFile('sess-1', 'slice-run-1', child.pid, 'run-1');

    const { stdout, stderr, code } = await zelto(
      'halt',
      '--scope',
      'all',
      '--reason',
      '拉闸测试',
      '--json',
    );
    assert.equal(code, 0, `halt --json 应退出 0：${stdout}\n${stderr}`);

    // ① 进程真的被终止（风险 1：进程树终止必须彻底）
    assert.ok(waitForDeath(child.pid), `agent 进程 ${child.pid} 应在拉闸后退出`);

    // ② 切片退回 frozen + 标记 human_halt
    const slice = readSlice('slice-run-1');
    assert.equal(slice.state, 'frozen', 'running 切片应退回 frozen');
    assert.equal(slice.stall.class, 'human_halt', '被打断的切片应标记 human_halt');

    // ③ run.aborted 事件带着终止结果（风险 1：终止结果供记录）
    const events = readEvents('slice-run-1');
    const aborted = events.filter((e) => e.type === 'run.aborted');
    assert.equal(aborted.length, 1, '事件流应恰有一条 run.aborted');

    const p = aborted[0].payload;
    assert.equal(p.sliceId, 'slice-run-1');
    assert.equal(p.reason, '拉闸测试');
    assert.equal(p.scope, 'all');
    assert.equal(p.sessionId, 'sess-1');
    assert.equal(p.runId, 'run-1');
    assert.equal(p.pid, child.pid);
    assert.equal(p.wasAlive, true, '终止前进程活着');
    assert.equal(p.terminated, true, '确实发起了终止');
    assert.equal(p.killed, true, '终止后确认不再存活');
    assert.equal(p.stateFrom, 'running');
    assert.equal(p.stateTo, 'frozen');

    // ④ CLI 的 --json 输出里也带了终止结果（给人看得到处置现场）
    const out = JSON.parse(stdout);
    assert.equal(out.halted, true);
    assert.equal(out.aborted.length, 1);
    assert.equal(out.aborted[0].termination.killed, true);
  } finally {
    child.kill();
    // 用 taskkill 兜底清掉可能残留的进程树（Windows 上 kill 只杀 shell 包装进程）
    if (isProcessAlive(child.pid)) {
      try {
        spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      } catch {
        /* 已经没了 */
      }
    }
  }
});

// ─── 3. 幂等重放：第二次拉闸不产生重复终止副作用、不重复写 run.aborted ──
//
// 风险 2：拉闸记录要可重复回放且**不产生重复终止副作用**。
// 第二次拉闸时：进程已死（discoverLiveAgentRuns 跳过死 pid）、切片已 frozen
// （不再迁移）→ 没有新的 run.aborted，没有新的终止动作。
test('v1-halt: 重复拉闸幂等 —— 无重复终止、无重复 run.aborted', async () => {
  const child = spawnDummyAgent();
  try {
    createSliceFile('slice-run-3', { state: 'running' });
    createSessionFile('sess-3', 'slice-run-3', child.pid, 'run-3');

    const first = await zelto('halt', '--scope', 'all', '--reason', '第一次', '--json');
    assert.equal(first.code, 0, `第一次拉闸应退出 0：${first.stdout}\n${first.stderr}`);
    assert.ok(waitForDeath(child.pid), '第一次拉闸应终止 agent 进程');

    const second = await zelto('halt', '--scope', 'all', '--reason', '第二次', '--json');
    assert.equal(second.code, 0, `第二次拉闸应退出 0：${second.stdout}\n${second.stderr}`);

    // 第二次拉闸没有任何要处置的运行（进程已死、切片已 frozen）
    const out = JSON.parse(second.stdout);
    assert.equal(out.aborted.length, 0, '第二次拉闸不应再终止任何进程');

    // 事件流里 run.aborted 仍只有一条（不重复写事件）
    const events = readEvents('slice-run-3');
    const aborted = events.filter((e) => e.type === 'run.aborted');
    assert.equal(aborted.length, 1, '重复拉闸不得产生重复的 run.aborted');

    // 切片状态不被第二次拉闸再改一遍
    const slice = readSlice('slice-run-3');
    assert.equal(slice.state, 'frozen');
    assert.equal(slice.stall.class, 'human_halt');
  } finally {
    child.kill();
    if (isProcessAlive(child.pid)) {
      try {
        spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      } catch {
        /* 已经没了 */
      }
    }
  }
});

// ─── 4. 可恢复：批次死在开跑前（running 切片但没有活进程）也退回 frozen ──
//
// 目的第二条 + 风险 2：拉闸不依赖批次的健康状态。一个 running 切片对应的
// 批次进程早死了，没有 live 会话可发现 —— 拉闸也必须把它退回 frozen、
// 写 run.aborted（wasAlive=false，说明没有可终止的进程）。
test('v1-halt: 无活进程的 running 切片在拉闸时也退回 frozen 并写 run.aborted', async () => {
  createSliceFile('slice-run-4', {
    title: '批次死在开跑前的切片',
    state: 'running',
  });

  const { stdout, stderr, code } = await zelto(
    'halt',
    '--scope',
    'all',
    '--reason',
    '回收现场',
    '--json',
  );
  assert.equal(code, 0, `halt 应退出 0：${stdout}\n${stderr}`);

  const slice = readSlice('slice-run-4');
  assert.equal(slice.state, 'frozen');
  assert.equal(slice.stall.class, 'human_halt');

  const events = readEvents('slice-run-4');
  const aborted = events.filter((e) => e.type === 'run.aborted');
  assert.equal(aborted.length, 1, '应写一条 run.aborted');

  const p = aborted[0].payload;
  assert.equal(p.stateFrom, 'running');
  assert.equal(p.stateTo, 'frozen');
  assert.equal(p.wasAlive, false, '没有活进程 → wasAlive=false');
  assert.equal(p.terminated, false, '没有活进程 → 没有发起终止');
  assert.equal(p.killed, false);
});

// ─── 5. 只终止「切片还在 running」的活进程（防 pid 复用误伤）────────────
//
// discoverLiveAgentRuns 的判据是确定性的（C3）：会话 running + 切片 running
// + 进程活着。切片已经 settled（frozen）而 pid 还活着 —— 那是陈旧会话，
// pid 可能已被系统复用 —— 拉闸不得杀它。
test('v1-halt: 切片已 settled 的活进程不被拉闸误伤', async () => {
  const child = spawnDummyAgent();
  try {
    // 切片 frozen（早已 settled），会话文件却还指着一个活 pid —— 陈旧残留
    createSliceFile('slice-settled', { state: 'frozen' });
    createSessionFile('sess-stale', 'slice-settled', child.pid, 'run-stale');

    const { stdout, stderr, code } = await zelto(
      'halt',
      '--scope',
      'all',
      '--reason',
      '别误伤',
      '--json',
    );
    assert.equal(code, 0, `halt 应退出 0：${stdout}\n${stderr}`);

    assert.ok(isProcessAlive(child.pid), '切片已 settled 时拉闸不得杀还活着的进程');
    assert.equal(
      readEvents('slice-settled').filter((e) => e.type === 'run.aborted').length,
      0,
      '不得为已 settled 的切片写 run.aborted',
    );
  } finally {
    child.kill();
    if (isProcessAlive(child.pid)) {
      try {
        spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      } catch {
        /* 已经没了 */
      }
    }
  }
});

// ─── 6. core/halt 依赖最小化（风险 3）：静态检查依赖方向 ─────────────────
//
// core/halt 只用 Node 内置、不 import adapters/；进程终止能力由 CLI 层注入
// （cli/halt.ts 调 adapters/process-tree.ts），core/halt/abort.ts 只编排与记录。
// 这是源码层面的守护 —— 依赖方向被打破时在编译期/评审期就暴露。
test('v1-halt: src/core/halt 不 import adapters，终止能力由 cli 层注入', () => {
  const coreHaltDir = path.join(ROOT, 'src', 'core', 'halt');
  const files = fs.readdirSync(coreHaltDir).filter((f) => f.endsWith('.ts'));
  assert.ok(files.length >= 2, `src/core/halt 下应有多个 .ts 文件，实际 ${files.join(', ')}`);

  for (const file of files) {
    const src = fs.readFileSync(path.join(coreHaltDir, file), 'utf-8');
    assert.ok(
      !src.includes("from '../adapters/") && !src.includes("from '../../adapters/"),
      `${file} 不得 import adapters/（依赖方向单向向下）`,
    );
  }

  // 终止能力确实由 cli 层注入：abort.ts 的 terminate 是参数不是 import；
  // cli/halt.ts 确实调了 adapters/process-tree 的 terminateProcessTree。
  const abortSrc = fs.readFileSync(path.join(coreHaltDir, 'abort.ts'), 'utf-8');
  assert.match(
    abortSrc,
    /terminate:\s*\(pid:\s*number\)\s*=>/,
    'abortHaltedRuns 的终止能力必须是注入的参数',
  );

  const cliHaltSrc = fs.readFileSync(path.join(ROOT, 'src', 'cli', 'commands', 'halt.ts'), 'utf-8');
  assert.match(
    cliHaltSrc,
    /from '\.\.\/\.\.\/adapters\/process-tree\.js'/,
    'cli/halt.ts 必须 import adapters/process-tree',
  );
  assert.match(
    cliHaltSrc,
    /terminateProcessTree/,
    'cli/halt.ts 必须把 terminateProcessTree 注入 abortHaltedRuns',
  );
});

// ─── 7. 写集边界（ADR-075）────────────────────────────────────────────────
//
// ① 越界检查（历史）：本片改动的文件必须全部落在写集 + zelto 托管物内。
// ② 产物检查（状态）：写集内的交付物必须在树上（squash 合并后依然成立）。
const WRITE_SET = [
  'src/core/halt/',
  'src/cli/commands/halt.ts',
  'src/adapters/process-tree.ts',
  'tests/acceptance/v1-halt/',
];
const ALLOWED_PATHS = [...WRITE_SET, 'specs/slices/v1-halt.md'];

function isAllowed(rel) {
  const normalized = rel.replace(/\\/g, '/');
  return ALLOWED_PATHS.some((p) => normalized === p || normalized.startsWith(p));
}

test('v1-halt: 写集边界 —— 改动都在写集内，交付物都在树上', () => {
  // ── ② 产物检查（状态读）──────────────────────────────────────────────
  const tracked = gitLsFiles();
  for (const deliverable of [
    'src/core/halt/abort.ts',
    'src/core/halt/index.ts',
    'src/adapters/process-tree.ts',
    'src/cli/commands/halt.ts',
    'tests/acceptance/v1-halt/acceptance.test.cjs',
  ]) {
    assert.ok(tracked.has(deliverable), `写集内交付物 ${deliverable} 必须在树上`);
  }

  // ── ① 越界检查（历史读）：三处并起来判 ────────────────────────────────
  const changed = new Set();

  // 1. 工作区未提交差异
  for (const f of gitOut(['diff', 'HEAD', '--name-only'])) changed.add(f);

  // 2. 本片自己产出的提交 —— 两个判据任一命中即算（trailer 会被 Windows
  //    cmd.exe 吞换行弄丢，所以标题也要认）
  // `%b`（body）可能是空的 —— 空串不能 filter 掉，否则 3 段一组会错位。
  // 所以只按 \x00 切、按 3 步进，保留空 body 的位置。
  const log = spawnSync('git', ['log', '--format=%H%x00%s%x00%b%x00', 'HEAD'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  const parts = (log.stdout || '').split('\x00');
  for (let i = 0; i + 2 < parts.length; i += 3) {
    const sha = parts[i];
    const subject = parts[i + 1];
    const body = parts[i + 2];
    const own = /^feat\(v1-halt\):/.test(subject) || /Refs-Slice:\s*v1-halt/.test(body);
    if (!own) continue;
    for (const f of gitOut(['diff', '--name-only', `${sha}^`, sha])) changed.add(f);
  }

  // 3. 未跟踪文件
  for (const f of gitOut(['ls-files', '--others', '--exclude-standard'])) changed.add(f);

  const outside = [...changed].filter((f) => !isAllowed(f));
  assert.deepEqual(outside, [], `以下改动越出写集：${outside.join(', ')}`);
});
