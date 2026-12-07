// ADR-161 回归测试：三条线，一条都不能坏。
//
//   ① 会话文件**跟着项目根走** —— 不跟着进程 cwd 走。
//   ② **钉不住规格就不许冻结** —— 不许写假哈希。
//   ③ 规格漂移**必须归因** —— 不许只说「被改过」却不说能不能追溯。
//
// 三条守的是同一个原则：**追溯链的基线必须是真的**。
// 钉不住就当场说「钉不住」，而不是留一个「看起来钉住了」的假锚点；
// 察觉到了漂移就当场说清「谁动的手」，而不是丢一个「查不到」的谜。

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';

import { SessionStore } from '../src/adapters/session-store.js';
import { hashSpecFile } from '../src/core/lifecycle/freeze.js';
import {
  attributeSpecDrift,
  describeSpecDrift,
} from '../src/core/lifecycle/spec-drift-attribution.js';

/** 造一个临时 git 仓（里面有一份规格 + 一次 init 提交）。 */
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
  git('commit', '-m', 'init');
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
    const missing = join(tmpdir(), 'zelto-161-no-such-spec.md');
    assert.equal(hashSpecFile(missing), null);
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
  /**
   * 每个场景**独立一个仓库** —— 否则前一个场景留下的提交/改动
   * 会污染下一个场景的判据（「冻结后的提交」是累积的，
   * 而 `frozenAt` 是相对当前时刻算的）。
   */
  let repo: string;

  beforeEach(() => {
    repo = makeGitRepo();
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('冻结**后**有提交改过规格 → `committed`，并给出佐证提交', () => {
    // 冻结时刻必须**夹在两次提交之间**。
    //
    // git 的提交时间戳是**秒级**的 —— 两次提交很可能落在同一秒里，
    // 于是「init 时刻 + 1 秒」可能反而比第二次提交还晚。
    // 所以这里让第二次提交**显式晚于**冻结时刻：用 `GIT_COMMITTER_DATE`
    // 把它钉在冻结之后 —— 这样判据与真实时钟无关，**确定性**（C3）。
    const initAt = execFileSync('git', ['log', '-1', '--format=%cI'], {
      cwd: repo,
      encoding: 'utf-8',
    }).trim();
    const frozenMs = Date.parse(initAt) + 1000;
    const frozenAt = new Date(frozenMs).toISOString();

    writeFileSync(join(repo, 'spec.md'), '# 规格 v2\n', 'utf-8');
    execFileSync('git', ['add', '-A'], { cwd: repo, encoding: 'utf-8' });
    execFileSync('git', ['commit', '-m', '改规格'], {
      cwd: repo,
      encoding: 'utf-8',
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: new Date(frozenMs + 1000).toISOString(),
        GIT_COMMITTER_DATE: new Date(frozenMs + 1000).toISOString(),
      },
    });

    const evidence = attributeSpecDrift('spec.md', frozenAt, repo);
    assert.equal(evidence.attribution, 'committed');
    assert.equal(evidence.commits.length, 1, '只有「改规格」那次提交算冻结后');
    assert.match(evidence.commits[0]!.hash, /^[0-9a-f]{7}$/);
    assert.match(describeSpecDrift(evidence), /有据可查/);
  });

  it('工作区有**未提交**改动 → `uncommitted`', () => {
    // 冻结时刻取**将来** —— 仓库里那条 init 提交是**冻结前**的，
    // 于是「冻结后的提交」一条都没有，只剩工作区这个未提交改动。
    const frozenAt = new Date(Date.now() + 3600_000).toISOString();
    writeFileSync(join(repo, 'spec.md'), '# 规格 v3（未提交）\n', 'utf-8');

    const evidence = attributeSpecDrift('spec.md', frozenAt, repo);
    assert.equal(evidence.attribution, 'uncommitted');
    assert.equal(evidence.dirty, true);
    assert.equal(evidence.commits.length, 0);
    assert.match(describeSpecDrift(evidence), /未提交/);
  });

  it('**查不到**任何改动 → `unknown`（基线不可信，不许说「被改过」）', () => {
    // 冻结时刻在**将来** —— 于是「冻结后的提交」一条都没有，
    // 工作区也是干净的 → 哈希对不上却查不到原因 = 基线本身不可信。
    const future = new Date(Date.now() + 3600_000).toISOString();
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
