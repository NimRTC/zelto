// Acceptance test: sign-state-event
// Verifies that zelto sign --approve and --reject emit slice.state.changed events

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { after, before, describe, it } from 'node:test';

function _findProjectRoot(from: string): string {
  let dir = from;
  while (dir !== dirname(dir)) {
    if (existsSync(join(dir, 'package.json'))) return dir;
    dir = dirname(dir);
  }
  return from;
}

import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const BASE_DIR = join(
  tmpdir(),
  `zelto-acceptance-sign-state-event-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
);
const CLI_SCRIPT = join(process.cwd(), 'dist', 'cli', 'index.js');
const SLICES_DIR = join(BASE_DIR, '.zelto', 'slices');

function zelto(...args: string[]): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [CLI_SCRIPT, ...args], {
      cwd: BASE_DIR,
      stdio: ['pipe', 'pipe', 'pipe'],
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
  });
}

async function readEvents(sliceId: string): Promise<Record<string, unknown>[]> {
  const eventsFile = join(BASE_DIR, '.zelto', 'events', sliceId, 'events.jsonl');
  if (!existsSync(eventsFile)) return [];
  const content = await readFile(eventsFile, 'utf-8');
  return content
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .filter((e): e is Record<string, unknown> => e !== null);
}

describe('acceptance: sign-state-event', () => {
  before(async () => {
    await rm(BASE_DIR, { recursive: true, force: true });
    await mkdir(join(BASE_DIR, '.zelto', 'slices'), { recursive: true });
    await mkdir(join(BASE_DIR, '.zelto', 'events'), { recursive: true });
    await mkdir(join(BASE_DIR, 'specs', 'slices'), { recursive: true });

    // Write config with node -e as mock gate commands
    await writeFile(
      join(BASE_DIR, '.zelto', 'config.yaml'),
      [
        'gate:',
        '  commands:',
        '    - { name: test, run: "node -e process.exitCode=0" }',
        '    - { name: lint, run: "node -e process.exitCode=0" }',
        '  timeoutSec: 30',
        '  retry:',
        '    max: 1',
        'agent:',
        '  command: "echo"',
        '',
      ].join('\n'),
      'utf-8',
    );
  });

  after(async () => {
    await rm(BASE_DIR, { recursive: true, force: true });
  });

  it('zelto sign --approve emits slice.state.changed event', async () => {
    // Create a slice, freeze it, run gate to create sign request, then approve
    await zelto('create', 'sign-approve-test', '--requirement', 'REQ-1: 签字通过要推进切片状态');
    await writeFile(
      join(BASE_DIR, 'specs', 'slices', 'sign-approve-test.md'),
      '# Sign approve test spec',
      'utf-8',
    );
    await zelto('freeze', 'sign-approve-test');
    const gateResult = await zelto('gate', 'sign-approve-test');
    assert.equal(gateResult.code, 0, `gate should exit 0: ${gateResult.stdout}`);

    // 补一条「验收真跑过」的 gate.result —— 签字前确认项②的判据（ADR-033/051）。
    //
    // 这个项目的 config.yaml 没配 `gate.acceptance` 段，所以门禁②的验收步骤
    // 记为 `skipped`（ADR-033 的 fail-closed 没被触发）。而**签字**这一侧
    // 要求「本片确实被验收过」（D-48）—— 两者口径不同，这里显式补上证据。
    //
    // collectGateFacts 取**最后**一条 gate.result，所以追加即可。
    const eventsDir = join(BASE_DIR, '.zelto', 'events', 'sign-approve-test');
    await mkdir(eventsDir, { recursive: true });
    await appendFile(
      join(eventsDir, 'events.jsonl'),
      `${JSON.stringify({
        ts: new Date().toISOString(),
        type: 'gate.result',
        actor: 'zelto',
        payload: {
          sliceId: 'sign-approve-test',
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
            path: 'tests/acceptance/sign-approve-test',
            command: 'node --test tests/acceptance/sign-approve-test',
            exitCode: 0,
            durationMs: 50,
          },
        },
      })}\n`,
      'utf-8',
    );

    // Now approve
    const { code, stdout } = await zelto('sign', 'sign-approve-test', '--approve');
    assert.equal(code, 0, `sign --approve should exit 0: ${stdout}`);

    // Read events and find slice.state.changed for SIGN_APPROVE
    const events = await readEvents('sign-approve-test');
    const stateChangedEvents = events.filter((e) => e.type === 'slice.state.changed');
    const approveEvent = stateChangedEvents.find((e) => {
      const p = e.payload as Record<string, unknown>;
      return p.event === 'SIGN_APPROVE';
    });
    assert.ok(approveEvent, 'should have SIGN_APPROVE state change event');
    const payload = approveEvent.payload as Record<string, unknown>;
    assert.equal(payload.from, 'completed', 'from should be completed');
    assert.equal(payload.to, 'completed', 'to should be completed');
    assert.equal(payload.event, 'SIGN_APPROVE', 'event should be SIGN_APPROVE');
    assert.equal(payload.sliceId, 'sign-approve-test', 'should reference correct slice');
    assert.ok(approveEvent.ts, 'event should have timestamp');
  });

  it('zelto sign --reject emits slice.state.changed event', async () => {
    // Create a slice, freeze it, run gate, then reject
    await zelto('create', 'sign-reject-test', '--requirement', 'REQ-2: 签字否决要把切片置为已放弃');
    await writeFile(
      join(BASE_DIR, 'specs', 'slices', 'sign-reject-test.md'),
      '# Sign reject test spec',
      'utf-8',
    );
    await zelto('freeze', 'sign-reject-test');
    const gateResult = await zelto('gate', 'sign-reject-test');
    assert.equal(gateResult.code, 0, `gate should exit 0: ${gateResult.stdout}`);

    // Now reject
    const { code, stdout } = await zelto('sign', 'sign-reject-test', '--reject');
    assert.equal(code, 0, `sign --reject should exit 0: ${stdout}`);

    // Read events and find slice.state.changed for SIGN_REJECT
    const events = await readEvents('sign-reject-test');
    const stateChangedEvents = events.filter((e) => e.type === 'slice.state.changed');
    const rejectEvent = stateChangedEvents.find((e) => {
      const p = e.payload as Record<string, unknown>;
      return p.event === 'SIGN_REJECT';
    });
    assert.ok(rejectEvent, 'should have SIGN_REJECT state change event');
    const payload = rejectEvent.payload as Record<string, unknown>;
    assert.equal(payload.from, 'completed', 'from should be completed');
    assert.equal(payload.to, 'abandoned', 'to should be abandoned');
    assert.equal(payload.event, 'SIGN_REJECT', 'event should be SIGN_REJECT');
    assert.equal(payload.sliceId, 'sign-reject-test', 'should reference correct slice');
    assert.ok(rejectEvent.ts, 'event should have timestamp');
  });

  it('zelto sign --reject updates slice state to abandoned', async () => {
    const slice = JSON.parse(await readFile(join(SLICES_DIR, 'sign-reject-test.json'), 'utf-8'));
    assert.equal(slice.state, 'abandoned', 'slice should be in abandoned state');
  });
});
