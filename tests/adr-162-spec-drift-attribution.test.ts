// ADR-162 守门测试：规格漂移必须归因，冻结钉不住就拒绝。
//
//   规格漂移只说「今天的规格 ≠ 冻结时的规格」——
//   人拿到它只会去查「谁改了规格」，于是归因必须回答那件事。
//
//   另外守「**钉不住就不许冻结**」：假哈希把「钉不住」伪装成「被篡改」，
//   让排查从第一步就走错方向。
//
// 这些断言同源：漂移归因与假哈希是同一个病灶的两面 ——
//   归因要能说清「改动能不能追溯」，
//   就得先保证冻结时**真的钉住了**。

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { hashSpecFile } from '../src/core/lifecycle/freeze.js';
import {
  attributeSpecDrift,
  describeSpecDrift,
} from '../src/core/lifecycle/spec-drift-attribution.js';

/**
 * 三枚**固定**的时刻（2026-01-01 那一带）——
 * 归因判据比的是「提交时刻 vs 冻结时刻」，
 * 用固定时刻才不会踩到秒的边界（两笔提交可能落在同一秒）。
 */
const T_INIT = '2026-01-01T00:00:00Z';
/** 冻结时刻 —— 夹在 init 与改动之间。 */
const T_FROZEN = '2026-01-01T01:00:00Z';
/** 「冻结后改了规格」那笔提交的时刻。 */
const T_CHANGE = '2026-01-01T02:00:00Z';

/** 以**指定时刻**提交 —— 让 git 历史的时间轴完全可控。 */
function commitAt(repo: string, at: string, message: string): void {
  execFileSync('git', ['add', '-A'], { cwd: repo, encoding: 'utf-8' });
  execFileSync('git', ['commit', '-m', message], {
    cwd: repo,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_DATE: at,
      GIT_COMMITTER_DATE: at,
    },
  });
}

/**
 * 造一个临时 git 仓。
 *
 * 返回仓目录**和** `init` 那笔提交的提交时刻。
 */
function makeGitRepo(): { repo: string; initCommittedAt: string } {
  const dir = mkdtempSync(join(tmpdir(), 'zelto-162-git-'));
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'zelto test');
  writeFileSync(join(dir, 'spec.md'), '# 规格 v1\n', 'utf-8');
  git('add', '-A');
  // **显式指定提交时刻** —— 归因判据比的是「提交时刻 vs 冻结时刻」，
  // 靠真实时钟碰时序是不稳定的（两笔提交可能落在同一秒）。
  commitAt(dir, T_INIT, 'init');
  const initCommittedAt = git('log', '-1', '--format=%cI').trim();
  return { repo: dir, initCommittedAt };
}

describe('ADR-162：钉不住规格就不许冻结（不写假哈希）', () => {
  it('hashSpecFile 对**不存在的规格**返回 null（而不是假哈希）', () => {
    // 用 mkdtemp 造一个**保证不存在**的路径 ——
    // 固定名会被并发进程/上一轮残留互踩（`check-test-tmpdirs.mjs` 守这条）。
    const dir = mkdtempSync(join(tmpdir(), 'zelto-162-missing-'));
    try {
      assert.equal(hashSpecFile(join(dir, 'no-such-spec.md')), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('hashSpecFile 对**真实规格**返回真 sha256', () => {
    const dir = mkdtempSync(join(tmpdir(), 'zelto-162-spec-'));
    try {
      const p = join(dir, 'spec.md');
      writeFileSync(p, '# 规格\n', 'utf-8');
      const h = hashSpecFile(p);
      assert.ok(h, '读得到就该有哈希');
      // 真哈希的形状 —— 不许是 `sha256:<时间戳>` 那种**永远对不上**的东西。
      assert.match(h!, /^sha256:[0-9a-f]{64}$/, `哈希形状不对：${h}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('代码里**不许再出现** `sha256:${Date.now()}` 这种假哈希兜底', async () => {
    // 假哈希的坏处不是「算错了」，是**判定静默失效**：
    // drift 拿真哈希和它比 → 必不等 → 归因成「规格被改过」，
    // 而真相是「规格从来没被钉住」。
    //
    // 只看**代码行**（去掉注释）—— 注释里可以**提到**这个写法
    // （ADR-161 §10.1 就是拿它当反例写的），但代码里不许**用它**。
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(join(process.cwd(), 'src', 'core', 'lifecycle', 'freeze.ts'), 'utf-8');
    const codeLines = src
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('//') && !line.trimStart().startsWith('*'));
    const offending = codeLines.filter((line) => line.includes('sha256:${Date.now()}'));
    assert.deepEqual(offending, [], 'freeze.ts 不许再写假哈希兜底 —— 钉不住就拒绝冻结');
  });
});

describe('ADR-162：规格漂移必须归因', () => {
  // 每个测试**各用各的仓** —— 三个测试测的是三种互斥的归因，
  // 共用一个仓的话前一个测试留下的提交会把后一个的结论顶掉
  // （「committed」提交留在仓里，下一个测试就再也测不出「uncommitted」了）。
  let base: { repo: string; initCommittedAt: string };
  const repos: string[] = [];

  before(() => {
    base = makeGitRepo();
    repos.push(base.repo);
  });

  after(() => {
    for (const d of repos) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('冻结**后**有提交改过规格 → `committed`，并给出佐证提交', () => {
    // 冻结时刻夹在「基线提交」与「改动提交」**之间** ——
    // 取「一小时前」会把 `init` 也算成「冻结后改的」，佐证提交就变成 2 个。
    const frozenAt = T_FROZEN;
    // 冻结之后改规格并提交 —— 这是「有据可查」的改动。
    writeFileSync(join(base.repo, 'spec.md'), '# 规格 v2\n', 'utf-8');
    commitAt(base.repo, T_CHANGE, '改规格');

    const evidence = attributeSpecDrift('spec.md', frozenAt, base.repo);
    assert.equal(evidence.attribution, 'committed');
    assert.equal(evidence.commits.length, 1);
    assert.match(evidence.commits[0]!.hash, /^[0-9a-f]{7}$/);
    assert.match(describeSpecDrift(evidence), /有据可查/);
  });

  it('工作区有**未提交**改动 → `uncommitted`', () => {
    // 干净的仓 —— 仓里只有 `init` 那笔提交，而冻结时刻在它**之后**，
    // 于是「冻结后的提交」一条都没有。
    const fresh = makeGitRepo();
    repos.push(fresh.repo);
    const frozenAt = T_FROZEN;

    // 未提交 —— 今天的规格不在任何提交里，没人评审过。
    writeFileSync(join(fresh.repo, 'spec.md'), '# 规格 v3（未提交）\n', 'utf-8');

    const evidence = attributeSpecDrift('spec.md', frozenAt, fresh.repo);
    assert.equal(evidence.attribution, 'uncommitted');
    assert.equal(evidence.dirty, true);
    assert.match(describeSpecDrift(evidence), /未提交/);
  });

  it('**查不到**任何改动 → `unknown`（基线不可信，不许说「被改过」）', () => {
    // 干净的仓 + 工作区干净 + 冻结时刻在**将来**
    // → 「冻结后的提交」一条都没有，哈希却对不上 = 基线本身不可信。
    const fresh = makeGitRepo();
    repos.push(fresh.repo);
    const future = new Date(Date.now() + 3600_000).toISOString();

    const evidence = attributeSpecDrift('spec.md', future, fresh.repo);
    assert.equal(evidence.attribution, 'unknown');
    assert.equal(evidence.commits.length, 0);
    assert.equal(evidence.dirty, false);
    // 措辞必须说「查不到」，不许说「被改过」。
    const text = describeSpecDrift(evidence);
    assert.match(text, /查不到/);
    assert.ok(!text.includes('被提交改过'), 'unknown 档不许断言「被改过」');
  });

  it('不是 git 仓 / git 不可用 → `unknown`，不抛', () => {
    const notRepo = mkdtempSync(join(tmpdir(), 'zelto-162-nogit-'));
    try {
      const evidence = attributeSpecDrift('spec.md', T_FROZEN, notRepo);
      assert.equal(evidence.attribution, 'unknown');
    } finally {
      rmSync(notRepo, { recursive: true, force: true });
    }
  });
});
