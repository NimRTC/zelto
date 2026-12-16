const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const ROOT = process.cwd();
const OPS = path.join(ROOT, 'tools/release/release-ops.mjs');
function ops(args, opts = {}) {
  const env = { ...process.env, ...(opts.env || {}) };
  for (const k of Object.keys(env)) if (k.startsWith('NODE_TEST')) delete env[k];
  return spawnSync(process.execPath, [OPS, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env,
    timeout: 180000,
  });
}
function tmpCopy() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zelto-v4scripts-'));
  for (const f of ['package.json', 'release-status.json', 'CHANGELOG.md', 'README.md']) {
    fs.copyFileSync(path.join(ROOT, f), path.join(dir, f));
  }
  return dir;
}
function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

test('发布链启动先做工作树干净检查：脏树非零并列出未提交文件', () => {
  const dir = tmpCopy();
  try {
    const init = spawnSync('git', ['init'], { cwd: dir, encoding: 'utf8' });
    assert.equal(init.status, 0, init.stderr);
    const r = ops(['clean-check', '--root', dir]);
    assert.notEqual(r.status, 0, '脏工作树必须被拒绝');
    assert.match(r.stdout + r.stderr, /package\.json|CHANGELOG\.md/);
  } finally {
    cleanup(dir);
  }
});

test('版本段整理：Unreleased 改写为版本段并重建空 Unreleased', () => {
  const dir = tmpCopy();
  try {
    const v = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version;
    const r = ops(['roll-changelog', '--root', dir, '--version', '9.9.9', '--date', '2026-12-16']);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const cl = fs.readFileSync(path.join(dir, 'CHANGELOG.md'), 'utf8');
    assert.match(cl, /## \[Unreleased\]/);
    assert.match(cl, /## \[9\.9\.9\] — 2026-12-16/);
    assert.ok(
      cl.indexOf('## [Unreleased]') < cl.indexOf('## [9.9.9]'),
      '新 Unreleased 应在版本段之前',
    );
    void v;
  } finally {
    cleanup(dir);
  }
});

test('真实发布仅在闸门全过且 live 开关齐备时触发：缺开关拒绝且不发布', () => {
  const r = ops(['publish'], { env: { ZELTO_RELEASE_LIVE: '' } });
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /refused|拒绝|--live/);
  const r2 = ops(['gate', '--live']);
  assert.notEqual(r2.status, 0, '无 ZELTO_RELEASE_LIVE=1 时 live 必须中止');
});

test('发布状态回填在临时副本写入版本时间commit与状态且原子完成', () => {
  const dir = tmpCopy();
  try {
    const r = ops([
      'backfill',
      '--root',
      dir,
      '--version',
      '9.9.9',
      '--published-at',
      '2026-12-16T00:00:00.000Z',
      '--commit',
      'abc123',
    ]);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const s = JSON.parse(fs.readFileSync(path.join(dir, 'release-status.json'), 'utf8'));
    assert.equal(s.published, true);
    assert.equal(s.npmVersion, '9.9.9');
    assert.equal(s.publishedAt, '2026-12-16T00:00:00.000Z');
    assert.equal(s.publishedCommit, 'abc123');
    assert.ok(!fs.readdirSync(dir).some((f) => f.includes('.tmp-')), '原子写不应残留临时文件');
  } finally {
    cleanup(dir);
  }
});

test('一致性核对应过：临时破坏版本后判红并输出差异', () => {
  const dir = tmpCopy();
  try {
    // 对齐版本段使三者一致后应通过：把 CHANGELOG 最新版本段改成真实版本
    const v = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version;
    // 真实 CHANGELOG 最新已发布段是 0.6.0，当前 0.7.1 未发布；把首段标题改为当前版本做绿例
    let cl = fs.readFileSync(path.join(dir, 'CHANGELOG.md'), 'utf8');
    cl = cl.replace('## [0.6.0]', `## [${v}]`);
    fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), cl);
    const ok = ops(['check-consistency', '--root', dir]);
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    // 破坏：改 package 版本制造不一致
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    pkg.version = '0.0.0-broken';
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg, null, 2));
    const bad = ops(['check-consistency', '--root', dir]);
    assert.notEqual(bad.status, 0);
    assert.match(bad.stdout + bad.stderr, /inconsistent|不一致|CHANGELOG|README/);
  } finally {
    cleanup(dir);
  }
});

test('三平台冒烟单入口覆盖版本帮助初始化', () => {
  const src = fs.readFileSync(OPS, 'utf8');
  assert.doesNotMatch(src, /powershell|cmd\.exe|bash -c|sh -c/, '不应含平台专属 shell');
  const r = ops(['smoke']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /smoke --version/);
  assert.match(r.stdout, /smoke help: ok/);
  assert.match(r.stdout, /smoke init: ok/);
});

test('预发布闸门约束冒烟打包一致性与状态可解析：任一失败阻止真实发布', () => {
  const dir = tmpCopy();
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    pkg.version = '0.0.0-broken';
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg, null, 2));
    const r = ops(['gate', '--root', dir]);
    assert.notEqual(r.status, 0, '一致性破坏应使闸门失败');
    assert.match(r.stdout + r.stderr, /inconsistent|consistency|preflight/);
  } finally {
    cleanup(dir);
  }
});

test('状态运维 status 展示字段 reset 回到预发布初始状态', () => {
  const dir = tmpCopy();
  try {
    const s0 = ops(['status', '--root', dir]);
    assert.equal(s0.status, 0, s0.stderr);
    assert.match(s0.stdout, /published=/);
    const r = ops(['reset', '--root', dir]);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const s = JSON.parse(fs.readFileSync(path.join(dir, 'release-status.json'), 'utf8'));
    assert.equal(s.published, false);
    assert.equal(s.publishedAt, null);
    assert.equal(s.npmVersion, null);
  } finally {
    cleanup(dir);
  }
});

test('干净目录安装验证子流程存在（gate 含 pack 与 clean install 阶段）', () => {
  const src = fs.readFileSync(OPS, 'utf8');
  assert.match(src, /npm.*pack/);
  assert.match(src, /clean install/);
  assert.match(src, /--dry-run/);
});
