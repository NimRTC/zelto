#!/usr/bin/env node
// dev-worktree —— 给「开发 zelto 自身」用的隔离工作目录
//
// ── 为什么需要它 ──────────────────────────────────────────────────────
//
// zelto 自己有 worktree 机制（`src/core/worktree/manager.ts`），但那是
// **给切片用的**：它带规格同步、验收目录保护、submodule 对齐等切片语义，
// 且 worktree 落在 `.zelto/worktrees/<sliceId>`（仓库内）。
//
// 「开发 zelto 自身」是另一回事：几个会话/agent 同时改**这同一个仓库**，
// 各自跑测试。此时**共享可写状态**会制造假红 —— 实测踩过三次：
//
//   ① `dist-test/` 被另一个会话中途重编译 →
//      `SyntaxError: The requested module './format.js' does not provide
//       an export named 'extractSection'`（假的，源码里明明有）
//   ② TAP 输出文件固定名 → 两份 TAP 互相覆盖 → 摘要读到「残缺的那份」
//   ③ 未跟踪的新文件 → 「改动不越写集」的验收判据把**别人**的在制品
//      算成自己的越界 → 6 个验收测试假红
//
// 三次都指向同一件事：**测试结果只有在「工作目录独占」时才可信**。
//
// 这个脚本提供那个独占环境：每个开发者/会话一个 git worktree，
// 各自有独立的 `dist/`、`dist-test/`、`.zelto/`。
//
// ── 用法 ──────────────────────────────────────────────────────────────
//
//   node scripts/dev-worktree.mjs new <名字>     # 从当前 HEAD 建一个新工作目录
//   node scripts/dev-worktree.mjs list           # 列出所有开发工作目录
//   node scripts/dev-worktree.mjs remove <名字>  # 删掉一个（连带它的构建产物）
//   node scripts/dev-worktree.mjs prune          # 清掉所有已合并/失效的
//   node scripts/dev-worktree.mjs run ...        # 在工作目录里跑一条命令
//   node scripts/dev-worktree.mjs verify <提交>  # 在隔离环境里验某个提交（见下）
//
// 名字默认建议用会话标识（如 `dev-cursor-1`）。工作目录落在
// `.zelto/dev-worktrees/<名字>/` —— 在仓库内但被 gitignore，
// 这样「工作目录独占」的同时不会污染 git 状态。
//
// ── 为什么不直接用 `git worktree add` ─────────────────────────────────
//
// 能用，但有三个坑：
//
//   ① **路径**：默认落在仓库外（`../<repo>-<branch>`），Windows 上路径更长，
//      更容易撞上 MAX_PATH（实测 `git worktree remove` 因为
//      「Filename too long」删不掉目录）；
//   ② **构建产物**：`dist/`、`dist-test/`、`node_modules/` 会跟着复制，
//      删目录时要一起处理，而 Windows 上 `rm -rf` 常常删不干净；
//   ③ **收尾**：`git worktree remove` 失败后要手工收拾残局
//      （`git worktree prune` + 强删目录 + 清 `.git/worktrees/`）。
//
// 这个脚本把这三件事都做掉。
//
// ── 边界 ──────────────────────────────────────────────────────────────
//
// 它是**开发工具**，不进 `core/`（C2：core 零第三方依赖、判定确定性）。
// 它不参与任何判定，不写事件流 —— 它只管「目录从哪来、到哪去」。

import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const DEV_BASE = join(ROOT, '.zelto', 'dev-worktrees');

/** 需要跟着工作目录走的**构建产物**（复制，省得重编）。 */
const BUILD_ARTIFACTS = ['dist', 'dist-test'];

/**
 * `.zelto/` 里要跟着工作目录走的**本地状态**。
 *
 * ── 为什么必须复制 ────────────────────────────────────────────────────
 *
 * `.zelto/` 有两半：
 *   - **git 跟踪的**（`events/`、`slices/` 的部分、`config.yaml` …）——
 *     worktree 会自动带上；
 *   - **gitignore 的本地状态**（`credential-patterns.local.json`、
 *     `designs/`、`backups/` …）—— **worktree 不会带**。
 *
 * 缺了后者，测试会红 —— 实测：worktree 里 9 个测试失败，主仓同一个
 * 全绿（17/17）。那些测试依赖 `config.yaml` 和本地凭据配置。
 *
 * 所以这里把**本地状态那半**复制过去。
 *
 * ── 复制什么、不复制什么 ──────────────────────────────────────────────
 *
 * 复制整个 `.zelto/` 是错的：里面会有 `worktrees/`（切片工作目录，
 * 几百 MB）和 `dev-worktrees/`（**自己**，递归!).
 *
 * 只复制**具体的本地状态文件/目录**，白名单式 ——
 * 漏一个的代价是「测试红」，但多复制一个的代价是「拷贝几百 MB」。
 */
const LOCAL_STATE_ITEMS = [
  'config.yaml',
  'credential-patterns.local.json',
  'designs',
  'design',
  'backups',
];

/** 不复制（会递归、或者本来就是工作目录自己）。 */
const SKIP_LOCAL_STATE = new Set(['dev-worktrees', 'worktrees', 'version-worktrees']);

/**
 * `node_modules` **不复制**，改用 `pnpm install`。
 *
 * 为什么：pnpm 的 `node_modules` 里有 `.pnpm/` store —— 那是**整个依赖图
 * 的物理副本**（几百 MB）。`cpSync` 复制它慢且容易中途失败
 * （实测复制到一半就断了，目录只剩一半，比没有还糟）。
 *
 * `pnpm install` 走的是 pnpm 的**内容寻址 store**：从全局 store 硬链接，
 * 通常几秒就完事，而且装出来的结构一定是**对的**。
 *
 * 代价是需要网络或本地 store 命中 —— 离线环境下退化成「不能建工作目录」，
 * 那时可以用 `--offline` 让 pnpm 只用本地 store。
 */
const INSTALL_TIMEOUT_MS = 300_000;

function git(args, cwd = ROOT) {
  return execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();
}

function gitOrNull(args, cwd = ROOT) {
  try {
    return git(args, cwd);
  } catch {
    return null;
  }
}

/**
 * git 命令，**失败时不吐 stderr**。
 *
 * 为什么单独有一个：`git rev-parse --verify <不存在的东西>` 会往 stderr
 * 吐 `fatal: Needed a single revision` —— 那是**预期**的失败
 * （「分支不存在」正是我们要问的），但它混在正常输出里像出了错。
 */
function gitQuiet(args, cwd = ROOT) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

function die(msg) {
  console.error(`[dev-worktree] ${msg}`);
  process.exit(1);
}

function devPath(name) {
  return join(DEV_BASE, name);
}

function ensureBase() {
  mkdirSync(DEV_BASE, { recursive: true });
}

/**
 * 把构建产物复制过去 —— 复制而不是重装依赖，省时间。
 *
 * ── 但**不复制 `dist-test/`** ──────────────────────────────────────────
 *
 * `dist-test/` 是 **tsc 的产物**，而 tsc 的产物里会混进
 * **源文件已经不在的**编译结果 —— 那些源文件可能是：
 *   - 主仓工作树里**别人正在改的未跟踪新文件**；
 *   - 已经被删掉、但没重新编译过的旧文件。
 *
 * 实测（2026-12-08）：主仓工作树里有个未跟踪的
 * `tests/zd052-zd061-zd068-zd069-closings.test.ts`（并行会话的在制品，
 * 连 `tsc` 都编译不过）。它**不在 git 里**，所以 worktree 里没有源文件 ——
 * 但复制过去的 `dist-test/` 里有它的**编译产物**，
 * 于是那个测试在 worktree 里照样跑、照样红，而 worktree 的 `git status`
 * **干干净净**（因为产物被 gitignore 了）。
 *
 * 那次失败最迷惑人的地方就在这里：**源码不在、测试在、状态干净**。
 *
 * 所以 `dist-test/` **不复制** —— 让 `tsc` 按 worktree 里真实的源码重新编译。
 * 代价是首次要编译一次（几十秒），换来的是「worktree 里跑的就是
 * worktree 里的代码」这条保证。
 *
 * `dist/`（CLI 二进制）**照旧复制** —— 它的产物对应的是**已提交的**代码，
 * 不存在「源不在但产物在」的问题；而且它重编更慢。
 */
function copyArtifacts(from, to) {
  for (const pattern of BUILD_ARTIFACTS) {
    // `dist-test/` 是 tsc 产物 —— 复制会带进「源码不在但产物在」的幽灵测试。
    if (pattern === 'dist-test') {
      console.log(`  跳过 ${pattern}（tsc 产物，重编以免带进幽灵测试）`);
      continue;
    }
    const src = join(from, pattern);
    if (!existsSync(src)) continue;
    const dst = join(to, pattern);
    rmSync(dst, { recursive: true, force: true });
    console.log(`  复制 ${pattern} …`);
    cpSync(src, dst, { recursive: true });
  }
}

/**
 * 复制 `.zelto/` 里的**本地状态**（gitignore 的那半）。
 *
 * 缺了它，测试会红 —— 见 LOCAL_STATE_ITEMS 的注释。
 */
function copyLocalState(from, to) {
  const src = join(from, '.zelto');
  if (!existsSync(src)) return;
  const dstRoot = join(to, '.zelto');
  mkdirSync(dstRoot, { recursive: true });

  for (const item of LOCAL_STATE_ITEMS) {
    if (SKIP_LOCAL_STATE.has(item)) continue;
    const s = join(src, item);
    if (!existsSync(s)) continue;
    const d = join(dstRoot, item);
    rmSync(d, { recursive: true, force: true });
    cpSync(s, d, { recursive: true });
    console.log(`  复制 .zelto/${item}`);
  }
}

/**
 * 装依赖 —— 用 `pnpm install` 而不是复制 `node_modules`（见 BUILD_ARTIFACTS 注释）。
 *
 * 装不上**不阻断**建工作目录：目录本身已经建好、能用 git，
 * 人可以自己进去 `pnpm install`。
 */
function installDeps(target) {
  console.log('  pnpm install …');
  const started = Date.now();
  try {
    // Windows 上 `pnpm` 是 `.cmd` shim —— `spawnSync('pnpm')` 会 ENOENT
    // （Node 不会自动解析 PATHEXT）。用 `shell: true` 让 cmd 来解析。
    execFileSync('pnpm', ['install', '--frozen-lockfile'], {
      cwd: target,
      encoding: 'utf-8',
      timeout: INSTALL_TIMEOUT_MS,
      stdio: 'pipe',
      shell: true,
    });
    console.log(`  依赖装好了（${((Date.now() - started) / 1000).toFixed(1)}s）`);
    return true;
  } catch (err) {
    console.log(
      `  依赖没装上（${((Date.now() - started) / 1000).toFixed(1)}s）—— 不阻断，你可以进去自己跑 pnpm install`,
    );
    const msg = err.stderr || err.message || '';
    console.log(`    ${String(msg).split('\n').slice(-2).join('\n    ')}`);
    return false;
  }
}

/**
 * 强删一个目录 —— 处理 Windows 的 MAX_PATH。
 *
 * `rmSync(recursive)` 遇到超长路径会**中途失败**，留下一半目录
 * （实测：`node_modules/.pnpm/...` 那层删不掉）。
 *
 * 兜底两步：
 *   ① `rmSync` 带 `maxRetries`（Windows 上会重试，但仍然可能撞长度上限）；
 *   ② 走 `robocopy /MIR` —— 用一个**空目录**镜像过去，
 *      robocopy 走的是 Win32 长路径 API，能删掉 `rmSync` 删不掉的。
 *
 * robocopy 只在 Windows 上有；非 Windows 直接 `rmSync` 就够。
 */
function forceRemoveDir(target) {
  rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  if (!existsSync(target)) return true;

  if (process.platform !== 'win32') return !existsSync(target);

  // ② robocopy 兜底
  const empty = join(tmpdir(), `dev-wt-empty-${process.pid}-${Date.now()}`);
  try {
    mkdirSync(empty, { recursive: true });
    execFileSync(
      'robocopy',
      [empty, target, '/MIR', '/NFL', '/NDL', '/NJH', '/NJS', '/NC', '/NS', '/NP', '/R:0', '/W:0'],
      { stdio: 'ignore' },
    );
  } catch {
    /* robocopy 的退出码非 0 是常态（复制了什么就返回什么）*/
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }

  if (existsSync(target)) {
    // ③ 最后再试一次 —— robocopy 已经清空了内容，目录本身应该能删
    rmSync(target, { recursive: true, force: true, maxRetries: 3 });
  }
  return !existsSync(target);
}

/**
 * git 是不是还登记着这个工作目录。
 *
 * ── 为什么不能直接 `.includes(target)` ────────────────────────────────
 *
 * `git worktree list --porcelain` 输出的路径是**正斜杠**（`D:/MyOpen/...`），
 * 而 `join()` 出来的是**反斜杠**（`D:\MyOpen\...`）——
 * 直接比永远不相等，于是「已登记」的判断恒为 false，
 * prune 就永远不会跑，最后 `git worktree add` 报
 * 「is a missing but already registered worktree」。
 *
 * 所以两边都**归一化**成正斜杠再比。
 */
function isRegistered(target) {
  const list = gitQuiet(['worktree', 'list', '--porcelain']) ?? '';
  const needle = target.replace(/\\/g, '/');
  return list.split('\n').some((line) => {
    const m = /^worktree (.+)$/.exec(line);
    return m && m[1].replace(/\\/g, '/') === needle;
  });
}

function cmdNew(name) {
  if (!name) die('用法：dev-worktree.mjs new <名字>');
  ensureBase();

  const target = devPath(name);
  if (existsSync(target)) {
    // 目录在 —— 但 git 可能已经不认识它（上次删只删了目录没 prune）。
    if (isRegistered(target)) {
      die(`工作目录已存在：${target}\n  先 remove 再 new，或换个名字。`);
    }
    console.log(`[dev-worktree] 发现残留目录（git 已不认），清掉重建`);
    gitOrNull(['worktree', 'prune']);
    if (!forceRemoveDir(target)) {
      die(`残留目录删不掉：${target}\n  里面有超长路径 —— 手工删掉再来。`);
    }
  } else if (isRegistered(target)) {
    // 目录不在，但 git **还登记着**（目录被手工删了）。
    // 这时 `git worktree add` 会报：
    //   fatal: '...' is a missing but already registered worktree;
    //   use 'add -f' to override, or 'prune' or 'remove' to clear
    // —— prune 掉那条残登记就好了。
    console.log('[dev-worktree] git 里还留着一条残登记，先 prune');
    gitOrNull(['worktree', 'prune']);
  }

  const branch = `dev/${name}`;
  if (gitQuiet(['rev-parse', '--verify', branch])) {
    die(`分支已存在：${branch}（换个名字，或先删掉那个分支）`);
  }

  const head = git(['rev-parse', '--short', 'HEAD']);
  console.log(`[dev-worktree] 从 HEAD (${head}) 建工作目录：${name}`);

  // `--detach` 而不是建分支：工作目录是「临时隔离区」，
  // 成果由人决定怎么合回去（和 zelto 的「签字不自动合并」同一条纪律）。
  //
  // ── 失败要收拾干净 ──────────────────────────────────────────────────
  //
  // `git worktree add` 成功后，后续步骤（复制产物、装依赖）可能失败。
  // 那时**不能**留下半成品：目录在、git 认它、但 `.zelto` 没复制、
  // `node_modules` 没装 —— 下次 `new` 会因为「已存在」而拒绝，
  // 而那个目录其实是个残废。
  //
  // 所以：后续步骤失败 → 撤销 git 登记 + 删目录 + 报错。
  try {
    git(['worktree', 'add', '--detach', target, 'HEAD']);
    copyArtifacts(ROOT, target);
    copyLocalState(ROOT, target);
    installDeps(target);
  } catch (err) {
    console.error(`[dev-worktree] 建工作目录失败，正在收拾残局 …`);
    gitOrNull(['worktree', 'remove', '--force', target]);
    gitOrNull(['worktree', 'prune']);
    if (existsSync(target)) forceRemoveDir(target);
    console.error(`[dev-worktree] 失败：${err.message ?? err}`);
    process.exit(1);
  }

  console.log('');
  console.log(`[dev-worktree] 就绪：${target}`);
  console.log('');
  console.log('  在里面工作：');
  console.log(`    cd ${target}`);
  console.log('    pnpm build && pnpm test:quick');
  console.log('');
  console.log('  合并回主干（人来做，不自动）：');
  console.log(`    cd ${target} && git log --oneline`);
  console.log('    # 挑好提交后，在主仓 cherry-pick 或 merge');
  console.log('');
  console.log('  收拾：');
  console.log(`    node scripts/dev-worktree.mjs remove ${name}`);
}

function cmdList() {
  if (!existsSync(DEV_BASE)) {
    console.log('[dev-worktree] 还没有任何开发工作目录');
    return;
  }
  const dirs = readdirSync(DEV_BASE).filter((d) => {
    try {
      return statSync(join(DEV_BASE, d)).isDirectory();
    } catch {
      return false;
    }
  });
  if (dirs.length === 0) {
    console.log('[dev-worktree] 还没有任何开发工作目录');
    return;
  }
  console.log('[dev-worktree] 开发工作目录：');
  for (const d of dirs) {
    const p = join(DEV_BASE, d);
    const head = gitOrNull(['rev-parse', '--short', 'HEAD'], p) ?? '?';
    const dirty = gitOrNull(['status', '--porcelain'], p);
    const n = dirty ? dirty.split('\n').filter(Boolean).length : 0;
    console.log(`  ${d.padEnd(24)} HEAD=${head}  ${n > 0 ? `未提交改动 ${n} 处` : '干净'}`);
  }
}

function cmdRemove(name) {
  if (!name) die('用法：dev-worktree.mjs remove <名字>');
  const target = devPath(name);
  if (!existsSync(target)) die(`工作目录不存在：${target}`);

  const head = gitOrNull(['rev-parse', '--short', 'HEAD'], target);
  const dirty = gitOrNull(['status', '--porcelain'], target);
  const hasChanges = dirty && dirty.split('\n').filter(Boolean).length > 0;

  if (hasChanges && !process.argv.includes('--force')) {
    console.error(`[dev-worktree] ${name} 里有未提交改动 —— 确认要删就加 --force`);
    console.error('  （或者先在那个目录里 git stash / 提交）');
    process.exit(1);
  }

  console.log(`[dev-worktree] 删除工作目录：${name}${head ? ` (HEAD=${head})` : ''}`);
  // 先 git 解除登记，再删目录 —— 顺序反了会让 .git/worktrees/ 里留残骸。
  gitOrNull(['worktree', 'remove', '--force', target]);
  gitOrNull(['worktree', 'prune']);
  // git 删不掉时（Windows 长路径）兜底强删
  if (existsSync(target)) {
    console.log('  git 没能删干净（多半是 Windows 路径过长），直接删目录');
    if (!forceRemoveDir(target)) {
      console.error(`[dev-worktree] 删不掉：${target}`);
      console.error('  里面有超长路径（多半是 node_modules）—— 手工删或换个短路径建');
      process.exit(1);
    }
  }
  console.log(`[dev-worktree] 已删除 ${name}`);
}

function cmdPrune() {
  gitOrNull(['worktree', 'prune']);
  if (!existsSync(DEV_BASE)) return;
  for (const d of readdirSync(DEV_BASE)) {
    const p = join(DEV_BASE, d);
    const isWorktree = existsSync(join(p, '.git'));
    if (!isWorktree) {
      console.log(`[dev-worktree] 清理孤儿目录：${d}`);
      forceRemoveDir(p);
    }
  }
}

/**
 * 在**开发工作目录**里跑一条命令。
 *
 * ── 为什么需要它 ──────────────────────────────────────────────────────
 *
 * `new` 建好目录后，人要自己 `cd` 进去再敲命令。
 * 但**忘了 cd** 的代价很大：那就在**主仓**里跑了 —— 于是：
 *   - 两个会话共享同一个 `dist-test/` → 半写模块假红；
 *   - 两个会话共享同一个 `.zelto/` → 状态互相踩。
 *
 * 也就是说：**「有工作目录」不等于「用上了工作目录」**。
 * 这条命令把「用上」变成**一条命令的事**，不必记得 cd。
 *
 * ── 为什么默认挑一个工作目录 ──────────────────────────────────────────
 *
 * 只给了一个名字就往那跑；没给名字：
 *   - 恰好有**一个**工作目录 → 用它（这是最常见的情况）；
 *   - 有**多个** → **报错并列出来**，让人选。
 *     不猜 —— 猜错就是在主仓或别的会话的目录里跑了，
 *     那比报错更坏（报错让人花 1 秒，猜错让人花 1 小时查假红）。
 *   - **一个都没有** → 报错并给出 `new` 的用法。
 *
 * ── 参数 ──────────────────────────────────────────────────────────────
 *
 *   dev-worktree.mjs run <命令...>              在唯一的工作目录里跑
 *   dev-worktree.mjs run --name <名字> <命令...> 在指定的工作目录里跑
 *
 * `--name` 之后的第一个非选项参数开始就是命令 ——
 * 这样 `run --name a pnpm test` 与 `run pnpm test` 的解析不会打架。
 */
function cmdRun(args) {
  let name = null;
  if (args[0] === '--name') {
    name = args[1];
    args = args.slice(2);
  }
  if (args.length === 0) die('用法：dev-worktree.mjs run <命令...>');

  if (!name) {
    const names = listDevNames();
    if (names.length === 0) {
      die(
        '还没有任何开发工作目录。\n' +
          '  先建一个：node scripts/dev-worktree.mjs new <名字>\n' +
          '  （有了它，两个会话各自一个工作目录，就不会再互踩 dist-test/ 与 .zelto/）',
      );
    }
    if (names.length > 1) {
      die(
        `有多个开发工作目录，不猜用哪个：\n${names.map((n) => `  ${n}`).join('\n')}\n` +
          '  指定一个：node scripts/dev-worktree.mjs run --name <名字> <命令...>',
      );
    }
    name = names[0];
  }

  const target = devPath(name);
  if (!existsSync(target)) die(`工作目录不存在：${target}`);

  const [cmd, ...cmdArgs] = args;
  console.log(`[dev-worktree] 在 ${name} 里跑：${cmd} ${cmdArgs.join(' ')}`);
  const res = spawnSync(cmd, cmdArgs, {
    cwd: target,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  // 退出码**原样传出** —— 调用方要能靠它判断成败。
  process.exit(res.status ?? 1);
}

/**
 * 在**隔离环境**里验一个提交 —— 这是「合并后能不能信」的判定。
 *
 * ── 为什么需要它 ──────────────────────────────────────────────────────
 *
 * 主仓工作树**不是**一个可信的测试环境，原因是它同时是三样东西：
 *   - 合并的目标
 *   - 别的会话/agent 正在改的工作区
 *   - 测试环境
 *
 * 三者冲突时，测试结果反映的是「工作树里此刻有什么」，
 * 而不是「这个提交对不对」。实测：主仓 5 个失败，
 * 同一个提交在隔离 worktree 里 30/30 全绿。
 *
 * ── 更硬的一条理由 ────────────────────────────────────────────────────
 *
 * 这次做这个功能的**当天**，就因为在主仓里改这个脚本，
 * 被并行会话的一次合并 checkout 覆盖掉了 —— 改到一半的东西没了。
 * 主仓工作树不只「测试不可信」，**它本身就不是能安全干活的地方**。
 * 所以：验证在隔离环境里做，实现也在隔离环境里做。
 *
 * ── 判据 ──────────────────────────────────────────────────────────────
 *
 * **测试结果只有在「工作目录独占」时才可信**（AGENTS.md 那条规则）。
 * 所以验证必须在隔离 worktree 里做：它只有那个提交的代码，
 * 没有别人的在制品，`dist/`、`dist-test/`、`.zelto/` 都是自己那份。
 *
 * ── 参数 ──────────────────────────────────────────────────────────────
 *
 *   dev-worktree.mjs verify <提交>              验某个提交
 *   dev-worktree.mjs verify <提交> --keep       验完保留工作目录（好进去复现）
 *   dev-worktree.mjs verify <提交> --no-test    只构建，不跑测试
 *
 * 提交可以是任意 git revision：哈希、短哈希、tag、分支名。
 */
function cmdVerify(args) {
  const keep = args.includes('--keep');
  const noTest = args.includes('--no-test');
  const rev = args.find((a) => !a.startsWith('--'));
  if (!rev) die('用法：dev-worktree.mjs verify <提交> [--keep] [--no-test]');

  // 先确认这个提交存在 —— 不然会在建工作目录时才发现，白建一次。
  const resolved = gitQuiet(['rev-parse', '--verify', `${rev}^{commit}`]);
  if (!resolved) {
    die(`提交不存在：${rev}\n  git rev-parse ${rev}^{commit} 失败`);
  }
  const short = git(['rev-parse', '--short', resolved]);

  // 工作目录名带提交短哈希 —— 同一提交重复验会复用同一个目录（而不是建一堆）。
  const name = `verify-${short}`;
  const target = devPath(name);

  console.log(`[dev-worktree] 在隔离环境里验 ${short}（${rev}）`);
  console.log('');

  // 已有就复用 —— 省掉一次 pnpm install。
  if (!existsSync(target)) {
    ensureBase();
    if (isRegistered(target)) gitOrNull(['worktree', 'prune']);
    try {
      git(['worktree', 'add', '--detach', target, resolved]);
      copyLocalState(ROOT, target);
      installDeps(target);
    } catch (err) {
      console.error(`[dev-worktree] 建验证环境失败，正在收拾残局 …`);
      gitOrNull(['worktree', 'remove', '--force', target]);
      gitOrNull(['worktree', 'prune']);
      if (existsSync(target)) forceRemoveDir(target);
      console.error(`[dev-worktree] 失败：${err.message ?? err}`);
      process.exit(1);
    }
  } else {
    console.log(`  复用已有验证目录（${name}）`);
  }

  // 切到目标提交 —— 目录可能是上次的残留，停在了别的提交上。
  const current = gitOrNull(['rev-parse', 'HEAD'], target);
  if (current !== resolved) {
    git(['checkout', '--detach', resolved], target);
    console.log(`  已切到 ${short}`);
  }

  // 产物不能复用 —— 切提交后 `dist/`、`dist-test/` 是上一次的，留着会测到旧代码。
  for (const pattern of BUILD_ARTIFACTS) {
    rmSync(join(target, pattern), { recursive: true, force: true });
  }

  console.log('');
  console.log('  ── 构建 ──');
  const build = spawnSync('pnpm', ['build'], {
    cwd: target,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (!statusOf(build)) {
    console.error('');
    console.error(`[dev-worktree] ${short} 构建失败 —— 验证不通过`);
    if (!keep) cleanupVerify(name, target);
    process.exit(1);
  }

  if (noTest) {
    console.log('');
    console.log(`[dev-worktree] ${short} 构建通过（--no-test，跳过测试）`);
    if (!keep) cleanupVerify(name, target);
    return;
  }

  console.log('');
  console.log('  ── 测试 ──');
  const test = spawnSync('pnpm', ['test:quick'], {
    cwd: target,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });

  console.log('');
  if (statusOf(test)) {
    console.log(`[dev-worktree] ✅ ${short} 验证通过（构建 + 测试）`);
  } else {
    console.error(`[dev-worktree] ❌ ${short} 验证失败`);
    console.error('  这个结论在隔离环境里取得 —— 与主仓工作树的状态无关。');
  }

  if (!keep) cleanupVerify(name, target);
  process.exit(statusOf(test) ? 0 : 1);
}

/**
 * 进程的退出码。
 *
 * ── 为什么不能直接用 `res.status` ──────────────────────────────────────
 *
 * `spawnSync` 有两种失败形态，它们的 `status` 都是 `null`：
 *   - 进程**被信号杀掉**（`res.signal` 有值）—— 例如被 OOM 杀掉、
 *     或者被人手动 kill；
 *   - 进程**根本没起来**（`res.error` 有值）—— 比如 `pnpm` 不在 PATH 上。
 *
 * `null` 不是一个合法的退出码，判成 `null` 就会掉进 falsy 分支，
 * **「被杀」和「失败」会混成同一个结论**。实测踩过：测试进程被杀，
 * TAP 里明明写着 `10 pass / 0 fail`，但退出码是 null，
 * 于是被报成「验证失败」—— 那是个**假红**。
 *
 * 所以这里把三种形态分开：
 *   - 被杀   → 报「被信号 X 杀掉」，明确说不是测试失败；
 *   - 起不来 → 报「跑不起来」+ 错误信息；
 *   - 正常退出 → 用退出码（0 = 成功）。
 */
function statusOf(res) {
  if (res.error) {
    console.error(`[dev-worktree] 命令跑不起来：${res.error.message}`);
    return false;
  }
  if (res.signal) {
    console.error(`[dev-worktree] 命令被信号 ${res.signal} 杀掉 —— 不是测试失败，是被中断`);
    return false;
  }
  return res.status === 0;
}

/** 收拾验证目录 —— 验完就该走，别在工作目录里堆东西。 */
function cleanupVerify(name, target) {
  gitOrNull(['worktree', 'remove', '--force', target]);
  gitOrNull(['worktree', 'prune']);
  // git 删不掉时（Windows 长路径）兜底强删 —— 少了这一步，
  // 验证目录会一直留在 `.zelto/dev-worktrees/` 里，越攒越多。
  if (existsSync(target)) {
    console.log('  git 没能删干净（多半是 Windows 路径过长），直接删目录');
    forceRemoveDir(target);
  }
  console.log(`  （已收拾验证目录 ${name}）`);
}

/** 现有的开发工作目录名（已登记且目录还在的）。 */
function listDevNames() {
  if (!existsSync(DEV_BASE)) return [];
  const names = [];
  for (const d of readdirSync(DEV_BASE)) {
    const p = join(DEV_BASE, d);
    // 目录在 + git 认它 → 是有效的
    if (existsSync(join(p, '.git')) && isRegistered(p)) names.push(d);
  }
  return names.sort();
}

const [cmd, ...rest] = process.argv.slice(2);
switch (cmd) {
  case 'new':
    cmdNew(rest[0]);
    break;
  case 'list':
    cmdList();
    break;
  case 'remove':
    cmdRemove(rest[0]);
    break;
  case 'prune':
    cmdPrune();
    break;
  case 'run':
    cmdRun(rest);
    break;
  case 'verify':
    cmdVerify(rest);
    break;
  default:
    console.log(`[dev-worktree] 用法：
  node scripts/dev-worktree.mjs new <名字>       从当前 HEAD 建隔离工作目录
  node scripts/dev-worktree.mjs list              列出所有开发工作目录
  node scripts/dev-worktree.mjs remove <名字>     删除一个（--force 跳过未提交检查）
  node scripts/dev-worktree.mjs prune             清掉失效的登记与孤儿目录
  node scripts/dev-worktree.mjs run <命令...>     在工作目录里跑一条命令（不 cd 也能用）
  node scripts/dev-worktree.mjs verify <提交>     在隔离环境里验某个提交（构建+测试）

  名字建议用会话标识，如 dev-cursor-1。`);
    process.exit(cmd ? 1 : 0);
}
