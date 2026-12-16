const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const ROOT = process.cwd();
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

test('文档一致性：上手与迁移文档齐备含元信息且内部链接有效', () => {
  const files = [
    'docs/onboarding/quickstart.md',
    'docs/onboarding/five-minute-tutorial.md',
    'docs/onboarding/takeover.md',
    'docs/onboarding/policy-pack-tutorial.md',
    'docs/migration/0.6.0-to-0.8.0.md',
  ];
  for (const f of files) {
    const t = read(f);
    assert.match(t, /版本：0\.8\.0/, `${f} 缺版本元信息`);
    assert.match(t, /适用范围/, `${f} 缺适用范围`);
    const base = path.dirname(path.join(ROOT, f));
    for (const m of t.matchAll(/\]\(([^)]+)\)/g)) {
      const href = m[1];
      if (/^(https?:|#|mailto:)/.test(href)) continue;
      const target = href.split('#')[0];
      if (target)
        assert.ok(
          fs.existsSync(path.resolve(base, decodeURIComponent(target))),
          `${f} 死链 ${href}`,
        );
    }
    assert.doesNotMatch(t, /提供 OS 沙箱|作为 OS 沙箱/, `${f} 不得宣称 OS 沙箱`);
  }
});

test('示例端到端：可运行自带测试两次结果一致', () => {
  const ex = path.join(ROOT, 'examples/from-scratch');
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('NODE_TEST')) delete env[k];
  for (let i = 0; i < 2; i++) {
    const r = spawnSync(process.execPath, ['--test', 'test/greet.test.mjs'], {
      cwd: ex,
      encoding: 'utf8',
      env,
    });
    assert.equal(r.status, 0, `第${i + 1}次运行失败: ${r.stderr}${r.stdout}`);
    assert.match(r.stdout, /pass 2/);
  }
  const g = spawnSync(process.execPath, ['src/greet.mjs'], { cwd: ex, encoding: 'utf8' });
  assert.equal(g.stdout.trim(), 'hello, zelto');
});

test('发布状态真源字段完整可解析', () => {
  const s = JSON.parse(read('release-status.json'));
  assert.equal(typeof s.published, 'boolean');
  assert.ok('publishedAt' in s);
  assert.ok('npmVersion' in s);
});

test('发布运维脚本冒烟可运行且无 live 时拒绝真实发布', () => {
  const opsPath = path.join(ROOT, 'tools/release/release-ops.mjs');
  assert.ok(fs.existsSync(opsPath), 'release-ops.mjs 缺失');
  const env = { ...process.env, ZELTO_RELEASE_LIVE: '' };
  for (const k of Object.keys(env)) if (k.startsWith('NODE_TEST')) delete env[k];
  const pub = spawnSync(process.execPath, [opsPath, 'publish'], {
    cwd: ROOT,
    encoding: 'utf8',
    env,
  });
  assert.notEqual(pub.status, 0);
  const st = spawnSync(process.execPath, [opsPath, 'status'], { cwd: ROOT, encoding: 'utf8', env });
  assert.equal(st.status, 0, st.stderr);
  assert.match(st.stdout, /published=/);
});

test('聚合测试文件已落地（本片写集产物）', () => {
  assert.ok(
    fs.existsSync(path.join(ROOT, 'tests/v4-release-readiness.test.ts')),
    'tests/v4-release-readiness.test.ts 缺失',
  );
});
