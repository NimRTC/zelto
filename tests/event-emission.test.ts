import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

// 临时目录名带上 **pid + 随机后缀**，不只用 `Date.now()`。
//
// 为什么：全量 `npm test` 会并发跑几十个测试文件，两个文件若在同一毫秒
// 启动，`Date.now()` 会给出**同一个**目录名 —— 于是两个文件共用一个
// 临时目录，A 的 `after` 里的 `rm -rf` 把 B 正在用的状态删了。
// 症状是随机地红「期望 1 条事件，实到 0 条」，且**单独跑必绿**。
//
// 这不是本文件独有的问题（`zelto-clarify-test-` 前缀就有两个文件撞名），
// 但事件发射这条断言最敏感，所以先把它修成**不可能撞名**。
const TEST_DIR = join(
  tmpdir(),
  `zelto-event-test-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
);
const CLI_SCRIPT = join(process.cwd(), 'dist', 'cli', 'index.js');

describe('event emission', () => {
  before(async () => {
    await mkdir(join(TEST_DIR, '.zelto', 'slices'), { recursive: true });
    await mkdir(join(TEST_DIR, '.zelto', 'events'), { recursive: true });
    await mkdir(join(TEST_DIR, '.zelto', 'locks'), { recursive: true });
    await mkdir(join(TEST_DIR, 'specs', 'slices'), { recursive: true });
    await mkdir(join(TEST_DIR, 'policy'), { recursive: true });
  });

  after(async () => {
    await rm(TEST_DIR, { recursive: true, force: true });
  });

  function runCommand(...args: string[]): Promise<{ stdout: string; code: number }> {
    return new Promise((resolve, reject) => {
      const child = spawn('node', [CLI_SCRIPT, ...args], {
        cwd: TEST_DIR,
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
      child.on('close', (code) => resolve({ stdout: stdout || stderr, code: code ?? 1 }));
      child.on('error', reject);
    });
  }

  async function readEvents(
    sliceId: string,
  ): Promise<Array<{ type?: string; payload?: Record<string, unknown> }>> {
    try {
      const content = await readFile(
        join(TEST_DIR, '.zelto', 'events', sliceId, 'events.jsonl'),
        'utf-8',
      );
      return content
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { type?: string; payload?: Record<string, unknown> });
    } catch {
      return [];
    }
  }

  it('emits spec.frozen on freeze', async () => {
    const created = await runCommand(
      'create',
      'event-freeze-test',
      '--title',
      'Freeze Event',
      '--requirement',
      'REQ-1: 冻结要留下 spec.frozen 事件',
    );
    assert.equal(created.code, 0, `create 应当成功：${created.stdout}`);
    await writeFile(
      join(TEST_DIR, 'specs', 'slices', 'event-freeze-test.md'),
      '# freeze event',
      'utf-8',
    );
    const frozen = await runCommand('freeze', 'event-freeze-test');
    assert.equal(frozen.code, 0, `freeze 应当成功：${frozen.stdout}`);

    const events = await readEvents('event-freeze-test');
    const frozenEvts = events.filter((e) => e.type === 'spec.frozen');
    assert.equal(
      frozenEvts.length,
      1,
      `Should have 1 spec.frozen event（实际 ${events.length} 条：${JSON.stringify(events)}）`,
    );
    assert.ok(frozenEvts[0].payload?.frozenHash);
    assert.ok(frozenEvts[0].payload?.frozenAt);
  });

  it('emits spec.checked on check', async () => {
    const created = await runCommand(
      'create',
      'event-check-test',
      '--title',
      'Check Event',
      '--requirement',
      'REQ-2: 门禁①检查要留下 spec.checked 事件',
    );
    assert.equal(created.code, 0, `create 应当成功：${created.stdout}`);
    await writeFile(
      join(TEST_DIR, 'specs', 'slices', 'event-check-test.md'),
      '# check event',
      'utf-8',
    );
    const frozen = await runCommand('freeze', 'event-check-test');
    assert.equal(frozen.code, 0, `freeze 应当成功：${frozen.stdout}`);
    const checked = await runCommand('check', 'event-check-test');
    assert.equal(checked.code, 0, `check 应当成功：${checked.stdout}`);

    const events = await readEvents('event-check-test');
    const checkEvts = events.filter((e) => e.type === 'spec.checked');
    assert.equal(
      checkEvts.length,
      1,
      `Should have 1 spec.checked event（实际 ${events.length} 条：${JSON.stringify(events)}）`,
    );
  });

  it('emits spec.frozen via clarify --auto', async () => {
    const created = await runCommand('create', 'event-clarify-test', '--title', 'Clarify Event');
    assert.equal(created.code, 0, `create 应当成功：${created.stdout}`);
    const clarified = await runCommand('clarify', 'event-clarify-test', '--auto');
    assert.equal(clarified.code, 0, `clarify --auto 应当成功：${clarified.stdout}`);

    const events = await readEvents('event-clarify-test');
    const frozenEvts = events.filter((e) => e.type === 'spec.frozen');
    assert.equal(
      frozenEvts.length,
      1,
      `Should have 1 spec.frozen from clarify（实际 ${events.length} 条：${JSON.stringify(events)}）`,
    );
  });

  it('emits slice.drift_detected on hash mismatch', async () => {
    const created = await runCommand(
      'create',
      'event-drift-test',
      '--title',
      'Drift Event',
      '--requirement',
      'REQ-3: 规格漂移要留下 slice.drift_detected 事件',
    );
    assert.equal(created.code, 0, `create 应当成功：${created.stdout}`);
    await writeFile(
      join(TEST_DIR, 'specs', 'slices', 'event-drift-test.md'),
      '# original',
      'utf-8',
    );
    const frozen = await runCommand('freeze', 'event-drift-test');
    assert.equal(frozen.code, 0, `freeze 应当成功：${frozen.stdout}`);

    // Modify spec to trigger drift
    await writeFile(
      join(TEST_DIR, 'specs', 'slices', 'event-drift-test.md'),
      '# modified',
      'utf-8',
    );
    const checked = await runCommand('check', 'event-drift-test');
    // 退出码必须是 1 —— 漂移是阻断项（ADR-032 §3.4：「有问题返回 1」）。
    //
    // 这条断言以前写的是 0，是**测试写错了**，不是 CLI 写错了：
    // ADR-032 §7 存量测试同步表里明确写着「漂移检测用例的期望从 0 改为 1」。
    // 写成 0 等于让「漂移被检出了但门禁说没事」也判过 —— 那门禁①就没有闸门。
    assert.equal(checked.code, 1, `漂移时 check 应当以 1 退出（ADR-032 §3.4）：${checked.stdout}`);

    const events = await readEvents('event-drift-test');
    const driftEvts = events.filter((e) => e.type === 'slice.drift_detected');
    assert.equal(driftEvts.length, 1, 'Should have 1 slice.drift_detected event');
    assert.ok(driftEvts[0].payload?.expectedHash);
    assert.ok(driftEvts[0].payload?.actualHash);
  });
});
