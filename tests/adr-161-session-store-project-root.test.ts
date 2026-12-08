// ADR-161 守门测试：会话文件跟着**项目根**走，不跟着进程 cwd 走。
//
//   病灶：会话文件按**相对路径**定位（落点 = `process.cwd()`），
//   于是「这个适配器在为哪个项目跑」与「会话文件落在哪儿」毫无关系 ——
//   测试跑一轮就把几千个会话文件写进了仓库。
//
//   这个 bug 藏了这么久，是因为测试里有个 `process.chdir()` 变通 ——
//   **测试绿了，bug 还在**。
//
// 守的是同一条原则：**落点必须与「为哪个项目跑」绑定**。
// 追溯链的基线必须是真的 —— 会话文件落在哪儿，就是追溯链的起点。

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { SessionStore } from '../src/adapters/session-store.js';

describe('ADR-161：会话文件跟着项目根走', () => {
  let rootA: string;
  let rootB: string;

  before(() => {
    rootA = mkdtempSync(join(tmpdir(), 'zelto-161-a-'));
    rootB = mkdtempSync(join(tmpdir(), 'zelto-161-b-'));
  });

  after(() => {
    for (const d of [rootA, rootB]) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('会话文件落在**绑定的那个根**下 —— 不是进程 cwd', () => {
    const store = new SessionStore(rootA);
    store.save({
      sessionId: 's1',
      sliceId: 'slice-1',
      agentCommand: 'echo',
      startedAt: new Date().toISOString(),
      status: 'running',
      exitCode: null,
      timeoutMs: null,
      retryCount: 0,
      maxRetries: 2,
      prompt: 'bundle.json',
      output: [],
      agentSessionId: null,
      cwd: rootA,
      resumedFrom: null,
    });

    const expected = join(rootA, '.zelto', 'sessions', 's1.json');
    assert.ok(existsSync(expected), `会话文件应落在 ${expected}`);
    assert.equal(store.path('s1'), expected);
    // 读回来是同一个 —— 不是「写了但读不回来」。
    assert.equal(store.load('s1')?.sliceId, 'slice-1');
  });

  it('两个根不同的 store **互不干扰**（决策 2：root 是实例状态）', () => {
    const a = new SessionStore(rootA);
    const b = new SessionStore(rootB);

    a.save({
      sessionId: 'shared-id',
      sliceId: 'slice-a',
      agentCommand: 'echo',
      startedAt: new Date().toISOString(),
      status: 'running',
      exitCode: null,
      timeoutMs: null,
      retryCount: 0,
      maxRetries: 2,
      prompt: 'a',
      output: [],
      agentSessionId: null,
      cwd: rootA,
      resumedFrom: null,
    });

    // b 里**没有**同名会话 —— a 的写入没有污染 b。
    assert.equal(b.load('shared-id'), null, '另一个根不该看到本根的会话');
    assert.equal(b.list().length, 0);
    // a 里能看到 —— 且**只有**这两个（rootA 是这个 suite 独占的：
    // 上一个用例写的 `s1` 也在这个根下）。
    assert.deepEqual(a.list().sort(), ['s1', 'shared-id']);
  });

  it('默认实例走 cwd —— 不传 root 的老调用方行为不变（决策 3）', async () => {
    const mod = await import('../src/adapters/session-store.js');
    assert.equal(mod.sessionPath('x'), join(process.cwd(), '.zelto', 'sessions', 'x.json'));
  });

  it('读不到 / 坏掉的会话文件 → null，不抛', () => {
    const store = new SessionStore(rootA);
    assert.equal(store.load('never-written'), null);

    writeFileSync(join(rootA, '.zelto', 'sessions', 'broken.json'), '{not json', 'utf-8');
    assert.equal(store.load('broken'), null, '坏文件不该把调用方炸掉');
  });
});
