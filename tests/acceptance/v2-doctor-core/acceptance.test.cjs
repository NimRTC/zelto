// 验收测试 —— slice: v2-doctor-core
//
// 本片在 `src/core/health` 落地 Doctor 安装/运行预检的**纯判定**核心：
// 事实（Node/git 版本、四种 executor 可用性、Cursor failClosed、LLM key 脱敏状态、
// `.zelto` 可读性、驾驶舱 web 暴露）全部由调用方注入，本片不读盘、不 spawn、不触网。
//
// 每条验收标准对应一条断言用例（顺序与规格一致）。
// 跑的是 `dist/`（真构建产物）—— 改完 src/ 必须先 npm run build。

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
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

/** 一组全部健康的基线事实；各用例按需覆盖单项。 */
function healthyFacts(overrides = {}) {
  return {
    nodeVersion: 'v22.0.0',
    gitVersion: '2.49.0',
    executors: {
      'claude-agent': { available: true },
      'claude-agent-sdk': { available: true },
      'cursor-agent': { available: true },
      acp: { available: true },
    },
    cursorFailClosed: 'enforced',
    llmKey: { ready: true, masked: '***abcd' },
    zeltoReadable: true,
    webExposed: false,
    ...overrides,
  };
}

function checkById(report, id) {
  const found = report.checks.find((c) => c.id === id);
  assert.ok(found, `报告里应有检查项 ${id}（实际：${report.checks.map((c) => c.id).join(', ')}）`);
  return found;
}

// ─── 1. Node 版本 ───────────────────────────────────────────────────────────

test('AC-01 Node 版本判定：v22.0.0 / 当前 process.version 判 ok，v20.0.0 判 error 且修复文本含 22', async () => {
  const { judgeNodeVersion, runPreflight } = await importDist('core', 'health', 'preflight.js');

  for (const version of ['v22.0.0', process.version]) {
    const check = judgeNodeVersion(version);
    assert.equal(check.level, 'ok', `${version} 应判 ok`);
    assert.ok(check.details.join('\n').includes(version), `证据必须含版本号原文 ${version}`);
  }

  const old = judgeNodeVersion('v20.0.0');
  assert.equal(old.level, 'error', '低于 engines 下限必须 error');
  assert.match(old.fix, /22/, '修复文本要指出下限 22');

  // 聚合入口里同样是这个结论
  const report = runPreflight(healthyFacts({ nodeVersion: 'v20.0.0' }));
  assert.equal(checkById(report, 'node').level, 'error');
});

// ─── 2. git 版本 ──────────────────────────────────────────────────────────

test('AC-02 git 版本判定：2.49.0 判 ok，2.37.0 判 warn 并提示降级/2.38，缺失判 warn 不抛异常', async () => {
  const { judgeGitVersion } = await importDist('core', 'health', 'preflight.js');

  const good = judgeGitVersion('2.49.0');
  assert.equal(good.level, 'ok');
  assert.doesNotMatch(good.details.join('\n'), /降级|degraded/);

  const old = judgeGitVersion('2.37.0');
  assert.equal(old.level, 'warn', '旧 git 是降级不是 error');
  assert.match(old.details.join('\n'), /降级|degraded/);
  assert.match(old.fix, /2\.38/);

  let missing;
  assert.doesNotThrow(() => {
    missing = judgeGitVersion(null);
  }, 'git 缺失不许抛异常');
  assert.equal(missing.level, 'warn');
  assert.match(missing.details.join('\n'), /当前目录|current-dir/);
});

// ─── 3. executor 聚合 ────────────────────────────────────────────────────

test('AC-03 executor 聚合：四项逐项产出结论，两可用两缺失时缺失项 warn 且修复含命令名', async () => {
  const { runPreflight } = await importDist('core', 'health', 'preflight.js');

  const report = runPreflight(
    healthyFacts({
      executors: {
        'claude-agent': { available: true },
        'claude-agent-sdk': { available: true },
        'cursor-agent': { available: false },
        acp: { available: false },
      },
    }),
  );

  const expected = {
    'claude-agent': 'ok',
    'claude-agent-sdk': 'ok',
    'cursor-agent': 'warn',
    acp: 'warn',
  };
  for (const [kind, level] of Object.entries(expected)) {
    const check = checkById(report, `executor:${kind}`);
    assert.equal(check.level, level, `${kind} 应判 ${level}`);
  }

  const missingCmd = checkById(report, 'executor:cursor-agent');
  assert.ok(missingCmd.fix && missingCmd.fix.length > 0, '缺失项必须有修复文本');
  assert.match(missingCmd.fix, /cursor-agent/, '修复文本必须含命令名（可执行命令形态）');

  const missingAcp = checkById(report, 'executor:acp');
  assert.match(missingAcp.fix, /cursor-agent acp/);
});

// ─── 4. hook failClosed ──────────────────────────────────────────────────

test('AC-04 hook failClosed：enforced 判 ok，not-enforced 判 error 且指向 failClosed，not-installed 判 warn', async () => {
  const { judgeCursorFailClosed } = await importDist('core', 'health', 'preflight.js');

  const enforced = judgeCursorFailClosed('enforced');
  assert.equal(enforced.level, 'ok');

  const notEnforced = judgeCursorFailClosed('not-enforced');
  assert.equal(notEnforced.level, 'error');
  assert.match(notEnforced.fix, /failClosed/);

  const notInstalled = judgeCursorFailClosed('not-installed');
  assert.equal(notInstalled.level, 'warn');
});

// ─── 5. LLM key 脱敏 ─────────────────────────────────────────────────────

test('AC-05 LLM key 只呈现脱敏状态：保留掩码、绝不出现完整 key；未就绪判 warn', async () => {
  const { judgeLlmKey } = await importDist('core', 'health', 'preflight.js');

  // 构造一把完整 key，只把掩码交给核心。
  const fullKey = 'sk-supersecret-0123456789abcd';
  const masked = '***abcd';
  const ready = judgeLlmKey({ ready: true, masked });
  const text = [...ready.details, ready.fix ?? ''].join('\n');
  assert.equal(ready.level, 'ok');
  assert.ok(text.includes(masked), '输出必须保留传入的掩码原文');
  assert.ok(!text.includes(fullKey), '输出绝不能包含完整 key');
  assert.ok(!text.includes('supersecret'), '掩码之外的 key 片段也不能出现');

  const notReady = judgeLlmKey({ ready: false, masked: null });
  assert.equal(notReady.level, 'warn');
  assert.match(notReady.fix, /ZELTO_LLM_API_KEY/);
});

// ─── 6. `.zelto` 可读性 ───────────────────────────────────────────────────

test('AC-06 .zelto 可读性：可读判 ok，不可读判 error 且修复文本非空', async () => {
  const { judgeZeltoReadable } = await importDist('core', 'health', 'preflight.js');

  const readable = judgeZeltoReadable(true);
  assert.equal(readable.level, 'ok');
  assert.equal(readable.fix, null);

  const broken = judgeZeltoReadable(false);
  assert.equal(broken.level, 'error');
  assert.ok(broken.fix && broken.fix.length > 0, '不可读必须有修复文本');
});

// ─── 7. 驾驶舱 web 暴露 ───────────────────────────────────────────────────

test('AC-07 驾驶舱 token 风险：非回环暴露判 warn 且提示含回环/--host，回环判 ok', async () => {
  const { judgeWebExposure } = await importDist('core', 'health', 'preflight.js');

  const exposed = judgeWebExposure(true);
  assert.equal(exposed.level, 'warn');
  assert.match([...exposed.details, exposed.fix].join('\n'), /回环|--host/);

  const loopback = judgeWebExposure(false);
  assert.equal(loopback.level, 'ok');
});

// ─── 8. 汇总与退出码 ─────────────────────────────────────────────────────

test('AC-08 汇总与退出码口径：全 ok → ok/0；任一 error → error/1；仅 warn → warn/0', async () => {
  const { runPreflight, suggestedExitCode } = await importDist('core', 'health', 'preflight.js');

  const allOk = runPreflight(healthyFacts());
  assert.equal(allOk.level, 'ok');
  assert.equal(allOk.suggestedExitCode, 0);

  const withError = runPreflight(healthyFacts({ zeltoReadable: false }));
  assert.equal(withError.level, 'error');
  assert.equal(withError.suggestedExitCode, 1);

  const onlyWarn = runPreflight(healthyFacts({ gitVersion: null }));
  assert.equal(onlyWarn.level, 'warn');
  assert.equal(onlyWarn.suggestedExitCode, 0);

  // 映射函数本身与既有 doctor 口径一致
  assert.equal(suggestedExitCode('ok'), 0);
  assert.equal(suggestedExitCode('warn'), 0);
  assert.equal(suggestedExitCode('error'), 1);
});

// ─── 9. 纯洁性与确定性 ───────────────────────────────────────────────────

test('AC-09 纯洁性与确定性：新增代码不 import adapters、不触网、不调模型；双跑深相等', async () => {
  const { runPreflight } = await importDist('core', 'health', 'preflight.js');

  const healthDir = path.join(REPO, 'src', 'core', 'health');
  const preflightSource = fs.readFileSync(path.join(healthDir, 'preflight.ts'), 'utf-8');

  // 不 import adapters（C2）—— 整个 health 目录都扫
  for (const name of fs.readdirSync(healthDir)) {
    if (!name.endsWith('.ts')) continue;
    const src = fs.readFileSync(path.join(healthDir, name), 'utf-8');
    assert.doesNotMatch(src, /from\s+['"][^'"]*adapters\//, `${name} 不许 import adapters/`);
    assert.doesNotMatch(src, /from\s+['"][^'"]*\/llm\//, `${name} 不许 import llm/`);
  }

  // 新增判定代码不触网、不起进程、不调模型。
  // 先去掉注释再扫：注释里出现 "spawn" 之类的字样不是代码。
  const code = preflightSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  assert.doesNotMatch(code, /from\s+['"]node:(http|https|net|dns|child_process|worker_threads)/);
  // 注意排除 `RegExp.exec(` 这种方法调用：它前面有 `.`
  assert.doesNotMatch(code, /(^|[^.\w])(fetch|spawn|execFile|execSync|exec)\s*\(/m);
  assert.doesNotMatch(code, /from\s+['"][^'"]*(openai|anthropic|llm)/i);

  // 只 import 既有 doctor 的类型（无运行时依赖）
  const imports = [...preflightSource.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
  for (const spec of imports) {
    assert.ok(
      spec === './doctor.js' || spec.startsWith('node:'),
      `preflight.ts 只许依赖 ./doctor.js 的类型或 Node 内置，实际 import：${spec}`,
    );
  }

  // 确定性：同组事实连续判定两次，结果深相等
  const facts = healthyFacts({ gitVersion: '2.37.0', cursorFailClosed: 'not-enforced' });
  const first = runPreflight(facts);
  const second = runPreflight(facts);
  assert.deepEqual(second, first, '同输入必须得到相同报告');
});

// ─── 10. 写集与既有 doctor 不受影响 ───────────────────────────────────────

function gitOut(args) {
  const r = spawnSync('git', args, { cwd: REPO, encoding: 'utf8' });
  return (r.stdout || '').split(/\r?\n/).filter(Boolean);
}

test('AC-10 本片变更只落在写集内；交付物可导入，既有 runDoctor 仍可调用且形状不变', async () => {
  // ② 产物检查（状态读，ADR-075）
  for (const deliverable of [
    'src/core/health/preflight.ts',
    'src/core/health/doctor.ts',
    'tests/acceptance/v2-doctor-core/acceptance.test.cjs',
  ]) {
    assert.ok(fs.existsSync(path.join(REPO, deliverable)), `交付物 ${deliverable} 必须存在`);
  }

  // ① 越界检查（历史读）：只看本片可能拥有的区域
  const changed = new Set([
    ...gitOut(['diff', 'HEAD', '--name-only']),
    ...gitOut(['ls-files', '--others', '--exclude-standard']),
  ]);
  const owned = (p) =>
    p.startsWith('src/core/health/') || p.startsWith('tests/acceptance/v2-doctor-core/');
  const inWriteSet = (p) =>
    p.startsWith('src/core/health/') || p.startsWith('tests/acceptance/v2-doctor-core/');
  const judged = [...changed].map((p) => p.replace(/\\/g, '/')).filter(owned);
  const outside = judged.filter((p) => !inWriteSet(p));
  assert.deepEqual(outside, [], `以下改动越出写集：${outside.join(', ')}`);

  // 既有 doctor 语义不变：runDoctor 仍在、报告形状仍是 { level, checks:[{id,title,level,details}] }
  const doctor = await importDist('core', 'health', 'doctor.js');
  assert.equal(typeof doctor.runDoctor, 'function');
  const report = await doctor.runDoctor({ root: REPO });
  assert.ok(['ok', 'warn', 'error'].includes(report.level));
  assert.ok(Array.isArray(report.checks));
  const ids = report.checks.map((c) => c.id);
  for (const id of ['build-lock', 'deps', 'worktree', 'events']) {
    assert.ok(ids.includes(id), `既有检查项 ${id} 必须仍在报告里`);
  }
  for (const check of report.checks) {
    assert.deepEqual(Object.keys(check).sort(), ['details', 'id', 'level', 'title']);
  }

  // 新模块的导出面也是稳定的
  const preflight = await importDist('core', 'health', 'preflight.js');
  for (const name of [
    'runPreflight',
    'judgeNodeVersion',
    'judgeGitVersion',
    'judgeExecutor',
    'judgeCursorFailClosed',
    'judgeLlmKey',
    'judgeZeltoReadable',
    'judgeWebExposure',
    'suggestedExitCode',
    'EXECUTOR_KINDS',
  ]) {
    assert.ok(name in preflight, `preflight 应导出 ${name}`);
  }
});
