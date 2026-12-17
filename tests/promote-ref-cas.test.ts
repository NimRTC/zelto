// 分支指针推进必须是比较交换（CAS），不能静默覆盖
//
// ── 为什么要有这个 ────────────────────────────────────────────────────
//
// promote 用 plumbing 把写集提交进版本分支（不 checkout）：
//   read-tree <tip> → update-index → write-tree → commit-tree -p <tip> → update-ref
//
// 最后一步原本是三参数 `update-ref refs/heads/X <new>` —— 它**无条件覆盖**。
// 两个 promote 并行（不同切片同一版本分支）时：
//
//   A 读到 tip=T，造提交 A'（父 T）
//   B 读到 tip=T，造提交 B'（父 T）
//   A: update-ref → X = A'
//   B: update-ref → X = B'      ← A' 被覆盖，没有 ref 指向它
//
// A 的 promote 报告成功，A' 却只能从 reflog 里捞回来 —— 追溯链上凭空少一个提交。
// 传 oldvalue 后第二次 update-ref 会失败（ref 不是 T 了），调用方重读 tip 重来，
// 两个提交都在分支上。
//
// ── 为什么真的起多进程 ────────────────────────────────────────────────
// 单进程里两次调用是顺序的，撞不到。竞争必须用真进程 + 真 git 仓库。

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { commitTreeOnBranch } from '../src/core/promotion/git.js';

const IDENTITY = [
  '-c',
  'user.name=zelto-test',
  '-c',
  'user.email=test@zelto.local',
  // 固定 committer 时间无关紧要，但关掉签名之类的全局配置干扰
  '-c',
  'commit.gpgsign=false',
];

function gitIn(repo: string, args: string[]): string {
  return execFileSync('git', [...IDENTITY, ...args], {
    cwd: repo,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

/** 建一个带初始提交与 `version/v1` 分支的仓库。 */
function makeRepo(): { repo: string; cleanup(): void } {
  const repo = mkdtempSync(join(tmpdir(), 'zelto-cas-'));
  gitIn(repo, ['init', '-q']);
  writeFileSync(join(repo, 'a.txt'), 'a\n', 'utf-8');
  gitIn(repo, ['add', 'a.txt']);
  gitIn(repo, ['commit', '-q', '-m', 'init']);
  gitIn(repo, ['branch', 'version/v1']);
  return { repo, cleanup: () => rmSync(repo, { recursive: true, force: true }) };
}

describe('分支指针推进是 CAS', () => {
  it('顺序提交：新提交以分支 tip 为父，不只写自己的提交', () => {
    const { repo, cleanup } = makeRepo();
    try {
      const first = commitTreeOnBranch({
        repoRoot: repo,
        branch: 'version/v1',
        files: ['a.txt'],
        message: 'one',
      });
      assert.equal(first.ok, true, first.stderr);
      writeFileSync(join(repo, 'b.txt'), 'b\n', 'utf-8');
      gitIn(repo, ['add', 'b.txt']);
      const second = commitTreeOnBranch({
        repoRoot: repo,
        branch: 'version/v1',
        files: ['b.txt'],
        message: 'two',
      });
      assert.equal(second.ok, true, second.stderr);
      const parent = gitIn(repo, ['rev-parse', `${second.commit}^`]);
      assert.equal(parent, first.commit, '第二个提交必须以第一个为父');
      assert.equal(gitIn(repo, ['rev-parse', 'version/v1']), second.commit);
    } finally {
      cleanup();
    }
  });

  it('分支不存在时创建（oldvalue 是全零 OID）', () => {
    const { repo, cleanup } = makeRepo();
    try {
      writeFileSync(join(repo, 'c.txt'), 'c\n', 'utf-8');
      gitIn(repo, ['add', 'c.txt']);
      const res = commitTreeOnBranch({
        repoRoot: repo,
        branch: 'version/new',
        files: ['c.txt'],
        message: 'first on new branch',
      });
      assert.equal(res.ok, true, res.stderr);
      assert.equal(gitIn(repo, ['rev-parse', 'version/new']), res.commit);
    } finally {
      cleanup();
    }
  });

  it('多个进程并发提交同一分支：没有任何提交变成孤儿', async () => {
    const { repo, cleanup } = makeRepo();
    try {
      const N = 4;
      const moduleUrl = pathToFileURL(
        join(process.cwd(), 'dist-test', 'src', 'core', 'promotion', 'git.js'),
      ).href;
      const script = `
        import { writeFileSync } from 'node:fs';
        import { join } from 'node:path';
        import { commitTreeOnBranch } from ${JSON.stringify(moduleUrl)};
        const repo = ${JSON.stringify(repo)};
        const name = 'f' + process.pid + '.txt';
        writeFileSync(join(repo, name), String(process.pid));
        const res = commitTreeOnBranch({
          repoRoot: repo,
          branch: 'version/v1',
          files: [name],
          message: 'from ' + process.pid,
        });
        if (!res.ok) { console.error(res.stderr); process.exit(1); }
        console.log(res.commit);
      `;
      const scriptFile = join(repo, 'cas-child.mjs');
      writeFileSync(scriptFile, script, 'utf-8');

      const results = await Promise.all(
        Array.from(
          { length: N },
          () =>
            new Promise<string>((resolve, reject) => {
              const child = spawn(process.execPath, [scriptFile], { stdio: 'pipe' });
              let stdout = '';
              let stderr = '';
              child.stdout.on('data', (b: Buffer) => {
                stdout += b.toString();
              });
              child.stderr.on('data', (b: Buffer) => {
                stderr += b.toString();
              });
              child.on('error', reject);
              child.on('close', (code) => {
                if (code !== 0) reject(new Error(`子进程退出码 ${code}：${stderr}`));
                else resolve(stdout.trim());
              });
            }),
        ),
      );

      const reachable = new Set(
        gitIn(repo, ['rev-list', 'version/v1']).split('\n').filter(Boolean),
      );
      assert.equal(results.length, N);
      for (const commit of results) {
        assert.ok(
          reachable.has(commit),
          `提交 ${commit.slice(0, 8)} 不在 version/v1 上 —— 被并发推进覆盖成了孤儿`,
        );
      }
      // 1 个初始提交 + N 个并发提交，且是一条直线（没有分叉丢失）
      assert.equal(reachable.size, N + 1);
    } finally {
      cleanup();
    }
  });
});
