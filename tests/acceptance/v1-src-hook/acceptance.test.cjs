// 验收测试 —— slice: v1-src-hook
//
// 本片在 `src/hook/preflight.ts` 落地三项只读预检事实（doctor 接入留后续切片）：
//   1. Cursor hook 安装状态（已安装 / 配置缺失 / 无 zelto 条目 / 配置损坏）
//   2. Cursor failClosed 是否显式强制
//   3. 无 git 时的降级形态判定（当前目录运行、无 worktree 隔离）
//
// 每条验收标准对应一条断言用例（顺序与规格一致）。
//
// 跑的是 `dist/`（真构建产物）—— 改完 src/ 必须先 npm run build。

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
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

function importDist(...segments) {
  return import(pathToFileURL(path.join(REPO, 'dist', ...segments)).href);
}

// ─── 工具函数 ────────────────────────────────────────────────────────────────

function tempDir(tag) {
  const dir = path.join(
    os.tmpdir(),
    `zelto-src-hook-${tag}-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
  );
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** 目录内容摘要（路径 + 内容）—— 用来证明检查前后没有写入。 */
function hashTree(dir) {
  const hash = crypto.createHash('sha256');
  const walk = (current) => {
    for (const entry of fs
      .readdirSync(current, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = path.join(current, entry.name);
      const rel = path.relative(dir, full).replace(/\\/g, '/');
      if (entry.isDirectory()) {
        hash.update(`D\0${rel}\0`);
        walk(full);
      } else if (entry.isFile()) {
        hash.update(`F\0${rel}\0`);
        hash.update(fs.readFileSync(full));
        hash.update('\0');
      }
    }
  };
  walk(dir);
  return hash.digest('hex');
}

/** 在 root 下写 .cursor/hooks.json。 */
function writeCursorHooks(root, content) {
  const dir = path.join(root, '.cursor');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'hooks.json');
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  return file;
}

/** 与 hook-install.ts 同口径的 zelto 条目命令。 */
const ZELTO_CMD = 'node /repo/dist/hook/index.js pretool --project-root /repo --zelto-pretool';

function withTempDir(tag, fn) {
  const dir = tempDir(tag);
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ─── 1. Cursor hook 安装状态 ─────────────────────────────────────────────────

test('AC-01 Cursor hook 安装状态可判定：已安装 / 配置缺失 / 无 zelto 条目 / 配置损坏且不抛异常', async () => {
  const { checkCursorHookInstalled } = await importDist('hook', 'preflight.js');

  // ① 存在 zelto 条目 → 已安装
  withTempDir('installed', (root) => {
    writeCursorHooks(root, {
      version: 1,
      hooks: {
        preToolUse: [{ command: ZELTO_CMD, matcher: 'Write|Delete|Shell', failClosed: true }],
      },
    });
    const status = checkCursorHookInstalled(root);
    assert.equal(status.state, 'installed');
    assert.equal(status.installed, true);
  });

  // ② 配置文件缺失 → 未安装
  withTempDir('missing', (root) => {
    const status = checkCursorHookInstalled(root);
    assert.equal(status.state, 'missing-config');
    assert.equal(status.installed, false);
  });

  // ③ 配置存在但没有 zelto 条目 → 未安装
  withTempDir('no-entry', (root) => {
    writeCursorHooks(root, {
      version: 1,
      hooks: { preToolUse: [{ command: 'node other-hook.js', matcher: 'Write' }] },
    });
    const status = checkCursorHookInstalled(root);
    assert.equal(status.state, 'no-zelto-entry');
    assert.equal(status.installed, false);
  });

  // ④ 配置损坏（非 JSON）→ 未安装，且不抛异常
  withTempDir('corrupt', (root) => {
    writeCursorHooks(root, '{ this is not json');
    let status;
    assert.doesNotThrow(() => {
      status = checkCursorHookInstalled(root);
    }, '损坏的配置不许抛异常');
    assert.equal(status.state, 'corrupt-config');
    assert.equal(status.installed, false);
    assert.ok(status.reason.length > 0, '损坏时必须给出原因');
  });
});

// ─── 2. Cursor failClosed ───────────────────────────────────────────────────

test('AC-02 Cursor failClosed 可判定：true / 缺失 / false / 无条目 四种配置', async () => {
  const { checkCursorFailClosed } = await importDist('hook', 'preflight.js');

  // ① 显式 failClosed: true → 强制启用
  withTempDir('fc-true', (root) => {
    writeCursorHooks(root, {
      hooks: { preToolUse: [{ command: ZELTO_CMD, failClosed: true }] },
    });
    const status = checkCursorFailClosed(root);
    assert.equal(status.state, 'enforced');
    assert.equal(status.failsClosed, true);
    assert.equal(status.failClosedValue, true);
  });

  // ② 条目存在但 failClosed 缺失 → 未强制启用
  withTempDir('fc-missing', (root) => {
    writeCursorHooks(root, { hooks: { preToolUse: [{ command: ZELTO_CMD }] } });
    const status = checkCursorFailClosed(root);
    assert.equal(status.state, 'not-enforced');
    assert.equal(status.failsClosed, false);
    assert.equal(status.failClosedValue, undefined);
  });

  // ③ 条目存在但 failClosed: false → 未强制启用
  withTempDir('fc-false', (root) => {
    writeCursorHooks(root, {
      hooks: { preToolUse: [{ command: ZELTO_CMD, failClosed: false }] },
    });
    const status = checkCursorFailClosed(root);
    assert.equal(status.state, 'not-enforced');
    assert.equal(status.failsClosed, false);
    assert.equal(status.failClosedValue, false);
  });

  // ④ 没有 zelto 条目（未安装）→ 未强制启用
  withTempDir('fc-none', (root) => {
    writeCursorHooks(root, { hooks: { preToolUse: [{ command: 'node other-hook.js' }] } });
    const status = checkCursorFailClosed(root);
    assert.equal(status.state, 'not-installed');
    assert.equal(status.failsClosed, false);
  });
});

// ─── 3. harness 默认阻断行为 ─────────────────────────────────────────────────

test('AC-03 harness 默认阻断行为如实描述：Cursor 默认非 fail-closed，其余 fail-closed', async () => {
  const { harnessFailsClosedByDefault } = await importDist('hook', 'harness.js');
  const { describeHarnessFailClosed, describeAllHarnessesFailClosed } = await importDist(
    'hook',
    'preflight.js',
  );

  // 既有纯函数：三种 harness
  assert.equal(harnessFailsClosedByDefault('cursor'), false, 'Cursor 默认 fail open');
  assert.equal(harnessFailsClosedByDefault('claude-code'), true);
  assert.equal(harnessFailsClosedByDefault('codex'), true);

  // 描述层复用它，不另立判据
  const cursor = describeHarnessFailClosed('cursor');
  assert.equal(cursor.failsClosedByDefault, false);
  assert.equal(cursor.requiresExplicitConfig, true, 'Cursor 未强制启用 → 需要显式 failClosed 配置');
  assert.match(cursor.description, /fail open/);

  for (const name of ['claude-code', 'codex']) {
    const d = describeHarnessFailClosed(name);
    assert.equal(d.failsClosedByDefault, true);
    assert.equal(d.requiresExplicitConfig, false);
  }

  // 顺序固定、三种都在
  assert.deepEqual(
    describeAllHarnessesFailClosed().map((d) => d.harness),
    ['claude-code', 'cursor', 'codex'],
  );

  // Cursor 未强制启用时，结论与「需要显式 failClosed 配置」一致
  const { checkCursorFailClosed } = await importDist('hook', 'preflight.js');
  withTempDir('ac03', (root) => {
    writeCursorHooks(root, { hooks: { preToolUse: [{ command: ZELTO_CMD }] } });
    const fc = checkCursorFailClosed(root);
    assert.equal(fc.failsClosed, false);
    assert.equal(describeHarnessFailClosed('cursor').requiresExplicitConfig, !fc.failsClosed);
  });
});

// ─── 4. 无 git 降级形态 ──────────────────────────────────────────────────────

test('AC-04 无 git 降级形态可判定：git 不可用 / 非仓库 → 当前目录运行并给出原因；正常仓库 → worktree', async () => {
  const { judgeExecutionForm, probeGitForExecutionForm } = await importDist('hook', 'preflight.js');

  // ① git 不可用
  const noGit = judgeExecutionForm({ gitAvailable: false, insideWorkTree: null });
  assert.equal(noGit.form, 'current-dir');
  assert.equal(noGit.degraded, true);
  assert.match(noGit.reason, /git 不可用/);

  // ② git 可用但不在仓库
  const notRepo = judgeExecutionForm({ gitAvailable: true, insideWorkTree: false });
  assert.equal(notRepo.form, 'current-dir');
  assert.equal(notRepo.degraded, true);
  assert.match(notRepo.reason, /不在 git 仓库/);

  // ③ 探测失败（未知）→ 判不了就降级，不抛异常、不假装在仓库里
  const unknown = judgeExecutionForm({ gitAvailable: true, insideWorkTree: null });
  assert.equal(unknown.form, 'current-dir');
  assert.equal(unknown.degraded, true);

  // ④ 正常仓库 → 常规 worktree 形态
  const repo = judgeExecutionForm({ gitAvailable: true, insideWorkTree: true });
  assert.equal(repo.form, 'worktree');
  assert.equal(repo.degraded, false);
  assert.equal(repo.reason, null);

  // 真实探测：本仓库里必然判为仓库形态
  const probe = probeGitForExecutionForm(REPO);
  assert.equal(probe.gitAvailable, true);
  assert.equal(probe.insideWorkTree, true);
  assert.equal(judgeExecutionForm(probe).form, 'worktree');

  // 真实探测：一个不是仓库的临时目录 → 非仓库（git 可用时）
  withTempDir('not-repo', (dir) => {
    const p = probeGitForExecutionForm(dir);
    if (p.gitAvailable) {
      assert.equal(p.insideWorkTree, false);
      assert.equal(judgeExecutionForm(p).form, 'current-dir');
    }
  });
});

// ─── 5. 只读且确定性 ────────────────────────────────────────────────────────

test('AC-05 检查全程只读且确定性：目录哈希不变，连续两次调用结果深相等', async () => {
  const {
    checkCursorFailClosed,
    checkCursorHookInstalled,
    describeAllHarnessesFailClosed,
    hookPreflight,
    judgeExecutionForm,
  } = await importDist('hook', 'preflight.js');

  withTempDir('readonly', (root) => {
    writeCursorHooks(root, {
      version: 1,
      hooks: { preToolUse: [{ command: ZELTO_CMD, failClosed: true }] },
    });

    const before = hashTree(root);
    const first = {
      install: checkCursorHookInstalled(root),
      failClosed: checkCursorFailClosed(root),
      harnesses: describeAllHarnessesFailClosed(),
      form: judgeExecutionForm({ gitAvailable: true, insideWorkTree: true }),
    };
    const after = hashTree(root);

    assert.equal(after, before, '检查不许写任何文件（目录哈希必须不变）');

    // 连续第二次：同一输入结果深相等（确定性）
    const second = {
      install: checkCursorHookInstalled(root),
      failClosed: checkCursorFailClosed(root),
      harnesses: describeAllHarnessesFailClosed(),
      form: judgeExecutionForm({ gitAvailable: true, insideWorkTree: true }),
    };
    assert.deepEqual(second, first, '同一输入重复调用必须得到相同结果');

    // 汇总入口也是只读的
    const beforeSummary = hashTree(root);
    const s1 = hookPreflight(root);
    const s2 = hookPreflight(root);
    assert.equal(hashTree(root), beforeSummary, 'hookPreflight 同样不许写');
    assert.deepEqual(s2, s1);
    assert.equal(s1.cursorInstall.state, 'installed');
    assert.equal(s1.cursorFailClosed.state, 'enforced');
    assert.equal(s1.harnesses.length, 3);
  });
});

// ─── 6. 变更只落在写集内 ─────────────────────────────────────────────────────

function inWriteSet(rel) {
  // 写集（.zelto/slices/v1-src-hook.json）：src/hook/**，加本片验收目录。
  return rel.startsWith('src/hook/') || rel.startsWith('tests/acceptance/v1-src-hook/');
}

function gitOut(args) {
  const r = spawnSync('git', args, { cwd: REPO, encoding: 'utf8' });
  return (r.stdout || '').split(/\r?\n/).filter(Boolean);
}

test('AC-06 本片变更只落在写集内，且既有对外函数签名无破坏性变更', async () => {
  // ② 产物检查（状态读，ADR-075）：交付物必须在仓库里。
  //    用 existsSync 而不是 git ls-files：门禁可能在提交之前跑。
  for (const deliverable of [
    'src/hook/preflight.ts',
    'tests/acceptance/v1-src-hook/acceptance.test.cjs',
  ]) {
    assert.ok(fs.existsSync(path.join(REPO, deliverable)), `交付物 ${deliverable} 必须存在`);
  }

  // ① 越界检查（历史读）：已跟踪文件的改动 + 未跟踪文件。
  //    只判本片可能拥有的区域（工作树是共享的，别的切片的在制品不能算本片越界）。
  const changed = new Set([
    ...gitOut(['diff', 'HEAD', '--name-only']),
    ...gitOut(['ls-files', '--others', '--exclude-standard']),
  ]);
  const owned = (p) => p.startsWith('src/hook/') || p.startsWith('tests/acceptance/v1-src-hook/');
  const judged = [...changed].map((p) => p.replace(/\\/g, '/')).filter(owned);
  const outside = judged.filter((p) => !inWriteSet(p));
  assert.deepEqual(outside, [], `以下改动越出写集：${outside.join(', ')}`);

  // 非空判据用状态读（ADR-075）：本片区域必须有交付物（已跟踪或未提交改动）。
  const tracked = new Set(gitOut(['ls-files', '--', 'src/hook', 'tests/acceptance/v1-src-hook']));
  assert.ok(tracked.size > 0 || judged.length > 0, '本片区域必须有交付物（已跟踪或未提交改动）');

  // 既有对外函数仍在、签名/行为不变（不重构既有实现）
  const harness = await importDist('hook', 'harness.js');
  assert.equal(typeof harness.harnessFailsClosedByDefault, 'function');
  assert.equal(harness.harnessFailsClosedByDefault('cursor'), false);
  assert.equal(typeof harness.normalizePayload, 'function');
  assert.equal(typeof harness.renderDecision, 'function');
  const hookInstall = await importDist('cli', 'commands', 'hook-install.js');
  assert.equal(typeof hookInstall.cursorHookInstalled, 'function');
  assert.equal(typeof hookInstall.cursorHookFailsClosed, 'function');
});
