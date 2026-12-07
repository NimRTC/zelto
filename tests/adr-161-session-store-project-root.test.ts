// ADR-161 守门测试：三条线，一条都不能坏。
//
//   ① 会话文件**跟着项目根走** —— 不跟着进程 cwd 走。
//   ② **钉不住规格就不许冻结** —— 不许写假哈希。
//   ③ 规格漂移**必须归因** —— 不许只说「被改过」却不说能不能追溯。
//
// ② 与 ③ 同源：漂移归因要能说清「改动能不能追溯」，
// 就得先保证冻结时**真的钉住了**。
//
// 三条守的是同一个原则：**追溯链的基线必须是真的**。
// 钉不住就当场说「钉不住」，而不是留一个「看起来钉住了」的假锚点；
// 察觉到了漂移就当场说清「谁动的手」，而不是丢一个「查不到」的谜。

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { SessionStore } from '../src/adapters/session-store.js';
import { hashSpecFile } from '../src/core/lifecycle/freeze.js';
import {
  attributeSpecDrift,
  describeSpecDrift,
} from '../src/core/lifecycle/spec-drift-attribution.js';

// ── 归因测试用的**固定**时刻 ─────────────────────────────────────────────
//
// 归因判据比的是「**提交时刻** vs 冻结时刻」。
// 用真实时钟会踩到秒的边界 —— 两笔提交可能落在同一秒，
// 于是「提交比冻结晚」这条判据会**随机**翻转（测试偶发红）。
//
// 固定时刻让 git 历史的时间轴**完全可控** —— 判定是确定性的（C3），
// 测试也就不再依赖「跑得够快/够慢」。

/** `init` 那笔提交的提交时刻。 */
const T_INIT = '2026-01-01T00:00:00Z';
/** 冻结时刻 —— 夹在 init 与「改动规格」之间。 */
const T_FROZEN = '2026-01-01T01:00:00Z';
/** 「冻结后改了规格」那笔提交的提交时刻。 */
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

/** 造一个临时 git 仓（里面有一份规格 + 一次 `init` 提交）。 */
function makeGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'zelto-161-git-'));
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  git('init');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'zelto test');
  writeFileSync(join(dir, 'spec.md'), '# 规格 v1\n', 'utf-8');
  git('add', '-A');
  commitAt(dir, T_INIT, 'init');
  return dir;
}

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

describe('ADR-161：钉不住规格就不许冻结（不写假哈希）', () => {
  it('hashSpecFile 对**不存在的规格**返回 null（而不是假哈希）', () => {
    // 用 mkdtemp 造一个**保证不存在**的路径 ——
    // 固定名会被并发进程/上一轮残留互踩（`check-test-tmpdirs.mjs` 守这条）。
    const dir = mkdtempSync(join(tmpdir(), 'zelto-161-missing-'));
    try {
      assert.equal(hashSpecFile(join(dir, 'no-such-spec.md')), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('hashSpecFile 对**真实规格**返回真 sha256', () => {
    const dir = mkdtempSync(join(tmpdir(), 'zelto-161-spec-'));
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

  it('代码里**不许再出现** `sha256:${Date.now()}` 这种假哈希兜底', () => {
    // 假哈希的坏处不是「算错了」，是**判定静默失效**：
    // drift 拿真哈希和它比 → 必不等 → 归因成「规格被改过」，
    // 而真相是「规格从来没被钉住」。
    //
    // 只看**代码行**（去掉注释）—— 注释里可以**提到**这个写法
    // （ADR-161 §10.1 就是拿它当反例写的），但代码里不许**用它**。
    const src = readFileSync(join(process.cwd(), 'src', 'core', 'lifecycle', 'freeze.ts'), 'utf-8');
    const codeLines = src
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('//') && !line.trimStart().startsWith('*'));
    const offending = codeLines.filter((line) => line.includes('sha256:${Date.now()}'));
    assert.deepEqual(offending, [], 'freeze.ts 不许再写假哈希兜底 —— 钉不住就拒绝冻结');
  });
});

describe('ADR-161：规格漂移必须归因', () => {
  // 每个测试**各用各的仓** —— 三个测试测的是三种互斥的归因，
  // 共用一个仓的话前一个测试留下的提交会把后一个的结论顶掉
  // （「committed」提交留在仓里，下一个测试就再也测不出「uncommitted」了）。
  const repos: string[] = [];

  after(() => {
    for (const d of repos) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('冻结**后**有提交改过规格 → `committed`，并给出佐证提交', () => {
    const repo = makeGitRepo();
    repos.push(repo);
    // 冻结时刻夹在「基线提交」与「改动提交」**之间** ——
    // 取「一小时前」会把 `init` 也算成「冻结后改的」，佐证提交就变成 2 个。
    writeFileSync(join(repo, 'spec.md'), '# 规格 v2\n', 'utf-8');
    commitAt(repo, T_CHANGE, '改规格');

    const evidence = attributeSpecDrift('spec.md', T_FROZEN, repo);
    assert.equal(evidence.attribution, 'committed');
    assert.equal(evidence.commits.length, 1);
    assert.match(evidence.commits[0]!.hash, /^[0-9a-f]{7}$/);
    assert.match(describeSpecDrift(evidence), /有据可查/);
  });

  it('工作区有**未提交**改动 → `uncommitted`', () => {
    const repo = makeGitRepo();
    repos.push(repo);
    // 冻结时刻取**将来** —— 仓库里那条 init 提交是**冻结前**的，
    // 于是「冻结后的提交」一条都没有，只剩工作区这个未提交改动。
    const future = '2030-01-01T00:00:00Z';
    writeFileSync(join(repo, 'spec.md'), '# 规格 v2（未提交）\n', 'utf-8');

    const evidence = attributeSpecDrift('spec.md', future, repo);
    assert.equal(evidence.attribution, 'uncommitted');
    assert.equal(evidence.dirty, true);
    assert.equal(evidence.commits.length, 0);
    assert.match(describeSpecDrift(evidence), /未提交/);
  });

  it('**查不到**任何改动 → `unknown`（基线不可信，不许说「被改过」）', () => {
    const repo = makeGitRepo();
    repos.push(repo);
    // 冻结时刻在**将来** —— 于是「冻结后的提交」一条都没有，
    // 工作区也是干净的 → 哈希对不上却查不到原因 = 基线本身不可信。
    const future = '2030-01-01T00:00:00Z';
    const evidence = attributeSpecDrift('spec.md', future, repo);
    assert.equal(evidence.attribution, 'unknown');
    assert.equal(evidence.commits.length, 0);
    assert.equal(evidence.dirty, false);
    // 措辞必须说「查不到」，不许说「被改过」。
    const text = describeSpecDrift(evidence);
    assert.match(text, /查不到/);
    assert.ok(!text.includes('被提交改过'), 'unknown 档不许断言「被改过」');
  });

  it('不是 git 仓 / git 不可用 → `unknown`，不抛', () => {
    const notRepo = mkdtempSync(join(tmpdir(), 'zelto-161-nogit-'));
    try {
      const evidence = attributeSpecDrift('spec.md', new Date().toISOString(), notRepo);
      assert.equal(evidence.attribution, 'unknown');
    } finally {
      rmSync(notRepo, { recursive: true, force: true });
    }
  });
});
