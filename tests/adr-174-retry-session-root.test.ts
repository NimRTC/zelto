// ADR-174 §3.3 守门测试：重试 / 恢复路径重建 adapter 时，会话文件必须落回**项目根**。
//
//   病灶：`createExecutorAdapter(cwd, projectRoot)` 的 `projectRoot` 是可选参数，
//   缺省成 `process.cwd()`。并行执行器在**重试**时重建 adapter 漏传了它，
//   而重试调用点的 cwd 是切片 worktree → 会话文件写进 worktree，
//   status / 看门狗 / doctor 在项目根下找不到它，worktree 清理时证据一起没了。
//
//   这是「每条路径都接上了 ≠ 每条路径都接全了」的又一次实例（D-56 / D-66 同形态）。
//
// 这里钉两层：
//   1. 契约层：`SessionStore(root)` 的落点只由 root 决定，与 session.cwd 无关；
//   2. 调用点层：`parallel-executor.ts` 重试分支重建 adapter 时**显式传了**
//      projectRoot（读源码文本 —— 这条路径没有可注入的测试缝）。

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { SessionStore } from '../src/adapters/session-store.js';

describe('ADR-174 §3.3：重试 / 恢复路径的会话落点', () => {
  let projectRoot: string;
  let worktree: string;

  before(() => {
    // 模拟真实布局：项目根与切片 worktree 是两个不同的目录。
    projectRoot = mkdtempSync(join(tmpdir(), 'zelto-174-root-'));
    worktree = mkdtempSync(join(tmpdir(), 'zelto-174-wt-'));
  });

  after(() => {
    for (const d of [projectRoot, worktree]) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  const session = (id: string, cwd: string) => ({
    sessionId: id,
    sliceId: 'slice-1',
    agentCommand: 'echo',
    startedAt: new Date().toISOString(),
    status: 'running' as const,
    exitCode: null,
    timeoutMs: null,
    retryCount: 0,
    maxRetries: 2,
    prompt: 'bundle.json',
    output: [],
    agentSessionId: null,
    cwd,
    resumedFrom: null,
  });

  it('契约层：绑定项目根的 store，会话落在项目根，不落在 agent 的工作目录', () => {
    const store = new SessionStore(projectRoot);
    store.save(session('retry-1', worktree));

    assert.ok(
      existsSync(join(projectRoot, '.zelto', 'sessions', 'retry-1.json')),
      '会话文件应落在项目根下',
    );
    assert.ok(
      !existsSync(join(worktree, '.zelto', 'sessions', 'retry-1.json')),
      '会话文件不该落在切片 worktree 里 —— 那会让 status / 看门狗 / doctor 都找不到它',
    );
  });

  it('契约层：落点只由 root 决定，与 session.cwd 无关', () => {
    const a = new SessionStore(projectRoot);
    const b = new SessionStore(worktree);

    a.save(session('same-cwd-a', worktree));
    b.save(session('same-cwd-b', worktree));

    // 两条会话的 cwd 完全相同，但落点跟着各自的 root 走。
    assert.equal(a.path('same-cwd-a'), join(projectRoot, '.zelto', 'sessions', 'same-cwd-a.json'));
    assert.equal(b.path('same-cwd-b'), join(worktree, '.zelto', 'sessions', 'same-cwd-b.json'));
  });

  it('调用点层：并行执行器的重试分支重建 adapter 时传了 projectRoot', () => {
    // 读源码而不是跑真实批次：重试路径需要真 agent 失败才能触发，
    // 没有可注入的测试缝。判据是「createExecutorAdapter(...) 的调用里
    // 有没有第 5 个参数 projectRoot」。
    // 测试跑的是 dist-test/tests/，仓库根在两级之上。
    const source = readFileSync(
      join(import.meta.dirname, '..', '..', 'src', 'cli', 'commands', 'parallel-executor.ts'),
      'utf-8',
    );
    const calls = [...source.matchAll(/createExecutorAdapter\(([^;]*?)\);/gs)].map((m) => m[1]);
    assert.ok(calls.length >= 2, `应至少有两处 createExecutorAdapter 调用，实际 ${calls.length}`);

    for (const [i, call] of calls.entries()) {
      // 去掉行注释再切参数 —— 注释里的逗号与文字不算参数。
      const cleaned = call.replace(/\/\/[^\n]*/g, '');
      const args = splitTopLevelArgs(cleaned);
      assert.ok(
        args.length >= 5 && args[4].trim() === 'projectRoot',
        `parallel-executor.ts 第 ${i + 1} 处 createExecutorAdapter 调用漏传 projectRoot ` +
          `（实际参数：${args.map((a) => a.trim()).join(' | ')}）`,
      );
    }
  });
});

/** 按顶层逗号切参数（忽略括号 / 字符串里的逗号）。 */
function splitTopLevelArgs(src: string): string[] {
  const args: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let current = '';
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      current += ch;
      if (ch === '\\') {
        current += src[++i] ?? '';
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    if (ch === ')' || ch === ']' || ch === '}') depth--;
    if (ch === ',' && depth === 0) {
      args.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) args.push(current);
  return args;
}
