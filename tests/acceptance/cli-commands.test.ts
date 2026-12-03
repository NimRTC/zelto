/**
 * Acceptance tests for audit, snapshot, and policy CLI commands.
 *
 * Tests run in a temporary directory with a minimal zelto project setup.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

const TEST_DIR = join(tmpdir(), `zelto-cli-acceptance-${Date.now()}`);
const CLI_SCRIPT = join(process.cwd(), 'dist', 'cli', 'index.js');

function runCli(...args: string[]): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [CLI_SCRIPT, ...args], {
      cwd: TEST_DIR,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d;
    });
    child.stderr.on('data', (d) => {
      stderr += d;
    });
    child.on('close', (code) => resolve({ stdout, stderr, code: code ?? -1 }));
    child.on('error', reject);
  });
}

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const POLICY_YAML = `rules:
  - id: allow-src
    match: { path: "src/**/*.ts", operation: "write" }
    action: allow
    basis: "policy.yaml#allow-src"
  - id: deny-policy
    match: { path: "policy/**", operation: "write" }
    action: deny
    basis: "AGENTS.md#禁区"
  - id: ask-sensitive
    match: { path: "config/**", operation: "write" }
    action: ask
    basis: "policy.yaml#ask-sensitive"
  - id: allow-read-all
    match: { path: "**", operation: "read" }
    action: allow
    basis: "policy.yaml#allow-read-all"
    priority: 0
  - id: allow-specs
    match: { path: "specs/**", operation: "write" }
    action: allow
    basis: "policy.yaml#allow-specs"
  - id: deny-hook
    match: { path: "zelto-hook", operation: "write" }
    action: deny
    basis: "AGENTS.md#禁区"
`;

// ─── Setup / Teardown ─────────────────────────────────────────────────────────

before(async () => {
  await mkdir(TEST_DIR, { recursive: true });

  // Initialize zelto project
  const initResult = await runCli('init');
  assert.equal(initResult.code, 0, `init failed: ${initResult.stderr}`);

  // Create minimal policy file
  await mkdir(join(TEST_DIR, 'policy'), { recursive: true });
  await writeFile(join(TEST_DIR, 'policy', 'policy.yaml'), POLICY_YAML, 'utf-8');
});

after(async () => {
  await rm(TEST_DIR, { recursive: true, force: true });
});

// ─── Policy Command Tests ─────────────────────────────────────────────────────

void describe('zelto policy', () => {
  void it('policy without args shows usage', async () => {
    const { stdout, code } = await runCli('policy');
    assert.equal(code, 0);
    assert.ok(stdout.includes('Usage'));
    assert.ok(stdout.includes('list'));
    assert.ok(stdout.includes('check'));
    assert.ok(stdout.includes('validate'));
  });

  void it('policy --help shows usage', async () => {
    const { stdout, code } = await runCli('policy', '--help');
    assert.equal(code, 0);
    assert.ok(stdout.includes('Usage'));
  });

  void it('policy list shows rules', async () => {
    const { stdout, code } = await runCli('policy', 'list');
    assert.equal(code, 0);
    assert.ok(stdout.includes('allow-src'));
    assert.ok(stdout.includes('deny-policy'));
    assert.ok(stdout.includes('allow-read-all'));
  });

  void it('policy list --json outputs valid JSON', async () => {
    const { stdout, code } = await runCli('policy', 'list', '--json');
    assert.equal(code, 0);
    const parsed = JSON.parse(stdout);
    assert.ok(Array.isArray(parsed.rules));
    assert.equal(parsed.rules.length, 6);
    assert.ok(parsed.rules.some((r: { id: string }) => r.id === 'allow-src'));
  });

  void it('policy check accepts allowed path', async () => {
    const { stdout, code } = await runCli('policy', 'check', 'src/foo.ts', '--operation', 'write');
    assert.equal(code, 0);
    assert.ok(stdout.includes('allow') || stdout.includes('allow-src'));
  });

  void it('policy check denies protected path', async () => {
    const { stdout, code } = await runCli(
      'policy',
      'check',
      'policy/policy.yaml',
      '--operation',
      'write',
    );
    assert.equal(code, 0);
    assert.ok(stdout.includes('deny') || stdout.includes('deny-policy'));
  });

  void it('policy check without path shows error', async () => {
    const { stderr, code } = await runCli('policy', 'check');
    assert.equal(code, 1);
    assert.ok(stderr.includes('required'));
  });

  void it('policy validate passes on valid policy', async () => {
    const { stdout, code } = await runCli('policy', 'validate');
    assert.equal(code, 0);
    assert.ok(stdout.includes('PASSED'));
  });

  void it('policy validate --json outputs valid JSON', async () => {
    const { stdout, code } = await runCli('policy', 'validate', '--json');
    assert.equal(code, 0);
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.valid, true);
  });

  void it('policy add creates new rule', async () => {
    const { code } = await runCli(
      'policy',
      'add',
      'test-rule',
      '--path',
      'test/**',
      '--operation',
      'write',
      '--action',
      'allow',
      '--basis',
      'test',
      '--description',
      'Test rule',
    );
    assert.equal(code, 0);

    // Verify it appears in list
    const listResult = await runCli('policy', 'list');
    assert.ok(listResult.stdout.includes('test-rule'));
  });

  void it('policy add without required args shows error', async () => {
    const { stderr, code } = await runCli('policy', 'add', 'my-rule', '--path', 'test/**');
    // Missing --action and --basis
    assert.equal(code, 1);
    assert.ok(stderr.includes('required') || stderr.includes('Error'));
  });

  void it('policy remove deletes a rule', async () => {
    // First ensure the rule exists (added by previous test)
    const { code } = await runCli('policy', 'remove', 'test-rule');
    assert.equal(code, 0);

    // Verify it's gone
    const listResult = await runCli('policy', 'list');
    assert.equal(listResult.stdout.includes('test-rule'), false);
  });

  void it('policy unknown subcommand shows error', async () => {
    const { stderr, code } = await runCli('policy', 'nonexistent');
    assert.equal(code, 1);
    assert.ok(stderr.includes('Unknown'));
  });
});

// ─── Audit Command Tests ──────────────────────────────────────────────────────

void describe('zelto audit', () => {
  void it('audit without args shows usage', async () => {
    const { stdout, code } = await runCli('audit');
    assert.equal(code, 0);
    assert.ok(stdout.includes('Usage'));
    assert.ok(stdout.includes('slice-id'));
  });

  void it('audit --help shows usage', async () => {
    const { stdout, code } = await runCli('audit', '--help');
    assert.equal(code, 0);
    assert.ok(stdout.includes('Usage'));
  });

  void it('audit nonexistent slice shows error', async () => {
    const { stderr, code } = await runCli('audit', 'nonexistent-slice');
    assert.equal(code, 1);
    assert.ok(stderr.includes('not found'));
  });

  void it('audit existing slice shows audit trail', async () => {
    // First create a slice so there's something to audit
    await runCli('create', 'test-audit-slice');
    await runCli('freeze', 'test-audit-slice');

    const { stdout, code } = await runCli('audit', 'test-audit-slice');
    assert.equal(code, 0);
    assert.ok(stdout.includes('Audit Trail'));
    assert.ok(stdout.includes('test-audit-slice'));
  });

  void it('audit --json outputs valid JSON', async () => {
    const { stdout, code } = await runCli('audit', 'test-audit-slice', '--json');
    assert.equal(code, 0);
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.sliceId, 'test-audit-slice');
    assert.ok(Array.isArray(parsed.entries));
  });
});

// ─── Snapshot Command Tests ───────────────────────────────────────────────────

void describe('zelto snapshot', () => {
  void it('snapshot captures project state', async () => {
    const { stdout, code } = await runCli('snapshot');
    assert.equal(code, 0);
    assert.ok(stdout.includes('Snapshot captured'));
    assert.ok(stdout.includes('snap-'));
  });

  void it('snapshot --help shows usage', async () => {
    const { stdout, code } = await runCli('snapshot', '--help');
    assert.equal(code, 0);
    assert.ok(stdout.includes('Usage'));
  });

  void it('snapshot list shows snapshots', async () => {
    const { stdout, code } = await runCli('snapshot', 'list');
    assert.equal(code, 0);
    assert.ok(stdout.includes('snap-'));
  });

  void it('snapshot show displays snapshot details', async () => {
    // Get the latest snapshot ID
    const listResult = await runCli('snapshot', 'list');
    const match = listResult.stdout.match(/snap-\d+/);
    assert.ok(match, 'No snapshot found');
    const snapId = match[0];

    const { stdout, code } = await runCli('snapshot', 'show', snapId);
    assert.equal(code, 0);
    assert.ok(stdout.includes(snapId));
    assert.ok(stdout.includes('Slices'));
  });

  void it('snapshot show nonexistent shows error', async () => {
    const { stderr, code } = await runCli('snapshot', 'show', 'snap-nonexistent');
    assert.equal(code, 1);
    assert.ok(stderr.includes('not found'));
  });

  void it('snapshot --json outputs valid JSON', async () => {
    const { stdout, code } = await runCli('snapshot', '--json');
    assert.equal(code, 0);
    const parsed = JSON.parse(stdout);
    assert.ok(parsed.id.startsWith('snap-'));
    assert.ok(Array.isArray(parsed.slices));
  });
});

// ─── set Command Tests ────────────────────────────────────────────────────────
//
// `zelto set --value ""` 必须是**合法**的：有些字段需要清空
// （baseCommit 置 null、traceWaiver 置空）。
// 之前空串被当成「没给值」→ 这些字段永远清不掉，只能手改 JSON。

void describe('zelto set', () => {
  void it('set 的 --value 为空串时能清空 baseCommit', async () => {
    await runCli('create', 'set-empty-slice');
    await runCli('freeze', 'set-empty-slice');

    // 先钉一个基点
    const pin = await runCli(
      'set',
      'set-empty-slice',
      '--field',
      'baseCommit',
      '--value',
      'abc123',
    );
    assert.equal(pin.code, 0, `set baseCommit failed: ${pin.stderr}`);

    // 再清空它
    const clear = await runCli('set', 'set-empty-slice', '--field', 'baseCommit', '--value', '');
    assert.equal(clear.code, 0, `清空 baseCommit 应当成功: ${clear.stdout}${clear.stderr}`);

    const raw = await readFile(join(TEST_DIR, '.zelto', 'slices', 'set-empty-slice.json'), 'utf-8');
    const parsed = JSON.parse(raw) as { baseCommit: string | null };
    assert.equal(parsed.baseCommit, null, `baseCommit 应被清空，实际 ${parsed.baseCommit}`);
  });

  void it('set 完全不给 --value 时仍然报错', async () => {
    const { stderr, code } = await runCli('set', 'set-empty-slice', '--field', 'baseCommit');
    assert.equal(code, 1);
    assert.ok(stderr.includes('required') || stderr.includes('require a value'));
  });

  // ─── ZD-022：数组字段的 JSON 数组格式 ──────────────────────────────────
  //
  // 病灶：只支持逗号分隔时，喂 JSON 数组串会**静默**产出带方括号的垃圾条目
  // （`[src/a/**`）—— 而且**报告成功**。写集里混进这种条目，
  // 既覆盖不到任何真实路径，又让「写集写了什么」说不清。

  void it('set writes 接受 JSON 数组格式，且不残留方括号', async () => {
    await runCli('create', 'set-json-writes');
    const res = await runCli(
      'set',
      'set-json-writes',
      '--field',
      'writes',
      '--value',
      '["src/modules/video_capture/**","src/engine/**"]',
    );
    assert.equal(res.code, 0, `JSON 数组格式应当被接受: ${res.stdout}${res.stderr}`);

    const raw = await readFile(join(TEST_DIR, '.zelto', 'slices', 'set-json-writes.json'), 'utf-8');
    const parsed = JSON.parse(raw) as { writes: string[] };
    assert.deepEqual(
      parsed.writes,
      ['src/modules/video_capture/**', 'src/engine/**'],
      `写集应当是两条干净的路径，实际 ${JSON.stringify(parsed.writes)}`,
    );
    for (const w of parsed.writes) {
      assert.ok(!w.includes('[') && !w.includes(']'), `写集条目不该有方括号: ${w}`);
    }
  });

  void it('set writes 的 JSON 数组里每项必须是字符串', async () => {
    await runCli('create', 'set-json-writes-bad');
    const res = await runCli(
      'set',
      'set-json-writes-bad',
      '--field',
      'writes',
      '--value',
      '["src/a/**", 42]',
    );
    assert.equal(res.code, 1, `数组里混入非字符串应当报错`);
    assert.ok(res.stderr.includes('字符串'), `错误信息应说明只能是字符串: ${res.stderr}`);
  });

  void it('set writes 的 JSON 数组解析失败时报错而不是静默写坏', async () => {
    await runCli('create', 'set-json-writes-broken');
    const res = await runCli(
      'set',
      'set-json-writes-broken',
      '--field',
      'writes',
      '--value',
      '["src/a/**",',
    );
    assert.equal(res.code, 1, `坏 JSON 应当报错`);
    assert.ok(res.stderr.includes('JSON'), `错误信息应提到 JSON: ${res.stderr}`);

    const raw = await readFile(
      join(TEST_DIR, '.zelto', 'slices', 'set-json-writes-broken.json'),
      'utf-8',
    );
    const parsed = JSON.parse(raw) as { writes: string[] };
    assert.deepEqual(parsed.writes, [], `坏 JSON 不该写进任何条目`);
  });

  void it('set writes 的逗号分隔格式仍然可用（向后兼容）', async () => {
    await runCli('create', 'set-comma-writes');
    const res = await runCli(
      'set',
      'set-comma-writes',
      '--field',
      'writes',
      '--value',
      'src/a/**,src/b/**',
    );
    assert.equal(res.code, 0, `逗号分隔格式应当仍然可用: ${res.stdout}${res.stderr}`);

    const raw = await readFile(
      join(TEST_DIR, '.zelto', 'slices', 'set-comma-writes.json'),
      'utf-8',
    );
    const parsed = JSON.parse(raw) as { writes: string[] };
    assert.deepEqual(parsed.writes, ['src/a/**', 'src/b/**']);
  });

  void it('set trace.requirements 接受 JSON 数组格式', async () => {
    await runCli('create', 'set-json-trace');
    const res = await runCli(
      'set',
      'set-json-trace',
      '--field',
      'trace.requirements',
      '--value',
      '["D3","D4"]',
    );
    assert.equal(
      res.code,
      0,
      `trace.requirements 的 JSON 数组应当被接受: ${res.stdout}${res.stderr}`,
    );

    const raw = await readFile(join(TEST_DIR, '.zelto', 'slices', 'set-json-trace.json'), 'utf-8');
    const parsed = JSON.parse(raw) as { trace: { requirements: string[] } };
    assert.deepEqual(parsed.trace.requirements, ['D3', 'D4']);
  });
});
