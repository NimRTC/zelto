// 验收测试 —— slice: policy-pack-templates
//
// 测的是流程包能力（R1-R4）：
//   AC-01 内置包齐全：list 输出包含 tdd / security / release
//   AC-02 预览不落盘：show 前后策略文件不变
//   AC-03 应用输出提案：apply 在 stdout 输出合并结果，policy/policy.yaml 不变，
//        重复 apply 幂等；--output 指向保护域时拒绝写入
//   AC-04 冲突拒绝：与现有规则冲突时列出冲突并退出非零，不输出提案
//   AC-05 锚点：apply 后提示人合并并重新锚定；未重新锚定时门禁拒绝开跑
//   AC-06 保护域：模板中不含覆盖保护域的规则（源码扫描 + 引擎判定）
//
// 全部在系统临时目录里做：跑真实 CLI 进程（dist/cli/index.js）与直调
// dist 里的模板 / 应用逻辑，不碰仓库任何状态。
//
// 注意：本片命令全部用同步 spawnSync 就够 —— 不需要本地服务器。

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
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
const CLI = path.join(REPO, 'dist', 'cli', 'index.js');

function importDist(...segments) {
  return import(pathToFileURL(path.join(REPO, 'dist', ...segments)).href);
}

// ─── 工具函数 ────────────────────────────────────────────────────────────────

/** 同步跑真实 CLI 进程。 */
function runCli(args, cwd, env = {}) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 60000,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  });
  return { status: res.status, out: res.stdout, err: res.stderr };
}

function tempProject(tag) {
  const dir = path.join(
    os.tmpdir(),
    `zelto-policy-pack-${tag}-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
  );
  fs.mkdirSync(path.join(dir, '.zelto', 'slices'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.zelto', 'events'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.zelto', 'locks'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.zelto', 'questions'), { recursive: true });
  return dir;
}

function writePolicy(root, content) {
  fs.mkdirSync(path.join(root, 'policy'), { recursive: true });
  fs.writeFileSync(path.join(root, 'policy', 'policy.yaml'), content);
}

/** 记录整个目录树里每个文件的字节数与 sha256 —— 用于「预览不落盘」。 */
function snapshotFiles(root) {
  const out = {};
  const walk = (dir, prefix) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, rel);
      else {
        const buf = fs.readFileSync(full);
        out[rel] = {
          size: buf.length,
          sha256: crypto.createHash('sha256').update(buf).digest('hex'),
        };
      }
    }
  };
  walk(root, '');
  return out;
}

// ─── 夹具 ────────────────────────────────────────────────────────────────────

/** 一份最小可解析的现有策略（apply 的合并对象）。 */
const BASE_POLICY = [
  '# test policy',
  'rules:',
  '  - id: allow-src-ts',
  '    match: { path: "src/**/*.ts", operation: "write" }',
  '    action: allow',
  '    basis: "policy.yaml#allow-src-ts"',
  '',
].join('\n');

/** 从 apply 的 stdout 里取出提案本体（去掉尾部的「审阅后请…」提示）。 */
function proposalOf(out) {
  const idx = out.indexOf('\n审阅后请');
  return idx === -1 ? out : out.slice(0, idx);
}

// ─── AC-01 ────────────────────────────────────────────────────────────────────

test('AC-01 list 输出包含 tdd / security / release 三个内置包', () => {
  const tmp = tempProject('ac01');
  try {
    const res = runCli(['policy-pack', 'list'], tmp);
    assert.equal(res.status, 0, `policy-pack list 应正常退出：${res.err}`);
    assert.match(res.out, /tdd/);
    assert.match(res.out, /security/);
    assert.match(res.out, /release/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('AC-01 内置包通过 dist 模块可查，且每个包都有规则与门禁命令', async () => {
  const { listPacks, listPackNames, findPack } = await importDist('core/policy/templates/index.js');
  const names = listPackNames();
  assert.deepEqual(names.sort(), ['release', 'security', 'tdd']);
  assert.equal(listPacks().length, 3);
  for (const name of names) {
    const pack = findPack(name);
    assert.ok(pack, `findPack(${name}) 必须能找到`);
    assert.ok(Array.isArray(pack.rules) && pack.rules.length > 0, `${name} 要有规则`);
    assert.ok(
      Array.isArray(pack.gateCommands) && pack.gateCommands.length > 0,
      `${name} 要有门禁命令`,
    );
  }
});

// ─── AC-02 ────────────────────────────────────────────────────────────────────

test('AC-02 show 不落盘：前后快照一致', () => {
  const tmp = tempProject('ac02');
  try {
    writePolicy(tmp, BASE_POLICY);
    const before = snapshotFiles(tmp);
    const res = runCli(['policy-pack', 'show', 'tdd'], tmp);
    assert.equal(res.status, 0, `show tdd 应正常退出：${res.err}`);
    const after = snapshotFiles(tmp);
    assert.deepEqual(after, before, 'show 不能写任何文件（AC-02）');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('AC-02 show 打印该包会新增的规则与门禁命令', () => {
  const tmp = tempProject('ac02b');
  try {
    writePolicy(tmp, BASE_POLICY);
    const res = runCli(['policy-pack', 'show', 'tdd'], tmp);
    assert.equal(res.status, 0);
    assert.match(res.out, /tdd-allow-tests/);
    assert.match(res.out, /tdd-allow-specs/);
    assert.match(res.out, /新增规则/);
    assert.match(res.out, /门禁命令/);
    assert.match(res.out, /node --test tests\/acceptance\//);

    // release 包的门禁命令里带锚点校验（AC-05 的载体）
    const rel = runCli(['policy-pack', 'show', 'release'], tmp);
    assert.equal(rel.status, 0);
    assert.match(rel.out, /policy-anchor/);
    assert.match(rel.out, /zelto policy lock/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('AC-02 未知包 → show 退出非零并提示可用包', () => {
  const tmp = tempProject('ac02c');
  try {
    const res = runCli(['policy-pack', 'show', 'no-such-pack'], tmp);
    assert.equal(res.status, 1, '未知包必须拒绝');
    assert.match(res.err, /Unknown policy pack/);
    assert.match(res.err, /tdd, security, release/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── AC-03 ────────────────────────────────────────────────────────────────────

test('AC-03 apply 输出合并提案到 stdout，policy/policy.yaml 不变，重复 apply 幂等', () => {
  const tmp = tempProject('ac03');
  try {
    writePolicy(tmp, BASE_POLICY);
    const policyPath = path.join(tmp, 'policy', 'policy.yaml');
    const before = fs.readFileSync(policyPath, 'utf-8');

    const res = runCli(['policy-pack', 'apply', 'tdd'], tmp);
    assert.equal(res.status, 0, `apply tdd 应正常退出：${res.err}`);
    // 提案在 stdout（YAML）：合并后的规则 + 门禁命令 + 锚定提示
    assert.match(res.out, /rules:/);
    assert.match(res.out, /gate:/);
    assert.match(res.out, /tdd-allow-tests/);
    assert.match(res.out, /tdd-allow-specs/);
    assert.match(res.out, /node --test tests\/acceptance\//);
    assert.match(res.out, /policy lock --update/);
    // 无冲突时 stderr 应为空
    assert.equal(res.err.trim(), '', `无冲突时 apply 不应往 stderr 输出：${res.err}`);

    // policy/policy.yaml 未被改动（R3：不直接改策略）
    assert.equal(
      fs.readFileSync(policyPath, 'utf-8'),
      before,
      'apply 不能修改 policy/policy.yaml（AC-03）',
    );

    // 重复 apply 幂等：策略没变时输出逐字节一致
    const res2 = runCli(['policy-pack', 'apply', 'tdd'], tmp);
    assert.equal(res2.status, 0);
    assert.equal(res2.out, res.out, '重复 apply 输出必须一致（AC-03 幂等）');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('AC-03 人把提案的 rules: 段合并进策略后，再次 apply 仍幂等（合并往返一致）', () => {
  const tmp = tempProject('ac03b');
  try {
    writePolicy(tmp, BASE_POLICY);

    const res = runCli(['policy-pack', 'apply', 'tdd'], tmp);
    assert.equal(res.status, 0);
    const proposal = proposalOf(res.out);

    // 人合并：把提案里的 rules: 段（到 gate: 之前）写进 policy/policy.yaml。
    const rulesStart = proposal.indexOf('rules:');
    const gateStart = proposal.indexOf('\ngate:');
    assert.ok(rulesStart !== -1, '提案应含 rules: 段');
    assert.ok(gateStart !== -1 && gateStart > rulesStart, '提案应含 gate: 段');
    writePolicy(tmp, proposal.slice(rulesStart, gateStart));

    const res2 = runCli(['policy-pack', 'apply', 'tdd'], tmp);
    assert.equal(res2.status, 0);
    assert.equal(res2.out, res.out, '人合并后再次 apply 输出必须与首次一致（合并往返幂等）');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('AC-03 --output 写出文件；指向保护域时拒绝并退出非零', () => {
  const tmp = tempProject('ac03c');
  try {
    writePolicy(tmp, BASE_POLICY);

    // 写入普通路径：文件内容 = stdout 的提案部分
    const res = runCli(['policy-pack', 'apply', 'tdd', '--output', 'proposals/tdd.yaml'], tmp);
    assert.equal(res.status, 0, `--output 应正常退出：${res.err}`);
    const written = fs.readFileSync(path.join(tmp, 'proposals', 'tdd.yaml'), 'utf-8');
    assert.equal(written, proposalOf(res.out), '文件内容必须是提案本身');
    assert.match(res.out, /rules:/, '写文件的同时 stdout 仍输出提案');

    // 指向保护域（policy/**）→ 拒绝，退出非零，不落盘
    const res2 = runCli(['policy-pack', 'apply', 'tdd', '--output', 'policy/proposal.yaml'], tmp);
    assert.equal(res2.status, 1, '写入保护域必须拒绝');
    assert.match(res2.err, /保护域/);
    assert.ok(!fs.existsSync(path.join(tmp, 'policy', 'proposal.yaml')), '保护域内不能落盘（C5）');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── AC-04 ────────────────────────────────────────────────────────────────────

test('AC-04 与现有规则冲突 → 列出冲突、退出非零、不输出提案', () => {
  const tmp = tempProject('ac04');
  try {
    // 现有策略里已有同 id 的 tdd-allow-tests，但内容不同 → 冲突
    const conflicting =
      BASE_POLICY +
      [
        '  - id: tdd-allow-tests',
        '    match: { path: "tests/**/*.ts", operation: "write" }',
        '    action: allow',
        '    basis: "policy.yaml#tdd-allow-tests"',
        '',
      ].join('\n');
    writePolicy(tmp, conflicting);

    const res = runCli(['policy-pack', 'apply', 'tdd'], tmp);
    assert.equal(res.status, 1, '冲突时 apply 必须退出非零（AC-04）');
    assert.match(res.err, /冲突/);
    assert.match(res.err, /拒绝生成提案/);
    assert.match(res.err, /tdd-allow-tests/);
    assert.ok(!res.out.includes('rules:'), '冲突时 stdout 不能有提案');
    assert.ok(!res.out.includes('tdd-allow-tests'), '冲突时 stdout 不能包含模板规则');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('AC-04 show 也报告冲突（预览不落盘，仍以 0 退出）', () => {
  const tmp = tempProject('ac04b');
  try {
    const conflicting =
      BASE_POLICY +
      [
        '  - id: tdd-allow-tests',
        '    match: { path: "tests/**/*.ts", operation: "write" }',
        '    action: allow',
        '    basis: "policy.yaml#tdd-allow-tests"',
        '',
      ].join('\n');
    writePolicy(tmp, conflicting);

    const before = snapshotFiles(tmp);
    const res = runCli(['policy-pack', 'show', 'tdd'], tmp);
    assert.equal(res.status, 0, 'show 只是预览，冲突时仍以 0 退出');
    assert.match(res.out, /冲突/);
    assert.match(res.out, /tdd-allow-tests/);
    assert.deepEqual(snapshotFiles(tmp), before, 'show 不落盘');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── AC-05 ────────────────────────────────────────────────────────────────────

test('AC-05 apply 输出提示人合并并重新锚定', () => {
  const tmp = tempProject('ac05a');
  try {
    writePolicy(tmp, BASE_POLICY);
    const res = runCli(['policy-pack', 'apply', 'release'], tmp);
    assert.equal(res.status, 0);
    assert.match(res.out, /policy lock --update/);
    assert.match(res.out, /重新锚定/);
    // release 包自带锚点校验门禁命令
    assert.match(res.out, /policy-anchor/);
    assert.match(res.out, /zelto policy lock/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('AC-05 未重新锚定时 zelto policy lock 退出非零（门禁拒绝开跑）', () => {
  const tmp = tempProject('ac05b');
  try {
    writePolicy(tmp, BASE_POLICY);

    // 先锚定当前策略
    const lock = runCli(['policy', 'lock', '--update'], tmp);
    assert.equal(lock.status, 0, `policy lock --update 应成功：${lock.err}`);
    assert.ok(fs.existsSync(path.join(tmp, 'policy', 'lock.json')), '应生成 lock.json');

    // 人合并了提案、改了 policy.yaml，但没有重新锚定
    const changed =
      BASE_POLICY +
      [
        '  - id: release-allow-changelog',
        '    match: { path: "CHANGELOG.md", operation: "write" }',
        '    action: allow',
        '    basis: "policy-pack:release#release-allow-changelog"',
        '',
      ].join('\n');
    writePolicy(tmp, changed);

    // 门禁命令 zelto policy lock 失配 → 退出非零 → 门禁拒绝开跑（AC-05）
    const gate = runCli(['policy', 'lock'], tmp);
    assert.equal(gate.status, 1, '未重新锚定 → policy lock 必须失配退出非零');
    assert.match(gate.out, /失配/);

    // 人确认改动后重新锚定 → 门禁通过
    const relock = runCli(['policy', 'lock', '--update'], tmp);
    assert.equal(relock.status, 0, `重新锚定应成功：${relock.err}`);
    const ok = runCli(['policy', 'lock'], tmp);
    assert.equal(ok.status, 0, '重新锚定后 policy lock 应通过');
    assert.match(ok.out, /锚点一致/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── AC-06 ────────────────────────────────────────────────────────────────────

test('AC-06 三个内置包都不含覆盖保护域的规则（模板内容扫描）', () => {
  // 直接扫模板源文件：任何规则 match.path 都不得落在保护域。
  for (const name of ['tdd', 'security', 'release']) {
    const src = fs.readFileSync(
      path.join(REPO, 'src', 'core', 'policy', 'templates', `${name}.ts`),
      'utf-8',
    );
    for (const line of src.split('\n')) {
      const m = line.match(/path:\s*['"]([^'"]+)['"]/);
      if (!m) continue;
      for (const glob of [
        'policy/**',
        '.zelto/**',
        'AGENTS.md',
        '.cursor/rules/**',
        'zelto-hook',
        'scripts/**',
        'package.json',
        'pnpm-lock.yaml',
        'package-lock.json',
        'yarn.lock',
      ]) {
        assert.ok(
          !m[1].toLowerCase().startsWith(globPrefix(glob)),
          `${name}.ts: 规则 match.path "${m[1]}" 不得是保护域 ${glob}`,
        );
      }
    }
  }
});

function globPrefix(glob) {
  return glob.replace(/\*\*$/, '');
}

test('AC-06 内置包经引擎判定：写保护域路径必须 deny，模板规则本身生效', async () => {
  const { listPacks } = await importDist('core/policy/templates/index.js');
  const { findProtectedOverrideRules } = await importDist('core/policy/template-apply.js');
  const { evaluatePolicy, PROTECTED_PATTERNS } = await importDist('core/policy/engine.js');

  for (const pack of listPacks()) {
    // 运行时自检：findProtectedOverrideRules 必须为空（R4 / AC-06）
    const violations = findProtectedOverrideRules(pack);
    assert.deepEqual(violations, [], `${pack.name} 不得包含覆盖保护域的规则（AC-06）`);

    // 引擎判定：即使把模板规则全放进配置，写保护域路径仍由保护域优先 → deny
    const config = { rules: pack.rules, protected: [...PROTECTED_PATTERNS] };
    const d = evaluatePolicy(config, 'policy/policy.yaml', 'write', 'sha256:test', true);
    assert.equal(d.decision, 'deny', `${pack.name}：写 policy/** 必须被引擎 deny`);
    assert.match(d.ruleId, /^protected:/, '拒绝必须来自保护域判定，而不是模板规则');
  }
});

test('AC-06 模板规则对非保护域路径正常判定（allow/deny 生效）', async () => {
  const { findPack } = await importDist('core/policy/templates/index.js');
  const { evaluatePolicy, PROTECTED_PATTERNS } = await importDist('core/policy/engine.js');

  // tdd：放行测试写入
  const tdd = findPack('tdd');
  assert.equal(
    evaluatePolicy(
      { rules: tdd.rules, protected: [...PROTECTED_PATTERNS] },
      'tests/foo.test.ts',
      'write',
      'sha256:test',
    ).decision,
    'allow',
    'tdd 包应放行 tests/** 写入',
  );

  // security：拦下 .env / credentials 写入
  const sec = findPack('security');
  const env = evaluatePolicy(
    { rules: sec.rules, protected: [...PROTECTED_PATTERNS] },
    '.env',
    'write',
    'sha256:test',
  );
  assert.equal(env.decision, 'deny');
  assert.equal(env.ruleId, 'security-deny-env');
  const cred = evaluatePolicy(
    { rules: sec.rules, protected: [...PROTECTED_PATTERNS] },
    'config/credentials.dev.json',
    'write',
    'sha256:test',
  );
  assert.equal(cred.decision, 'deny');
  assert.equal(cred.ruleId, 'security-deny-credentials');

  // release：放行 CHANGELOG.md / versions/**
  const rel = findPack('release');
  const changelog = evaluatePolicy(
    { rules: rel.rules, protected: [...PROTECTED_PATTERNS] },
    'CHANGELOG.md',
    'write',
    'sha256:test',
  );
  assert.equal(changelog.decision, 'allow', 'release 包应放行 CHANGELOG.md');
  const version = evaluatePolicy(
    { rules: rel.rules, protected: [...PROTECTED_PATTERNS] },
    'versions/plan-1.json',
    'write',
    'sha256:test',
  );
  assert.equal(version.decision, 'allow', 'release 包应放行 versions/**');
});
