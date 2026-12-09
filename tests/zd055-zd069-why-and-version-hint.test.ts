// ZD-069 剩余问题 · ZD-055 剩余问题 —— 两条「错误信息说不清前提」的收尾
//
// ── ZD-069 剩余问题 ──────────────────────────────────────────────
//
//   修法 D 把「被保护域遮蔽的策略规则」做成了 `zelto check` 的一次提示，
//   但 `zelto why <path>` 仍是**单路径判定**：它只告诉你 deny，
//   不告诉你「你的 allow 规则写着允许，只是它永远不生效」。
//   两种结论的下一步完全不同（换路径 vs 找 zelto 要能力），
//   把它们混成一句 deny，人就只能自己再猜一次。
//
//   本文件钉住：目标命中的遮蔽规则要被列出来，与目标无关的不许出现；
//   读操作 / 兜底策略上不许报（保护域只拦 write，兜底规则不是项目写的）。
//
// ── ZD-055 剩余问题 ──────────────────────────────────────────────
//
//   版本工作目录的「外层基准」判定依赖一条 git 事实：HEAD 在
//   `version/<label>` 上。判不出来时按保守方向跳过是**对的**，
//   但错误信息里必须说出这个前提 —— 否则人看到「工作目录不存在」
//   会以为自己没跑过 `zelto version start`。
//
//   本文件钉住：不在版本分支（含游离 HEAD）时，提示要说「外层基准跳过了」
//   并给出切分支的办法；已在版本分支上却找不到目录时，用**不同的**措辞
//   （那说明目录真不在，或建在别处）。

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { shadowedRulesForTarget } from '../src/cli/commands/policy-why.js';
import { PROTECTED_PATTERNS } from '../src/core/policy/engine.js';
import { WorktreeManager } from '../src/core/worktree/manager.js';

// ──────────────────────────────────────────────────────────────────────────
// ZD-069：`zelto why` 并排展示「被遮蔽的规则」
// ──────────────────────────────────────────────────────────────────────────

const projectPolicy = {
  source: 'project' as const,
  protected: [...PROTECTED_PATTERNS],
  rules: [
    {
      id: 'allow-write-scripts',
      match: { path: 'scripts/**', operation: 'write' as const },
      action: 'allow' as const,
      basis: 'policy.yaml#allow-write-scripts',
    },
    {
      id: 'allow-src-ts',
      match: { path: 'src/**/*.ts', operation: 'write' as const },
      action: 'allow' as const,
      basis: 'policy.yaml#allow-src-ts',
    },
  ],
};

describe('ZD-069 · zelto why 列出与目标相关的遮蔽规则', () => {
  it('目标落在被遮蔽规则上 → 列出该规则与遮蔽它的保护域', () => {
    const out = shadowedRulesForTarget(projectPolicy, 'scripts/measure.py', 'write');
    assert.equal(out.length, 1, `实际：${JSON.stringify(out)}`);
    assert.equal(out[0]?.ruleId, 'allow-write-scripts');
    assert.equal(out[0]?.protectedPattern, 'scripts/**');
    assert.match(out[0]?.reason ?? '', /永远(不会)?生效/);
  });

  it('与目标无关的遮蔽规则**不许**出现（why 只解释这一个路径）', () => {
    const out = shadowedRulesForTarget(projectPolicy, 'src/foo.ts', 'write');
    assert.deepEqual(out, []);
  });

  it('读操作不报遮蔽（保护域只拦 write）', () => {
    assert.deepEqual(shadowedRulesForTarget(projectPolicy, 'scripts/measure.py', 'read'), []);
  });

  it('兜底策略不报遮蔽（规则不是项目作者写的，提示等于诬告）', () => {
    const fallback = { ...projectPolicy, source: 'fallback' as const };
    assert.deepEqual(shadowedRulesForTarget(fallback, 'scripts/measure.py', 'write'), []);
  });
});

// ──────────────────────────────────────────────────────────────────────────
// ZD-055：版本工作目录找不到时，提示要说清「外层基准判定」的前提
// ──────────────────────────────────────────────────────────────────────────

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });

/** 造一个带初始提交的临时仓库。 */
function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'zelto-zd055-'));
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'commit', '--allow-empty', '-m', 'init');
  return dir;
}

const repos: string[] = [];
after(() => {
  for (const r of repos) rmSync(r, { recursive: true, force: true });
});

describe('ZD-055 · 版本工作目录缺失时的提示必须说出前提', () => {
  it('不在版本分支上 → 提示点明「外层基准跳过了」并给切分支的办法', () => {
    const repo = makeRepo();
    repos.push(repo);
    const hint = new WorktreeManager(repo).versionLookupHint('v9');
    assert.ok(hint, 'main 分支上必须给提示');
    assert.match(hint, /外层基准/, '必须说出「外层基准」这条判定');
    assert.match(hint, /version\/v9/, '必须给出要切到的具体分支名');
    assert.match(hint, /main/, '必须说出当前在哪个分支');
  });

  it('持有游离 HEAD → 提示要如实说 detached，不冒充分支名', () => {
    const repo = makeRepo();
    repos.push(repo);
    // 检出游离 HEAD：--abbrev-ref HEAD 返回字面量 "HEAD"。
    const sha = git(repo, 'rev-parse', 'HEAD').trim();
    git(repo, 'checkout', '--detach', sha);
    const hint = new WorktreeManager(repo).versionLookupHint('v9');
    assert.ok(hint);
    assert.match(hint, /游离 HEAD|detached/);
    assert.doesNotMatch(hint, /在 main 分支上/, '游离 HEAD 不许被说成 main');
  });

  it('已在版本分支上仍找不到目录 → 用不同的措辞（目录真不在）', () => {
    const repo = makeRepo();
    repos.push(repo);
    git(repo, 'checkout', '-b', 'version/v9');
    const hint = new WorktreeManager(repo).versionLookupHint('v9');
    assert.ok(hint);
    assert.match(hint, /version\/v9/);
    assert.doesNotMatch(hint, /外层基准.*跳过|跳过了/, '已判过外层基准，不许说「跳过了」');
  });
});
