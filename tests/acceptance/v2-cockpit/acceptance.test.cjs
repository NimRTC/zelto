// v2-cockpit 验收：驾驶舱的自动启动与停机原因展示
//
// 对应规格 `specs/slices/v2-cockpit.md` 的 AC-01 ～ AC-08。
//
// 两条纪律：
//   - **真实进程 / 真实请求**：CLI 用 `dist/cli/index.js` 起真进程，
//     Web 端点起真实服务器发真实 HTTP 请求（要验的东西在进程边界上）。
//   - **断言不依赖未入库的本地状态**：临时目录里自己造切片与事件流，
//     跑完删掉。`.zelto/` 在 .gitignore 里，依赖它的断言在 CI 上必红。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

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

/** 动态 import 一个 dist 模块（本文件是 CJS，dist 是 ESM）。 */
function importDist(...segments) {
  return import(pathToFileURL(path.join(REPO, 'dist', ...segments)).href);
}

/** 跑 CLI，把 stdout + stderr 都收回来。 */
function runCli(args, cwd = REPO) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 60000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return { status: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

/** 临时项目目录（带 .zelto 基本目录），用完删掉。 */
function tempProject(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `zelto-acc-${tag}-`));
  for (const d of ['slices', 'events', 'locks']) {
    fs.mkdirSync(path.join(dir, '.zelto', d), { recursive: true });
  }
  return dir;
}

/** 造一片停机切片 + 它的事件流。 */
function writeStalledSlice(root, id, stallClass, eventPayload) {
  const now = new Date().toISOString();
  fs.writeFileSync(
    path.join(root, '.zelto', 'slices', `${id}.json`),
    JSON.stringify({
      id,
      title: `验收切片 ${id}`,
      state: 'frozen',
      type: 'feature',
      writes: ['src/**'],
      trace: { requirements: [], contracts: [], tests: [] },
      stall: { class: stallClass, autoResolved: 1, gateRetries: 0 },
      createdAt: now,
      updatedAt: now,
      runs: [],
    }),
  );
  if (eventPayload) {
    fs.mkdirSync(path.join(root, '.zelto', 'events', id), { recursive: true });
    fs.writeFileSync(
      path.join(root, '.zelto', 'events', id, 'events.jsonl'),
      `${JSON.stringify({
        ts: now,
        runSeq: 1,
        slice: id,
        run: null,
        type: 'stall.classified',
        actor: 'zelto',
        payload: { sliceId: id, ...eventPayload },
      })}\n`,
    );
  }
}

/** 在 tty / 非 tty 环境下跑一段同步代码（模拟交互终端）。 */
function withTty(tty, fn) {
  const stdin = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  const stdout = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  Object.defineProperty(process.stdin, 'isTTY', { value: tty, configurable: true });
  Object.defineProperty(process.stdout, 'isTTY', { value: tty, configurable: true });
  try {
    return fn();
  } finally {
    if (stdin) Object.defineProperty(process.stdin, 'isTTY', stdin);
    else Reflect.deleteProperty(process.stdin, 'isTTY');
    if (stdout) Object.defineProperty(process.stdout, 'isTTY', stdout);
    else Reflect.deleteProperty(process.stdout, 'isTTY');
  }
}

// ─── AC-01 自动启动的判定 ─────────────────────────────────────────────────

test('AC-01 交互终端下默认启动，--no-web/--json/--dry-run/--detach/非 TTY 都不启动', async () => {
  const { shouldStartCockpit } = await importDist('cli', 'commands', 'run-cockpit.js');

  withTty(true, () => {
    assert.equal(shouldStartCockpit(['s1']), true, '交互终端默认启动');
    assert.equal(shouldStartCockpit(['s1', '--no-web']), false, '--no-web 关闭');
    assert.equal(
      shouldStartCockpit(['s1', '--json']),
      false,
      '--json 关闭（stdout 必须是纯 JSON）',
    );
    assert.equal(shouldStartCockpit(['s1', '--dry-run']), false, '--dry-run 关闭');
    assert.equal(shouldStartCockpit(['s1', '--detach']), false, '--detach 关闭');
  });
  withTty(false, () => {
    assert.equal(shouldStartCockpit(['s1']), false, '非交互终端不启动');
  });
});

test('AC-01 zelto run --help 里能看到 --no-web', () => {
  const r = runCli(['run', '--help']);
  assert.match(r.out, /--no-web/, '帮助必须说明怎么关闭：--no-web');
});

// ─── AC-02 驾驶舱随 run 关闭 ───────────────────────────────────────────────

test('AC-02 驾驶舱可启动、stop 幂等、停后端口不再监听', async () => {
  const { startRunCockpit } = await importDist('cli', 'commands', 'run-cockpit.js');

  const cockpit = await withTty(true, () => startRunCockpit([]));
  try {
    assert.ok(cockpit, '交互终端下应当启动');
    assert.match(cockpit.url, /^http:\/\/127\.0\.0\.1:\d+$/, '地址必须带真实端口');
    // 起来时确实能连上
    const up = await fetch(`${cockpit.url}/api/health`).then((r) => r.ok);
    assert.equal(up, true, '启动后 /api/health 应当可达');

    await cockpit.stop();
    await cockpit.stop(); // 幂等：第二次调用不抛

    await assert.rejects(
      fetch(`${cockpit.url}/api/health`, { signal: AbortSignal.timeout(3000) }),
      '停止后端口不应再监听',
    );
  } finally {
    await cockpit?.stop();
  }
});

test('AC-02 run 路径在 finally 里关闭驾驶舱（源码审阅）', () => {
  const src = fs.readFileSync(path.join(REPO, 'src', 'cli', 'commands', 'core-slice.ts'), 'utf8');
  assert.match(src, /if \(cockpit\) await cockpit\.stop\(\);/, 'run 的 finally 必须关闭驾驶舱');
});

// ─── AC-03 启动失败不拦执行 ────────────────────────────────────────────────

test('AC-03 驾驶舱启动失败只告警、返回 null（源码审阅）', () => {
  const src = fs.readFileSync(path.join(REPO, 'src', 'cli', 'commands', 'run-cockpit.ts'), 'utf8');
  const start = src.slice(src.indexOf('export async function startRunCockpit'));
  assert.match(start, /catch \(err\)/, '启动必须有 catch');
  assert.match(start, /不影响切片执行/, '失败必须明说它不拦执行');
  assert.match(start, /return null;/, '失败返回 null（调用方据此跳过 stop）');
});

// ─── AC-04 ～ AC-06 停机事实（core 判定）───────────────────────────────────

test('AC-04 10 个分类都有中文名，认不出的原样返回，null → null', async () => {
  const { stallClassLabel } = await importDist('core', 'stall', 'facts.js');
  const classes = [
    'permission_prompt',
    'environment_failure',
    'context_exhaustion',
    'cognitive_stuck',
    'plan_gate',
    'budget_exhausted',
    'gate_retry',
    'agent_question',
    'human_halt',
    'usage_limit',
  ];
  for (const c of classes) {
    const label = stallClassLabel(c);
    assert.ok(label && label !== c, `${c} 必须有中文名（拿到 ${label}）`);
  }
  assert.equal(stallClassLabel('some_future_class'), 'some_future_class');
  assert.equal(stallClassLabel(null), null);
});

test('AC-05 原因与细节来自最后一条事件；旧事件的细节不出现', async () => {
  const { stallFacts } = await importDist('core', 'stall', 'facts.js');
  const evt = (payload) => ({
    ts: '2026-12-10T00:00:00.000Z',
    runSeq: 1,
    slice: 's1',
    run: null,
    type: 'stall.classified',
    actor: 'zelto',
    payload: { sliceId: 's1', ...payload },
  });

  const budget = stallFacts('budget_exhausted', [
    evt({ class: 'budget_exhausted', spent: 2.5, limit: 2 }),
  ]);
  assert.match(budget.summary, /\$2\.50/, '原因里要有已花金额');
  assert.match(budget.summary, /\$2\.00/, '原因里要有上限');
  assert.ok(budget.details.some((d) => d.key === '花费'));

  const halt = stallFacts('human_halt', [evt({ class: 'human_halt', reason: '先停下看现场' })]);
  assert.equal(halt.summary, '先停下看现场', '拉闸理由取事件原文');

  const latest = stallFacts('budget_exhausted', [
    evt({ class: 'gate_retry', retryCount: 2, maxRetries: 2 }),
    evt({ class: 'budget_exhausted', spent: 1.25, limit: 1 }),
  ]);
  assert.match(latest.summary, /\$1\.25/, '只看最后一条');
  assert.ok(!latest.details.some((d) => d.key === '自动重试'), '旧事件的细节不该出现');
});

test('AC-06 没有事件可依据时不编数字', async () => {
  const { stallFacts } = await importDist('core', 'stall', 'facts.js');
  const f = stallFacts('agent_question', []);
  assert.equal(f.label, 'agent 提问');
  assert.ok(f.summary.length > 0, '按分类兜底一句原因');
  assert.equal(f.details.length, 0, '没有事件就没有细节');
  assert.equal(stallFacts(null, []).summary, '原因未分类');
});

// ─── AC-07 端点带出完整信息 ────────────────────────────────────────────────

test('AC-07 /api/stalls 与 /api/summary 带出分类、原因、细节、下一步', async () => {
  const { WebServer } = await importDist('adapters', 'web', 'server.js');
  const tmp = tempProject('stall');
  try {
    writeStalledSlice(tmp, 'budget-1', 'budget_exhausted', {
      class: 'budget_exhausted',
      spent: 2.5,
      limit: 2,
    });
    writeStalledSlice(tmp, 'halt-1', 'human_halt', {
      class: 'human_halt',
      reason: '门禁反复失败，先停下看现场',
    });
    writeStalledSlice(tmp, 'question-1', 'agent_question', null);

    const server = new WebServer({ port: 0, repoRoot: tmp });
    await server.start();
    try {
      const get = async (p) => {
        const res = await fetch(`${server.url}${p}`, {
          headers: { 'X-Zelto-Token': server.sessionToken },
        });
        assert.equal(res.status, 200, `${p} 应返回 200`);
        return res.json();
      };

      const stalls = await get('/api/stalls');
      const budget = stalls.find((x) => x.id === 'budget-1');
      assert.ok(budget, '预算耗尽的片必须在停机列表里');
      assert.equal(budget.stallLabel, '预算耗尽');
      assert.match(budget.stallSummary, /\$2\.50/);
      assert.ok(budget.stallDetails.some((d) => d.key === '花费'));
      assert.ok(budget.nextStep, '必须有下一步建议');

      const halt = stalls.find((x) => x.id === 'halt-1');
      assert.equal(halt.stallLabel, '人工拉闸');
      assert.equal(halt.stallSummary, '门禁反复失败，先停下看现场');

      const question = stalls.find((x) => x.id === 'question-1');
      assert.equal(question.stallLabel, 'agent 提问');
      assert.ok(question.stallSummary, '没事件也要有兜底原因');
      assert.ok(!question.stallDetails.some((d) => d.key === '花费'), '没事件不许编花费');

      const summary = await get('/api/summary');
      assert.equal(summary.stalledCount, 3);
      const sBudget = summary.stalledSlices.find((x) => x.id === 'budget-1');
      assert.equal(sBudget.stallLabel, '预算耗尽');
      assert.match(sBudget.stallSummary, /\$2\.50/);
    } finally {
      await server.stop();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── AC-08 判定不分叉 ──────────────────────────────────────────────────────

test('AC-08 CLI 与 Web 都调 core/stall/facts.ts（源码审阅）', () => {
  const web = fs.readFileSync(path.join(REPO, 'src', 'adapters', 'web', 'api.ts'), 'utf8');
  const cli = fs.readFileSync(path.join(REPO, 'src', 'cli', 'commands', 'info-help.ts'), 'utf8');
  assert.match(web, /from '\.\.\/\.\.\/core\/stall\/facts\.js'/, 'Web 必须 import core 的 facts');
  assert.match(cli, /stallFacts[,}]/, 'CLI 必须用同一份 stallFacts');
  assert.match(cli, /from '\.\.\/\.\.\/core\/stall\/index\.js'/, 'CLI 从 core/stall 取');
});
