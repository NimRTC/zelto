// v3-run-preflight-guard：起跑前预检（冻结基线 + 架构护栏提前失败）
//
// 病灶（v3-hook-cache 实战）：冻结基线漂移与架构护栏拦截都只在门禁②（gate）
// 判定，而 agent 已经跑完、门禁已经花了几分钟。本切片把这两类判定**前移**到
// 起跑前（`startRun` 之前、切片仍 `frozen` 时失败）。
//
// 各验收标准的对应：
//   AC-01  起跑前拦截冻结基线漂移（切片仍 frozen）
//   AC-02  起跑前拦截架构护栏 deny（逐条偏离 + 修复提示）
//   AC-03  无漂移、无 deny → 放行，不写事件、不改状态
//   AC-04  预检与 gate 同源（同一函数、同一措辞）
//   AC-05  refreeze 输出规格漂移归因证据，不静默重锚
//   AC-06  gate 的架构拦截信息含逐条偏离（from / to / detail）
//   AC-07  判定确定性 + CLI/Web 共享同一份编排（core/lifecycle 桶导出）
//
// C3: 判定只读文件、纯计算 —— 本文件的所有断言都不触网、不调模型。

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { EventStream } from '../src/core/events/stream.js';
import { hashContent } from '../src/core/io/atomic-write.js';
import { computeBoundaryHash, freezeSlice } from '../src/core/lifecycle/freeze.js';
import { checkFrozenBaseline, runGate } from '../src/core/lifecycle/gate.js';
import { runPreflight as sharedRunPreflight } from '../src/core/lifecycle/index.js';
import { runPreflight } from '../src/core/lifecycle/preflight.js';
import { SliceStore } from '../src/core/slice/store.js';

/** 造一个临时**非 git** 仓库（预检 / 门禁的判定目录）。 */
function makeRepo(): { dir: string; store: SliceStore; events: EventStream } {
  const dir = mkdtempSync(join(tmpdir(), 'zelto-preflight-'));
  mkdirSync(join(dir, '.zelto', 'slices'), { recursive: true });
  mkdirSync(join(dir, '.zelto', 'events'), { recursive: true });
  mkdirSync(join(dir, 'specs', 'slices'), { recursive: true });
  return {
    dir,
    store: new SliceStore(join(dir, '.zelto', 'slices')),
    events: new EventStream(join(dir, '.zelto', 'events')),
  };
}

const SPEC_V1 = '# 规格 v1\n冻结时的内容。\n';
const SPEC_V2 = '# 规格 v2\n冻结后被改了。\n';

/**
 * 造一片 frozen 切片并落盘。
 *
 * 规格文件写在 `<repo>/specs/slices/<id>.md`（相对仓库根），切片里存的
 * 也是**相对路径** —— 与真实切片一致，`attributeSpecDrift` 的 git 归因
 * 才能按相对 pathspec 查到提交。
 */
async function frozenSlice(
  repo: { dir: string; store: SliceStore },
  id: string,
  opts: { specContent?: string; writes?: string[] } = {},
) {
  const specContent = opts.specContent ?? SPEC_V1;
  writeFileSync(join(repo.dir, 'specs', 'slices', `${id}.md`), specContent, 'utf-8');
  const s = repo.store.create(id, 'preflight');
  s.state = 'frozen';
  s.writes = opts.writes ?? ['src/a.ts'];
  s.spec.path = `specs/slices/${id}.md`;
  s.spec.frozenHash = hashContent(specContent);
  s.spec.frozenAt = new Date().toISOString();
  s.spec.boundaryHash = computeBoundaryHash(s);
  await repo.store.write(s);
  return s;
}

describe('AC-01 · 起跑前拦截冻结基线漂移', () => {
  let repo: ReturnType<typeof makeRepo>;

  before(() => {
    repo = makeRepo();
  });

  after(() => {
    rmSync(repo.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('frozen 且规格内容与 frozenHash 不一致 → 预检失败，切片仍 frozen', async () => {
    await frozenSlice(repo, 'drift-a');
    writeFileSync(join(repo.dir, 'specs', 'slices', 'drift-a.md'), SPEC_V2, 'utf-8');

    const out = await runPreflight({ repoRoot: repo.dir, store: repo.store }, 'drift-a');
    assert.equal(out.ok, false);
    assert.ok(out.blockedBy.includes('frozen-baseline'));
    // 措辞与 gate 同一源（R2）：只说「哈希对不上」这个事实 + 归因结果。
    assert.ok(out.issues.some((i) => i.includes('规格内容与冻结基线不一致')));
    // 非 git 临时目录 → 归因落在「查不到」（基线不可信，不许说「被改过」）。
    assert.ok(
      out.issues.some((i) => i.includes('查不到')),
      `归因应说明查不到改动记录，实际：${JSON.stringify(out.issues)}`,
    );

    const after = await repo.store.read('drift-a');
    assert.equal(after.state, 'frozen', '预检失败不得改状态');
  });

  it('frozen 且边界（写集）漂移 → 预检失败（boundaryHash 与 gate 同口径）', async () => {
    const s = await frozenSlice(repo, 'drift-b');
    s.writes = ['src/b.ts'];
    await repo.store.write(s);

    const out = await runPreflight({ repoRoot: repo.dir, store: repo.store }, 'drift-b');
    assert.equal(out.ok, false);
    assert.ok(out.blockedBy.includes('frozen-baseline'));
    assert.ok(out.issues.some((i) => i.includes('门禁边界在冻结后被修改')));
  });

  it('基线一致 → 预检放行，不写事件、不改状态字节', async () => {
    await frozenSlice(repo, 'clean');
    const sliceFile = join(repo.dir, '.zelto', 'slices', 'clean.json');
    const beforeBytes = readFileSync(sliceFile);
    const eventsBefore = await repo.events.read('clean').catch(() => []);

    const out = await runPreflight({ repoRoot: repo.dir, store: repo.store }, 'clean');
    assert.equal(out.ok, true, out.issues.join('；'));
    assert.deepEqual(out.blockedBy, []);
    assert.deepEqual(out.issues, []);

    assert.deepEqual(readFileSync(sliceFile), beforeBytes, '切片文件字节不得变化');
    const eventsAfter = await repo.events.read('clean').catch(() => []);
    assert.equal(eventsAfter.length, eventsBefore.length, '预检不得产生额外事件');
  });
});

describe('AC-02 · 起跑前拦截架构护栏 deny', () => {
  let repo: ReturnType<typeof makeRepo>;

  before(() => {
    repo = makeRepo();
    // 一份已确认的设计：`src/hook/**` 归模块 hook、`src/core/**` 归模块 core，
    // hook 没声明对 core 的依赖。
    mkdirSync(join(repo.dir, '.zelto', 'design'), { recursive: true });
    writeFileSync(
      join(repo.dir, '.zelto', 'design', 'dsg-preflight.json'),
      JSON.stringify(
        {
          id: 'dsg-preflight',
          requirementId: 'req-preflight',
          title: '起跑前预检测试设计',
          body: '',
          modules: [
            { name: 'hook', description: '', filePatterns: ['src/hook/**'], dependencies: [] },
            { name: 'core', description: '', filePatterns: ['src/core/**'], dependencies: [] },
          ],
          status: 'confirmed',
          supersedes: null,
          createdAt: new Date().toISOString(),
          confirmedAt: new Date().toISOString(),
        },
        null,
        2,
      ),
      'utf-8',
    );
    // 真实代码：hook 模块 import 了 core —— 设计里没声明这条依赖。
    mkdirSync(join(repo.dir, 'src', 'hook'), { recursive: true });
    mkdirSync(join(repo.dir, 'src', 'core'), { recursive: true });
    writeFileSync(
      join(repo.dir, 'src', 'hook', 'index.ts'),
      "import { x } from '../core';\n",
      'utf-8',
    );
    writeFileSync(join(repo.dir, 'src', 'core', 'index.ts'), 'export const x = 1;\n', 'utf-8');
  });

  after(() => {
    rmSync(repo.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('写集涉及未声明依赖 → 预检失败，列出 from → to、detail 与 design patch 提示', async () => {
    await frozenSlice(repo, 'arch-guard', { writes: ['src/hook/**'] });

    const out = await runPreflight({ repoRoot: repo.dir, store: repo.store }, 'arch-guard');
    assert.equal(out.ok, false);
    assert.ok(out.blockedBy.includes('arch-guard'));
    assert.ok(out.issues.length >= 1, `应有偏离条目，实际：${JSON.stringify(out.issues)}`);
    const issue = out.issues[0]!;
    // from → to 是模块名（hook → core）。
    assert.ok(issue.includes('hook'), issue);
    assert.ok(issue.includes('core'), issue);
    assert.ok(issue.includes('→'), issue);
    // detail：指向真实代码文件。
    assert.ok(issue.includes('src/hook/index.ts'), issue);
    // R3：修复提示直接可执行。
    assert.ok(issue.includes('design patch'), issue);
    assert.ok(issue.includes('--module hook --dep core'), issue);
  });

  it('无确认设计 → 预检放行（老项目无感）', async () => {
    // 在**另一个**没有 `.zelto/design` 的临时目录里 —— 没有护栏可执行。
    const bare = makeRepo();
    try {
      await frozenSlice(bare, 'no-design', { writes: ['src/hook/**'] });
      const out = await runPreflight({ repoRoot: bare.dir, store: bare.store }, 'no-design');
      assert.equal(out.ok, true, out.issues.join('；'));
    } finally {
      rmSync(bare.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe('AC-04 · 预检与 gate 同源判定', () => {
  let repo: ReturnType<typeof makeRepo>;

  before(() => {
    repo = makeRepo();
  });

  after(() => {
    rmSync(repo.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('同一漂移切片：预检与 gate 给出逐条相同的漂移条目', async () => {
    await frozenSlice(repo, 'same-source');
    writeFileSync(join(repo.dir, 'specs', 'slices', 'same-source.md'), SPEC_V2, 'utf-8');

    const pre = await runPreflight({ repoRoot: repo.dir, store: repo.store }, 'same-source');
    const gate = await runGate(
      { repoRoot: repo.dir, store: repo.store, events: repo.events, actor: 'cli', via: 'cli' },
      'same-source',
      {
        commands: [{ name: 'noop', run: 'node -e ""' }],
        timeoutSec: 30,
        retryMax: 0,
        gateRoot: repo.dir,
        requestSign: false,
      },
      { dryRun: true },
    );

    assert.equal(pre.ok, false);
    assert.equal(gate.ok, false);
    const gateIssues = (gate.facts?.issues as string[] | undefined) ?? [];
    assert.deepEqual(pre.issues, gateIssues, '预检与 gate 的漂移条目必须逐条相同（同一函数）');
  });

  it('checkFrozenBaseline 被导出 —— 预检直接复用同一实现', () => {
    // AC-04：预检**不复制** gate 的漂移判定 —— 两个入口调同一份函数。
    const slice = repo.store.create('export-check', 'e2e');
    slice.state = 'frozen';
    slice.writes = ['src/a.ts'];
    const issues = checkFrozenBaseline(slice, repo.dir);
    // 没设 frozenHash / boundaryHash → 老切片语义，无漂移可判。
    assert.deepEqual(issues, []);
  });
});

describe('AC-05 · refreeze 输出规格漂移归因证据（不静默重锚）', () => {
  // 三枚固定时刻 —— 归因判据比「提交时刻 vs 冻结时刻」，用固定时刻
  // 才不会踩到秒的边界（与 adr-162 同一套做法）。
  const T_INIT = '2026-01-01T00:00:00Z';
  const T_FROZEN = '2026-01-01T01:00:00Z';
  const T_CHANGE = '2026-01-01T02:00:00Z';

  function makeGitRepo(): { dir: string; store: SliceStore; events: EventStream } {
    const dir = mkdtempSync(join(tmpdir(), 'zelto-preflight-git-'));
    mkdirSync(join(dir, '.zelto', 'slices'), { recursive: true });
    mkdirSync(join(dir, '.zelto', 'events'), { recursive: true });
    mkdirSync(join(dir, 'specs', 'slices'), { recursive: true });
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: dir, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
    git('init');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'zelto test');
    return {
      dir,
      store: new SliceStore(join(dir, '.zelto', 'slices')),
      events: new EventStream(join(dir, '.zelto', 'events')),
    };
  }

  function commitAt(repo: { dir: string }, at: string, message: string): void {
    execFileSync('git', ['add', '-A'], { cwd: repo.dir, encoding: 'utf-8' });
    execFileSync('git', ['commit', '-m', message], {
      cwd: repo.dir,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at },
    });
  }

  /** 能过冻结管线的最小规格：范围里有可解析路径；baseline 跳过追溯判定。 */
  function spec(version: string): string {
    return `# Slice refreeze (${version})\n\n## 范围\n\n- src/a.ts\n`;
  }

  const repos: string[] = [];

  after(() => {
    for (const d of repos) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('冻结后提交改过规格 → refreeze 输出「有据可查」的归因证据', async () => {
    const repo = makeGitRepo();
    repos.push(repo.dir);
    const specPath = join(repo.dir, 'specs', 'slices', 'refreeze.md');

    // 冻结时的规格（v1）先进 git。
    writeFileSync(specPath, spec('v1'), 'utf-8');
    commitAt(repo, T_INIT, 'init spec v1');

    // 冻结该切片：frozenHash 钉 v1、frozenAt 夹在 init 与改动之间。
    const s = repo.store.create('refreeze', 'refreeze');
    s.state = 'frozen';
    s.baseline = true;
    s.writes = ['src/a.ts'];
    s.spec.path = 'specs/slices/refreeze.md';
    s.spec.frozenHash = hashContent(spec('v1'));
    s.spec.frozenAt = T_FROZEN;
    s.spec.boundaryHash = computeBoundaryHash(s);
    await repo.store.write(s);

    // 冻结后改规格并提交 —— 有据可查的改动。
    writeFileSync(specPath, spec('v2'), 'utf-8');
    commitAt(repo, T_CHANGE, '改规格 v2');

    const out = await freezeSlice(
      { repoRoot: repo.dir, store: repo.store, events: repo.events, actor: 'cli', via: 'cli' },
      'refreeze',
      { refreeze: true },
    );
    assert.equal(out.ok, true, out.reason);
    assert.ok(
      out.advisories.some((a) => a.includes('规格漂移归因（重锚前）')),
      `refreeze 必须带归因证据，实际：${JSON.stringify(out.advisories)}`,
    );
    assert.ok(
      out.advisories.some((a) => a.includes('有据可查')),
      `归因应落到 committed，实际：${JSON.stringify(out.advisories)}`,
    );
  });

  it('非 git 目录 + 规格漂移 → refreeze 输出「查不到」的归因证据', async () => {
    const repo = makeRepo();
    repos.push(repo.dir);
    const s = repo.store.create('refreeze-nogit', 'refreeze');
    s.state = 'frozen';
    s.baseline = true;
    s.writes = ['src/a.ts'];
    s.spec.path = 'specs/slices/refreeze-nogit.md';
    s.spec.frozenHash = hashContent(spec('v1'));
    s.spec.frozenAt = T_FROZEN;
    s.spec.boundaryHash = computeBoundaryHash(s);
    await repo.store.write(s);
    writeFileSync(join(repo.dir, 'specs', 'slices', 'refreeze-nogit.md'), spec('v2'), 'utf-8');

    const out = await freezeSlice(
      { repoRoot: repo.dir, store: repo.store, events: repo.events, actor: 'cli', via: 'cli' },
      'refreeze-nogit',
      { refreeze: true },
    );
    assert.equal(out.ok, true, out.reason);
    assert.ok(
      out.advisories.some((a) => a.includes('规格漂移归因（重锚前）') && a.includes('查不到')),
      `查不到改动记录时应如实说查不到，实际：${JSON.stringify(out.advisories)}`,
    );
  });

  it('规格未漂移 → refreeze 不带归因证据（不产生噪音）', async () => {
    const repo = makeRepo();
    repos.push(repo.dir);
    const s = repo.store.create('refreeze-clean', 'refreeze');
    s.state = 'frozen';
    s.baseline = true;
    s.writes = ['src/a.ts'];
    s.spec.path = 'specs/slices/refreeze-clean.md';
    s.spec.frozenHash = hashContent(spec('v1'));
    s.spec.frozenAt = T_FROZEN;
    s.spec.boundaryHash = computeBoundaryHash(s);
    await repo.store.write(s);
    writeFileSync(join(repo.dir, 'specs', 'slices', 'refreeze-clean.md'), spec('v1'), 'utf-8');

    const out = await freezeSlice(
      { repoRoot: repo.dir, store: repo.store, events: repo.events, actor: 'cli', via: 'cli' },
      'refreeze-clean',
      { refreeze: true },
    );
    assert.equal(out.ok, true, out.reason);
    assert.deepEqual(
      out.advisories.filter((a) => a.includes('规格漂移归因')),
      [],
      '哈希对得上 = 规格没漂 = 不该编归因证据',
    );
  });
});

describe('AC-06 · gate 的架构拦截信息含逐条偏离', () => {
  let repo: ReturnType<typeof makeRepo>;

  before(() => {
    repo = makeRepo();
    mkdirSync(join(repo.dir, '.zelto', 'design'), { recursive: true });
    writeFileSync(
      join(repo.dir, '.zelto', 'design', 'dsg-gate.json'),
      JSON.stringify(
        {
          id: 'dsg-gate',
          requirementId: 'req-gate',
          title: '门禁测试设计',
          body: '',
          modules: [
            { name: 'hook', description: '', filePatterns: ['src/hook/**'], dependencies: [] },
            { name: 'core', description: '', filePatterns: ['src/core/**'], dependencies: [] },
          ],
          status: 'confirmed',
          supersedes: null,
          createdAt: new Date().toISOString(),
          confirmedAt: new Date().toISOString(),
        },
        null,
        2,
      ),
      'utf-8',
    );
    mkdirSync(join(repo.dir, 'src', 'hook'), { recursive: true });
    mkdirSync(join(repo.dir, 'src', 'core'), { recursive: true });
    writeFileSync(
      join(repo.dir, 'src', 'hook', 'index.ts'),
      "import { x } from '../core';\n",
      'utf-8',
    );
    writeFileSync(join(repo.dir, 'src', 'core', 'index.ts'), 'export const x = 1;\n', 'utf-8');
  });

  after(() => {
    rmSync(repo.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('gate 因架构护栏失败时，reason 与 details 含 from / to / detail / 修复提示', async () => {
    await frozenSlice(repo, 'gate-arch', { writes: ['src/hook/**'] });

    const out = await runGate(
      { repoRoot: repo.dir, store: repo.store, events: repo.events, actor: 'cli', via: 'cli' },
      'gate-arch',
      {
        commands: [{ name: 'noop', run: 'node -e ""' }],
        timeoutSec: 30,
        retryMax: 0,
        gateRoot: repo.dir,
        requestSign: false,
      },
      {},
    );
    assert.equal(out.ok, false);
    assert.equal(out.facts?.code, 'arch_guard_blocked');
    // reason 里必须带出是哪条边（from → to）—— 而不是只有计数。
    assert.ok(out.reason.includes('hook'), out.reason);
    assert.ok(out.reason.includes('core'), out.reason);
    assert.ok(out.reason.includes('设计里没声明'), out.reason);
    // details 是逐条偏离（含修复提示）。
    assert.ok(
      out.details.some((d) => d.includes('design patch')),
      `details 应含修复提示，实际：${JSON.stringify(out.details)}`,
    );
    assert.ok(
      out.details.some((d) => d.includes('src/hook/index.ts')),
      `details 应含证据文件，实际：${JSON.stringify(out.details)}`,
    );
  });
});

describe('AC-07 · 确定性 + CLI/Web 共享编排', () => {
  let repo: ReturnType<typeof makeRepo>;

  before(() => {
    repo = makeRepo();
  });

  after(() => {
    rmSync(repo.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('同一漂移切片连跑两次预检 → 结论逐条相同（确定性，C3）', async () => {
    await frozenSlice(repo, 'determinism');
    writeFileSync(join(repo.dir, 'specs', 'slices', 'determinism.md'), SPEC_V2, 'utf-8');

    const first = await runPreflight({ repoRoot: repo.dir, store: repo.store }, 'determinism');
    const second = await runPreflight({ repoRoot: repo.dir, store: repo.store }, 'determinism');
    assert.deepEqual(first, second, '同输入必得同输出 —— 判定不许抖动');
  });

  it('index 桶导出 runPreflight —— CLI 与 Web 调同一份（R5）', () => {
    assert.equal(sharedRunPreflight, runPreflight, 'index.ts 桶必须再导出同一实现');
  });
});
