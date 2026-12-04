// ADR-128：写集必须与「合并提交实际改了什么」对账
//
// ── 病灶（ADR-127 实测）───────────────────────────────────────────────
//
//   ADR-127 修计划时逐片核对「计划里的 `writes` 与合并时实际带进
//   `version/v3` 的文件」，**7 片没有一片对得上**：
//
//     - `v1-ice-recovery` 计划写 3 条，合并提交实际带进 15 个文件；
//     - `v1-macos-install-proof` 计划里的 `docs/api/public_headers.manifest`
//       在版本分支上根本不存在；
//     - `v1-install-tree-video-deps` 计划里的 `docs/api/engine_api.md`
//       在这两片的合并提交里没被改过。
//
//   这些写集是**当初填计划时的名义值**。没有任何机制在合并那一刻
//   把它与「这一片到底改了什么」对账 —— 于是写集只是一句「打算改」，
//   而不是「改了什么」的证据。
//
//   而写集是**人批准过的边界**（C9：写集预约运行时强制）。
//   批准的是哪个边界，必须可查。
//
// ── 这个文件钉住三件事 ────────────────────────────────────────────────
//
//   1. 合并提交相对**第一父**的差集 = 「这次合并带进了什么」；
//   2. 写集覆盖判定（粗粒度授权 vs 细粒度事实）；
//   3. `plan patch --merge-commit` 钉下证据、`plan check-writesets` 查出不一致。

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  filesChangedByMerge,
  patternCovers,
  reconcileWriteSet,
} from '../src/core/version/write-set-reconciliation.js';

/** 向上查找含 `dist/cli/index.js` 的主仓（dist-test/ 与 worktree 里都没有 dist/）。 */
function findRepoRoot(start: string): string {
  let dir = start;
  for (let i = 0; i < 10; i++) {
    if (existsSync(join(dir, 'dist', 'cli', 'index.js'))) return dir;
    const parent = dirname(dir);
    if (dir === parent) break;
    dir = parent;
  }
  return start;
}
const REPO_ROOT = findRepoRoot(dirname(fileURLToPath(import.meta.url)));
const CLI = join(REPO_ROOT, 'dist', 'cli', 'index.js');

// ── 造一个真的 git 仓库 ────────────────────────────────────────────────
//
// 为什么用真 git 而不 mock：
// 「合并提交相对第一父的差集」是**git 语义**，mock 出来的假实现
// 只能证明「mock 自己能用」。而这里的 bug 恰好在 git 语义上
// （第一父 vs 第二父的方向、merge commit 的差集口径）。

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    env: {
      ...process.env,
      // 关掉 autocrlf —— 否则 Windows 上 git 会对每个文件报
      // 「LF will be replaced by CRLF」，把测试输出淹掉。
      // 这些仓库只是造 fixture，不需要任何换行转换。
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.autocrlf',
      GIT_CONFIG_VALUE_0: 'false',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
}

interface Fixture {
  repo: string;
  /** 合并提交的 sha */
  mergeCommit: string;
  /** 主干上的基点 */
  base: string;
}

async function makeGitFixture(): Promise<Fixture> {
  const repo = await mkdtemp(join(tmpdir(), 'zelto-adr128-'));
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test');

  // 基点：两个文件
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'src', 'a.txt'), 'a\n', 'utf-8');
  writeFileSync(join(repo, 'src', 'b.txt'), 'b\n', 'utf-8');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'base');
  const base = git(repo, 'rev-parse', 'HEAD').trim();

  // 切片分支：改 a.txt、加 c.txt
  git(repo, 'checkout', '-b', 'slice/s-1');
  writeFileSync(join(repo, 'src', 'a.txt'), 'a changed\n', 'utf-8');
  writeFileSync(join(repo, 'src', 'c.txt'), 'c\n', 'utf-8');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'slice work');

  // 合回主干 —— 产生**合并提交**
  git(repo, 'checkout', 'main');
  git(repo, 'merge', '--no-ff', 'slice/s-1', '-m', 'Merge slice s-1');
  const mergeCommit = git(repo, 'rev-parse', 'HEAD').trim();

  return { repo, mergeCommit, base };
}

describe('ADR-128 · 合并提交的差集', () => {
  it('合并提交相对**第一父**的差集 = 这次合并带进的文件', async () => {
    const { repo, mergeCommit } = await makeGitFixture();
    const files = filesChangedByMerge(mergeCommit, repo);
    assert.ok(files, '合并提交必须查得到');
    assert.ok(files.includes('src/a.txt'), `改过的文件应该在差集里：${files.join(', ')}`);
    assert.ok(files.includes('src/c.txt'), `新增的文件应该在差集里：${files.join(', ')}`);
    assert.ok(!files.includes('src/b.txt'), '没动过的文件不该在差集里');
  });

  it('查不到的提交返回 null（不是空数组 —— 「不知道」≠「没改动」）', async () => {
    const { repo } = await makeGitFixture();
    assert.equal(filesChangedByMerge('0000000000000000000000000000000000000000', repo), null);
  });

  it('重命名：差集必须同时包含**旧路径**与**新路径**', async () => {
    // ── 为什么这条要守 ────────────────────────────────────────────────
    //
    // `git diff` 默认开 rename detection —— 重命名**只报新路径**，旧路径消失。
    // 实测（2026-12-04，本仓真实提交 38d2f7e）：
    //
    //   默认          → 只有 `src/core/sched/merge-plan.ts`
    //   --no-renames  → 两个都在
    //
    // 计划里的写集是**人填计划时的名义值** —— 重命名场景下人填的通常是
    // **旧路径**（文件还在那儿的时候填的）。差集里没有旧路径 →
    // 旧路径算「写集覆盖了但实际没改」，新路径算「实际改了但不在写集内」
    // —— **两处都报**，而实际这次合并就是一次干净的重命名。
    //
    // 语义上「这次合并动过的路径」应该同时包含删掉的旧路径与加的新路径。
    const repo = await mkdtemp(join(tmpdir(), 'zelto-adr128-rename-'));
    git(repo, 'init', '-b', 'main');
    git(repo, 'config', 'user.email', 'test@example.com');
    git(repo, 'config', 'user.name', 'Test');

    mkdirSync(join(repo, 'src', 'cli'), { recursive: true });
    writeFileSync(join(repo, 'src', 'cli', 'thing.ts'), 'x\n', 'utf-8');
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'base');

    // 切片分支：把文件改名（内容不变）
    git(repo, 'checkout', '-b', 'slice/s-rename');
    mkdirSync(join(repo, 'src', 'core'), { recursive: true });
    git(repo, 'mv', 'src/cli/thing.ts', 'src/core/thing.ts');
    git(repo, 'commit', '-m', 'rename work');

    git(repo, 'checkout', 'main');
    git(repo, 'merge', '--no-ff', 'slice/s-rename', '-m', 'Merge slice s-rename');
    const mergeCommit = git(repo, 'rev-parse', 'HEAD').trim();

    const files = filesChangedByMerge(mergeCommit, repo);
    assert.ok(files, '合并提交必须查得到');
    assert.ok(
      files.includes('src/cli/thing.ts'),
      `旧路径必须在差集里（人填计划时写的是旧路径）：${files.join(', ')}`,
    );
    assert.ok(files.includes('src/core/thing.ts'), `新路径必须在差集里：${files.join(', ')}`);
  });
});

describe('ADR-128 · 写集覆盖判定', () => {
  it('具体路径覆盖它自己与它的子路径', () => {
    assert.equal(patternCovers('src/a.txt', 'src/a.txt'), true);
    assert.equal(patternCovers('src/', 'src/a.txt'), true);
    assert.equal(patternCovers('src/a.txt', 'src/b.txt'), false);
  });

  it('glob 覆盖一片（粗粒度授权 vs 细粒度事实）', () => {
    assert.equal(patternCovers('src/**', 'src/a.txt'), true);
    assert.equal(patternCovers('src/**', 'src/deep/nested/a.txt'), true);
    assert.equal(patternCovers('src/*', 'src/a.txt'), true);
    // `*` 不跨目录
    assert.equal(patternCovers('src/*', 'src/deep/a.txt'), false);
    assert.equal(patternCovers('src/**', 'docs/a.md'), false);
  });

  it('docs/ 与 specs/ 也算写集的一部分（ADR-128 决策二）', () => {
    assert.equal(patternCovers('docs/**', 'docs/api/engine_api.md'), true);
    assert.equal(patternCovers('specs/**', 'specs/slices/s-1.md'), true);
  });
});

describe('ADR-128 · 对账', () => {
  it('写集覆盖了实际改动 → 一致', async () => {
    const { repo, mergeCommit } = await makeGitFixture();
    const r = reconcileWriteSet('s-1', ['src/**'], mergeCommit, repo);
    assert.equal(r.verifiable, true);
    assert.deepEqual(r.uncovered, [], '不该有越界');
    assert.deepEqual(r.unused, [], '不该有没兑现的');
  });

  it('实际改了但写集没覆盖 → 报越界（ADR-127 实测的那个病灶）', async () => {
    const { repo, mergeCommit } = await makeGitFixture();
    // 计划写集只写了 a.txt，但实际还新建了 c.txt
    const r = reconcileWriteSet('s-1', ['src/a.txt'], mergeCommit, repo);
    assert.equal(r.verifiable, true);
    assert.deepEqual(r.uncovered, ['src/c.txt'], 'c.txt 是越界 —— 人批准的不是这个边界');
  });

  it('写集写了但实际没改 → 报没兑现', async () => {
    const { repo, mergeCommit } = await makeGitFixture();
    // 计划写集写了 b.txt，但它没被改过
    // （c.txt 也确实越界了 —— 它被新建但没被授权，那是另一条差异）
    const r = reconcileWriteSet('s-1', ['src/a.txt', 'src/b.txt'], mergeCommit, repo);
    assert.deepEqual(r.unused, ['src/b.txt'], 'b.txt 声明了没兑现');
    // 两条差异**同时**报出来 —— 一次说清，不让人以为「只差一个」
    assert.deepEqual(r.uncovered, ['src/c.txt'], 'c.txt 越界');
  });

  it('合并提交查不到 → 不可对账（不是「一致」）', async () => {
    const { repo } = await makeGitFixture();
    const r = reconcileWriteSet(
      's-1',
      ['src/**'],
      '0000000000000000000000000000000000000000',
      repo,
    );
    assert.equal(r.verifiable, false);
    assert.match(r.note ?? '', /查不到/);
  });
});

// ── E2E：CLI 层 ────────────────────────────────────────────────────────

function zelto(cwd: string, ...args: string[]): { code: number; out: string } {
  try {
    const out = execFileSync(process.execPath, [CLI, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { code: 0, out };
  } catch (e) {
    const err = e as { status?: number; stdout?: string; stderr?: string };
    return { code: err.status ?? 1, out: (err.stdout ?? '') + (err.stderr ?? '') };
  }
}

async function makePlanRepo(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'zelto-adr128-cli-'));
  git(root, 'init', '-b', 'main');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'user.name', 'Test');
  mkdirSync(join(root, '.zelto', 'versions'), { recursive: true });
  // 必须有**至少一个提交** —— 否则 `main` 分支还不存在，
  // 后面的 `git checkout main` 会报「pathspec 'main' did not match」。
  writeFileSync(join(root, '.gitkeep'), '', 'utf-8');
  git(root, 'add', '.gitkeep');
  git(root, 'commit', '-m', 'base');
  return root;
}

describe('ADR-128 E2E：plan patch --merge-commit + plan check-writesets', () => {
  it('--merge-commit 把证据钉进计划，并写 draft.revised 事件', async () => {
    const root = await makePlanRepo();
    const planPath = join(root, '.zelto', 'versions', 'plan-128.json');
    await writeFile(
      planPath,
      JSON.stringify(
        {
          id: 'plan-128',
          designId: 'dsg',
          title: 'ADR-128 计划',
          status: 'confirmed',
          createdAt: '2026-01-01T00:00:00.000Z',
          confirmedAt: '2026-01-01T00:00:00.000Z',
          versions: [
            {
              version: 'v1',
              dependsOn: [],
              description: 'v1',
              integrationTestDir: 'tests/acceptance/v1/',
              status: 'in_progress',
              slices: [
                {
                  id: 's-a',
                  module: 'm',
                  title: '片 A',
                  writes: ['src/**'],
                  specPath: 'specs/slices/s-a.md',
                  state: 'completed',
                },
              ],
            },
          ],
        },
        null,
        2,
      ),
      'utf-8',
    );

    const r = zelto(
      root,
      'plan',
      'patch',
      'plan-128',
      '--version',
      'v1',
      '--slice',
      's-a',
      '--merge-commit',
      'abc1234',
      '--yes',
    );
    assert.equal(r.code, 0, r.out);

    const plan = JSON.parse(await readFile(planPath, 'utf-8'));
    assert.equal(plan.versions[0].slices[0].mergeCommit, 'abc1234', '合并提交必须钉进计划');

    // C4：修正必须留痕
    const evFile = join(root, '.zelto', 'events', 'draft-plan-plan-128', 'events.jsonl');
    assert.ok(existsSync(evFile), 'C4：修正必须写事件');
    const ev = (await readFile(evFile, 'utf-8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    const revised = ev.find((e) => e.type === 'draft.revised');
    assert.ok(revised);
    assert.equal(revised.payload.changes[0].field, 'mergeCommit');
  });

  it('check-writesets：写集与实际改动不一致 → 失败并列差异', async () => {
    const root = await makePlanRepo();

    // 在 root 里造一个真实的合并提交
    git(root, 'checkout', '-b', 'slice/s-1');
    writeFileSync(join(root, 'src-a.txt'), 'x\n', 'utf-8');
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src', 'c.txt'), 'c\n', 'utf-8');
    git(root, 'add', '.');
    git(root, 'commit', '-m', 'slice work');
    git(root, 'checkout', 'main');
    git(root, 'merge', '--no-ff', 'slice/s-1', '-m', 'Merge slice s-1');
    const realMerge = git(root, 'rev-parse', 'HEAD').trim();

    const planPath = join(root, '.zelto', 'versions', 'plan-128.json');
    await writeFile(
      planPath,
      JSON.stringify(
        {
          id: 'plan-128',
          designId: 'dsg',
          title: 'ADR-128 计划',
          status: 'confirmed',
          createdAt: '2026-01-01T00:00:00.000Z',
          confirmedAt: '2026-01-01T00:00:00.000Z',
          versions: [
            {
              version: 'v1',
              dependsOn: [],
              description: 'v1',
              integrationTestDir: 'tests/acceptance/v1/',
              status: 'in_progress',
              slices: [
                {
                  id: 's-a',
                  module: 'm',
                  title: '片 A',
                  // 计划只授权 src-a.txt —— 但实际还新建了 src/c.txt
                  writes: ['src-a.txt'],
                  specPath: 'specs/slices/s-a.md',
                  state: 'completed',
                  mergeCommit: realMerge,
                },
              ],
            },
          ],
        },
        null,
        2,
      ),
      'utf-8',
    );

    const r = zelto(root, 'plan', 'check-writesets', 'plan-128');
    assert.equal(r.code, 1, `不一致必须失败：${r.out}`);
    assert.match(r.out, /src\/c\.txt/, '必须列出越界的文件');
    assert.match(r.out, /不一致/);
  });

  it('check-writesets：没有钉合并提交 → 说清楚「无从对账」而不是报绿', async () => {
    const root = await makePlanRepo();
    const planPath = join(root, '.zelto', 'versions', 'plan-128.json');
    await writeFile(
      planPath,
      JSON.stringify(
        {
          id: 'plan-128',
          designId: 'dsg',
          title: 'ADR-128 计划',
          status: 'confirmed',
          createdAt: '2026-01-01T00:00:00.000Z',
          confirmedAt: '2026-01-01T00:00:00.000Z',
          versions: [
            {
              version: 'v1',
              dependsOn: [],
              description: 'v1',
              integrationTestDir: 'tests/acceptance/v1/',
              status: 'planned',
              slices: [
                {
                  id: 's-a',
                  module: 'm',
                  title: '片 A',
                  writes: ['src/**'],
                  specPath: 'specs/slices/s-a.md',
                  state: 'draft',
                },
              ],
            },
          ],
        },
        null,
        2,
      ),
      'utf-8',
    );

    const r = zelto(root, 'plan', 'check-writesets', 'plan-128');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /无从对账/, '必须说清楚没有可对账的对象');
    assert.match(r.out, /merge-commit/, '必须告诉人怎么钉');
  });
});
