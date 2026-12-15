// v3-hook-cache 验收：本地 hook 预检加速（缓存 / 并行 / 分档）
//
// 对应规格 `specs/slices/v3-hook-cache.md` 的验收标准 AC-01～AC-07。
//
// 纪律：
//   - 跑真实 CLI 产物（dist/hook），验的是进程边界上的行为。
//   - 临时工作区 / 临时 git 仓库自己造、用完删，不依赖未入库的本地状态。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..', '..');
// 门禁②在 worktree 里跑，而 worktree 可能没有 dist/ —— 向上找到含 dist 的主仓。
function findRepoRoot(start) {
  let dir = start;
  for (let i = 0; i < 8; i++) {
    if (fs.existsSync(path.join(dir, 'dist', 'hook', 'precheck.js'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return start;
}
const REPO = findRepoRoot(ROOT);
const PRECHECK = path.join(REPO, 'dist', 'hook', 'precheck.js');
const HOOK = path.join(REPO, 'dist', 'hook', 'index.js');

function loadPrecheck() {
  assert.ok(fs.existsSync(PRECHECK), 'dist/hook/precheck.js 必须已构建（先 npm run build）');
  return require(PRECHECK);
}

/** 临时工作区：projectRoot/repo + worktree/wt（真实 git 仓库）。 */
function tempProject(tag) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `zelto-acc-${tag}-`));
  const projectRoot = path.join(base, 'repo');
  const worktreeRoot = path.join(projectRoot, 'wt');
  fs.mkdirSync(path.join(worktreeRoot, 'src'), { recursive: true });
  fs.mkdirSync(path.join(worktreeRoot, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(projectRoot, '.zelto', 'locks'), { recursive: true });
  fs.writeFileSync(path.join(worktreeRoot, '.gitignore'), '', 'utf-8');
  execFileSync('git', ['init', '-q'], { cwd: worktreeRoot });
  fs.mkdirSync(path.join(projectRoot, 'policy'), { recursive: true });
  fs.copyFileSync(
    path.join(REPO, 'policy', 'policy.yaml'),
    path.join(projectRoot, 'policy', 'policy.yaml'),
  );
  return { base, projectRoot, worktreeRoot };
}

function makeCtx(p, overrides = {}) {
  return {
    projectRoot: p.projectRoot,
    worktreeRoot: p.worktreeRoot,
    sliceId: 'slice-a',
    writes: ['src/**'],
    rules: null,
    policyVersion: 'sha256:acc',
    ...overrides,
  };
}

function runHook(p, filePath) {
  const payload = JSON.stringify({
    tool_name: 'Write',
    tool_input: { file_path: filePath, content: 'x' },
  });
  const r = spawnSync(
    process.execPath,
    [
      HOOK,
      'pretool',
      '--project-root',
      p.projectRoot,
      '--worktree',
      p.worktreeRoot,
      '--slice',
      'slice-a',
      '--harness',
      'claude-code',
    ],
    { input: payload, encoding: 'utf8', timeout: 60000 },
  );
  return { status: r.status, out: (r.stdout || '') + (r.stderr || ''), stdout: r.stdout || '' };
}

function decisionOf(out) {
  const parsed = JSON.parse(out);
  return parsed.hookSpecificOutput.permissionDecision;
}

// ─── AC-01 缓存命中 ───────────────────────────────────────────────────────

test('AC-01 同一输入连续预检两次：第二次命中缓存、不再计算，两次判定一致', async () => {
  const { judgeTargetWithCache, resolvePrecheckCacheDir, createPrecheckStats } = loadPrecheck();
  const p = tempProject('ac01');
  try {
    fs.writeFileSync(path.join(p.worktreeRoot, 'src', 'a.ts'), 'const a = 1;\n');
    const stats = createPrecheckStats();
    const cacheDir = resolvePrecheckCacheDir(p.projectRoot);
    const target = path.join(p.worktreeRoot, 'src', 'a.ts');

    const first = await judgeTargetWithCache(target, makeCtx(p), { cacheDir, stats });
    assert.equal(first.decision, 'allow');
    assert.equal(stats.computed, 1);

    const second = await judgeTargetWithCache(target, makeCtx(p), { cacheDir, stats });
    assert.equal(stats.computed, 1, '第二次不得重复计算');
    assert.equal(stats.hits, 1, '第二次必须命中缓存');
    assert.deepEqual(second, first);
  } finally {
    fs.rmSync(p.base, { recursive: true, force: true });
  }
});

// ─── AC-02 输入变化失效 ───────────────────────────────────────────────────

test('AC-02 写集或目标文件内容变化后缓存失效，按新输入重算', async () => {
  const {
    judgeTargetWithCache,
    resolvePrecheckCacheDir,
    createPrecheckStats,
    createContentHashReader,
  } = loadPrecheck();
  const p = tempProject('ac02');
  try {
    const file = path.join(p.worktreeRoot, 'src', 'a.ts');
    fs.writeFileSync(file, 'const a = 1;\n');
    const stats = createPrecheckStats();
    const cacheDir = resolvePrecheckCacheDir(p.projectRoot);
    const contentHash = createContentHashReader(p.worktreeRoot);

    await judgeTargetWithCache(file, makeCtx(p), { cacheDir, contentHash, stats });
    assert.equal(stats.computed, 1);

    // 写集收窄：同一目标不再在写集内 → 必须重算，且结果反映新输入
    const narrowed = await judgeTargetWithCache(file, makeCtx(p, { writes: ['src/core/**'] }), {
      cacheDir,
      contentHash,
      stats,
    });
    assert.equal(stats.computed, 2, '写集变化后必须重算');
    assert.equal(narrowed.decision, 'deny');

    // 文件内容变化：key 中的内容分量变化 → 必须重算
    fs.writeFileSync(file, 'const a = 2;\n');
    await judgeTargetWithCache(file, makeCtx(p), { cacheDir, contentHash, stats });
    assert.equal(stats.computed, 3, '文件内容变化后必须重算');
  } finally {
    fs.rmSync(p.base, { recursive: true, force: true });
  }
});

// ─── AC-03 结果等价 ──────────────────────────────────────────────────────

test('AC-03 缓存命中与强制不命中两条路径给出完全相同的判定（含理由）', async () => {
  const { judgeTargetWithCache, resolvePrecheckCacheDir, createPrecheckStats } = loadPrecheck();
  const p = tempProject('ac03');
  try {
    fs.writeFileSync(path.join(p.worktreeRoot, 'docs', 'n.md'), 'n');
    const ctx = makeCtx(p, { writes: ['docs/**'] });
    const cacheDir = resolvePrecheckCacheDir(p.projectRoot);
    const target = path.join(p.worktreeRoot, 'docs', 'n.md');

    const warm = createPrecheckStats();
    await judgeTargetWithCache(target, ctx, { cacheDir, stats: warm });
    const hit = await judgeTargetWithCache(target, ctx, { cacheDir, stats: warm });
    assert.equal(warm.hits, 1, '热缓存必须命中');

    const cold = createPrecheckStats();
    const miss = await judgeTargetWithCache(target, ctx, {
      cacheDir,
      useCache: false,
      stats: cold,
    });
    assert.equal(cold.computed, 1);
    assert.deepEqual(hit, miss, '命中与不命中的判定必须完全一致');
  } finally {
    fs.rmSync(p.base, { recursive: true, force: true });
  }
});

// ─── AC-04 安全退化 ──────────────────────────────────────────────────────

test('AC-04 缓存删除或损坏后，预检仍给出正确判定且不抛裸错', async () => {
  const { judgeTargetWithCache, resolvePrecheckCacheDir, buildPrecheckKey, precheckCachePath } =
    loadPrecheck();
  const p = tempProject('ac04');
  try {
    fs.writeFileSync(path.join(p.worktreeRoot, 'src', 'a.ts'), 'a');
    const cacheDir = resolvePrecheckCacheDir(p.projectRoot);
    const ctx = makeCtx(p);
    const target = path.join(p.worktreeRoot, 'src', 'a.ts');

    await judgeTargetWithCache(target, ctx, { cacheDir });
    const key = buildPrecheckKey({
      policyVersion: ctx.policyVersion,
      sliceId: ctx.sliceId,
      writes: ctx.writes,
      worktreeRoot: ctx.worktreeRoot,
      targetRel: 'src/a.ts',
      relatedContentHash: null,
      gitIgnored: false,
      canonicalRel: 'src/a.ts',
    });
    const cacheFile = precheckCachePath(cacheDir, key);
    assert.ok(fs.existsSync(cacheFile), '首次预检应写缓存');

    fs.rmSync(cacheFile);
    const afterDelete = await judgeTargetWithCache(target, ctx, { cacheDir });
    assert.equal(afterDelete.decision, 'allow');

    fs.writeFileSync(cacheFile, 'not json{{{{');
    const afterCorrupt = await judgeTargetWithCache(target, ctx, { cacheDir });
    assert.equal(afterCorrupt.decision, 'allow', '缓存损坏必须静默退化重算');
  } finally {
    fs.rmSync(p.base, { recursive: true, force: true });
  }
});

// ─── AC-05 原子写 ────────────────────────────────────────────────────────

test('AC-05 并发预检后缓存文件是可解析的完整内容，且与判定一致', async () => {
  const { judgeTargetWithCache, resolvePrecheckCacheDir, buildPrecheckKey, readPrecheckVerdict } =
    loadPrecheck();
  const p = tempProject('ac05');
  try {
    fs.writeFileSync(path.join(p.worktreeRoot, 'src', 'a.ts'), 'a');
    const cacheDir = resolvePrecheckCacheDir(p.projectRoot);
    const ctx = makeCtx(p);
    const target = path.join(p.worktreeRoot, 'src', 'a.ts');

    const [v1, v2] = await Promise.all([
      judgeTargetWithCache(target, ctx, { cacheDir }),
      judgeTargetWithCache(target, ctx, { cacheDir }),
    ]);
    assert.deepEqual(v1, v2);

    const key = buildPrecheckKey({
      policyVersion: ctx.policyVersion,
      sliceId: ctx.sliceId,
      writes: ctx.writes,
      worktreeRoot: ctx.worktreeRoot,
      targetRel: 'src/a.ts',
      relatedContentHash: null,
      gitIgnored: false,
      canonicalRel: 'src/a.ts',
    });
    const readBack = readPrecheckVerdict(cacheDir, key);
    assert.ok(readBack !== null, '并发写入后的缓存必须可解析');
    assert.deepEqual(readBack, v1);
  } finally {
    fs.rmSync(p.base, { recursive: true, force: true });
  }
});

// ─── AC-06 并行与串行等价 ─────────────────────────────────────────────────

test('AC-06 多文件并行检查与串行检查的判定完全一致（含拒绝理由集合）', async () => {
  const { precheckTargets, resolvePrecheckCacheDir } = loadPrecheck();
  const p = tempProject('ac06');
  try {
    fs.writeFileSync(path.join(p.worktreeRoot, 'src', 'a.ts'), 'a');
    fs.writeFileSync(path.join(p.worktreeRoot, 'src', 'b.ts'), 'b');
    fs.writeFileSync(path.join(p.worktreeRoot, 'docs', 'c.md'), 'c');
    fs.writeFileSync(path.join(p.worktreeRoot, 'AGENTS.md'), 'd');
    const ctx = makeCtx(p);
    const cacheDir = resolvePrecheckCacheDir(p.projectRoot);
    const targets = ['src/a.ts', 'src/b.ts', 'docs/c.md', 'AGENTS.md'];
    const opts = { cacheDir, useCache: false, tier: 'local' };

    const parallel = await precheckTargets(targets, ctx, { ...opts, parallel: true });
    const serial = await precheckTargets(targets, ctx, { ...opts, parallel: false });

    assert.equal(parallel.decision, 'deny');
    assert.deepEqual(serial, parallel, '并行与串行结果必须完全一致');
    assert.match(parallel.reason, /不在切片/);
    assert.match(parallel.reason, /保护域/);
  } finally {
    fs.rmSync(p.base, { recursive: true, force: true });
  }
});

// ─── AC-07 分档口径 ──────────────────────────────────────────────────────

test('AC-07 本地档只查本次改动文件，CI 档全量扫描，默认档位是完整档', async () => {
  const { precheckTargets, resolvePrecheckCacheDir, collectFullScanFiles, precheckTier } =
    loadPrecheck();
  const p = tempProject('ac07');
  try {
    fs.writeFileSync(path.join(p.worktreeRoot, 'src', 'a.ts'), 'a');
    fs.writeFileSync(path.join(p.worktreeRoot, 'src', 'b.ts'), 'b');
    fs.writeFileSync(path.join(p.worktreeRoot, 'docs', 'c.md'), 'c');
    const ctx = makeCtx(p);
    const cacheDir = resolvePrecheckCacheDir(p.projectRoot);
    const opts = { cacheDir, useCache: false };

    const local = await precheckTargets(['src/a.ts', 'docs/c.md'], ctx, { ...opts, tier: 'local' });
    assert.deepEqual(local.targets, ['src/a.ts', 'docs/c.md'], '本地档只查给出的文件');

    const ci = await precheckTargets(['src/a.ts'], ctx, { ...opts, tier: 'ci' });
    assert.deepEqual(ci.targets, collectFullScanFiles(p.worktreeRoot), 'CI 档必须全量扫描');

    // 默认档位不得把 CI 降成轻量档
    assert.equal(precheckTier(undefined), 'ci');
    assert.equal(precheckTier('garbage'), 'ci');
    assert.equal(precheckTier('local'), 'local');
  } finally {
    fs.rmSync(p.base, { recursive: true, force: true });
  }
});

// ─── 落点：真实 hook 进程 ─────────────────────────────────────────────────

test('AC-01 端到端：真实 pretool 进程对同一写入允许，且写出缓存文件', () => {
  const p = tempProject('e2e');
  try {
    fs.writeFileSync(
      path.join(p.projectRoot, '.zelto', 'locks', 'slice-a.json'),
      JSON.stringify({ sliceId: 'slice-a', writes: ['src/**'] }),
    );
    fs.writeFileSync(path.join(p.worktreeRoot, 'src', 'a.ts'), 'x');

    const first = runHook(p, path.join(p.worktreeRoot, 'src', 'a.ts'));
    assert.equal(first.status, 0, first.out);
    assert.equal(decisionOf(first.stdout), 'allow');

    const cacheDir = path.join(p.projectRoot, '.zelto', 'cache', 'hook');
    assert.ok(fs.existsSync(cacheDir), '真实 hook 路径必须写出缓存');
    assert.ok(fs.readdirSync(cacheDir).length >= 1);
  } finally {
    fs.rmSync(p.base, { recursive: true, force: true });
  }
});
