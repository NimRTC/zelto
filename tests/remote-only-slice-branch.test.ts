// 远端独有的切片分支必须**进得了合并候选清单**
//
// 病灶（实测 nimrtc，2026-12-04）：
//
//   `origin/slice/r2-fec-ulpfec-flexfec` 在远端存在，**本地分支已被删**。
//   合并执行器里已经加了「本地没有就从远端 fetch 下来再合」，
//   但候选清单这一关根本不让它过去 ——
//
//   `collectMergeCandidates` 判的是 `!index.branches.has(branch)`，
//   而 `index.branches` **只有本地分支**。远端独有的切片于是走到
//   「没有分支」那条 ADR-071 分支：产物不在落点上 → 不是候选；
//   产物已在落点上 → 空操作候选。
//   **两种都不是「该合」** —— 切片卡在「已签字、产物在远端、永远合不进主干」。
//
//   也就是说：执行器的 fetch 修复是**死代码** —— 候选清单不放行，
//   执行器根本没机会被叫起来。
//
// ── 这个文件断言的是**口径对齐**，不是某一种结果 ────────────────────────
//
// 关键不变量：**远端独有的分支与同名的本地分支，处置必须一致**。
// 这是「口径补全」而非「放宽判据」——补全之后，两种情形该得到同一个答案。
//
// 钉住：
//   1. 分支只在远端、产物**还没**落到目标 → 与本地分支同样列为合并候选
//   2. 分支只在远端、产物**已经**在目标上 → 与本地分支同样处置
//   3. 分支压根不存在（本地远端都没有）→ 不能被当成可合

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import {
  collectMergeCandidates,
  type MergeCandidateSource,
} from '../src/core/pending/merge-candidates.js';
import type { SliceData } from '../src/core/slice/store.js';

const ROOT = join(tmpdir(), `zelto-remote-only-${Date.now()}`);
const BARE = join(tmpdir(), `zelto-remote-only-bare-${Date.now()}`);

function git(...args: string[]): string {
  return execFileSync('git', args, {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/** 造一个「切片分支已推上远端」的仓库。 */
async function setup(): Promise<void> {
  await mkdir(ROOT, { recursive: true });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');

  execFileSync('git', ['init', '--bare', '-q', '-b', 'main', BARE], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  await writeFile(join(ROOT, 'a.txt'), 'base\n', 'utf-8');
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  git('remote', 'add', 'origin', BARE);
  git('push', '-q', '-u', 'origin', 'main');

  // 切片分支：推上远端
  git('checkout', '-q', '-b', 'slice/demo');
  await writeFile(join(ROOT, 'feature.txt'), 'work\n', 'utf-8');
  git('add', '.');
  git('commit', '-q', '-m', 'feat\n\nRefs-Slice: demo');
  git('push', '-q', 'origin', 'slice/demo');
  git('checkout', '-q', 'main');
  // 本地分支删掉 —— 这就是「远端独有」的形态（实测 nimrtc 的病灶）
  git('branch', '-D', 'slice/demo');
}

/** 造 .zelto 状态：一个已批准的签字请求 + 切片文件。 */
async function writeZeltoState(): Promise<void> {
  const zeltoDir = join(ROOT, '.zelto');
  await mkdir(join(zeltoDir, 'locks'), { recursive: true });
  await mkdir(join(zeltoDir, 'slices'), { recursive: true });
  await writeFile(
    join(zeltoDir, 'locks', 'sign-demo.json'),
    JSON.stringify({ id: 'sign-demo', sliceId: 'demo', status: 'approved' }),
    'utf-8',
  );
  await writeFile(
    join(zeltoDir, 'slices', 'demo.json'),
    JSON.stringify({
      id: 'demo',
      state: 'completed',
      baseCommit: null,
      writes: ['feature.txt'],
      version: null,
    }),
    'utf-8',
  );
}

function makeSource(): MergeCandidateSource {
  const zeltoDir = join(ROOT, '.zelto');
  const sliceData = {
    id: 'demo',
    state: 'completed',
    baseCommit: null,
    writes: ['feature.txt'],
    version: null,
  };
  return {
    repoRoot: ROOT,
    zeltoDir,
    versionsDir: join(zeltoDir, 'versions'),
    worktreePath: () => null,
    branchFor: (id: string) => `slice/${id}`,
    store: {
      slicesDir: join(zeltoDir, 'slices'),
      list: async () => ['demo'],
      read: async () => sliceData,
    },
    events: { read: async () => [] },
  } as unknown as MergeCandidateSource;
}

/** 跑一次候选收集，返回 demo 那一条（或 undefined）。 */
async function collectDemo(source = makeSource()) {
  const candidates = await collectMergeCandidates(source);
  return { candidates, hit: candidates.find((c) => c.id === 'demo') };
}

before(async () => {
  await setup();
});

after(async () => {
  await rm(ROOT, { recursive: true, force: true });
  await rm(BARE, { recursive: true, force: true });
});

describe('远端独有的切片分支：候选清单不许把它漏掉', () => {
  it('分支只在远端 + 产物还没落到目标 → 列为合并候选', async () => {
    await writeZeltoState();
    const { hit } = await collectDemo();

    assert.ok(hit, '远端独有的切片分支必须进候选清单 —— 否则执行器的 fetch 修复是死代码');
    assert.equal(hit.branch, 'slice/demo');
  });

  it('远端独有与本地分支：口径必须一致（产物还没落到目标）', async () => {
    await writeZeltoState();

    // 本地分支还在（从远端 ref 恢复一个同名的本地分支）
    git('branch', 'slice/demo', 'origin/slice/demo');
    const local = await collectDemo();
    git('branch', '-D', 'slice/demo');

    // 本地分支删掉，只剩远端
    const remote = await collectDemo();

    assert.ok(local.hit, '本地分支：应列为候选');
    assert.ok(remote.hit, '远端独有：应列为候选 —— 与本地口径一致');
    assert.equal(
      remote.hit.noop,
      local.hit.noop,
      '同一情形下，本地分支与远端独有分支的处置必须一致',
    );
    assert.equal(remote.hit.noop, false, '产物还没落到目标，不是空操作');
  });

  it('远端独有与本地分支：口径必须一致（产物已在目标上）', async () => {
    // 把产物直接提交到 main —— 内容在，但不是 merge 进来的
    await writeFile(join(ROOT, 'feature.txt'), 'work\n', 'utf-8');
    git('add', '.');
    git('commit', '-q', '-m', 'direct commit');
    git('push', '-q', 'origin', 'main');

    git('branch', 'slice/demo', 'origin/slice/demo');
    const local = await collectDemo();
    git('branch', '-D', 'slice/demo');

    const remote = await collectDemo();

    // 关键不变量：口径一致 —— 而不是「远端独有多一份特殊逻辑」
    assert.equal(
      remote.hit?.noop,
      local.hit?.noop,
      '同一情形下，本地分支与远端独有分支的处置必须一致',
    );
  });

  it('分支压根不存在（本地远端都没有）→ 不能被当成可合', async () => {
    const zeltoDir = join(ROOT, '.zelto');
    await writeFile(
      join(zeltoDir, 'locks', 'sign-ghost.json'),
      JSON.stringify({ id: 'sign-ghost', sliceId: 'ghost', status: 'approved' }),
      'utf-8',
    );
    await writeFile(
      join(zeltoDir, 'slices', 'ghost.json'),
      JSON.stringify({
        id: 'ghost',
        state: 'completed',
        baseCommit: null,
        writes: ['never-existed.txt'],
        version: null,
      }),
      'utf-8',
    );

    const source = makeSource();
    source.store.list = async () => ['ghost'];
    source.store.read = async () =>
      ({
        id: 'ghost',
        state: 'completed',
        baseCommit: null,
        writes: ['never-existed.txt'],
        version: null,
        // ADR-159：`SliceData` 有 `spec` 字段 —— 少了它就**编译不过**
        // （类型不符 ≠ 运行时错 —— tsc 在这里就把问题挡下来了）。
        spec: {
          path: join(ROOT, 'specs', 'slices', 'ghost.md'),
          frozenHash: null,
          frozenAt: null,
          boundaryHash: null,
          acceptanceDigest: null,
          acceptanceDigestAt: null,
        },
      }) as unknown as SliceData;

    const { candidates, hit } = await collectDemo(source);

    // 分支压根不存在 + 产物不在目标上 → 不是「该合」的候选
    // （执行器会报「分支不存在」，清单里列它也没用）
    assert.ok(
      !candidates.some((c) => c.id === 'ghost' && c.noop === false),
      '分支不存在且产物不在目标上时，不该出现普通合并候选',
    );
    void hit;
  });
});
