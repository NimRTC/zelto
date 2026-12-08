// dev-worktree 的守卫 —— 钉住「并发开发时的工作目录隔离」
//
// 这条测试守护的是 AGENTS.md 里那条规则：
//   「多个会话/agent 同时改这个仓库时，各自一个工作目录」
//
// 它不测「worktree 能不能建起来」（那是手工验证的），
// 它测的是**规则赖以存在的那几个前提**还在不在：
//   ① 脚本存在，且把工作目录落在 gitignore 的路径里；
//   ② 脚本复制 `.zelto/` 的**本地状态**（缺了它测试会红）；
//   ③ 脚本用 `pnpm install` 而不是复制 `node_modules`（复制必失败）；
//   ④ TAP 文件名带 PID（并发跑不互相覆盖）；
//   ⑤ AGENTS.md 里写着这条规则 —— 不写下来就没人知道。

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

const ROOT = process.cwd();
const SCRIPT = join(ROOT, 'scripts', 'dev-worktree.mjs');

function read(file: string): string {
  return readFileSync(file, 'utf-8');
}

describe('开发工作目录的隔离', () => {
  it('脚本存在', () => {
    assert.ok(existsSync(SCRIPT), 'scripts/dev-worktree.mjs 不存在 —— 隔离工作目录没有入口');
  });

  it('工作目录落在被 gitignore 的路径里', () => {
    const ignore = read(join(ROOT, '.gitignore'));
    assert.match(
      ignore,
      /\.zelto\/dev-worktrees\//,
      '.gitignore 没忽略 .zelto/dev-worktrees/ —— 每次建工作目录都会脏一次工作树',
    );
  });

  it('复制 .zelto/ 的本地状态（缺了它测试会红）', () => {
    const src = read(SCRIPT);
    // 少一个的代价是「测试红」：worktree 里没有 config.yaml，
    // 依赖它的测试就红（实测 9 个）。
    assert.match(src, /copyLocalState/, '脚本没有复制 .zelto/ 本地状态');
    for (const item of ['config.yaml', 'credential-patterns.local.json']) {
      assert.ok(src.includes(item), `.zelto 本地状态清单里少了 ${item} —— worktree 里的测试会红`);
    }
  });

  it('依赖用 pnpm install，不复制 node_modules', () => {
    const src = read(SCRIPT);
    // 复制 node_modules 会中途失败（实测复制到一半就断了）。
    assert.match(src, /pnpm'?,\s*\['install'/, '脚本没有用 pnpm install 装依赖');
    const copiesNodeModules = /BUILD_ARTIFACTS\s*=\s*\[[^\]]*'node_modules'/.test(src);
    assert.ok(
      !copiesNodeModules,
      'BUILD_ARTIFACTS 里含 node_modules —— 复制几百 MB 的 .pnpm store 会中途失败',
    );
  });

  it('TAP 文件名带 PID —— 并发跑不互相覆盖', () => {
    const src = read(join(ROOT, 'scripts', 'test-quick.mjs'));
    assert.match(
      src,
      /test-output-\$\{process\.pid\}\.tap/,
      'TAP 文件名没带 PID —— 两个并发的 test:quick 会把 TAP 互相覆盖',
    );
  });

  it('AGENTS.md 里写着这条规则', () => {
    const agents = read(join(ROOT, 'AGENTS.md'));
    assert.ok(
      agents.includes('dev-worktree'),
      'AGENTS.md 没提 dev-worktree —— 没人知道并发开发时该各自开工作目录',
    );
    assert.ok(
      agents.includes('共享可写状态') || agents.includes('各自一个工作目录'),
      'AGENTS.md 没写清楚「为什么」要隔离 —— 下一个人只会当成可选项',
    );
  });
});
