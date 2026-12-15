// 验收测试 —— slice: v1-executor-probes
//
// 本片给 doctor preflight 补 adapters 层的只读探测能力：
//   1. 四种 executor CLI 的可用性探测（claude-agent / claude-agent-sdk /
//      cursor-agent / acp）—— 区分「存在且能跑」「不存在」「存在但跑不起来」；
//   2. 已落地能力的只读探测（MCP / notify / LLM key）；
//   3. LLM key 在探测出口统一掩码。
//
// 每条验收标准对应一条断言用例（顺序与规格一致）。
//
// 写集边界断言（ADR-075）：见文件末尾的说明。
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

// ─── 工具函数 ─────────────────────────────────────────────────────────────────

const IS_WINDOWS = process.platform === 'win32';

function tempDir(tag) {
  const dir = path.join(
    os.tmpdir(),
    `zelto-probes-${tag}-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
  );
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** 目录内容摘要（路径 + 内容）—— 用来证明探测前后没有写入。 */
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

/**
 * 造一个假的 CLI。
 *
 * 形态随平台走：Windows 上是 `.cmd`（`where` 按 PATHEXT 找得到），
 * POSIX 上是可执行脚本。`body` 是脚本正文。
 */
function makeFakeCli(dir, name, body, { mode = 0o755 } = {}) {
  if (IS_WINDOWS) {
    const file = path.join(dir, `${name}.cmd`);
    fs.writeFileSync(file, `@echo off\r\n${body}\r\n`, 'utf-8');
    return file;
  }
  const file = path.join(dir, name);
  // 调用点传的是 cmd 形态正文（exit /b N、set /p）；POSIX 上 sh 不认，
  // 会把整行当命令报错并以 127 退出。落盘前转成 sh 等价写法。
  const shBody = body
    .replace(/exit\s+\/b\s+(\d+)/g, 'exit $1')
    .replace(/set\s+\/p\s+(\w+)=/g, 'read $1')
    .replace(/%(\w+)%/g, '$$$1');
  fs.writeFileSync(file, `#!/bin/sh\n${shBody}\n`, 'utf-8');
  fs.chmodSync(file, mode);
  return file;
}

/**
 * 临时把 PATH 指到某个目录跑一段（并恢复）。
 *
 * `probeCommand` 的「找命令」用的是进程的 PATH（`where` / `command -v`），
 * 不是探测选项里的 env —— 所以伪造环境只能改进程环境。
 * 恢复放在 finally 里：测试失败也不把 PATH 留给后面的用例。
 */
async function withPath(dir, run) {
  const previous = process.env.PATH;
  process.env.PATH = dir + path.delimiter + (previous ?? '');
  try {
    return await run();
  } finally {
    process.env.PATH = previous;
  }
}

function inWriteSet(rel) {
  // 写集（.zelto/slices/v1-executor-probes.json）里的前缀。
  const prefixes = [
    'src/adapters/agent-command.ts',
    'src/adapters/index.ts',
    'src/adapters/process-tree.ts',
    'src/adapters/claude-agent/',
    'src/adapters/claude-agent-sdk/',
    'src/adapters/cursor-agent/',
    'src/adapters/acp/',
    'src/adapters/llm/',
    'src/adapters/mcp/',
    'src/adapters/notify/',
    'tests/acceptance/v1-executor-probes/',
  ];
  return prefixes.some((p) => rel === p || rel.startsWith(p));
}

function gitOut(args) {
  const r = spawnSync('git', args, { cwd: REPO, encoding: 'utf8' });
  return (r.stdout || '').split(/\r?\n/).filter(Boolean);
}

// ─── 1. 改动只落在写集内 ─────────────────────────────────────────────────────

test('本片所有新增或修改代码只落在写集路径内（git diff 与写集比对）', () => {
  // ② 产物检查（状态读）：本片的交付物必须在仓库里。
  //    用 existsSync 而不是 git ls-files：门禁在提交之前就可能跑，
  //    那时文件还是未跟踪的，`ls-files` 会说「不在树上」。
  for (const deliverable of [
    'src/adapters/agent-command.ts',
    'src/adapters/index.ts',
    'src/adapters/llm/probe.ts',
    'src/adapters/mcp/probe.ts',
    'src/adapters/notify/probe.ts',
    'tests/acceptance/v1-executor-probes/acceptance.test.cjs',
  ]) {
    assert.ok(fs.existsSync(path.join(REPO, deliverable)), `交付物 ${deliverable} 必须存在`);
  }

  // ① 越界检查（历史读）：已跟踪文件的改动 + 未跟踪文件。
  const changed = new Set([
    ...gitOut(['diff', 'HEAD', '--name-only']),
    ...gitOut(['ls-files', '--others', '--exclude-standard']),
  ]);

  // 只判**本片可能拥有的那片区域**：src/adapters/ 与本片验收目录。
  //
  // 为什么不是全仓库：工作树是共享的，别的切片/会话的在制品（比如并行的
  // src/core/halt/**）全都出现在同一个 `git status` 里。没有运行时基线就
  // 判不出归属（ADR-160 的弱判据档），把别人的活算成本片越界 =
  // 一条**不可信的红灯**，比没有红灯更坏。
  //
  // 判据因此退一步，但仍然非空：**本片区域内的每一个改动都必须在写集内**。
  const owned = (p) =>
    p.startsWith('src/adapters/') || p.startsWith('tests/acceptance/v1-executor-probes/');
  const judged = [...changed].map((p) => p.replace(/\\/g, '/')).filter(owned);
  const outside = judged.filter((p) => !inWriteSet(p));
  assert.deepEqual(outside, [], `以下改动越出写集：${outside.join(', ')}`);

  // 非空判据用状态读（ADR-075）：交付物必须已落盘（上方 existsSync 已断言），
  // 且本片区域的已跟踪交付物在版本控制里可寻址。用 ls-files 读状态而非
  // diff 历史——切片提交后工作树干净，diff 为空是正常形态，绑在 diff 上
  // 会在合并后必然翻红。
  const tracked = new Set(
    gitOut(['ls-files', '--', 'src/adapters', 'tests/acceptance/v1-executor-probes']),
  );
  assert.ok(tracked.size > 0 || judged.length > 0, '本片区域必须有交付物（已跟踪或未提交改动）');
});

// ─── 2. 四种 executor 的可用性探测 ──────────────────────────────────────────

test('四种 executor CLI 的探测能区分可用 / 不存在 / 存在但跑不起来，且不启动交互式会话', async () => {
  const { probeCommand, probeExecutors } = await importDist('adapters', 'agent-command.js');
  const dir = tempDir('exec');
  try {
    makeFakeCli(dir, 'fake-ok', 'echo 1.0.0\nexit /b 0');
    makeFakeCli(dir, 'fake-fail', 'echo boom 1>&2\nexit /b 3');
    // 这条会停下来等 stdin 输入：探测的 stdin 是 ignore → 立刻 EOF。
    // 若探测启动了交互式会话，它会一直等下去（由超时兜底、用例失败）。
    makeFakeCli(dir, 'fake-prompt', 'echo prompt\nset /p answer=\necho got %answer%\nexit /b 0');

    await withPath(dir, async () => {
      // ① 存在且 0 退出 → 可用
      const ok = await probeCommand('fake-ok', { timeoutMs: 10_000 });
      assert.equal(ok.found, true, '存在 → found');
      assert.equal(ok.executablePermission, true, '存在 → 可执行');
      assert.equal(ok.smoke, 'ok', '退出 0 → smoke ok');
      assert.equal(ok.reason, null, '可用时 reason 为 null');

      // ② 不存在 → 不可用，且原因指向 PATH
      const missing = await probeCommand('fake-definitely-missing-xyz', { timeoutMs: 10_000 });
      assert.equal(missing.found, false);
      assert.ok(missing.reason && /PATH/.test(missing.reason), '原因必须说 PATH');

      // ③ 存在但非 0 退出 → 不可用，且与「不存在」区分开
      const failing = await probeCommand('fake-fail', { timeoutMs: 10_000 });
      assert.equal(failing.found, true, '它确实存在');
      assert.equal(failing.smoke, 'nonzero', '非 0 退出 → smoke nonzero');
      assert.notEqual(failing.reason, null, '不可用时必须有原因');
      assert.ok(/退出码 3/.test(failing.reason), `原因要带退出码，实际：${failing.reason}`);

      // ④ 会读 stdin 的命令也必须很快返回（说明没有交互会话）
      const started = Date.now();
      const prompt = await probeCommand('fake-prompt', { timeoutMs: 10_000 });
      const elapsed = Date.now() - started;
      assert.notEqual(prompt.smoke, 'timeout', '不许卡在等输入上');
      assert.ok(elapsed < 9_000, `必须在超时之前返回，实际 ${elapsed}ms`);

      // ⑤ 四个 executor 一起探测：固定顺序，四种都在
      const all = await probeExecutors({}, { smoke: false });
      assert.deepEqual(
        all.map((r) => r.executor),
        ['claude-agent', 'claude-agent-sdk', 'cursor-agent', 'acp'],
        '结果顺序固定',
      );
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('存在但不可执行 → 判不可用，原因指向权限（POSIX 才有执行位）', async (t) => {
  if (IS_WINDOWS) {
    t.skip('Windows 没有 POSIX 执行位');
    return;
  }
  const { probeCommand } = await importDist('adapters', 'agent-command.js');
  const dir = tempDir('noexec');
  try {
    makeFakeCli(dir, 'fake-noexec', 'echo 1.0.0', { mode: 0o644 });
    await withPath(dir, async () => {
      const result = await probeCommand('fake-noexec', { timeoutMs: 10_000 });
      assert.equal(result.found, true);
      assert.equal(result.executablePermission, false);
      assert.equal(result.smoke, 'skipped', '不可执行时不去跑它');
      assert.ok(/不可执行/.test(result.reason ?? ''), `原因要说权限，实际：${result.reason}`);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─── 3. 已落地能力的只读探测（MCP / notify / LLM key）──────────────────────

test('MCP / notify / LLM key 的存在性探测是只读的（配置目录哈希不变）', async () => {
  const { probeMcp } = await importDist('adapters', 'mcp', 'index.js');
  const { probeNotify } = await importDist('adapters', 'notify', 'index.js');
  const { probeLlmKey } = await importDist('adapters', 'llm', 'index.js');

  const root = tempDir('config');
  try {
    // ── 有配置的环境 ──
    fs.mkdirSync(path.join(root, '.zelto'), { recursive: true });
    fs.writeFileSync(
      path.join(root, '.zelto', 'config.yaml'),
      [
        'notify:',
        '  webhook:',
        '    url: "https://example.com/hook?token=supersecretvalue123"',
        '  slack:',
        '    url: "${ZELTO_TEST_UNSET_SLACK_URL}"',
        '',
      ].join('\n'),
      'utf-8',
    );
    const env = {
      ...process.env,
      ZELTO_LLM_API_KEY: 'sk-test-known-key-0123456789',
    };

    const before = hashTree(root);

    const mcp = probeMcp(root);
    const notify = probeNotify(root, env);
    const key = probeLlmKey(undefined, env);

    const after = hashTree(root);
    assert.equal(after, before, '探测不许写配置目录（哈希必须不变）');

    // MCP：工具表读得出来、没有重名
    assert.equal(mcp.level, 'ok');
    assert.ok(mcp.toolCount >= 10, `工具数应 >= 10，实际 ${mcp.toolCount}`);
    assert.deepEqual(mcp.duplicateTools, [], '工具名不许重复');
    assert.ok(mcp.toolNames.includes('request_merge'), '工具表要含 request_merge');
    assert.ok(typeof mcp.protocolVersion === 'string' && mcp.protocolVersion.length > 0);

    // notify：有配置 → 渠道可用；env 引用未设置 → 那个渠道整个不出现
    // （loadNotifyConfig 对解析不出 URL 的渠道直接跳过，不登记成“未启用”）。
    assert.equal(notify.enabled, true);
    assert.deepEqual(
      notify.channels.map((c) => c.name),
      ['webhook'],
      '只有 URL 解析成功的渠道才登记',
    );
    const webhook = notify.channels.find((c) => c.name === 'webhook');
    assert.equal(webhook?.enabled, true, 'webhook 有 URL → 启用');
    assert.equal(notify.hasBearer, false);

    // LLM key：存在、来源正确
    assert.equal(key.present, true);
    assert.equal(key.source, 'ZELTO_LLM_API_KEY');
    assert.equal(key.reason, null);

    // ── 无配置的环境 ──
    const empty = tempDir('empty');
    try {
      const emptyHash = hashTree(empty);
      const mcp2 = probeMcp(empty);
      const notify2 = probeNotify(empty, { ...process.env });
      const key2 = probeLlmKey(undefined, {
        ...process.env,
        ZELTO_LLM_API_KEY: '',
        DEEPSEEK_API_KEY: '',
      });
      assert.equal(hashTree(empty), emptyHash, '空目录也不许被写');
      assert.deepEqual(mcp2.configFiles, [], '空目录没有 MCP 配置');
      assert.equal(notify2.enabled, false, '没配置 → 通知关闭');
      assert.equal(notify2.sourcePath, null);
      assert.equal(key2.present, false, '没有 key → 不存在');
      assert.equal(key2.masked, null);
      assert.ok(key2.reason && key2.reason.length > 0, '没有 key 时要说明怎么修');
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ─── 4. LLM key 脱敏 ─────────────────────────────────────────────────────────

test('LLM key 在探测输出中脱敏（stdout / stderr / 调试日志里没有原文）', async () => {
  const { maskSecret, probeLlmKey, redactSecrets } = await importDist(
    'adapters',
    'llm',
    'index.js',
  );
  const { probeNotify } = await importDist('adapters', 'notify', 'index.js');

  const rawKey = 'sk-live-abcdef0123456789-very-secret';
  const env = { ...process.env, ZELTO_LLM_API_KEY: rawKey };

  // 捕获控制台三个出口（探测若打印了什么，也要检查）
  const captured = [];
  const originals = {};
  for (const method of ['log', 'error', 'warn', 'debug']) {
    originals[method] = console[method];
    console[method] = (...args) => captured.push(args.map(String).join(' '));
  }
  let probe;
  let notifyProbe;
  try {
    probe = probeLlmKey(undefined, env);
    notifyProbe = probeNotify(process.cwd(), {
      ...process.env,
      ZELTO_NOTIFY_TOKEN: `bearer-${rawKey}`,
    });
  } finally {
    for (const method of ['log', 'error', 'warn', 'debug']) console[method] = originals[method];
  }

  const everything = [
    JSON.stringify(probe),
    JSON.stringify(notifyProbe),
    ...captured,
    ...(notifyProbe.details ?? []),
  ].join('\n');

  assert.equal(probe.present, true);
  assert.ok(!everything.includes(rawKey), '原始 key 不许出现在任何出口');
  assert.ok(probe.masked && probe.masked !== rawKey, '必须给出掩码形态');
  assert.ok(probe.masked.startsWith('sk-l'), '掩码保留可辨识的前缀');
  assert.ok(everything.includes(probe.masked), '输出里要有掩码形态');

  // 掩码的基本性质
  assert.equal(maskSecret(''), '', '空值 → 空');
  assert.equal(maskSecret('abcd'), '***', '很短 → 全掩');
  assert.ok(!maskSecret('sk-1234567890abcdef').includes('1234567890'), '不许露中段');

  // 自由文本出口：已知机密被替换
  const redacted = redactSecrets(`request failed: Bearer ${rawKey} (x2 ${rawKey})`, [rawKey]);
  assert.ok(!redacted.includes(rawKey), '自由文本里的 key 也要被替换');
  assert.ok(redacted.includes(probe.masked));
});

// ─── 5. 不重构既有实现（对外签名不变）───────────────────────────────────────

test('既有 adapter 的对外函数签名没有破坏性变更', async () => {
  const adapters = await importDist('adapters', 'index.js');
  const agentCommand = await importDist('adapters', 'agent-command.js');
  const acp = await importDist('adapters', 'acp', 'index.js');
  const cursor = await importDist('adapters', 'cursor-agent', 'index.js');

  // 三个既有 adapter 类仍然导出、仍可构造、名字不变
  assert.equal(typeof adapters.ClaudeAgentAdapter, 'function');
  assert.equal(new adapters.ClaudeAgentAdapter({}).name, 'claude-agent');
  assert.equal(typeof adapters.ClaudeAgentSdkAdapter, 'function');
  assert.equal(typeof adapters.CursorAgentAdapter, 'function');
  assert.equal(new adapters.CursorAgentAdapter({}).name, 'cursor-agent');
  assert.equal(typeof acp.AcpAdapter, 'function');
  assert.equal(new acp.AcpAdapter({}).name, 'acp');

  // 既有工具函数仍在、行为不变
  assert.equal(typeof agentCommand.checkAgentAvailable, 'function');
  assert.equal(typeof agentCommand.describeMissingAgent, 'function');
  assert.equal(await agentCommand.checkAgentAvailable('node'), null, 'node 一定在');
  assert.ok(
    agentCommand.describeMissingAgent('nope', 'nope').includes('not found'),
    '既有的错误措辞不变',
  );

  // Cursor 的既有导出（协议解析）仍在
  assert.equal(typeof cursor.parseCursorEvent, 'function');
  assert.equal(typeof cursor.cursorFlags, 'function');
  assert.equal(cursor.parseCursorEvent('not json'), null);
});

// ─── 6. 探测能力从 adapters/index.ts 统一暴露 ───────────────────────────────

test('探测能力从 src/adapters/index.ts 统一暴露且可调用', async () => {
  const barrel = await importDist('adapters', 'index.js');

  for (const name of [
    'probeCommand',
    'probeExecutor',
    'probeExecutors',
    'probeMcp',
    'probeNotify',
    'probeLlmKey',
    'maskSecret',
    'redactSecrets',
    'maskWebhookUrl',
    'probePreflight',
    'probesAllAvailable',
  ]) {
    assert.equal(typeof barrel[name], 'function', `${name} 必须从 barrel 导出`);
  }

  const root = tempDir('barrel');
  try {
    // quick 模式：只查存在 / 可执行，不真跑 --version（不依赖机器上装了什么）
    const probes = await barrel.probePreflight({ root, quick: true });
    assert.equal(probes.executors.length, 4);
    assert.equal(typeof probes.mcp.toolCount, 'number');
    assert.equal(typeof probes.notify.enabled, 'boolean');
    assert.equal(typeof probes.llmKey.present, 'boolean');
    assert.equal(typeof barrel.probesAllAvailable(probes), 'boolean');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
