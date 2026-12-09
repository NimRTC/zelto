// ZD-079：超时之后**去查**，而不是笼统地说「可能已经执行了一部分」
//
// 病灶（实测 NimRTC `version/v9` 交付，2026-12-08）：
//
//   驾驶舱点「确认交付」→ CLI 跑了 300 秒 → 驾驶舱报：
//     「执行超时（300 秒）—— 操作**可能已经执行了一部分**。
//       不要重试（重试可能合两次）；先用 zelto events 与 git log 查清楚现状。」
//
//   而 git 里的**事实**是：
//     · tag `plan-1796184654851/v9` **已经打好**；
//     · `version/v9` **已经是 HEAD 的祖先** —— 合入**成功**了；
//     · 但 `version.delivered` 事件**没写**，版本计划里 v9 仍是 `integrated`。
//
//   也就是说：**这一版交付成功**了（tag 打了、合并完成了），
//   只是流程在「打 tag 之后、写事件之前」被掐断了。
//
//   而驾驶舱说的是「可能已经执行了一部分」——
//   **字面正确，但把一个已经成功的操作说成了「不确定的半成品」**。
//   人被这句话吓住：不敢重试（怕合两次）、不敢查（不知道查什么）、
//   也不敢确认（怕自己在骗自己）。**最坏的结果是这一版白跑。**
//
// ── 根因 ──────────────────────────────────────────────────────
//
//   1. 超时只掐了 `child.kill()` —— `execFileSync` 跑的 git 子进程
//      不在 CLI 的进程树里（Windows 上更杀不掉），git 还在跑，
//      可能**继续把这次交付做完** —— 驾驶舱这边已经在报失败了。
//      ADR-055 早就有 `adapters/process-tree.ts` 的 `killProcessTree`，
//      **驾驶舱这条路径没接上**。
//
//   2. 超时之后**没有任何事后取证** —— ADR-147 决策十一只要求
//      「说清楚」，没要求「去查」。而驾驶舱**完全查得了**：
//      tag 在不在、版本分支合没合进去、事件写了没 —— 全是 git 事实。
//
//   3. 失败没有结构化归因 —— 超时这条路**绕过了 ADR-158 的码表**，
//      于是驾驶舱没有码、没有归因、没有一键修。
//
// ── 修法 ──────────────────────────────────────────────────────
//
//   · 超时 → 掐**整棵进程树**（`killProcessTree`），宽限后强杀；
//   · 超时 → **去查 git 事实**，给出三态：
//       `completed`（已做完，别重跑）/ `partial`（做了一半，按清单收尾）/
//       `not-started`（没动过，可以重跑）；查不出 → `unknown`（如实说）；
//   · 结论**结构化**（码 + 归因 + 证据 + 下一步），与 ADR-158 同形。
//
// ── 本文件钉住 ─────────────────────────────────────────────────
//
//   1. **三态判据**（最关键）：在临时 git 仓里造出
//      「tag 在 + 已合入」「tag 在 + 没合入」「都没」三种事实，
//      断言各自落到 `completed` / `partial` / `not-started`，
//      且**证据**里带着具体的事实（tag 名、commit、分支名）。
//   2. **「完成了一半」不被当成「完成」**：tag 在 + 已合入 + 事件没写
//      → `operation-completed-but-unrecorded`（**partial**），不是 completed。
//      —— 这正是 v9 的实测形态，也是最容易被糊弄过去的一处。
//   3. **反向**：git 上什么都没有 → `not-started`，且明确说「可以安全重跑」。
//   4. **查不出来 → 如实说**：查不到事件目录时**不**当作「事件没写」
//      （`unknown` 不能冒充 `partial` —— 否则人以为自己白跑了）。
//   5. **不给「假结论」**：任何情况下都要给**证据**，不能只给一句话。

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { diagnoseOperation } from '../src/core/operation/diagnosis.js';

const TEST_DIR = join(tmpdir(), `zelto-zd079-${Date.now()}`);

function git(...args: string[]): string {
  return execFileSync('git', args, {
    cwd: TEST_DIR,
    encoding: 'utf-8',
    timeout: 20_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/** 造一个「有初始提交」的临时仓。 */
async function initRepo(): Promise<void> {
  await mkdir(TEST_DIR, { recursive: true });
  git('init', '--initial-branch=main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  await writeFile(join(TEST_DIR, 'README.md'), '# t\n', 'utf-8');
  git('add', '.');
  git('commit', '-m', 'init');
}

/**
 * 造出「版本分支已合入 main」的事实。
 *
 * 注意：这里合入的是**真实分支**（`git merge`），不是只写 ref ——
 * 因为判据是 `is-ancestor`（真实拓扑），假的 ref 骗不过它。
 */
async function makeVersionBranchMerged(branch: string, fileName: string): Promise<void> {
  git('checkout', '-b', branch);
  await writeFile(join(TEST_DIR, fileName), 'x\n', 'utf-8');
  git('add', '.');
  git('commit', '-m', `work on ${branch}`);
  git('checkout', 'main');
  git('merge', '--no-ff', '-m', `merge ${branch}`, branch);
}

describe('ZD-079：超时后的取证 —— 三态结论', () => {
  before(async () => {
    await initRepo();
  });

  after(async () => {
    await rm(TEST_DIR, { recursive: true, force: true });
  });

  it('tag 在 + 已合入 + 事件已写 → completed', async () => {
    await makeVersionBranchMerged('version/v9', 'v9-work.txt');
    const tag = 'plan-1/v9';
    git('tag', '-a', tag, '-m', 'v9');
    // 事件写了 → 收尾也做完了。
    const evDir = join(TEST_DIR, '.zelto', 'events', 'version-v9');
    await mkdir(evDir, { recursive: true });
    await writeFile(
      join(evDir, 'events.jsonl'),
      `${JSON.stringify({ type: 'version.delivered', version: 'v9' })}\n`,
      'utf-8',
    );

    const d = diagnoseOperation({
      repoRoot: TEST_DIR,
      kind: 'ship',
      versionLabel: 'v9',
      versionBranch: 'version/v9',
      tag,
      targetBranch: 'main',
    });

    assert.equal(d.outcome, 'completed');
    assert.equal(d.code, 'operation-completed');
    assert.equal(d.actor, 'none');
    // 证据里必须带**具体事实**（tag 名 + commit），不是空话。
    assert.ok(
      d.evidence.some((e) => e.includes(tag)),
      `证据里应有 tag 名，实际：${JSON.stringify(d.evidence)}`,
    );
    assert.ok(d.evidence.some((e) => e.includes('version/v9')));
  });

  it('tag 在 + 已合入 + 事件没写 → partial（不是 completed）—— v9 的实测形态', async () => {
    // **独立造一个仓**（不依赖上一个 it 的状态）——
    // 测试之间共享状态是最容易骗人的那种坑：
    // 上一个 it 失败时，这一个 it 会给出**看似正确**的假象。
    const dir = join(TEST_DIR, '..', `zelto-zd079-b2-${Date.now()}`);
    await mkdir(dir, { recursive: true });
    const g = (...args: string[]) =>
      execFileSync('git', args, { cwd: dir, encoding: 'utf-8', timeout: 20_000 });
    g('init', '--initial-branch=main');
    g('config', 'user.email', 't@e.com');
    g('config', 'user.name', 'T');
    await writeFile(join(dir, 'a.txt'), 'a\n', 'utf-8');
    g('add', '.');
    g('commit', '-m', 'init');
    g('checkout', '-b', 'version/v9');
    await writeFile(join(dir, 'w.txt'), 'w\n', 'utf-8');
    g('add', '.');
    g('commit', '-m', 'work');
    g('checkout', 'main');
    g('merge', '--no-ff', '-m', 'merge v9', 'version/v9');
    g('tag', '-a', 'plan-1/v9', '-m', 'v9');
    // **故意不写** `.zelto/events/version-v9/` → 收尾没做完。

    const d = diagnoseOperation({
      repoRoot: dir,
      kind: 'ship',
      versionLabel: 'v9',
      versionBranch: 'version/v9',
      tag: 'plan-1/v9',
      targetBranch: 'main',
    });

    // 关键：实质完成了，但**收尾没做完** —— 不能报 completed。
    assert.equal(d.outcome, 'partial');
    assert.equal(d.code, 'operation-completed-but-unrecorded');
    assert.equal(d.actor, 'human');
    // 人话必须**明确说不要重跑** —— 否则人还是会重跑。
    assert.match(d.message, /不要重跑/);

    await rm(dir, { recursive: true, force: true });
  });

  it('tag 在 + 没合入 → partial（最危险的那种半成品）', async () => {
    // 造一个「tag 打了但分支没合入」的仓。
    const dir2 = join(TEST_DIR, '..', `zelto-zd079-b-${Date.now()}`);
    await mkdir(dir2, { recursive: true });
    const g = (...args: string[]) =>
      execFileSync('git', args, { cwd: dir2, encoding: 'utf-8', timeout: 20_000 });
    g('init', '--initial-branch=main');
    g('config', 'user.email', 't@e.com');
    g('config', 'user.name', 'T');
    await writeFile(join(dir2, 'a.txt'), 'a\n', 'utf-8');
    g('add', '.');
    g('commit', '-m', 'init');
    g('checkout', '-b', 'version/vX');
    await writeFile(join(dir2, 'b.txt'), 'b\n', 'utf-8');
    g('add', '.');
    g('commit', '-m', 'work');
    g('checkout', 'main');
    g('tag', '-a', 'plan-2/vX', '-m', 'vx');

    const d = diagnoseOperation({
      repoRoot: dir2,
      kind: 'ship',
      versionLabel: 'vX',
      versionBranch: 'version/vX',
      tag: 'plan-2/vX',
      targetBranch: 'main',
    });

    assert.equal(d.outcome, 'partial');
    assert.equal(d.code, 'operation-partial');
    assert.equal(d.actor, 'human');
    // tag 不可变 —— 人话要点破「重跑不会修好已存在的 tag」。
    assert.match(d.message, /tag 不可变/);
    await rm(dir2, { recursive: true, force: true });
  });

  it('都没 → not-started（明确说可以安全重跑）', async () => {
    const dir3 = join(TEST_DIR, '..', `zelto-zd079-c-${Date.now()}`);
    await mkdir(dir3, { recursive: true });
    const g = (...args: string[]) =>
      execFileSync('git', args, { cwd: dir3, encoding: 'utf-8', timeout: 20_000 });
    g('init', '--initial-branch=main');
    g('config', 'user.email', 't@e.com');
    g('config', 'user.name', 'T');
    await writeFile(join(dir3, 'a.txt'), 'a\n', 'utf-8');
    g('add', '.');
    g('commit', '-m', 'init');

    const d = diagnoseOperation({
      repoRoot: dir3,
      kind: 'ship',
      versionLabel: 'vY',
      versionBranch: 'version/vY',
      tag: 'plan-3/vY',
      targetBranch: 'main',
    });

    assert.equal(d.outcome, 'not-started');
    assert.equal(d.code, 'operation-not-started');
    assert.match(d.message, /可以安全重跑/);
    await rm(dir3, { recursive: true, force: true });
  });

  it('合并：全部合入 → completed；一部分合入 → partial；没合入 → not-started', async () => {
    const dir4 = join(TEST_DIR, '..', `zelto-zd079-d-${Date.now()}`);
    await mkdir(dir4, { recursive: true });
    const g = (...args: string[]) =>
      execFileSync('git', args, { cwd: dir4, encoding: 'utf-8', timeout: 20_000 });
    g('init', '--initial-branch=main');
    g('config', 'user.email', 't@e.com');
    g('config', 'user.name', 'T');
    await writeFile(join(dir4, 'a.txt'), 'a\n', 'utf-8');
    g('add', '.');
    g('commit', '-m', 'init');
    g('checkout', '-b', 'slice/s1');
    await writeFile(join(dir4, 'b.txt'), 'b\n', 'utf-8');
    g('add', '.');
    g('commit', '-m', 'work');
    g('checkout', 'main');
    g('merge', '--no-ff', '-m', 'merge s1', 'slice/s1');

    const all = diagnoseOperation({
      repoRoot: dir4,
      kind: 'merge',
      sliceIds: ['s1'],
      targetBranch: 'main',
    });
    assert.equal(all.outcome, 'completed');

    // 一部分合入（s1 合了，s2 没有）→ partial
    const some = diagnoseOperation({
      repoRoot: dir4,
      kind: 'merge',
      sliceIds: ['s1', 's2'],
      targetBranch: 'main',
    });
    assert.equal(some.outcome, 'partial');
    assert.equal(some.code, 'operation-partial');
    assert.match(some.message, /不要重跑/);

    // 全没合 → not-started
    const none = diagnoseOperation({
      repoRoot: dir4,
      kind: 'merge',
      sliceIds: ['s9'],
      targetBranch: 'main',
    });
    assert.equal(none.outcome, 'not-started');

    await rm(dir4, { recursive: true, force: true });
  });

  it('查不出来时给出结论与证据（不抛异常、不编事实）', async () => {
    // 不存在的仓 → git 事实全查不到 → 必须是 not-started/unknown，
    // 但**绝不能抛异常**（取证失败也不能让驾驶舱崩）。
    const d = diagnoseOperation({
      repoRoot: join(TEST_DIR, 'no-such-repo'),
      kind: 'ship',
      versionLabel: 'vZ',
      versionBranch: 'version/vZ',
      tag: 'plan-z',
      targetBranch: 'main',
    });

    assert.ok(d.code, '必须有结论码');
    assert.ok(d.message.length > 0, '必须有人话');
    assert.ok(Array.isArray(d.evidence), '证据必须是数组');
    // 查不出来时**不能**说「已完成」—— 那会骗人。
    assert.notEqual(d.outcome, 'completed');
  });
});
