// 验收测试 —— v3-run-preflight-guard：起跑前预检（冻结基线 + 架构护栏提前失败）
//
// 真断言，无 todo/skip。门禁②会识别「没有一条用例真正跑起来」的验收文件并判
// failed —— 所以这里每条都是实断言，且每个 AC 编号都出现在用例名里。
//
// 跑的是 `dist/` 里编译后的同一份代码（`pnpm test` 会先构建）；
// 判定模块在 core/lifecycle —— CLI 与 Web 复用同一份（R5）。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const DIST = path.join(ROOT, 'dist');

const { SliceStore } = require(path.join(DIST, 'core', 'slice', 'store.js'));
const { EventStream } = require(path.join(DIST, 'core', 'events', 'stream.js'));
const { hashContent } = require(path.join(DIST, 'core', 'io', 'atomic-write.js'));
const { computeBoundaryHash, freezeSlice } = require(
  path.join(DIST, 'core', 'lifecycle', 'freeze.js'),
);
const { checkFrozenBaseline, runGate } = require(path.join(DIST, 'core', 'lifecycle', 'gate.js'));
const { runPreflight } = require(path.join(DIST, 'core', 'lifecycle', 'preflight.js'));
const { runPreflight: barrelRunPreflight } = require(
  path.join(DIST, 'core', 'lifecycle', 'index.js'),
);

const SPEC_V1 = '# 规格 v1\n冻结时的内容。\n';
const SPEC_V2 = '# 规格 v2\n冻结后被改了。\n';

/** 造一个临时**非 git** 仓库（预检 / 门禁的判定目录）。 */
function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zelto-acc-preflight-'));
  fs.mkdirSync(path.join(dir, '.zelto', 'slices'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.zelto', 'events'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'specs', 'slices'), { recursive: true });
  return {
    dir,
    store: new SliceStore(path.join(dir, '.zelto', 'slices')),
    events: new EventStream(path.join(dir, '.zelto', 'events')),
  };
}

/** 一片 frozen 切片并落盘（规格/路径都用相对仓库根的形式）。 */
async function frozenSlice(repo, id, opts = {}) {
  const specContent = opts.specContent ?? SPEC_V1;
  fs.writeFileSync(path.join(repo.dir, 'specs', 'slices', `${id}.md`), specContent, 'utf-8');
  const s = repo.store.create(id, 'preflight');
  s.state = 'frozen';
  s.writes = opts.writes ?? ['src/a.ts'];
  s.spec.path = `specs/slices/${id}.md`;
  s.spec.frozenHash = hashContent(specContent);
  s.spec.frozenAt = new Date().toISOString();
  s.spec.boundaryHash = computeBoundaryHash(s);
  await repo.store.write(s);
  return s;
}

/** 一份已确认的设计 + 真实代码：hook 模块 import 了 core，但设计里没声明这条依赖。 */
function writeDesign(repo, id) {
  fs.mkdirSync(path.join(repo.dir, '.zelto', 'design'), { recursive: true });
  fs.writeFileSync(
    path.join(repo.dir, '.zelto', 'design', `${id}.json`),
    JSON.stringify(
      {
        id,
        requirementId: 'req-preflight',
        title: '起跑前预检测试设计',
        body: '',
        modules: [
          { name: 'hook', description: '', filePatterns: ['src/hook/**'], dependencies: [] },
          { name: 'core', description: '', filePatterns: ['src/core/**'], dependencies: [] },
        ],
        status: 'confirmed',
        supersedes: null,
        createdAt: new Date().toISOString(),
        confirmedAt: new Date().toISOString(),
      },
      null,
      2,
    ),
    'utf-8',
  );
  fs.mkdirSync(path.join(repo.dir, 'src', 'hook'), { recursive: true });
  fs.mkdirSync(path.join(repo.dir, 'src', 'core'), { recursive: true });
  fs.writeFileSync(
    path.join(repo.dir, 'src', 'hook', 'index.ts'),
    "import { x } from '../core';\n",
    'utf-8',
  );
  fs.writeFileSync(
    path.join(repo.dir, 'src', 'core', 'index.ts'),
    'export const x = 1;\n',
    'utf-8',
  );
}

function gateConfig(repo) {
  return {
    commands: [{ name: 'noop', run: 'node -e ""' }],
    timeoutSec: 30,
    retryMax: 0,
    gateRoot: repo.dir,
    requestSign: false,
  };
}

test('AC-01 起跑前拦截冻结基线漂移：预检失败、状态仍 frozen、消息含漂移与归因', async () => {
  const repo = makeRepo();
  try {
    await frozenSlice(repo, 'drift-a');
    fs.writeFileSync(path.join(repo.dir, 'specs', 'slices', 'drift-a.md'), SPEC_V2, 'utf-8');

    const out = await runPreflight({ repoRoot: repo.dir, store: repo.store }, 'drift-a');
    assert.equal(out.ok, false);
    assert.ok(out.blockedBy.includes('frozen-baseline'));
    // R2：只说「哈希对不上」这个事实 + 归因结果（非 git 目录 → 查不到）。
    assert.ok(out.issues.some((i) => i.includes('规格内容与冻结基线不一致')));
    assert.ok(
      out.issues.some((i) => i.includes('查不到')),
      `归因应说明查不到改动记录，实际：${JSON.stringify(out.issues)}`,
    );
    const after = await repo.store.read('drift-a');
    assert.equal(after.state, 'frozen', '预检失败不得改状态');
  } finally {
    fs.rmSync(repo.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('AC-01 R1 接线：run 命令的 runPreflight 调用在 startRun 之前', () => {
  const coreSlice = fs.readFileSync(
    path.join(ROOT, 'src', 'cli', 'commands', 'core-slice.ts'),
    'utf-8',
  );
  const preflightIdx = coreSlice.indexOf(
    'await runPreflight({ repoRoot: process.cwd(), store }, id)',
  );
  const startRunIdx = coreSlice.indexOf('await scheduler.startRun(id);', preflightIdx);
  assert.ok(preflightIdx !== -1, 'run 命令必须调用 runPreflight');
  assert.ok(startRunIdx > preflightIdx, '预检必须在 startRun 之前完成');
  assert.ok(coreSlice.includes('sched.blocked'), '预检失败要写 sched.blocked 事件留痕');
});

test('AC-02 起跑前拦截架构护栏 deny：from → to、detail 与 design patch 修复提示', async () => {
  const repo = makeRepo();
  try {
    writeDesign(repo, 'dsg-preflight');
    await frozenSlice(repo, 'arch-guard', { writes: ['src/hook/**'] });

    const out = await runPreflight({ repoRoot: repo.dir, store: repo.store }, 'arch-guard');
    assert.equal(out.ok, false);
    assert.ok(out.blockedBy.includes('arch-guard'));
    const issue = out.issues[0] ?? '';
    // R3：失败信息包含每条相关偏离的 from / to / detail，并给出可执行的修复提示。
    assert.ok(issue.includes('hook'), issue);
    assert.ok(issue.includes('core'), issue);
    assert.ok(issue.includes('→'), issue);
    assert.ok(issue.includes('design patch'), issue);
    assert.ok(issue.includes('--module hook --dep core'), issue);
  } finally {
    fs.rmSync(repo.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('AC-03 无漂移无偏离时预检放行：ok、切片文件字节不变、不产生事件', async () => {
  const repo = makeRepo();
  try {
    await frozenSlice(repo, 'clean');
    const sliceFile = path.join(repo.dir, '.zelto', 'slices', 'clean.json');
    const beforeBytes = fs.readFileSync(sliceFile);
    const eventsBefore = await repo.events.read('clean').catch(() => []);

    const out = await runPreflight({ repoRoot: repo.dir, store: repo.store }, 'clean');
    assert.equal(out.ok, true, out.issues.join('；'));
    assert.deepEqual(out.blockedBy, []);
    assert.deepEqual(out.issues, []);
    assert.deepEqual(fs.readFileSync(sliceFile), beforeBytes, '切片文件字节不得变化');
    assert.equal(
      (await repo.events.read('clean').catch(() => [])).length,
      eventsBefore.length,
      '预检不得产生额外事件',
    );
  } finally {
    fs.rmSync(repo.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('AC-04 与 gate 判定同源：同一漂移切片逐条相同，index 桶导出同一实现', async () => {
  const repo = makeRepo();
  try {
    await frozenSlice(repo, 'same-source');
    fs.writeFileSync(path.join(repo.dir, 'specs', 'slices', 'same-source.md'), SPEC_V2, 'utf-8');

    const pre = await runPreflight({ repoRoot: repo.dir, store: repo.store }, 'same-source');
    const gate = await runGate(
      { repoRoot: repo.dir, store: repo.store, events: repo.events, actor: 'cli', via: 'cli' },
      'same-source',
      gateConfig(repo),
      { dryRun: true },
    );
    assert.equal(pre.ok, false);
    assert.equal(gate.ok, false);
    const gateIssues = gate.facts?.issues ?? [];
    assert.deepEqual(pre.issues, gateIssues, '预检与 gate 的漂移条目必须逐条相同（同一函数）');
    assert.equal(barrelRunPreflight, runPreflight, 'CLI/Web 共享同一份预检（index 桶）');
    // 预检直接复用 gate 的 checkFrozenBaseline —— 不复制判定。
    const slice = repo.store.create('export-check', 'e2e');
    slice.state = 'frozen';
    slice.writes = ['src/a.ts'];
    assert.deepEqual(checkFrozenBaseline(slice, repo.dir), [], '无锚点的老切片无漂移可判');
  } finally {
    fs.rmSync(repo.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('AC-05 refreeze 输出归因证据：提交可查时说「有据可查」，无记录时说「查不到」', async () => {
  const T_INIT = '2026-01-01T00:00:00Z';
  const T_FROZEN = '2026-01-01T01:00:00Z';
  const T_CHANGE = '2026-01-01T02:00:00Z';
  const spec = (v) => `# Slice refreeze (${v})\n\n## 范围\n\n- src/a.ts\n`;
  const cleanups = [];

  // 情形一：git 仓，冻结后提交改过规格 → committed（有据可查）。
  const gitRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'zelto-acc-preflight-git-'));
  cleanups.push(gitRepo);
  fs.mkdirSync(path.join(gitRepo, 'specs', 'slices'), { recursive: true });
  fs.mkdirSync(path.join(gitRepo, '.zelto', 'slices'), { recursive: true });
  fs.mkdirSync(path.join(gitRepo, '.zelto', 'events'), { recursive: true });
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: gitRepo,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  git('init');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'zelto test');
  const commitAt = (at, message) => {
    execFileSync('git', ['add', '-A'], { cwd: gitRepo, encoding: 'utf-8' });
    execFileSync('git', ['commit', '-m', message], {
      cwd: gitRepo,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at },
    });
  };
  const specPath = path.join(gitRepo, 'specs', 'slices', 'refreeze.md');
  fs.writeFileSync(specPath, spec('v1'), 'utf-8');
  commitAt(T_INIT, 'init spec v1');
  const store = new SliceStore(path.join(gitRepo, '.zelto', 'slices'));
  const events = new EventStream(path.join(gitRepo, '.zelto', 'events'));
  const s = store.create('refreeze', 'refreeze');
  s.state = 'frozen';
  s.baseline = true;
  s.writes = ['src/a.ts'];
  s.spec.path = 'specs/slices/refreeze.md';
  s.spec.frozenHash = hashContent(spec('v1'));
  s.spec.frozenAt = T_FROZEN;
  s.spec.boundaryHash = computeBoundaryHash(s);
  await store.write(s);
  fs.writeFileSync(specPath, spec('v2'), 'utf-8');
  commitAt(T_CHANGE, '改规格 v2');

  const out = await freezeSlice(
    { repoRoot: gitRepo, store, events, actor: 'cli', via: 'cli' },
    'refreeze',
    { refreeze: true },
  );
  assert.equal(out.ok, true, out.reason);
  assert.ok(
    out.advisories.some((a) => a.includes('规格漂移归因（重锚前）') && a.includes('有据可查')),
    `refreeze 必须带「有据可查」的归因证据，实际：${JSON.stringify(out.advisories)}`,
  );

  // 情形二：非 git 仓 + 规格漂移 → 查不到改动记录 → 如实说「查不到」。
  const repo = makeRepo();
  cleanups.push(repo.dir);
  const s2 = repo.store.create('refreeze-nogit', 'refreeze');
  s2.state = 'frozen';
  s2.baseline = true;
  s2.writes = ['src/a.ts'];
  s2.spec.path = 'specs/slices/refreeze-nogit.md';
  s2.spec.frozenHash = hashContent(spec('v1'));
  s2.spec.frozenAt = T_FROZEN;
  s2.spec.boundaryHash = computeBoundaryHash(s2);
  await repo.store.write(s2);
  fs.writeFileSync(
    path.join(repo.dir, 'specs', 'slices', 'refreeze-nogit.md'),
    spec('v2'),
    'utf-8',
  );
  const out2 = await freezeSlice(
    { repoRoot: repo.dir, store: repo.store, events: repo.events, actor: 'cli', via: 'cli' },
    'refreeze-nogit',
    { refreeze: true },
  );
  assert.equal(out2.ok, true, out2.reason);
  assert.ok(
    out2.advisories.some((a) => a.includes('规格漂移归因（重锚前）') && a.includes('查不到')),
    `无法归因时要明确说查不到，实际：${JSON.stringify(out2.advisories)}`,
  );

  for (const d of cleanups) {
    fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('AC-06 架构拦截信息含偏离详情：错误含 from/to/detail，facts 含结构化偏离', async () => {
  const repo = makeRepo();
  try {
    writeDesign(repo, 'dsg-gate');
    await frozenSlice(repo, 'gate-arch', { writes: ['src/hook/**'] });

    const out = await runGate(
      { repoRoot: repo.dir, store: repo.store, events: repo.events, actor: 'cli', via: 'cli' },
      'gate-arch',
      gateConfig(repo),
      {},
    );
    assert.equal(out.ok, false);
    assert.equal(out.facts?.code, 'arch_guard_blocked');
    // 错误信息（CLI 打印的就是 reason）必须带出是哪条边 —— 不是只有计数。
    assert.ok(out.reason.includes('hook'), out.reason);
    assert.ok(out.reason.includes('core'), out.reason);
    assert.ok(out.reason.includes('设计里没声明'), out.reason);
    // 逐条偏离 + 修复提示。
    assert.ok(
      out.details.some((d) => d.includes('design patch')),
      JSON.stringify(out.details),
    );
    assert.ok(
      out.details.some((d) => d.includes('src/hook')),
      JSON.stringify(out.details),
    );
    // 结构化偏离供 CLI/Web 渲染。
    const deviations = out.facts?.deviations ?? [];
    assert.equal(deviations.length, 1);
    assert.equal(deviations[0].kind, 'undeclared_dependency');
    assert.equal(deviations[0].from, 'hook');
    assert.equal(deviations[0].to, 'core');
  } finally {
    fs.rmSync(repo.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('AC-07 确定性：同输入连跑两次预检结论逐条相同，判定只读不触网', async () => {
  const repo = makeRepo();
  try {
    await frozenSlice(repo, 'determinism');
    fs.writeFileSync(path.join(repo.dir, 'specs', 'slices', 'determinism.md'), SPEC_V2, 'utf-8');

    const first = await runPreflight({ repoRoot: repo.dir, store: repo.store }, 'determinism');
    const second = await runPreflight({ repoRoot: repo.dir, store: repo.store }, 'determinism');
    assert.deepEqual(first, second, '同输入必得同输出 —— 判定不许抖动');
    // 新增判定不调用模型、不触网（C3）：源码里不许出现 http / fetch / llm 依赖。
    const src = fs.readFileSync(
      path.join(ROOT, 'src', 'core', 'lifecycle', 'preflight.ts'),
      'utf-8',
    );
    assert.ok(!src.includes("from 'node:http'") && !src.includes('fetch('), '预检不得触网');
    assert.ok(!src.includes("from '../llm/"), '预检不得依赖 llm/');
  } finally {
    fs.rmSync(repo.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
