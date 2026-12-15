// 验收测试 —— adr-171：夹具预检与目录分级。真断言，无 todo/skip。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const DIST = path.join(ROOT, 'dist');

const fx = require(path.join(DIST, 'core', 'spec', 'fixtures.js'));
const { buildDeterministicSliceSpec } = require(
  path.join(DIST, 'llm', 'generators', 'slice-spec.js'),
);

const SPEC = [
  '## 夹具依赖清单',
  '- 夹具：demo-p2p 二进制 (`examples/demo-p2p/demo-p2p.cpp`) —— 可写',
  '- 夹具：coturn 配置 (`ops/coturn.conf`) —— 只读',
  '',
  '## 起跑前预检',
  '- `node scripts/smoke.mjs --assert-frames`',
].join('\n');

test('目录分级与模板段落落地，且不自动填充写集', () => {
  for (const s of [
    'interop/**',
    'tests/**',
    'examples/**',
    'tools/**',
    'docs/**',
    'src/modules/<本片模块>/**',
    'policy/**',
    '.zelto/**',
    '.github/workflows/**',
  ]) {
    assert.ok(fx.DIR_GRADING_TEXT.includes(s), `missing ${s}`);
  }
  const spec = buildDeterministicSliceSpec({
    sliceId: 'demo',
    title: 'Demo',
    module: 'ice',
    writes: ['src/only.ts'],
    version: 'v1',
  });
  assert.ok(spec.includes('夹具依赖清单'));
  assert.ok(spec.includes('起跑前预检'));
  assert.equal(fx.parseFixtureDeclarations(spec).length, 0);
  assert.deepEqual(fx.parsePreflightCommands(spec), []);
});

test('夹具声明解析：可写/只读，未标注默认只读', () => {
  const fixtures = fx.parseFixtureDeclarations(SPEC);
  assert.equal(fixtures.length, 2);
  assert.equal(fixtures[0].writable, true);
  assert.equal(fixtures[1].writable, false);
  assert.equal(
    fx.parseFixtureDeclarations('## 夹具依赖清单\n- 夹具：x (`a/b.txt`)')[0].writable,
    false,
  );
});

test('一致性：可写须在写集内，保护域拒绝冻结', () => {
  const fixtures = fx.parseFixtureDeclarations(SPEC);
  assert.equal(fx.evaluateFixtureConsistency(fixtures, ['src/x.ts'], ROOT).ok, false);
  assert.equal(
    fx.evaluateFixtureConsistency(fixtures, ['src/x.ts', 'examples/demo-p2p/**'], ROOT).ok,
    true,
  );
  for (const p of ['policy/policy.yaml', '.zelto/config.yaml', '.github/workflows/ci.yml']) {
    assert.equal(
      fx.evaluateFixtureConsistency([{ name: 'e', path: p, writable: true }], [p], ROOT).ok,
      false,
      p,
    );
  }
});

test('预检命令解析与执行：非零退出失败，超时失败', () => {
  const commands = fx.parsePreflightCommands(SPEC);
  assert.deepEqual(commands, ['node scripts/smoke.mjs --assert-frames']);
  assert.equal(
    fx.runPreflightCommands(commands, ROOT, { runner: () => ({ status: 1, output: 'frames=0' }) })
      .ok,
    false,
  );
  assert.equal(
    fx.runPreflightCommands(commands, ROOT, { runner: () => ({ status: 0, output: 'frames=42' }) })
      .ok,
    true,
  );
  assert.equal(
    fx.runPreflightCommands(commands, ROOT, { runner: () => ({ status: null, output: '' }) }).ok,
    false,
  );
});

test('缺失夹具可检出，存在夹具放行', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zelto-acc171-'));
  try {
    fs.mkdirSync(path.join(dir, 'examples', 'demo-p2p'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'examples', 'demo-p2p', 'demo-p2p.cpp'), '// fixture\n');
    assert.deepEqual(
      fx.findMissingFixtures(
        [{ name: 'd', path: 'examples/demo-p2p/demo-p2p.cpp', writable: true }],
        dir,
      ),
      [],
    );
    assert.equal(
      fx.findMissingFixtures([{ name: 'g', path: 'examples/missing.bin', writable: false }], dir)
        .length,
      1,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('接线：run/start 起跑前预检在 startRun 之前，freeze 校验夹具一致性', () => {
  const coreSlice = fs.readFileSync(
    path.join(ROOT, 'src', 'cli', 'commands', 'core-slice.ts'),
    'utf-8',
  );
  const preflightIdx = coreSlice.indexOf('runPreflightCommands(commands, resolveRepoRoot())');
  const startRunIdx = coreSlice.indexOf('await scheduler.startRun(id);', preflightIdx);
  assert.ok(preflightIdx !== -1 && startRunIdx > preflightIdx);
  assert.ok(coreSlice.includes("'fixture-preflight'"));
  const freeze = fs.readFileSync(path.join(ROOT, 'src', 'core', 'lifecycle', 'freeze.ts'), 'utf-8');
  assert.ok(freeze.includes('evaluateFixtureConsistency'));
});
