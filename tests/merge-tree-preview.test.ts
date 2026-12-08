// ADR-157：合并期真冲突预演（`git merge-tree --write-tree`）的判定测试
//
// 这一组用例守的是**四件事**：
//
// 1. **真冲突被捕获**：两片改同一文件同一处 → 预演退出码 1，冲突文件清单正确；
// 2. **不误报**：两片改同一文件**不同处** → 预演退出码 0（实测可干净合并），
//    不产生冲突 —— 这是 ADR-157 的可行性基础（§2.3 的镜像情形）；
// 3. **fail closed**：git 版本不达标 → 判「不支持」，**不是**判「干净」；
// 4. **判不了 ≠ 干净**：退出码非 0/1（如 128 无共同祖先）→ 判「判不了」，
//    不是判「干净」。
//
// 第 3、4 条是这一组最要紧的断言：
// 2.38 之前的 `--trivial-merge` 遇到冲突**退出码仍是 0** ——
// 不检查版本就调 merge-tree 的工具，在老 git 上拿到的不是「报错」，
// 而是**一个自信的「合并是干净的」的错误答案**。
//
// C3: 判定只读 git 对象库，纯计算，不调模型、不触网。

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  gitSupportsMergeTree,
  gitVersion,
  mergeTreePreview,
  resetGitVersionCache,
  setGitVersionForTest,
} from '../src/core/git/facts.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    timeout: 30_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/** 一次性仓库：一条 base 提交（5 行，便于改首行/末行）。 */
function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'zelto-mt-'));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(dir, 'base.txt'), 'l1\nl2\nl3\nl4\nl5\n');
  git(dir, ['add', 'base.txt']);
  git(dir, ['commit', '-m', 'base']);
  return dir;
}

/** 从 main 拉一个分支，改指定文件的指定行内容，然后回到 main。 */
function branchWithLineChange(
  repo: string,
  branch: string,
  file: string,
  lineIndex: number,
  content: string,
): string {
  git(repo, ['checkout', '-b', branch]);
  const path = join(repo, file);
  const lines = readFileSync(path, 'utf-8').split('\n');
  lines[lineIndex] = content;
  writeFileSync(path, lines.join('\n'));
  git(repo, ['add', file]);
  git(repo, ['commit', '-m', `change ${file}`]);
  git(repo, ['checkout', 'main']);
  return branch;
}

/** 直接在当前分支上改指定文件的指定行并提交。 */
function commitLineChange(repo: string, file: string, lineIndex: number, content: string): void {
  const path = join(repo, file);
  const lines = readFileSync(path, 'utf-8').split('\n');
  lines[lineIndex] = content;
  writeFileSync(path, lines.join('\n'));
  git(repo, ['add', file]);
  git(repo, ['commit', '-m', `change ${file} on current branch`]);
}

describe('ADR-157 — git 版本探测', () => {
  it('当前 git 支持 merge-tree --write-tree', (t) => {
    resetGitVersionCache();
    const repo = makeRepo();
    try {
      const version = gitVersion(repo);
      assert.ok(version, '版本应能读出来');

      // ⚠️ **不能无条件断言「支持」** —— 老 git（< 2.38）上就是不支持。
      //
      // 无条件断言会让整个测试套件在老 git 的机器上**必然红**，
      // 而那不是「zelto 有 bug」，是「环境版本不同」。
      // 那样这份测试就会变成「环境彩票」：CI 换台机器就红。
      //
      // 正确的做法：**按实际版本分支出结论** ——
      //   · 版本够 → 断言「支持」；
      //   · 版本不够 → 断言「不支持」（并跳过依赖 merge-tree 的用例）。
      //
      // 注意这里断言的是**判定逻辑**，不是「本机 git 够新」——
      // 后者会随环境漂移。
      const supported = gitSupportsMergeTree(repo);
      const expected = version.major > 2 || (version.major === 2 && version.minor >= 38);
      assert.equal(
        supported,
        expected,
        `版本判定与实际版本不符（version=${version.major}.${version.minor}，supported=${supported}）`,
      );

      if (!supported) {
        // 老 git —— 依赖 merge-tree 的用例一律跳过（下面那些 describe 会自己判）。
        t.skip(`本机 git ${version.major}.${version.minor} < 2.38 —— merge-tree 不可用`);
        return;
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('版本探测按进程缓存 —— 第二次调用命中缓存', () => {
    resetGitVersionCache();
    const repo = makeRepo();
    try {
      const first = gitVersion(repo);
      const second = gitVersion(repo);
      assert.equal(first, second, '版本探测应命中缓存');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

/**
 * 需要 git ≥ 2.38 才跑得起来的用例 —— 版本不够就**跳过**。
 *
 * 为什么是「跳过」而不是「断言判不了」：
 * 这一组测的是 **`merge-tree` 的真实行为**（真冲突被捕获、不误报、
 * 不同位置能干净合并）。老 git 上 `merge-tree` 根本没有 `--write-tree`，
 * 这些行为**不存在** —— 断言它们等于断言一个不存在的世界。
 *
 * 老 git 上的降级路径由 `tests/adr-157-degraded-mode.test.ts` 守着
 * （那一组不依赖真实 git 版本，用注入点模拟）。
 *
 * ⚠️ **「跳过」必须说清楚为什么** —— 否则「测试全绿」里混着
 * 一大批根本没跑的用例，人会以为覆盖到了。
 */
function requireMergeTree(t: { skip: (reason: string) => void }): boolean {
  resetGitVersionCache();
  const repo = makeRepo();
  try {
    const version = gitVersion(repo);
    if (gitSupportsMergeTree(repo)) return true;
    t.skip(
      `本机 git ${version ? `${version.major}.${version.minor}` : '（版本判不出来）'} < 2.38` +
        ' —— merge-tree --write-tree 不可用，本用例跳过',
    );
    return false;
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

describe('ADR-157 — mergeTreePreview 判定', () => {
  it('同一处冲突 → 判得出、有冲突、冲突文件清单正确', (t) => {
    if (!requireMergeTree(t)) return;
    const repo = makeRepo();
    try {
      // **两侧都改**同一行 —— 单边修改不算冲突（git 能干净合并）。
      // 这正是「真冲突」的定义：同一个基点上两边改了同一处。
      branchWithLineChange(repo, 'slice/a', 'base.txt', 1, 'A_VERSION');
      const b = branchWithLineChange(repo, 'slice/b', 'base.txt', 1, 'B_VERSION');
      // main 也改同一行 —— 于是 main 与 slice/b 撞上了
      commitLineChange(repo, 'base.txt', 1, 'MAIN_VERSION');

      const mainTip = git(repo, ['rev-parse', 'main']).trim();
      const bTip = git(repo, ['rev-parse', b]).trim();

      const preview = mergeTreePreview(mainTip, bTip, repo);

      assert.equal(preview.determinable, true, '应判得出来');
      assert.equal(preview.clean, false, '同一处冲突应判为不干净');
      assert.ok(preview.conflictFiles.includes('base.txt'), '冲突清单应含 base.txt');
      assert.ok(preview.treeOid, '应给出合并结果的 tree OID');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('单边修改不算冲突（git 能干净合并）', (t) => {
    if (!requireMergeTree(t)) return;
    const repo = makeRepo();
    try {
      // 只有一侧改 —— 合并时基点就是那一侧的父，git 直接采纳改动
      const b = branchWithLineChange(repo, 'slice/b', 'base.txt', 1, 'B_VERSION');

      const mainTip = git(repo, ['rev-parse', 'main']).trim();
      const bTip = git(repo, ['rev-parse', b]).trim();

      const preview = mergeTreePreview(mainTip, bTip, repo);

      assert.equal(preview.determinable, true);
      assert.equal(preview.clean, true, '单边修改应判为干净');
      assert.deepEqual(preview.conflictFiles, []);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('不同处修改同一文件 → 判为干净（不误报）', (t) => {
    if (!requireMergeTree(t)) return;
    const repo = makeRepo();
    try {
      // **两侧都改**同一个文件，但改的是**不同位置**（首行 vs 末行）
      // —— git 能干净合并。这是 ADR-157 的可行性基础（§2.3 的镜像情形）：
      // 若这里判成冲突，ADR 整个方案就失去意义。
      git(repo, ['checkout', '-b', 'slice/a']);
      const pathA = join(repo, 'base.txt');
      const linesA = readFileSync(pathA, 'utf-8').split('\n');
      linesA[0] = 'A_TOP';
      writeFileSync(pathA, linesA.join('\n'));
      git(repo, ['add', 'base.txt']);
      git(repo, ['commit', '-m', 'a']);
      git(repo, ['checkout', 'main']);

      const b = branchWithLineChange(repo, 'slice/b', 'base.txt', 4, 'B_BOTTOM');
      // main 也改同一文件 —— 但改的是首行（与 slice/b 的末行不同）
      commitLineChange(repo, 'base.txt', 0, 'MAIN_TOP');

      const mainTip = git(repo, ['rev-parse', 'main']).trim();
      const bTip = git(repo, ['rev-parse', b]).trim();

      const preview = mergeTreePreview(mainTip, bTip, repo);

      assert.equal(preview.determinable, true);
      assert.equal(
        preview.clean,
        true,
        `不同位置改同一文件应能干净合并（不误报），实际冲突：${preview.conflictFiles.join(', ')}`,
      );
      assert.deepEqual(preview.conflictFiles, []);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('无共同祖先 → 判「判不了」，不是判「干净」', () => {
    const repo = makeRepo();
    try {
      git(repo, ['checkout', '--orphan', 'other']);
      git(repo, ['rm', '-q', '-f', 'base.txt']);
      writeFileSync(join(repo, 'other.txt'), 'other\n');
      git(repo, ['add', 'other.txt']);
      git(repo, ['commit', '-m', 'orphan']);
      git(repo, ['checkout', 'main']);

      const mainTip = git(repo, ['rev-parse', 'main']).trim();
      const otherTip = git(repo, ['rev-parse', 'other']).trim();

      const preview = mergeTreePreview(mainTip, otherTip, repo);

      assert.equal(
        preview.determinable,
        false,
        '无共同祖先应判「判不了」—— 判成「干净」等于放行真冲突',
      );
      assert.equal(preview.clean, false);
      assert.ok(preview.reason, '判不出来时应给出原因');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('完全不相干的两个文件 → 判为干净', (t) => {
    if (!requireMergeTree(t)) return;
    const repo = makeRepo();
    try {
      git(repo, ['checkout', '-b', 'slice/a']);
      writeFileSync(join(repo, 'a.txt'), 'a\n');
      git(repo, ['add', 'a.txt']);
      git(repo, ['commit', '-m', 'a']);
      git(repo, ['checkout', 'main']);

      git(repo, ['checkout', '-b', 'slice/b']);
      writeFileSync(join(repo, 'b.txt'), 'b\n');
      git(repo, ['add', 'b.txt']);
      git(repo, ['commit', '-m', 'b']);
      git(repo, ['checkout', 'main']);

      const mainTip = git(repo, ['rev-parse', 'main']).trim();
      const bTip = git(repo, ['rev-parse', 'slice/b']).trim();

      const preview = mergeTreePreview(mainTip, bTip, repo);

      assert.equal(preview.determinable, true);
      assert.equal(preview.clean, true);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('预演不碰工作区、索引与 ref（纯只读）', (t) => {
    if (!requireMergeTree(t)) return;
    const repo = makeRepo();
    try {
      branchWithLineChange(repo, 'slice/a', 'base.txt', 1, 'A_VERSION');
      const b = branchWithLineChange(repo, 'slice/b', 'base.txt', 1, 'B_VERSION');
      commitLineChange(repo, 'base.txt', 1, 'MAIN_VERSION');

      const beforeStatus = git(repo, ['status', '--porcelain']).trim();
      const beforeHead = git(repo, ['rev-parse', 'HEAD']).trim();
      const beforeBranch = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();

      const preview = mergeTreePreview(
        git(repo, ['rev-parse', 'main']).trim(),
        git(repo, ['rev-parse', b]).trim(),
        repo,
      );
      // 走的是**真冲突**路径 —— 不是「没冲突所以当然没改动」
      assert.equal(preview.clean, false, '本用例应在真冲突路径上验证只读性');

      assert.equal(git(repo, ['status', '--porcelain']).trim(), beforeStatus, '工作区不该被改动');
      assert.equal(git(repo, ['rev-parse', 'HEAD']).trim(), beforeHead, 'HEAD 不该被改动');
      assert.equal(
        git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(),
        beforeBranch,
        '当前分支不该被切换',
      );
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('确定性：同一输入两次跑得到同一结论', (t) => {
    if (!requireMergeTree(t)) return;
    const repo = makeRepo();
    try {
      const b = branchWithLineChange(repo, 'slice/b', 'base.txt', 1, 'B_VERSION');
      commitLineChange(repo, 'base.txt', 1, 'MAIN_VERSION');
      const mainTip = git(repo, ['rev-parse', 'main']).trim();
      const bTip = git(repo, ['rev-parse', b]).trim();

      const first = mergeTreePreview(mainTip, bTip, repo);
      const second = mergeTreePreview(mainTip, bTip, repo);

      assert.equal(first.clean, false, '本用例应在真冲突路径上验证确定性');
      assert.deepEqual(
        { d: first.determinable, c: first.clean, f: first.conflictFiles },
        { d: second.determinable, c: second.clean, f: second.conflictFiles },
        '同一输入两次结论必须一致（C3）',
      );
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('ADR-157 §6.1 — 降级：老 git 上预演判「判不了」，不是判「干净」', () => {
  it('注入老版本 → 预演判不了，且不误报「干净」', () => {
    // 这一条是 §6.1 降级纪律在**预演层**的落点。
    //
    // 老 git 上 `merge-tree` 只有 `--trivial-merge` 模式，
    // 而那个模式遇到冲突**退出码仍是 0** —— 不做版本判据的话，
    // 工具会拿到「一个自信的「合并是干净的」的错误答案」。
    //
    // 所以：版本不够 → **判不了**（`determinable: false`），
    // 由调用方（合并执行器）走真实合并，让真实合并的失败暴露冲突。
    const repo = makeRepo();
    try {
      branchWithLineChange(repo, 'slice/a', 'base.txt', 1, 'A_VERSION');
      const b = branchWithLineChange(repo, 'slice/b', 'base.txt', 1, 'B_VERSION');
      commitLineChange(repo, 'base.txt', 1, 'MAIN_VERSION');

      const mainTip = git(repo, ['rev-parse', 'main']).trim();
      const bTip = git(repo, ['rev-parse', b]).trim();

      setGitVersionForTest({ major: 2, minor: 37 });
      try {
        const preview = mergeTreePreview(mainTip, bTip, repo);
        assert.equal(
          preview.determinable,
          false,
          '老 git 上应判「判不了」—— 判成「干净」等于放行真冲突',
        );
        assert.equal(preview.clean, false, '判不了时不得说「干净」');
        assert.ok(preview.reason, '判不出来时应给出原因');
      } finally {
        resetGitVersionCache();
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('注入「git 不存在」→ 同样判不了（判不了 ≠ 判为安全）', () => {
    const repo = makeRepo();
    try {
      const mainTip = git(repo, ['rev-parse', 'main']).trim();
      setGitVersionForTest(null);
      try {
        const preview = mergeTreePreview(mainTip, mainTip, repo);
        assert.equal(preview.determinable, false, '版本判不出来时不得判「干净」');
        assert.equal(preview.clean, false);
      } finally {
        resetGitVersionCache();
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('恢复正常版本后 → 预演又能判了（注入点不留脏状态）', (t) => {
    if (!requireMergeTree(t)) return;
    const repo = makeRepo();
    try {
      const mainTip = git(repo, ['rev-parse', 'main']).trim();
      const preview = mergeTreePreview(mainTip, mainTip, repo);
      assert.equal(preview.determinable, true, '恢复正常版本后应能判');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
