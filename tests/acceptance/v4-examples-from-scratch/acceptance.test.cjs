const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const ROOT = process.cwd();
const EX = path.join(ROOT, 'examples/from-scratch');

test('示例承接 init 到 merge 完整命令链且诚实声明 run 前提', () => {
  const readme = fs.readFileSync(path.join(EX, 'README.md'), 'utf8');
  for (const cmd of ['init', 'create', 'check', 'freeze', 'run', 'gate', 'sign', 'merge']) {
    assert.ok(
      readme.includes(`zelto ${cmd}`) || readme.includes(`dist/cli/index.js ${cmd}`),
      `README 缺少 ${cmd} 步骤`,
    );
  }
  assert.match(readme, /sign.*只改状态|不会自动合并|不合并/, '须声明签字不自动合并');
  assert.match(readme, /--dry-run/, '须给出无执行器时的 dry-run 路径');
  assert.match(readme, /Node\.js >= 22|Node.*22/, '须声明 Node 前置条件');
});

test('示例代码可直接运行并产出确定输出', () => {
  const r = spawnSync(process.execPath, ['src/greet.mjs'], { cwd: EX, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'hello, zelto');
});

test('示例自带测试且通过', () => {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('NODE_TEST')) delete env[k];
  const r = spawnSync(process.execPath, ['--test', 'test/greet.test.mjs'], {
    cwd: EX,
    encoding: 'utf8',
    env,
  });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /pass 2/);
});

test('run-through 走查脚本真实执行 init/create', () => {
  const r = spawnSync(process.execPath, [path.join(EX, 'run-through.mjs')], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 120000,
  });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /走查完成/);
  assert.match(r.stdout, /zelto merge hello-slice/);
});

test('示例结构最小且无密钥无占位符', () => {
  for (const f of [
    'README.md',
    'package.json',
    'src/greet.mjs',
    'test/greet.test.mjs',
    'run-through.mjs',
  ]) {
    assert.ok(fs.existsSync(path.join(EX, f)), `缺文件 ${f}`);
  }
  const all = fs
    .readdirSync(EX, { recursive: true })
    .filter(
      (p) => String(p).endsWith('.mjs') || String(p).endsWith('.md') || String(p).endsWith('.json'),
    );
  for (const f of all) {
    const t = fs.readFileSync(path.join(EX, String(f)), 'utf8');
    assert.doesNotMatch(t, /sk-[A-Za-z0-9]{10,}|TODO\(|placeholder/i, `${f} 不应含密钥或占位`);
  }
});
