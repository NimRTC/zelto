// ZD-075：残留的空目录被当成 worktree，门禁在空根上跑并报一个指不到原因的错
//
// 病灶（实测 nimrtc-zelto `version/v9` 的 `v1-bwe-loss-window`，2026-12-08）：
//
//   门禁在 **75 毫秒**里就失败了（一次正常的 C++ 门禁要 20 分钟以上）：
//     ✔ configure (0ms, exit 0)
//     ✖ build (75ms, exit 1)
//        CMake Error: Could not read directory "build": The directory does not exist.
//
//   而主工作区里的 `build/` **好好地存在着** —— 门禁**找错了根**。
//
//   那句报错有**三重误导**：
//     1. 说 `build` 子目录不存在，而它在主工作区里好着；
//     2. 没提 worktree、没提残留目录、没提「这个切片的工作目录是空的」；
//     3. 长得像一个正常的 CMake 配置错误 —— 人第一反应是
//        「agent 把 CMakeLists.txt 改坏了」或「规格写错了路径」，两个方向都错。
//
// ── 根因 ──────────────────────────────────────────────────────
//
// `WorktreeManager.exists()` 原来只问「目录在不在」（`existsSync`）：
//
//   ```ts
//   exists(sliceId: string): boolean {
//     return existsSync(this.pathFor(sliceId));
//   }
//   ```
//
// 残留的空目录、删到一半的目录、只建了一半的目录 —— 在它眼里
// **全都是「worktree 存在」**。于是 `existingWorktreePath()` 返回那个空目录，
// 门禁的 build/test 命令**以它为 cwd** 执行 → 找不到 `build` 子目录 → 75ms 退出。
//
// ZD-016 / ZD-017 覆盖的是「**怎么删**」，没有覆盖
// 「**删不掉的时候，怎么不让别的命令踩它**」—— 那正是本条。
//
// ── 本文件钉住 ─────────────────────────────────────────────────
//
//   1. `exists()` 的判据是「是不是一个**可用**的 worktree」
//      （空目录 → false；有 `.git` 指针文件 → true；git 登记在但指针没了 → true）
//   2. 门禁的根不可用时**明确报错** —— 错误信息里**不含**
//      「Could not read directory "build"」这种指不到原因的措辞
//   3. 残留目录不会被静默复用（`create()` 要么清掉它，要么明确报错）

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { WorktreeManager } from '../src/core/worktree/manager.js';

const ROOT = join(tmpdir(), `zelto-zd075-${Date.now()}`);
const CLI_SCRIPT = join(process.cwd(), 'dist', 'cli', 'index.js');

function git(...args: string[]): string {
  return execFileSync('git', args, {
    cwd: ROOT,
    encoding: 'utf-8',
    timeout: 30_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function runCommand(...args: string[]): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [CLI_SCRIPT, ...args], {
      cwd: ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => {
      stdout += c.toString();
    });
    child.stderr.on('data', (c: Buffer) => {
      stderr += c.toString();
    });
    child.on('close', (code) => resolve({ stdout, stderr, code: code ?? 1 }));
    child.on('error', reject);
  });
}

before(async () => {
  await mkdir(ROOT, { recursive: true });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@zelto.local');
  git('config', 'user.name', 'zelto test');
  await writeFile(join(ROOT, 'README.md'), '# zd075\n', 'utf-8');
  await writeFile(join(ROOT, '.gitignore'), '.zelto/\n', 'utf-8');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
});

after(async () => {
  await rm(ROOT, { recursive: true, force: true });
});

describe('ZD-075: exists() 的判据是「可用的 worktree」，不是「目录在不在」', () => {
  it('残留的空目录（无 .git 指针、git 侧无登记）→ exists() 返回 false', async () => {
    const manager = new WorktreeManager(ROOT);
    // 造一个残留的空目录：`.zelto/worktrees/<id>/` 存在但里面什么都没有。
    // 这正是 `git worktree remove` 被文件占用打断后留下的现场（ZD-017）。
    await mkdir(join(ROOT, '.zelto', 'worktrees', 'stale-slice'), { recursive: true });

    assert.equal(
      manager.exists('stale-slice'),
      false,
      '空目录不是可用的 worktree —— exists() 必须返回 false，否则门禁会在它上面跑',
    );
    assert.equal(manager.status('stale-slice'), 'stale');
    assert.ok(manager.unusableWorktreeMessage('stale-slice'), '残留目录必须能说出诊断');
    // 「目录在」与「worktree 在」是两件事 —— 清理要按前者判。
    assert.equal(manager.hasDirectory('stale-slice'), true);
  });

  it('含 .git 指针文件的目录 → exists() 返回 true', async () => {
    const manager = new WorktreeManager(ROOT);
    // 真建一个 worktree —— 它一定有 `.git` 指针文件。
    const info = await manager.create('real-slice');
    assert.ok(info.path, 'worktree 应该建得起来');

    assert.equal(manager.exists('real-slice'), true);
    assert.equal(manager.status('real-slice'), 'usable');
    assert.equal(manager.unusableWorktreeMessage('real-slice'), null);
  });

  it('指针文件被删但 git 仍登记 → exists() 返回 true（摘登记失败的中间态）', async () => {
    const manager = new WorktreeManager(ROOT);
    await manager.create('half-removed-slice');

    // 模拟「git 先摘了指针文件、目录还没删掉」的中间态：
    // git 侧**仍然登记**着这个 worktree（`worktree list` 里查得到）。
    await rm(join(manager.pathFor('half-removed-slice'), '.git'), { force: true });

    assert.equal(
      manager.exists('half-removed-slice'),
      true,
      'git 还登记着 —— 这仍是一个可用的 worktree（指针文件被删但登记还在）',
    );
    assert.equal(manager.status('half-removed-slice'), 'usable');
  });

  it('目录压根不在 → exists() 返回 false（不抛错）', () => {
    const manager = new WorktreeManager(ROOT);
    assert.equal(manager.exists('never-existed'), false);
    assert.equal(manager.status('never-existed'), 'missing');
    assert.equal(manager.unusableWorktreeMessage('never-existed'), null);
  });

  it('id 不合法时返回 false，而不是抛错（这是一个判据）', () => {
    const manager = new WorktreeManager(ROOT);
    assert.equal(manager.exists('../escape'), false);
    assert.equal(manager.status('../escape'), 'missing');
  });
});

describe('ZD-075: 残留目录不会被静默复用', () => {
  it('create() 遇到残留目录 → 清掉它并正常建出 worktree', async () => {
    const manager = new WorktreeManager(ROOT);
    const stale = join(ROOT, '.zelto', 'worktrees', 'recreate-slice');
    await mkdir(stale, { recursive: true });
    await writeFile(join(stale, 'leftover.txt'), 'x', 'utf-8');

    const info = await manager.create('recreate-slice');
    assert.ok(info.path, '应该建成一个真正的 worktree');
    assert.equal(manager.exists('recreate-slice'), true);
    assert.equal(manager.status('recreate-slice'), 'usable');
  });

  it('create() 遇到删不掉的残留目录 → 明确报错并说清怎么办（不静默复用）', async () => {
    const manager = new WorktreeManager(ROOT);
    const stale = join(ROOT, '.zelto', 'worktrees', 'locked-slice');
    await mkdir(stale, { recursive: true });

    // 模拟「目录被进程占用，删不掉」（ZD-017 的现场）
    (
      manager as unknown as { deleteDirectoryDirectly: (t: string) => boolean }
    ).deleteDirectoryDirectly = () => false;

    await assert.rejects(
      () => manager.create('locked-slice'),
      /不是可用的 worktree|rmdir/,
      '残留目录删不掉时必须明确报错 —— 静默复用就是 ZD-075 的老病灶',
    );
  });
});

describe('ZD-075: 门禁的根不可用时明确报错', () => {
  it('残留目录存在时跑门禁 → 报「不是可用的 worktree」，而不是 CMake 的错', async () => {
    // 造一个切片状态文件（frozen）+ 一个残留的空工作目录
    const sliceId = 'gate-stale-slice';
    await mkdir(join(ROOT, '.zelto', 'slices'), { recursive: true });
    await mkdir(join(ROOT, '.zelto', 'events'), { recursive: true });
    await mkdir(join(ROOT, '.zelto', 'locks'), { recursive: true });
    await mkdir(join(ROOT, 'policy'), { recursive: true });
    await mkdir(join(ROOT, 'specs', 'slices'), { recursive: true });
    await mkdir(join(ROOT, '.zelto', 'worktrees', sliceId), { recursive: true });

    const now = new Date().toISOString();
    await writeFile(
      join(ROOT, '.zelto', 'slices', `${sliceId}.json`),
      JSON.stringify(
        {
          id: sliceId,
          title: 'stale worktree slice',
          state: 'frozen',
          spec: { path: `specs/slices/${sliceId}.md`, frozenHash: 'h', frozenAt: now },
          acceptance: { dir: `tests/acceptance/${sliceId}/`, oracleSrc: null },
          baseCommit: null,
          drift: { detected: false, reason: null, at: null },
          trace: { requirements: [], contracts: [], tests: [] },
          traceWaiver: null,
          baseline: false,
          writes: ['src/**/*.ts'],
          runs: [],
          stall: { class: null, autoResolved: 0, gateRetries: 0 },
          createdAt: now,
          updatedAt: now,
        },
        null,
        2,
      ),
      'utf-8',
    );

    const { stdout, stderr, code } = await runCommand('gate', sliceId);
    const out = stdout + stderr;

    assert.notEqual(code, 0, '门禁不该「通过」');
    assert.ok(
      out.includes('不是可用的 worktree'),
      `错误信息必须指名道姓说「根不可用」，实际输出：${out}`,
    );
    assert.ok(
      !out.includes('Could not read directory "build"'),
      `错误信息不许用「像 CMake 配置错」的措辞 —— 那会把矛头指向 agent 的代码，实际输出：${out}`,
    );
  });
});
