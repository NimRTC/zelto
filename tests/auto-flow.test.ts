// Phase 2 tests: auto sign-request creation and auto-pilot flow
// Tests the automation features without spawning real agents

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { hashSpecFile } from '../src/core/lifecycle/freeze.js';

const TEST_DIR = join(tmpdir(), `zelto-auto-flow-test-${Date.now()}`);
const CLI_SCRIPT = join(process.cwd(), 'dist', 'cli', 'index.js');

function runCli(...args: string[]): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [CLI_SCRIPT, ...args], {
      cwd: TEST_DIR,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ZELTO_SKIP_LLM: '1' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('close', (code) => resolve({ stdout, stderr, code: code ?? 1 }));
    child.on('error', reject);
    setTimeout(() => {
      child.kill();
      reject(new Error('timeout'));
    }, 15000).unref();
  });
}

describe('Phase 2 — Auto sign-request & pipeline automation', () => {
  before(async () => {
    await mkdir(TEST_DIR, { recursive: true });
    await mkdir(join(TEST_DIR, '.zelto', 'slices'), { recursive: true });
    await mkdir(join(TEST_DIR, '.zelto', 'events'), { recursive: true });
    await mkdir(join(TEST_DIR, '.zelto', 'locks'), { recursive: true });
    await mkdir(join(TEST_DIR, 'policy'), { recursive: true });

    // Create a minimal package.json so gate commands (pnpm test, pnpm lint) work
    await writeFile(
      join(TEST_DIR, 'package.json'),
      JSON.stringify({
        name: 'test-project',
        scripts: { test: 'echo ok', lint: 'echo ok' },
      }),
      'utf-8',
    );

    // Init zelto
    const { code } = await runCli('init');
    assert.equal(code, 0);

    // Override gate config to use simple commands for test environment
    await writeFile(
      join(TEST_DIR, '.zelto', 'config.yaml'),
      `# zelto project configuration
gate:
  commands:
    - { name: test, run: "node -e process.exitCode=0" }
    - { name: lint, run: "node -e process.exitCode=0" }
  timeoutSec: 30
  retry:
    max: 1
agent:
  command: npx claude-code
`,
      'utf-8',
    );
  });

  after(async () => {
    await rm(TEST_DIR, { recursive: true, force: true });
  });

  it('gate auto-creates sign request on pass', async () => {
    // Create a slice, freeze it (skip gate① by setting minimal data)
    const sliceId = 'test-auto-sign';
    const { code } = await runCli('create', sliceId, '--title', 'Auto sign test');
    assert.equal(code, 0);

    // Manually set it to frozen by writing frozen state
    const specPath = join(TEST_DIR, 'specs', 'slices', `${sliceId}.md`);
    await mkdir(join(TEST_DIR, 'specs', 'slices'), { recursive: true });
    await writeFile(specPath, '# 自动签字测试规格\n冻结内容。\n', 'utf-8');
    const slicePath = join(TEST_DIR, '.zelto', 'slices', `${sliceId}.json`);
    const sliceData = JSON.parse(await readFile(slicePath, 'utf-8'));
    sliceData.state = 'frozen';
    sliceData.spec.path = `specs/slices/${sliceId}.md`;
    sliceData.spec.frozenHash = hashSpecFile(specPath);
    sliceData.spec.frozenAt = new Date().toISOString();
    // 追溯要齐 —— 签字前确认项①的判据（ADR-060/032，D-48）
    sliceData.trace = {
      requirements: [{ text: '需求 REQ-1', ref: 'REQ-1', kind: 'requirement' }],
      contracts: [{ text: '契约 CTR-1', ref: 'CTR-1', kind: 'contract' }],
      tests: [{ text: '测试 TST-1', ref: 'TST-1', kind: 'test' }],
    };
    await writeFile(slicePath, JSON.stringify(sliceData, null, 2));

    // Run gate
    const result = await runCli('gate', sliceId);
    assert.equal(result.code, 0);
    assert.ok(result.stdout.includes('Gate passed'), `gate should pass: ${result.stdout}`);

    // Verify sign request was auto-created
    const locksDir = join(TEST_DIR, '.zelto', 'locks');
    assert.ok(existsSync(locksDir), 'locks directory should exist');
    const lockFiles = await readdir(locksDir);
    const signFiles = lockFiles.filter((f) => f.startsWith(`sign-${sliceId}`));
    assert.ok(
      signFiles.length > 0,
      `sign request should exist for ${sliceId}: ${lockFiles.join(', ')}`,
    );

    // Verify the sign request content
    const signReq = JSON.parse(await readFile(join(locksDir, signFiles[0]), 'utf-8'));
    assert.equal(signReq.sliceId, sliceId);
    assert.equal(signReq.status, 'pending');
    assert.equal(signReq.requestedBy, 'zelto');
  });

  it('inbox shows pending sign requests', async () => {
    const { stdout, code } = await runCli('inbox', '--list');
    assert.equal(code, 0);
    assert.ok(stdout.includes('test-auto-sign'), `inbox should show test-auto-sign: ${stdout}`);
    assert.ok(stdout.includes('Pending'), `inbox should say pending: ${stdout}`);
  });

  it('sign --approve approves sign request', async () => {
    // Make sure the slice is in completed state for sign
    const slicePath = join(TEST_DIR, '.zelto', 'slices', 'test-auto-sign.json');
    const sliceData = JSON.parse(await readFile(slicePath, 'utf-8'));
    if (sliceData.state !== 'completed') {
      sliceData.state = 'completed';
      await writeFile(slicePath, JSON.stringify(sliceData, null, 2));
    }

    // Create a pending sign request if one doesn't exist
    const locksDir = join(TEST_DIR, '.zelto', 'locks');
    const signReqPath = join(locksDir, `sign-test-auto-sign-test.json`);
    if (!existsSync(signReqPath)) {
      await writeFile(
        signReqPath,
        JSON.stringify({
          id: 'sign-test-auto-sign-test',
          sliceId: 'test-auto-sign',
          requestedAt: new Date().toISOString(),
          requestedBy: 'zelto',
          status: 'pending',
          decidedAt: null,
          decidedBy: null,
          comment: null,
        }),
        'utf-8',
      );
    }

    // 补「验收真跑过」的证据 —— 签字前确认项②的判据（ADR-033/051，D-48）。
    //
    // 这个项目的 config.yaml 没配 `gate.acceptance` 段 → 门禁②的验收步骤
    // 记为 `skipped`。但**签字**要求「本片确实被验收过」（D-48）——
    // 两侧口径不同，这里显式补上验收记录。
    const eventsDir = join(TEST_DIR, '.zelto', 'events', 'test-auto-sign');
    await mkdir(eventsDir, { recursive: true });
    const eventsPath = join(eventsDir, 'events.jsonl');
    const gateEnvelope = `${JSON.stringify({
      ts: new Date().toISOString(),
      type: 'gate.result',
      actor: 'zelto',
      payload: {
        sliceId: 'test-auto-sign',
        passed: true,
        results: [
          {
            command: 'acceptance',
            passed: true,
            exitCode: 0,
            durationMs: 50,
            stdout: '# pass 1\n# fail 0\n',
            stderr: null,
          },
        ],
        acceptance: {
          status: 'passed',
          path: 'tests/acceptance/test-auto-sign',
          command: 'node --test tests/acceptance/test-auto-sign',
          exitCode: 0,
          durationMs: 50,
        },
      },
    })}\n`;
    // collectGateFacts 取**最后**一条 gate.result —— 追加即可
    if (existsSync(eventsPath)) {
      await appendFile(eventsPath, gateEnvelope, 'utf-8');
    } else {
      await writeFile(eventsPath, gateEnvelope, 'utf-8');
    }

    // Approve the sign request
    const { code, stdout } = await runCli('sign', 'test-auto-sign', '--approve');
    assert.equal(code, 0, `sign approve should succeed: ${stdout}`);
    assert.ok(stdout.includes('Approved'), `should say approved: ${stdout}`);
  });

  it('version start usage shows the human-signature path, not --auto', async () => {
    const { stderr, code } = await runCli('version', 'start');
    assert.equal(code, 1, 'version start without args should fail');
    assert.ok(stderr.includes('--retry-failed'), `help should mention --retry-failed: ${stderr}`);
    assert.ok(!stderr.includes('--auto'), `usage should not offer --auto: ${stderr}`);
  });

  it('version start --auto is rejected — signature must stay with a human', async () => {
    const { stdout, stderr, code } = await runCli('version', 'start', 'v1', '--auto');
    assert.equal(code, 1, 'version start --auto should be rejected');
    const out = `${stdout}\n${stderr}`;
    assert.ok(out.includes('--auto'), `should explain that --auto was removed: ${out}`);
  });

  it('version status shows no plans in test dir', async () => {
    const { stdout, code } = await runCli('version', 'status');
    assert.equal(code, 0);
    assert.ok(stdout.includes('No version plans'), `should show no plans: ${stdout}`);
  });

  it('pipeline status shows no requirements in test dir', async () => {
    const { stdout, code } = await runCli('pipeline', 'status');
    assert.equal(code, 0);
    assert.ok(stdout.includes('No requirements'), `should show no reqs: ${stdout}`);
  });
});

function readdir(dir: string): Promise<string[]> {
  return import('node:fs/promises').then((fs) => fs.readdir(dir));
}
