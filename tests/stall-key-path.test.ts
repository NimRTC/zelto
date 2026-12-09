// 可观测性 #5：zelto stall <id> 的「关键路径 + 下一步」
//
// 钉两件事：
//   1. 每个停机分类都有**可执行**的下一步建议（不是空话），未知分类为 null；
//   2. stall <id> 在门禁失败后真的把失败证据打出来（命令名 + 失败用例），
//      而不是只给一个分类让人自己去翻日志。
// 证据来自事件流（gate.result），不另造来源。

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { stallNextStep } from '../src/core/stall/next-step.js';
import type { StallClass } from '../src/core/stall/types.js';

const ALL_CLASSES: StallClass[] = [
  'permission_prompt',
  'environment_failure',
  'context_exhaustion',
  'cognitive_stuck',
  'plan_gate',
  'budget_exhausted',
  'gate_retry',
  'agent_question',
  'human_halt',
  'usage_limit',
];

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8' });
}

describe('stallNextStep：分类 → 下一步建议', () => {
  it('10 个分类每个都有非空建议，且不是泛泛的「请检查」', () => {
    for (const cls of ALL_CLASSES) {
      const advice = stallNextStep(cls);
      assert.ok(advice && advice.trim().length > 0, `${cls} 应该有建议`);
      assert.ok(!/^请检查一下?$/.test(advice.trim()), `${cls} 的建议不能是空话：${advice}`);
    }
  });

  it('不同分类给出不同建议（不是一句通用话复制 10 份）', () => {
    const all = ALL_CLASSES.map((c) => stallNextStep(c));
    assert.equal(new Set(all).size, ALL_CLASSES.length);
  });

  it('null（没有停机分类）→ null，不编造建议', () => {
    assert.equal(stallNextStep(null), null);
  });
});

describe('zelto stall <id>：关键路径来自事件流', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'zelto-stall-keypath-'));
    git(['init', '-q', '-b', 'main'], dir);
    git(['config', 'user.email', 'test@zelto.local'], dir);
    git(['config', 'user.name', 'zelto test'], dir);
    writeFileSync(join(dir, 'keep.txt'), 'keep\n', 'utf-8');
    git(['add', '-A'], dir);
    git(['commit', '-q', '-m', 'init'], dir);

    mkdirSync(join(dir, '.zelto', 'slices'), { recursive: true });
    const now = '2026-01-01T00:00:00.000Z';
    writeFileSync(
      join(dir, '.zelto', 'slices', 'kp-slice.json'),
      JSON.stringify(
        {
          id: 'kp-slice',
          title: '关键路径片',
          state: 'frozen',
          spec: { path: 'specs/slices/kp-slice.md', frozenHash: null, frozenAt: null },
          acceptance: { dir: 'tests/acceptance/kp-slice/', oracleSrc: null },
          baseCommit: null,
          drift: { detected: false, reason: null, at: null },
          trace: { requirements: [], contracts: [], tests: [] },
          traceWaiver: null,
          baseline: false,
          writes: [],
          runs: [],
          clarifyRounds: 0,
          stall: { class: 'gate_retry', autoResolved: 2, gateRetries: 2 },
          createdAt: now,
          updatedAt: now,
        },
        null,
        2,
      ),
      'utf-8',
    );

    // 一条门禁失败事件：带命令名与结构化失败清单（ZD-027 的形状）。
    mkdirSync(join(dir, '.zelto', 'events', 'kp-slice'), { recursive: true });
    const evt = {
      seq: 1,
      ts: now,
      type: 'gate.result',
      actor: 'test',
      payload: {
        sliceId: 'kp-slice',
        passed: false,
        retryCount: 2,
        totalDurationMs: 1234,
        results: [
          {
            command: 'npm test',
            passed: false,
            exitCode: 1,
            stdout: '',
            stderr: 'AssertionError: expected 1 to equal 2',
            failures: [
              {
                test: 'ship 必须说真话',
                message: 'expected 1 to equal 2',
                location: 'a.test.ts:10',
              },
            ],
            reportedFailureCount: 1,
            runner: 'node-test',
          },
        ],
      },
    };
    writeFileSync(
      join(dir, '.zelto', 'events', 'kp-slice', 'events.jsonl'),
      `${JSON.stringify(evt)}\n`,
      'utf-8',
    );
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  it('打印失败的命令名、失败用例与下一步建议', () => {
    const cli = join(process.cwd(), 'dist', 'cli', 'index.js');
    const r = spawnSync('node', [cli, 'stall', 'kp-slice'], { cwd: dir, encoding: 'utf-8' });
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    const out = r.stdout;
    assert.ok(out.includes('Key path'), `应有 Key path 段：\n${out}`);
    assert.ok(out.includes('npm test'), `应点名失败的命令：\n${out}`);
    assert.ok(out.includes('ship 必须说真话'), `应列出失败用例：\n${out}`);
    assert.ok(out.includes('Next step'), `应给出下一步：\n${out}`);
    assert.ok(out.includes('门禁重试'), `gate_retry 的建议应提到门禁重试：\n${out}`);
  });
});
