// ADR-181 三期：回移植待办判定（core 纯判定路径）
//
// 这里钉的是**判定口径**，不是 git 本身：
//   - 目标分支历史里有这片（含祖先带入）→ 不报待办
//   - 没有 → 报待办，带目标 label 与修复对象
//   - 拿不到证据（null）→ 不报，不拿猜测冒充「还没回移植」
// git 的真实行为由 adr-126-artifact-evidence.test.ts 里的
// sliceIdsInHistory 用例（真仓库）覆盖。

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { type BackportGitRunner, pendingBackports } from '../src/core/project/backport-evidence.js';

/** 假 git：`history` 是「分支 → 该分支历史上声明过的切片 id」。 */
function fakeGit(history: Record<string, string[]>, opts: { gitBroken?: boolean } = {}) {
  const runner: BackportGitRunner = async (args) => {
    if (args[0] === 'rev-parse' && args[1] === '--is-inside-work-tree')
      return opts.gitBroken ? { ok: false, stdout: '' } : { ok: true, stdout: 'true\n' };
    if (args[0] === 'rev-parse' && args[1] === '--verify') {
      const ref = String(args[2]).replace(/\^\{commit\}$/, '');
      return ref in history ? { ok: true, stdout: '' } : { ok: false, stdout: '' };
    }
    if (args[0] === 'log') {
      const ids = history[String(args[1])] ?? [];
      return {
        ok: true,
        stdout: ids.map((id) => `\x1eabc123\x00fix(${id}): 修好\n\nRefs-Slice: ${id}\n`).join(''),
      };
    }
    return { ok: false, stdout: '' };
  };
  return runner;
}

const branchOf = (label: string) => `version/${label}`;

describe('ADR-181: pendingBackports（回移植待办）', () => {
  it('已落入目标分支 → 不报待办', async () => {
    const out = await pendingBackports(
      'repo',
      [{ id: 's-1', fixesRef: 'BUG-9', backportTo: ['v3'] }],
      branchOf,
      fakeGit({ 'version/v3': ['s-1'] }),
    );
    assert.deepEqual(out, []);
  });

  it('未落入 → 报待办，带目标 label 与修复对象', async () => {
    const out = await pendingBackports(
      'repo',
      [{ id: 's-1', fixesRef: 'BUG-9', backportTo: ['v3'] }],
      branchOf,
      fakeGit({ 'version/v3': ['s-other'] }),
    );
    assert.deepEqual(out, [{ id: 's-1', to: 'v3', fixesRef: 'BUG-9' }]);
  });

  it('目标分支不存在 → 一定没落入，报待办', async () => {
    const out = await pendingBackports(
      'repo',
      [{ id: 's-1', backportTo: ['v9'] }],
      branchOf,
      fakeGit({}),
    );
    assert.deepEqual(out, [{ id: 's-1', to: 'v9', fixesRef: null }]);
  });

  it('多目标逐个判：落入的不报、没落入的报', async () => {
    const out = await pendingBackports(
      'repo',
      [{ id: 's-1', backportTo: ['v2', 'v3'] }],
      branchOf,
      fakeGit({ 'version/v2': ['s-1'], 'version/v3': [] }),
    );
    assert.deepEqual(out, [{ id: 's-1', to: 'v3', fixesRef: null }]);
  });

  it('拿不到 git 证据 → 不报（不知道 ≠ 还没回移植）', async () => {
    const out = await pendingBackports(
      'repo',
      [{ id: 's-1', backportTo: ['v3'] }],
      branchOf,
      fakeGit({ 'version/v3': [] }, { gitBroken: true }),
    );
    assert.deepEqual(out, []);
  });
});
