// slice/v3-promotion-strategy 验收 —— 「仅在盘上」完成片进版本分支
//
// ── 候选验收口径（需求人授权推导，留档待对齐）────────────────────────────
//
// 规格 `specs/slices/v3-promotion-strategy.md` 的验收标准是占位（「需人补齐」）。
// 按需求人指示（ZELTO_QUESTION 答复）：「按规格的 目的/风险与设计上下文推导
// 候选验收口径并实现、写断言；推导出的口径要留档，待需求人补齐需求正文后
// 逐条对齐，不要在确认前宣称验收已定稿。」
//
// 以下 AC-01～AC-09 是本片**候选**验收口径，每条映射到规格的目的/风险：
//
//   AC-01  目的①+风险②③④⑤：完成片的盘上写集进入**归属**版本分支 ——
//          promote.executed 事件上链（promote.executed + 事件序号）、
//          提交树含写集文件且内容与盘上一致、分支推进、提交信息
//          `git show -s --format=%B` 可解析回事件引用与证据哈希、
//          证据哈希可独立复算、校验不依赖 git 跟踪（`.zelto/` 被 gitignore）。
//   AC-02  风险⑤ fail-closed：写集文件在盘上缺失 → 拒绝推广，不写事件、不动分支。
//   AC-03  目的①：非完成片（非 completed）→ 拒绝推广。
//   AC-04  目的①：无版本归属且无显式 --target → 拒绝推广，提示指定版本分支。
//   AC-05  目的①：显式 --target 覆盖归属解析。
//   AC-06  目的①：目标分支不存在 → 拒绝推广。
//   AC-07  风险⑤+写集边界：glob 写集内、基点树里有、盘上已删的文件 →
//          推广提交如实移除（提交树反映最终写集）。
//   AC-08  风险④：提交信息固定键值格式 build/parse roundtrip；坏信息解析为 null。
//   AC-09  目的②：promote-slice 命令文件存在、自注册，端到端可用。
//
// ── 为什么用「自建临时项目」而不是仓库里的本地状态 ────────────────────────
//
// 与 audit-export 同一条纪律：`.zelto/` 在 `.gitignore` 里，干净检出与 CI 上
// 根本不存在可依赖的本地事件。判据不该依赖**未入库的本地状态**。所以这里在
// 临时目录里自建 git 仓库 + 版本计划 + 切片状态 + 盘上写集文件，让 promote
// 策略核心去跑，断言只依赖被测逻辑。
//
// ── 为什么直接调 core 而不是 `runCli` ─────────────────────────────────────
//
// 命令注册点 `src/cli/commands/index.ts`（静态导入清单）与
// `src/cli/commands/catalog.ts`（mcp/notify/policy-pack 的注册点）都不在
// 本片写集里 —— promote-slice 命令**无法从命令清单被调起**。这是本片已知的
// 合并期人工步骤（把 `import './promote-slice.js'` 加进注册清单）。
// 所以主要断言调 `dist/core/promotion/promote.js` 的策略核心（交付物的主体），
// AC-09 用子进程 require 命令文件验证「自注册 + 端到端」。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync, execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..', '..');

// 门禁②在 worktree 里跑（cwd = worktree）—— 向上查找到含 dist/cli/index.js
// 的目录（C3：纯路径探测）。构建后 worktree 自带 dist，所以通常就是本目录。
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
const PROMOTE_DIST = path.join(REPO, 'dist', 'core', 'promotion', 'promote.js');
const COMMIT_MSG_DIST = path.join(REPO, 'dist', 'core', 'promotion', 'commit-message.js');
const CHAIN_DIST = path.join(REPO, 'dist', 'core', 'events', 'chain.js');
const STREAM_DIST = path.join(REPO, 'dist', 'core', 'events', 'stream.js');
const STORE_DIST = path.join(REPO, 'dist', 'core', 'slice', 'store.js');

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');

/** 所有 git 调用带上身份与关闭系统配置，避免环境干扰。 */
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Zelto Test',
  GIT_AUTHOR_EMAIL: 'test@zelto.local',
  GIT_COMMITTER_NAME: 'Zelto Test',
  GIT_COMMITTER_EMAIL: 'test@zelto.local',
  GIT_CONFIG_NOSYSTEM: '1',
};

function git(args, cwd) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(' ')} 失败（${r.status}）：${r.stderr || r.stdout}`);
  }
  return String(r.stdout || '').trim();
}

/** 逐字节版本 —— 用于比对 blob 内容（git show 原样输出，不去尾）。 */
function gitRaw(args, cwd) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(' ')} 失败（${r.status}）：${r.stderr || r.stdout}`);
  }
  return String(r.stdout || '');
}

const DEFAULT_WRITE_FILES = {
  'src/core/promotion/promote.ts': 'export const promote = true;\n',
  'src/core/promotion/evidence.ts': 'export const evidence = true;\n',
};

/**
 * 建一个验收项目：
 *
 *   git 仓库（默认分支 main，init 提交含 .gitignore/README/可选 baseFiles）
 *   版本分支 version/v1（+ 可选 extraBranches）
 *   切片 s1（.zelto/slices/s1.json，状态可配）
 *   版本计划（.zelto/versions/，s1 可配是否在其中）
 *   先导事件（events.jsonl 里一条合法链事件，runSeq 1）
 *   盘上写集文件（.zelto/worktrees/s1/ 下，gitignore 之外 → 未被 git 跟踪）
 */
function buildPromoteProject(opts = {}) {
  const {
    state = 'completed',
    writes = ['src/core/promotion/**'],
    withPlan = true,
    sliceInPlan = true,
    extraBranches = [],
    files = DEFAULT_WRITE_FILES,
    baseFiles = {},
    withPriorEvent = true,
  } = opts;

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zelto-promote-'));
  const sliceId = 's1';

  git(['init', '-b', 'main'], root);
  fs.writeFileSync(path.join(root, '.gitignore'), '.zelto/\nnode_modules/\n', 'utf8');
  fs.writeFileSync(path.join(root, 'README.md'), 'project\n', 'utf8');
  for (const [rel, content] of Object.entries(baseFiles)) {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content, 'utf8');
  }
  git(['add', '-A'], root);
  git(['commit', '-m', 'init'], root);
  git(['branch', 'version/v1'], root);
  for (const b of extraBranches) git(['branch', b], root);

  const slicesDir = path.join(root, '.zelto', 'slices');
  fs.mkdirSync(slicesDir, { recursive: true });
  const slice = {
    id: sliceId,
    title: 'Test slice',
    state,
    spec: {
      path: 'specs/slices/s1.md',
      frozenHash: 'sha256:abc',
      frozenAt: '2026-01-01T00:00:00.000Z',
      boundaryHash: null,
      acceptanceDigest: null,
      acceptanceDigestAt: null,
    },
    acceptance: { dir: 'tests/acceptance/s1/', oracleSrc: null },
    baseCommit: null,
    drift: { detected: false, reason: null, at: null },
    trace: { requirements: [], contracts: [], tests: [] },
    traceWaiver: null,
    baseline: false,
    writes,
    runs: [],
    clarifyRounds: 0,
    stall: { class: null, autoResolved: 0, gateRetries: 0 },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  fs.writeFileSync(path.join(slicesDir, 's1.json'), JSON.stringify(slice, null, 2), 'utf8');

  if (withPlan) {
    const versionsDir = path.join(root, '.zelto', 'versions');
    fs.mkdirSync(versionsDir, { recursive: true });
    fs.writeFileSync(
      path.join(versionsDir, 'plan-test.json'),
      JSON.stringify(
        {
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
              slices: sliceInPlan
                ? [{ id: 's1', module: 'm', title: 't', writes: [], specPath: '' }]
                : [],
            },
          ],
        },
        null,
        2,
      ),
      'utf8',
    );
  }

  // 先导事件（合法链，runSeq 1）—— 让 promote.executed 必须续链而不是当创世事件。
  const eventsDir = path.join(root, '.zelto', 'events');
  if (withPriorEvent) {
    const { appendChainedEvent, eventFilePath } = require(CHAIN_DIST);
    appendChainedEvent({
      eventFile: eventFilePath(eventsDir, sliceId),
      slice: sliceId,
      type: 'slice.state.changed',
      actor: 'human',
      payload: { from: 'draft', to: 'completed' },
    });
  }

  // 盘上写集文件（在切片的隔离 worktree 里 —— 与真实流程一致）。
  const worktree = path.join(root, '.zelto', 'worktrees', sliceId);
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(worktree, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content, 'utf8');
  }

  return { root, sliceId, worktree, eventsDir, files, tracked: Object.keys(baseFiles) };
}

/** 在临时项目上跑 promote 策略核心（直接调 core，不经 CLI）。 */
async function promote(root, options) {
  const { promoteSlice } = require(PROMOTE_DIST);
  const { SliceStore } = require(STORE_DIST);
  const { EventStream } = require(STREAM_DIST);
  const eventsDir = path.join(root, '.zelto', 'events');
  return promoteSlice(
    {
      repoRoot: root,
      store: new SliceStore(path.join(root, '.zelto', 'slices')),
      events: new EventStream(eventsDir),
      eventsDir,
      actor: 'human',
      via: 'test',
    },
    's1',
    options,
  );
}

function branchTip(root, branch) {
  return git(['rev-parse', branch], root);
}

// ─── AC-01 盘上写集进归属版本分支 ─────────────────────────────────────────

test('AC-01 完成片的盘上写集进入归属版本分支：事件上链、提交可解析、分支推进、不依赖 git 跟踪', async () => {
  const { root, sliceId, worktree, eventsDir, files } = buildPromoteProject();
  try {
    // 写集文件在 .zelto/（被 gitignore）—— 证明「校验不依赖 git 跟踪」（风险⑤）
    const tracked = git(['ls-files'], root).split('\n').filter(Boolean);
    for (const rel of Object.keys(files)) {
      assert.ok(!tracked.includes(rel), `${rel} 不应被 git 跟踪`);
    }

    const beforeTip = branchTip(root, 'version/v1');
    const outcome = await promote(root, {});
    assert.equal(outcome.ok, true, outcome.reason);
    const facts = outcome.facts;
    assert.equal(facts.sliceId, sliceId);
    assert.equal(facts.branch, 'version/v1');
    assert.equal(facts.eventLabel, 'version/v1');
    assert.match(facts.eventRef, /^s1#\d+$/);

    // ── 事件链：先导事件 + promote.executed，链校验 ok（风险②③的事件布局）
    const { EventStream } = require(STREAM_DIST);
    const stream = new EventStream(eventsDir);
    const chain = await stream.read(sliceId);
    assert.equal(chain.length, 2, '先导事件 + promote.executed');
    const last = chain[chain.length - 1];
    assert.equal(last.type, 'promote.executed');
    assert.equal(last.runSeq, 2, 'promote.executed 必须续链（runSeq 2）');
    const verdict = await stream.verifyChain(sliceId);
    assert.equal(verdict.status, 'ok');
    assert.deepEqual(last.payload, {
      sliceId,
      target: 'version/v1',
      branch: 'version/v1',
      evidenceHash: facts.evidenceHash,
      artifacts: facts.artifacts,
      via: 'test',
    });

    // ── 证据哈希可独立复算（风险⑤：内容哈希）
    const { stableStringify } = require(CHAIN_DIST);
    const manifest = {};
    for (const rel of facts.artifacts) {
      manifest[rel] = sha256Hex(fs.readFileSync(path.join(worktree, rel)));
    }
    assert.equal(facts.evidenceHash, `sha256:${sha256Hex(stableStringify(manifest))}`);

    // ── 提交在版本分支上且推进分支
    assert.equal(facts.commit, branchTip(root, 'version/v1'), '分支 tip 必须推进到新提交');
    assert.notEqual(facts.commit, beforeTip, '分支必须前进');

    // ── 提交树含写集文件，内容与盘上一致
    const tree = git(['ls-tree', '-r', '--name-only', facts.commit], root).split('\n');
    for (const rel of facts.artifacts) {
      assert.ok(tree.includes(rel), `${rel} 应在提交树上`);
    }
    for (const rel of facts.artifacts) {
      const atCommit = gitRaw(['show', `${facts.commit}:${rel}`], root);
      assert.equal(
        atCommit,
        fs.readFileSync(path.join(worktree, rel), 'utf8'),
        `${rel} 内容必须与盘上一致`,
      );
    }

    // ── 提交信息固定键值可解析（风险④：git show -s --format=%B 自测）
    const { parsePromoteMessage } = require(COMMIT_MSG_DIST);
    const message = git(['show', '-s', '--format=%B', facts.commit], root);
    assert.deepEqual(parsePromoteMessage(message), {
      sliceId,
      eventRef: facts.eventRef,
      evidenceHash: facts.evidenceHash,
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ─── AC-02 写集缺失 → 拒绝（fail closed）───────────────────────────────────

test('AC-02 写集文件在盘上缺失 → 拒绝推广：不写事件、不动分支', async () => {
  const files = {
    'src/core/promotion/promote.ts': 'export const promote = true;\n',
    // evidence.ts 故意不给 —— 写集里有但盘上缺失
  };
  const writes = ['src/core/promotion/promote.ts', 'src/core/promotion/evidence.ts'];
  const { root, sliceId } = buildPromoteProject({ writes, files });
  try {
    const beforeTip = branchTip(root, 'version/v1');
    const beforeHash = sha256Hex(
      fs.readFileSync(path.join(root, '.zelto', 'events', sliceId, 'events.jsonl'), 'utf8'),
    );

    const outcome = await promote(root, {});
    assert.equal(outcome.ok, false, '写集缺失必须拒绝推广');
    assert.match(outcome.reason, /缺失/);

    assert.equal(branchTip(root, 'version/v1'), beforeTip, '分支不得推进');
    assert.equal(
      sha256Hex(
        fs.readFileSync(path.join(root, '.zelto', 'events', sliceId, 'events.jsonl'), 'utf8'),
      ),
      beforeHash,
      '事件流不得新增任何事件',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ─── AC-03 非完成片 → 拒绝 ─────────────────────────────────────────────────

test('AC-03 非完成片（非 completed）→ 拒绝推广', async () => {
  const { root } = buildPromoteProject({ state: 'frozen' });
  try {
    const beforeTip = branchTip(root, 'version/v1');
    const outcome = await promote(root, {});
    assert.equal(outcome.ok, false);
    assert.match(outcome.reason, /completed/);
    assert.equal(branchTip(root, 'version/v1'), beforeTip, '分支不得推进');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ─── AC-04 无归属且无显式目标 → 拒绝并提示 ─────────────────────────────────

test('AC-04 无版本归属且无显式 --target → 拒绝推广，提示指定版本分支', async () => {
  const { root } = buildPromoteProject({ withPlan: false });
  try {
    const beforeTip = branchTip(root, 'version/v1');
    const outcome = await promote(root, {});
    assert.equal(outcome.ok, false);
    // 提示在 details 里：无归属、无显式目标 → 请用 --target 指定
    assert.match(outcome.details.join(' '), /--target/);
    assert.equal(branchTip(root, 'version/v1'), beforeTip, '分支不得推进');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ─── AC-05 显式 --target 覆盖归属 ─────────────────────────────────────────

test('AC-05 显式 --target 覆盖归属解析：落到指定分支，归属分支不动', async () => {
  const { root } = buildPromoteProject({ extraBranches: ['version/v2'] });
  try {
    const v1Before = branchTip(root, 'version/v1');
    const outcome = await promote(root, { target: 'version/v2' });
    assert.equal(outcome.ok, true, outcome.reason);
    const facts = outcome.facts;
    assert.equal(facts.branch, 'version/v2');
    assert.equal(facts.eventLabel, 'version/v2');
    assert.equal(branchTip(root, 'version/v2'), facts.commit, 'v2 分支推进到新提交');
    assert.equal(branchTip(root, 'version/v1'), v1Before, '归属分支 v1 不得被动');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ─── AC-06 目标分支不存在 → 拒绝 ──────────────────────────────────────────

test('AC-06 目标分支不存在 → 拒绝推广', async () => {
  const { root } = buildPromoteProject();
  try {
    const beforeTip = branchTip(root, 'version/v1');
    const outcome = await promote(root, { target: 'version/ghost' });
    assert.equal(outcome.ok, false);
    assert.match(outcome.reason, /不存在/);
    assert.equal(branchTip(root, 'version/v1'), beforeTip, '分支不得推进');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ─── AC-07 glob 写集内的删除如实反映 ───────────────────────────────────────

test('AC-07 glob 写集内、基点树里有、盘上已删的文件 → 推广提交如实移除', async () => {
  // 基点树里 track 了 src/core/promotion/old.ts（init 提交），写集是 glob，
  // 盘上 worktree 只有 promote.ts（old.ts 被删了）→ 推广后 old.ts 不得留在分支树里。
  const baseFiles = { 'src/core/promotion/old.ts': 'export const old = true;\n' };
  const files = { 'src/core/promotion/promote.ts': 'export const promote = true;\n' };
  const { root } = buildPromoteProject({ baseFiles, files });
  try {
    const outcome = await promote(root, {});
    assert.equal(outcome.ok, true, outcome.reason);
    const facts = outcome.facts;
    const tree = git(['ls-tree', '-r', '--name-only', facts.commit], root).split('\n');
    assert.ok(tree.includes('src/core/promotion/promote.ts'), '存活的写集文件必须保留');
    assert.ok(!tree.includes('src/core/promotion/old.ts'), '盘上已删的写集文件必须移除');
    const branchTree = git(['ls-tree', '-r', '--name-only', 'version/v1'], root).split('\n');
    assert.ok(!branchTree.includes('src/core/promotion/old.ts'), '分支树上也不得有已删文件');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ─── AC-08 提交信息固定键值格式 roundtrip ──────────────────────────────────

test('AC-08 提交信息固定键值格式：build → parse roundtrip；坏信息解析为 null', () => {
  const { buildPromoteMessage, parsePromoteMessage, eventRef, parseEventRef } = require(
    COMMIT_MSG_DIST,
  );
  const ref = eventRef('s1', 2);
  assert.equal(ref, 's1#2');
  assert.deepEqual(parseEventRef(ref), { streamId: 's1', runSeq: 2 });
  assert.equal(parseEventRef('s1#2#3'), null, '多段 # 的引用必须拒绝');
  assert.equal(parseEventRef('nope'), null);

  const evidenceHash = `sha256:${'a'.repeat(64)}`;
  const message = buildPromoteMessage({ sliceId: 's1', eventRef: ref, evidenceHash });
  assert.deepEqual(parsePromoteMessage(message), { sliceId: 's1', eventRef: ref, evidenceHash });
  assert.equal(parsePromoteMessage('没有键的提交信息'), null);
  assert.equal(
    parsePromoteMessage(`Promote slice s1\n\nEvidence-Hash: ${evidenceHash}`),
    null,
    '缺 Event-Ref 必须解析失败',
  );
});

// ─── AC-09 promote-slice 命令：自注册 + 端到端 ─────────────────────────────

test('AC-09 promote-slice 命令文件自注册，端到端把盘上写集推进版本分支', async () => {
  // 产品形态：命令文件存在、按仓库惯例 self-register。
  const src = fs.readFileSync(
    path.join(REPO, 'src', 'cli', 'commands', 'promote-slice.ts'),
    'utf8',
  );
  assert.match(src, /register\('promote-slice'/);

  const { root } = buildPromoteProject();
  try {
    const sharedDist = path.join(REPO, 'dist', 'cli', 'commands', 'shared.js');
    const cmdDist = path.join(REPO, 'dist', 'cli', 'commands', 'promote-slice.js');
    assert.ok(fs.existsSync(cmdDist), '构建产物里必须有 promote-slice.js');

    // 子进程隔离：cwd = 临时项目根，require 命令文件后直接调 handler。
    const script = `
      const shared = require(process.argv[1]);
      require(process.argv[2]);
      const fn = shared.commands['promote-slice'];
      if (typeof fn !== 'function') { console.error('promote-slice 未注册'); process.exit(9); }
      fn(['s1', '--target', 'version/v1', '--json']).then(
        (code) => process.exit(code),
        (err) => { console.error(err && err.stack ? err.stack : err); process.exit(10); },
      );
    `;
    let out;
    try {
      out = execFileSync(process.execPath, ['-e', script, sharedDist, cmdDist], {
        cwd: root,
        encoding: 'utf8',
        env: GIT_ENV,
        timeout: 60_000,
      });
    } catch (e) {
      assert.fail(`promote-slice 子进程失败：${e.stderr || e.message}`);
    }
    const doc = JSON.parse(out);
    assert.equal(doc.ok, true, out);
    assert.equal(doc.sliceId, 's1');
    assert.equal(doc.branch, 'version/v1');
    assert.match(doc.eventRef, /^s1#\d+$/);
    assert.equal(branchTip(root, 'version/v1'), doc.commit, '命令必须真的推进版本分支');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
