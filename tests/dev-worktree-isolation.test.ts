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

  it('不复制 dist-test/ —— 免得带进「源码不在但产物在」的幽灵测试', () => {
    const src = read(SCRIPT);
    // `dist-test/` 是 tsc 的产物。复制它会把主仓里**未跟踪**的源文件的编译结果
    // 带进 worktree —— 源码不在、测试在、`git status` 干干净净（产物被 ignore）。
    // 实测踩过：一个并行会话的未跟踪测试文件，其产物被复制进 worktree，
    // 在那里跑、在那里红，而 worktree 看起来完全干净。
    assert.match(
      src,
      /pattern === 'dist-test'/,
      'copyArtifacts 没排除 dist-test/ —— 会把主仓的幽灵测试带进 worktree',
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

describe('合并验证在隔离环境里做', () => {
  // ── 为什么这条要钉住 ──────────────────────────────────────────────────
  //
  // 「合并后能不能信」这个问题，只有隔离环境能回答。
  //
  // 踩过的坑：合并后主仓快测 5 个失败，看起来像合并引入的回归；
  // 但同一个提交在隔离 worktree 里 30/30 全绿 —— 那 5 个失败是
  // **别人未提交的在制品**污染的。
  //
  // 如果没有 `verify` 这条路，下次遇到同样的情况，还是只能在
  // 「主仓失败」和「并行会话在改」之间猜。

  it('脚本有 verify 子命令', () => {
    const src = read(SCRIPT);
    assert.match(src, /case 'verify'/, '脚本没有 verify 子命令 —— 合并验证没法定型');
    assert.match(src, /function cmdVerify/, '脚本没有 cmdVerify 实现');
  });

  it('verify 在自己的 worktree 里跑，不在主仓里跑', () => {
    const src = read(SCRIPT);
    // 验证必须 checkout 到目标提交 —— 测的不是它就等于没验。
    assert.match(
      src,
      /checkout',\s*'--detach',\s*resolved/,
      'verify 没有切到目标提交 —— 测的可能不是被验的那个提交',
    );
    // 构建产物必须重建 —— 留着上次的会测到旧代码。
    assert.match(
      src,
      /BUILD_ARTIFACTS[\s\S]{0,200}rmSync/,
      'verify 没清掉旧的 dist/ 与 dist-test/ —— 会测到上一次的产物',
    );
  });

  it('verify 自己建隔离 worktree', () => {
    const src = read(SCRIPT);
    assert.match(
      src,
      /worktree',\s*'add',\s*'--detach',\s*target,\s*resolved/,
      'verify 没有为被验的提交建独立 worktree —— 验证就不是隔离的',
    );
  });

  it('verify 区分「被杀掉」和「测试失败」', () => {
    const src = read(SCRIPT);
    // `spawnSync` 在「被信号杀掉」和「没起来」时 status 都是 null。
    // 直接判 `status === 0` 会把这两种混成「测试失败」——
    // 实测踩过：TAP 里写着 10 pass / 0 fail，退出码却是 null，
    // 于是报成「验证失败」，那是个假红。
    assert.match(
      src,
      /res\.signal/,
      'verify 没区分「被信号杀掉」和「测试失败」—— 假红会被报成真失败',
    );
    assert.match(
      src,
      /res\.error/,
      'verify 没区分「命令跑不起来」和「测试失败」',
    );
  });

  it('verify 验完把目录收拾掉', () => {
    const src = read(SCRIPT);
    assert.match(src, /function cleanupVerify/, 'verify 没有收拾验证目录的逻辑');
    // 少了 forceRemoveDir 兜底，Windows 长路径会让目录永远留在那儿。
    assert.match(
      src,
      /cleanupVerify[\s\S]{0,600}forceRemoveDir/,
      'verify 收拾目录时没有 forceRemoveDir 兜底 —— Windows 长路径会留下垃圾目录',
    );
  });

  it('AGENTS.md 写明「以 verify 的结论为准」', () => {
    const agents = read(join(ROOT, 'AGENTS.md'));
    assert.ok(agents.includes('verify'), 'AGENTS.md 没提 verify —— 合并验证该在哪做没写下来');
    assert.ok(
      agents.includes('主仓工作树不是一个可信的工作区') ||
        agents.includes('主仓工作树不是一个可信的测试环境'),
      'AGENTS.md 没写清楚「为什么主仓不可信」—— 下一个人会在主仓里验，然后误判',
    );
  });
});
