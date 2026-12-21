// 优化 #5：`zelto stall <id> --verbose` 的关键路径诊断
//
// 钉两件事：
//   1. 纯判定：从事件流能分出写集冲突 / 失败 gate / 验收卡住 / agent 失败；
//   2. CLI 进程真的把 --verbose 的关键路径打出来（不是只实现了函数没人调）。

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { EventStream } from '../src/core/events/stream.js';
import { SliceStore } from '../src/core/slice/store.js';
import { diagnoseCriticalPath } from '../src/core/stall/diagnose.js';

let dir: string;
let slices: string;
let eventDir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'zelto-stall-verbose-'));
  slices = join(dir, '.zelto', 'slices');
  eventDir = join(dir, '.zelto', 'events');
  mkdirSync(slices, { recursive: true });
  mkdirSync(eventDir, { recursive: true });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

async function makeSlice(id: string, cls = 'gate_retry') {
  const store = new SliceStore(slices);
  const s = store.create(id, 'verbose test');
  s.stall.class = cls as never;
  await store.write(s);
  return store;
}

describe('stall --verbose 关键路径（#5）', () => {
  it('写集冲突 → 点名越界文件与写集修复命令', async () => {
    const store = await makeSlice('v-ws');
    const events = new EventStream(eventDir);
    await store.write({ ...(await store.read('v-ws')), writes: ['src/a.ts'] });
    await events.append('v-ws', 'run.aborted', 'zelto', {
      violations: ['src/b.ts'],
      exitCode: 1,
    });
    const paths = diagnoseCriticalPath(await store.read('v-ws'), await events.read('v-ws'));
    const ws = paths.find((p) => p.kind === 'write-set');
    assert.ok(ws);
    assert.match(ws.summary, /src\/b\.ts/);
    assert.match(ws.repro ?? '', /zelto set --field writes/);
  });

  it('门禁失败 → 点名失败命令 + 失败用例，并给最小复现命令', async () => {
    const store = await makeSlice('v-gate');
    const events = new EventStream(eventDir);
    await events.append('v-gate', 'gate.result', 'zelto', {
      passed: false,
      results: [
        {
          command: 'npm test',
          passed: false,
          failures: [{ test: 'ship 必须说真话', location: 'a.test.ts:10' }],
        },
      ],
    });
    const paths = diagnoseCriticalPath(await store.read('v-gate'), await events.read('v-gate'));
    const gate = paths.find((p) => p.kind === 'gate');
    assert.ok(gate);
    assert.match(gate.summary, /npm test/);
    assert.match(gate.summary, /ship 必须说真话/);
    assert.match(gate.repro ?? '', /--test-name-pattern/);
  });

  it('验收卡住 → 点名 reason，但没有测试名时不编造复现命令', async () => {
    const store = await makeSlice('v-acc');
    const events = new EventStream(eventDir);
    await events.append('v-acc', 'gate.result', 'zelto', {
      passed: false,
      acceptance: { status: 'failed', reason: 'acceptance hung after 180s' },
    });
    const paths = diagnoseCriticalPath(await store.read('v-acc'), await events.read('v-acc'));
    const acc = paths.find((p) => p.kind === 'acceptance');
    assert.ok(acc);
    assert.match(acc.summary, /acceptance hung/);
    assert.equal(acc.repro, null);
  });

  it('CLI 的 --verbose 输出真的含关键路径段', () => {
    // 用最小临时仓：stall 命令只读 .zelto，不需要 git。
    writeFileSync(
      join(slices, 'v-cli.json'),
      JSON.stringify({
        id: 'v-cli',
        title: 'verbose',
        state: 'frozen',
        spec: { path: 'specs/slices/v-cli.md', frozenHash: null, frozenAt: null },
        acceptance: { dir: '', oracleSrc: null },
        baseCommit: null,
        drift: { detected: false, reason: null, at: null },
        trace: { requirements: [], contracts: [], tests: [] },
        traceWaiver: null,
        baseline: false,
        writes: [],
        runs: [],
        clarifyRounds: 0,
        stall: { class: 'gate_retry', autoResolved: 0, gateRetries: 0 },
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }),
      'utf-8',
    );
    const cli = join(process.cwd(), 'dist', 'cli', 'index.js');
    const r = spawnSync('node', [cli, 'stall', 'v-cli', '--verbose'], {
      cwd: dir,
      encoding: 'utf-8',
    });
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /Key paths（verbose/);
  });
});
