// ADR-174 §3.5 / §6 第 6 项：worktree 依赖用 junction 共享
//
// 测的是**确定性判定**（C3）与纯文件操作（C1）：
// - `shareVersionNodeModules` —— junction 的尝试条件、方向、可删性、失败原因
// - `prepareVersionDependencies` —— 共享成功不再动；共享失败退回重装并把原因带给调用方
//
// 真实安装（npm/pnpm）不在这里跑 —— 那是验收测试的领域。
// 所以「退回重装」在这里测的是**原因带回**与**不抛**，不是安装本身。

import assert from 'node:assert/strict';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  planVersionDependencies,
  prepareVersionDependencies,
  shareVersionNodeModules,
} from '../src/core/worktree/dependencies.js';

function tmpDir(): string {
  // macOS: os.tmpdir() 是未解析符号链接的 /var/...，realpath 后才是 /private/var/...，
  // 与子进程 cwd / realpathSync 的结果对齐，否则同名目录被判成两个路径。
  return realpathSync(mkdtempSync(join(tmpdir(), 'zelto-dep-junction-')));
}

/** 归一化路径（Windows 分隔符与尾斜杠）便于比较。 */
function norm(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '');
}

describe('shareVersionNodeModules — junction 共享判定', () => {
  it('非 Windows → 目录符号链接共享（不再直接退回独立安装）', () => {
    const repo = tmpDir();
    const wt = tmpDir();
    try {
      mkdirSync(join(repo, 'node_modules'));
      const reason = shareVersionNodeModules(repo, wt, 'linux');
      if (reason === null) {
        assert.ok(lstatSync(join(wt, 'node_modules')).isSymbolicLink(), '应建目录符号链接');
      } else {
        // 某些宿主（如无权限的 Windows）建链接失败 → 原因必须说清并指明退回重装
        assert.match(reason, /失败|退回独立安装/);
        assert.equal(existsSync(join(wt, 'node_modules')), false, '失败不得留半成品');
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(wt, { recursive: true, force: true });
    }
  });

  it('win32 + 主仓没有 node_modules → 不尝试，说明原因', () => {
    const repo = tmpDir();
    const wt = tmpDir();
    try {
      const reason = shareVersionNodeModules(repo, wt, 'win32');
      assert.ok(reason);
      assert.match(reason, /主仓没有 node_modules/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(wt, { recursive: true, force: true });
    }
  });

  it('win32 + 主仓有 node_modules → 建 junction，方向 worktree → 主仓', () => {
    const repo = tmpDir();
    const wt = tmpDir();
    try {
      const main = join(repo, 'node_modules');
      mkdirSync(main);
      writeFileSync(join(main, 'marker.txt'), 'x', 'utf-8');
      const reason = shareVersionNodeModules(repo, wt, 'win32');
      assert.equal(reason, null);
      const dest = join(wt, 'node_modules');
      assert.ok(existsSync(dest));
      assert.ok(lstatSync(dest).isSymbolicLink(), 'junction 应是符号链接形态');
      // 方向：worktree 的 node_modules 解析到主仓那份
      assert.equal(norm(realpathSync(dest)), norm(main));
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(wt, { recursive: true, force: true });
    }
  });

  it('junction 可被普通删除，且不碰主仓 node_modules', () => {
    const repo = tmpDir();
    const wt = tmpDir();
    try {
      const main = join(repo, 'node_modules');
      mkdirSync(main);
      writeFileSync(join(main, 'marker.txt'), 'x', 'utf-8');
      assert.equal(shareVersionNodeModules(repo, wt, 'win32'), null);
      const dest = join(wt, 'node_modules');
      rmSync(dest, { recursive: true, force: true });
      assert.equal(existsSync(dest), false, 'junction 本身被删掉');
      assert.equal(existsSync(join(main, 'marker.txt')), true, '删 junction 不得删掉主仓依赖');
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(wt, { recursive: true, force: true });
    }
  });

  it('worktree 已有 node_modules → 不动，视为成功', () => {
    const repo = tmpDir();
    const wt = tmpDir();
    try {
      mkdirSync(join(repo, 'node_modules'));
      const dest = join(wt, 'node_modules');
      mkdirSync(dest);
      const existing = join(dest, 'mine.txt');
      writeFileSync(existing, 'own', 'utf-8');
      const reason = shareVersionNodeModules(repo, wt, 'win32');
      assert.equal(reason, null);
      assert.ok(existsSync(existing), '已有内容不被覆盖');
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(wt, { recursive: true, force: true });
    }
  });

  it('创建失败（worktreePath 是文件）→ 返回原因，不抛', () => {
    const repo = tmpDir();
    const wt = tmpDir();
    try {
      mkdirSync(join(repo, 'node_modules'));
      const file = join(wt, 'occupied');
      writeFileSync(file, '', 'utf-8');
      const reason = shareVersionNodeModules(repo, file, 'win32');
      assert.ok(reason);
      assert.match(reason, /创建 junction 失败/);
      assert.match(reason, /退回独立安装/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(wt, { recursive: true, force: true });
    }
  });
});

describe('prepareVersionDependencies — 共享与退回', () => {
  it('dryRun → 不建 junction、不装', () => {
    const repo = tmpDir();
    const wt = tmpDir();
    try {
      mkdirSync(join(repo, 'node_modules'));
      writeFileSync(join(repo, 'package-lock.json'), '{"x":1}', 'utf-8');
      writeFileSync(join(wt, 'package-lock.json'), '{"x":1}', 'utf-8');
      const dep = prepareVersionDependencies({ repoRoot: repo, worktreePath: wt, dryRun: true });
      assert.equal(dep.strategy, 'link');
      assert.equal(dep.applied, false);
      assert.equal(dep.error, null);
      assert.equal(existsSync(join(wt, 'node_modules')), false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(wt, { recursive: true, force: true });
    }
  });

  it('link + win32 + 主仓有 node_modules → junction 成功', {
    skip: process.platform !== 'win32',
  }, () => {
    const repo = tmpDir();
    const wt = tmpDir();
    try {
      const main = join(repo, 'node_modules');
      mkdirSync(main);
      writeFileSync(join(main, 'marker.txt'), 'x', 'utf-8');
      writeFileSync(join(repo, 'package-lock.json'), '{"x":1}', 'utf-8');
      writeFileSync(join(wt, 'package-lock.json'), '{"x":1}', 'utf-8');
      const dep = prepareVersionDependencies({ repoRoot: repo, worktreePath: wt });
      assert.equal(dep.strategy, 'link');
      assert.equal(dep.applied, true);
      assert.equal(dep.error, null);
      const dest = join(wt, 'node_modules');
      assert.ok(lstatSync(dest).isSymbolicLink(), 'junction 建立成功');
      assert.equal(norm(realpathSync(dest)), norm(main), '方向 worktree → 主仓');
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(wt, { recursive: true, force: true });
    }
  });

  it('link + 主仓没有 node_modules → 退回说明原因，不抛（没有可装的锁文件）', () => {
    const repo = tmpDir();
    const wt = tmpDir();
    try {
      const dep = prepareVersionDependencies({ repoRoot: repo, worktreePath: wt });
      assert.equal(dep.strategy, 'link');
      assert.equal(dep.applied, false);
      assert.ok(dep.error, '退回原因要带给调用方');
      assert.match(dep.error, /退回独立安装/);
      assert.equal(dep.lockfileChanged, false);
      assert.equal(existsSync(join(wt, 'node_modules')), false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(wt, { recursive: true, force: true });
    }
  });

  it('install 策略（锁文件不一致）→ 不进共享路径（不建 junction）', () => {
    const repo = tmpDir();
    const wt = tmpDir();
    try {
      mkdirSync(join(repo, 'node_modules'));
      writeFileSync(join(repo, 'package-lock.json'), '{"x":1}', 'utf-8');
      writeFileSync(join(wt, 'package-lock.json'), '{"x":2}', 'utf-8');
      const plan = planVersionDependencies({ repoRoot: repo, worktreePath: wt });
      assert.equal(plan.strategy, 'install');
      // dryRun：只判定不动作 —— 既不建 junction 也不装
      const dep = prepareVersionDependencies({ repoRoot: repo, worktreePath: wt, dryRun: true });
      assert.equal(dep.strategy, 'install');
      assert.equal(dep.error, null);
      assert.equal(existsSync(join(wt, 'node_modules')), false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(wt, { recursive: true, force: true });
    }
  });
});
