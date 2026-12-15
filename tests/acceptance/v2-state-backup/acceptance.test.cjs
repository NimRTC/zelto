// 验收测试 —— 切片 v2-state-backup
//
// 全部用例都是真断言（无 todo / skip），跑的是 `dist/cli/index.js` 这个真实
// CLI 进程。临时目录用 mkdtemp（自带随机后缀，多进程并发不互踩）。
//
// 覆盖规格的 8 条验收标准：
//   1 导出完整   2 路径无关   3 校验抓篡改   4 恢复闭环
//   5 拒绝半成品 6 命令可发现 7 确定性清单   8 写集边界
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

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

// ─── 跑真实 CLI（cwd = 沙箱根）─────────────────────────────────────────────
function runCli(cwd, ...args) {
  const r = spawnSync(process.execPath, [CLI_SCRIPT, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 120_000,
  });
  return { exit: r.status ?? 1, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

function sandbox() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'zelto-v2-state-backup-acc-'));
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/** 造一棵 .zelto 树：files 是相对 `.zelto/` 的路径 → 内容。 */
function makeZeltoTree(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, '.zelto', ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
}

/** 递归列出目录下全部文件的相对路径（`/` 分隔，排序）。 */
function listFiles(dir, rel = '') {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...listFiles(dir, r));
    else if (e.isFile()) out.push(r);
  }
  return out.sort();
}

function readManifest(bundle) {
  return JSON.parse(fs.readFileSync(path.join(bundle, 'manifest.json'), 'utf8'));
}

const SAMPLE = {
  'config.yaml': 'project:\n  name: demo\n',
  'slices/demo-slice.json': '{"id":"demo-slice","state":"frozen"}\n',
  'events/demo-slice/events.jsonl': '{"type":"slice.created"}\n{"type":"slice.frozen"}\n',
  'notes/深层/说明.txt': '嵌套目录里的文件\n',
};

// ─── AC1：导出完整 ──────────────────────────────────────────────────────────
test('1 导出完整：备份含全部源文件副本与清单，摘要一致且路径全为相对路径', () => {
  const root = sandbox();
  makeZeltoTree(root, SAMPLE);
  const bundle = path.join(root, 'bundle');

  const r = runCli(root, 'state', 'backup', '--out', bundle);
  assert.equal(r.exit, 0, `backup 应退出 0：${r.out}`);

  // 每个源文件都有副本，内容逐字节相同
  for (const rel of Object.keys(SAMPLE)) {
    const src = path.join(root, '.zelto', ...rel.split('/'));
    const dst = path.join(bundle, ...rel.split('/'));
    assert.ok(fs.existsSync(dst), `bundle 应含 ${rel}`);
    assert.equal(sha256(fs.readFileSync(dst)), sha256(fs.readFileSync(src)), `${rel} 内容应一致`);
  }

  const manifest = readManifest(bundle);
  assert.equal(manifest.fileCount, Object.keys(SAMPLE).length);
  assert.equal(
    manifest.totalBytes,
    Object.keys(SAMPLE).reduce((s, rel) => s + fs.statSync(path.join(root, '.zelto', rel)).size, 0),
  );
  assert.deepEqual(
    manifest.files.map((f) => f.path),
    [...manifest.files.map((f) => f.path)].sort(),
    '清单条目应按路径排序',
  );
  for (const entry of manifest.files) {
    // 相对路径：无盘符、无前导斜杠、无 .. 段
    assert.ok(!path.isAbsolute(entry.path), `清单路径不得是绝对路径：${entry.path}`);
    assert.ok(!/^[a-zA-Z]:/.test(entry.path), `清单路径不得含盘符：${entry.path}`);
    assert.ok(!entry.path.split('/').includes('..'), `清单路径不得含 ..：${entry.path}`);
    const src = path.join(root, '.zelto', ...entry.path.split('/'));
    const buf = fs.readFileSync(src);
    assert.equal(entry.sha256, sha256(buf), `${entry.path} 的 sha256 应与源文件实算一致`);
    assert.equal(entry.bytes, buf.length, `${entry.path} 的字节数应一致`);
  }
});

// ─── AC2：路径无关 ──────────────────────────────────────────────────────────
test('2 路径无关：bundle 复制到另一绝对路径后 verify 仍通过', () => {
  const root = sandbox();
  makeZeltoTree(root, SAMPLE);
  const bundle = path.join(root, 'bundle');
  assert.equal(runCli(root, 'state', 'backup', '--out', bundle).exit, 0);

  const moved = path.join(sandbox(), 'relocated', 'bundle-copy');
  fs.mkdirSync(path.dirname(moved), { recursive: true });
  fs.cpSync(bundle, moved, { recursive: true });

  const r = runCli(root, 'state', 'verify', '--from', moved);
  assert.equal(r.exit, 0, `搬迁后 verify 应退出 0：${r.out}`);
  assert.match(r.out, /校验通过/);
});

// ─── AC3：校验抓篡改 ────────────────────────────────────────────────────────
test('3 校验抓篡改：改一个字节或删除清单内文件都判定失败', () => {
  // (a) 篡改
  {
    const root = sandbox();
    makeZeltoTree(root, SAMPLE);
    const bundle = path.join(root, 'bundle');
    assert.equal(runCli(root, 'state', 'backup', '--out', bundle).exit, 0);

    const victim = path.join(bundle, 'config.yaml');
    const buf = fs.readFileSync(victim);
    buf[0] = buf[0] === 0x61 ? 0x62 : 0x61; // 翻一个字节
    fs.writeFileSync(victim, buf);

    const r = runCli(root, 'state', 'verify', '--from', bundle);
    assert.notEqual(r.exit, 0, '篡改后 verify 应退出非零');
    assert.match(r.out, /config\.yaml/, '报告应指出被篡改的文件');
    assert.match(r.out, /摘要不匹配/);
  }
  // (b) 删除
  {
    const root = sandbox();
    makeZeltoTree(root, SAMPLE);
    const bundle = path.join(root, 'bundle');
    assert.equal(runCli(root, 'state', 'backup', '--out', bundle).exit, 0);
    fs.rmSync(path.join(bundle, 'slices', 'demo-slice.json'));

    const r = runCli(root, 'state', 'verify', '--from', bundle);
    assert.notEqual(r.exit, 0, '缺文件后 verify 应退出非零');
    assert.match(r.out, /slices\/demo-slice\.json/, '报告应指出缺失的文件');
    assert.match(r.out, /文件缺失/);
  }
});

// ─── AC4：恢复闭环 ─────────────────────────────────────────────────────────
test('4 恢复闭环：verify 通过的 bundle 恢复到空目标仓后逐文件一致', () => {
  const source = sandbox();
  makeZeltoTree(source, SAMPLE);
  const bundle = path.join(source, 'bundle');
  assert.equal(runCli(source, 'state', 'backup', '--out', bundle).exit, 0);
  assert.equal(runCli(source, 'state', 'verify', '--from', bundle).exit, 0);

  const target = sandbox(); // 空目标仓：没有 .zelto
  assert.ok(!fs.existsSync(path.join(target, '.zelto')));
  const r = runCli(target, 'state', 'restore', '--from', bundle);
  assert.equal(r.exit, 0, `restore 应退出 0：${r.out}`);

  const restored = listFiles(path.join(target, '.zelto'));
  assert.deepEqual(restored, listFiles(path.join(source, '.zelto')));
  for (const rel of restored) {
    assert.equal(
      sha256(fs.readFileSync(path.join(target, '.zelto', ...rel.split('/')))),
      sha256(fs.readFileSync(path.join(source, '.zelto', ...rel.split('/')))),
      `${rel} 恢复后内容应与原始一致`,
    );
  }
  // 清单只属于 bundle，不应被恢复成数据文件
  assert.ok(!fs.existsSync(path.join(target, '.zelto', 'manifest.json')));
});

// ─── AC5：拒绝半成品恢复 ────────────────────────────────────────────────────
test('5 拒绝半成品恢复：校验失败或目标已存在（无 --force）时都拒绝且目标不变', () => {
  // (a) 校验失败的 bundle → 目标 .zelto 不被创建
  {
    const root = sandbox();
    makeZeltoTree(root, SAMPLE);
    const bundle = path.join(root, 'bundle');
    assert.equal(runCli(root, 'state', 'backup', '--out', bundle).exit, 0);
    const victim = path.join(bundle, 'config.yaml');
    fs.appendFileSync(victim, 'tampered\n');

    const target = sandbox();
    const r = runCli(target, 'state', 'restore', '--from', bundle);
    assert.notEqual(r.exit, 0, '校验失败时 restore 应退出非零');
    assert.ok(!fs.existsSync(path.join(target, '.zelto')), '失败时不得创建目标 .zelto');
  }
  // (b) 目标已存在且无 --force → 拒绝，原内容不变
  {
    const root = sandbox();
    makeZeltoTree(root, SAMPLE);
    const bundle = path.join(root, 'bundle');
    assert.equal(runCli(root, 'state', 'backup', '--out', bundle).exit, 0);

    const target = sandbox();
    const existing = { 'config.yaml': 'existing-state\n', 'slices/keep.json': '{"keep":true}\n' };
    makeZeltoTree(target, existing);
    const before = Object.fromEntries(
      listFiles(path.join(target, '.zelto')).map((rel) => [
        rel,
        sha256(fs.readFileSync(path.join(target, '.zelto', ...rel.split('/')))),
      ]),
    );

    const r = runCli(target, 'state', 'restore', '--from', bundle);
    assert.notEqual(r.exit, 0, '目标已存在且无 --force 时应拒绝');
    assert.match(r.out, /--force/);
    const after = Object.fromEntries(
      listFiles(path.join(target, '.zelto')).map((rel) => [
        rel,
        sha256(fs.readFileSync(path.join(target, '.zelto', ...rel.split('/')))),
      ]),
    );
    assert.deepEqual(after, before, '拒绝后目标内容不得改动');
  }
});

// ─── AC6：命令可发现 ────────────────────────────────────────────────────────
test('6 命令可发现：help 列出 state，state --help 含三个子命令，缺参/未知子命令 fail closed', () => {
  const root = sandbox();

  // 默认 L1 只显示核心两组（v3-help-system 的规定），state 属「治理与运行时」，
  // 所以按该组的查询口径断言它出现在帮助里。
  const all = runCli(root, 'help', '--all');
  assert.equal(all.exit, 0, `help --all 应退出 0：${all.out}`);
  assert.match(all.out, /^\s+state\s/m, 'help --all 应列出 state');
  const group = runCli(root, 'help', '治理与运行时');
  assert.equal(group.exit, 0);
  assert.match(group.out, /^\s+state\s/m, '治理与运行时分组应列出 state');

  const help = runCli(root, 'state', '--help');
  assert.equal(help.exit, 0, `state --help 应退出 0：${help.out}`);
  for (const sub of ['backup', 'restore', 'verify']) {
    assert.match(help.out, new RegExp(sub), `state --help 应含 ${sub}`);
  }

  // fail closed：没有副作用（临时目录里不会凭空出现 .zelto / bundle）
  const noSub = runCli(root, 'state');
  assert.notEqual(noSub.exit, 0, '缺子命令应退出非零');
  const unknownSub = runCli(root, 'state', 'bogus');
  assert.notEqual(unknownSub.exit, 0, '未知子命令应退出非零');
  const noOut = runCli(root, 'state', 'backup');
  assert.notEqual(noOut.exit, 0, 'backup 缺 --out 应退出非零');
  assert.deepEqual(fs.readdirSync(root), [], '失败路径不得产生任何文件');
});

// ─── AC7：确定性清单 ────────────────────────────────────────────────────────
test('7 确定性清单：同一源目录两次导出，两份 manifest 逐字节相同', () => {
  const root = sandbox();
  makeZeltoTree(root, SAMPLE);
  const b1 = path.join(root, 'b1');
  const b2 = path.join(root, 'b2');
  assert.equal(runCli(root, 'state', 'backup', '--out', b1).exit, 0);
  assert.equal(runCli(root, 'state', 'backup', '--out', b2).exit, 0);

  const m1 = readManifest(b1);
  const m2 = readManifest(b2);
  assert.deepEqual(m1, m2, '两份清单应深相等（无时间戳等易变字段）');
  assert.equal(
    fs.readFileSync(path.join(b1, 'manifest.json'), 'utf8'),
    fs.readFileSync(path.join(b2, 'manifest.json'), 'utf8'),
    '清单应逐字节相同',
  );
});

// ─── AC8：写集边界（状态读，ADR-075）────────────────────────────────────────
test('8 本片变更只落在写集内：产物在树上，既有命令帮助不破坏', () => {
  const tracked = spawnSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(tracked.status, 0, 'git ls-files 应成功');
  const files = new Set(tracked.stdout.split(/\r?\n/).filter(Boolean));
  for (const rel of [
    'src/cli/commands/state-backup.ts',
    'src/cli/commands/catalog.ts',
    'src/cli/commands/index.ts',
    'tests/acceptance/v2-state-backup/acceptance.test.cjs',
  ]) {
    assert.ok(files.has(rel), `${rel} 必须在树上（写集内）`);
  }

  // 既有命令的帮助与路由不被破坏
  const root = sandbox();
  const doctor = runCli(root, 'doctor', '--help');
  assert.equal(doctor.exit, 0, `doctor --help 应仍退出 0：${doctor.out}`);
  const helpRun = runCli(root, 'help', 'run');
  assert.equal(helpRun.exit, 0, `help run 应仍退出 0：${helpRun.out}`);
  assert.match(helpRun.out, /zelto run/);
});
