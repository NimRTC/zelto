#!/usr/bin/env node
// 跑测试 —— 在**构建锁**内。
//
// ── 为什么测试也要拿锁（ADR-080）──────────────────────────────────────
//
//   验收测试（`tests/acceptance/**`）跑的是**真实 CLI 进程**
//   （`dist/cli/index.js`）。而 `npm run build` 会**先删 `dist/` 再重建**。
//
//   删掉到建好之间的空窗期里，验收测试看到的是「不存在」：
//
//     Error: Cannot find module 'D:\MyOpen\Zelto\dist\cli\index.js'
//       code: 'MODULE_NOT_FOUND'
//
//   实测（2026-11-18）：全量 `npm test` 与一次 `npm run build` 并发时，
//   6 个验收用例红，全是这一个错；而它们**单独跑是绿的**。
//   判据没错，是被环境打掉的。
//
//   修法：构建与测试**共用一把锁** —— 它们不重叠。
//   锁的语义见 `build-lock.mjs`。
//
// ── 顺便：`npm test` 自己构建 `dist/` ─────────────────────────────────
//
//   验收测试测的是 `dist/cli/index.js`。如果 `npm test` **不构建**它，
//   那么「绿灯」依赖一个**它自己不产出的东西**：
//
//     1. 改了 `src/cli/commands/version-ship.ts`；
//     2. 忘了 `npm run build`；
//     3. `npm test` → `dist/` 里还是**上一次的旧代码**；
//     4. 验收测试跑旧二进制 → **绿**；
//     5. 你以为改动是对的。
//
//   **验收测试测的不是你改的代码，而你还是绿的** ——
//   这比红更坏：红会告诉你「有问题」，绿告诉你「没问题」。
//
//   AGENTS.md 早就写着「测试前必须先构建」，但那只是**文档里的叮嘱**，
//   工具**不强制**它。本脚本把那句话变成**工具行为**。
//
// 单元测试跑的是 `dist-test/`（本仓库自己的产物），不依赖 `dist/` ——
// 但它们与验收测试跑在同一个 `node --test` 进程里，
// 所以整个测试跑在锁内最简单。

import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDist, buildDistTest } from './build-dist.mjs';
import { registerReaderLease, waitForWriterToLeave, withBuildLock } from './build-lock.mjs';
import { collectTestFiles, partitionExclusive } from './test-isolation.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * 收集 `tests/acceptance/**` 下用 `.cjs` 写的验收测试。
 *
 * 为什么单独收集：`.cjs` 不在 `tsconfig.test.json` 的 include 里，
 * 所以它们**不在 `dist-test/`** —— 而 `npm test` 的 glob 只扫 `dist-test/`。
 * 结果：这些验收测试**从来没被跑过**。
 *
 * 为什么原地跑（而不是复制到 `dist-test/`）：它们用 `__dirname` 定位
 * `dist/` 与仓库根，搬了位置相对路径就全错。
 *
 * ── 只收 git 已跟踪的（2026-11-24，v1-version-align 事故）───────────────
 *
 * 收「工作区里所有 `.cjs`」看起来更全，实际会**把不属于当前分支的验收
 * 契约拉进 CI**。
 *
 * 实测（v1-version-align）：该切片已合并进 `version/v1` 分支（不是 main），
 * 它的验收文件在 main 的工作区里是**未跟踪**状态 ——
 * 而它断言的是 `package.json` 版本为 `0.7.1`、且存在 `package-lock.json`。
 * 在 main 上这两条都不成立（main 是 `0.6.0`，用 pnpm 没有 lockfile），
 * 于是 `pnpm test` 必红 —— **红的原因不是代码坏了，是收窄错了范围**。
 *
 * 判据：**验收测试没进仓库，就不属于这个仓库的契约。**
 * 所以只收 `git ls-files` 认得的那些 —— 它们随分支走，在哪个分支就在
 * 那个分支的契约里。
 *
 * 拿不到 git（比如从 npm tarball 里跑）时**退回全收**：
 * 那时没有分支概念，「工作区里有什么就验什么」是对的。
 */
function collectCjsAcceptanceTests(repoRoot) {
  const results = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name.endsWith('.test.cjs')) {
        results.push(full);
      }
    }
  };
  walk(join(repoRoot, 'tests', 'acceptance'));

  const all = results.sort();
  const tracked = trackedAcceptanceTests(repoRoot);
  if (tracked === null) return all; // 拿不到 git → 全收
  return all.filter((f) => tracked.has(f));
}

/**
 * 仓库里 git 已跟踪的 `.cjs` 验收测试（绝对路径集合）。
 *
 * 拿不到 git 时返回 `null` —— 调用方据此退回「全收」。
 */
function trackedAcceptanceTests(repoRoot) {
  try {
    const out = execFileSync('git', ['ls-files', '--', 'tests/acceptance'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const set = new Set();
    for (const line of out.split('\n')) {
      const rel = line.trim();
      if (!rel.endsWith('.test.cjs')) continue;
      set.add(join(repoRoot, ...rel.split('/')));
    }
    return set;
  } catch {
    return null;
  }
}

// ── 第 1 段：构建（**排他**写锁内）────────────────────────────────────
//
// 与 `build.mjs` 同理：**不要在这里 `process.exit()`** ——
// 那会跳过 `withBuildLock` 的 `finally`，把锁留在磁盘上。
// 抛出去让锁被正常释放，退出码自然非零。
try {
  withBuildLock(root, () => {
    // 1. 编码检查（先于一切）
    execFileSync(process.execPath, [join(root, 'scripts', 'check-encoding.mjs')], {
      cwd: root,
      stdio: 'inherit',
    });

    // 1.5 临时目录隔离检查 —— 固定名 tmpdir 会被并发进程互踩（随机红）
    execFileSync(process.execPath, [join(root, 'scripts', 'check-test-tmpdirs.mjs')], {
      cwd: root,
      stdio: 'inherit',
    });

    // 1.6 测试环境隔离检查 —— 真实 `process.env` 当输入会让用例随终端漂移（ZD-061）
    //
    // 症状是「同一个用例时红时绿」：测的是终端环境，不是函数对不对。
    // 放在最前面 —— 判据不干净的测试跑起来只会浪费时间。
    execFileSync(process.execPath, [join(root, 'scripts', 'check-test-env-isolation.mjs')], {
      cwd: root,
      stdio: 'inherit',
    });

    // 2. 构建 `dist/` —— 验收测试要跑它
    //
    // 注意：**直接调**，不 fork —— fork 会去拿同一把锁 → **死锁**。
    buildDist(root);

    // 3. 编译单元测试产物
    //
    // ── 为什么这一步也要等读者退场（2026-12-08 改）────────────────────
    //
    // `tsc -p tsconfig.test.json` **原地覆写** `dist-test/`（它不清空目录）。
    // 若此时另一个会话正在跑 `node --test` 读 `dist-test/`，
    // 它会读到**写到一半**的模块：
    //
    //     SyntaxError: The requested module './format.js' does not provide
    //     an export named 'extractSection'
    //
    // 源码里明明有那个 export —— 因为文件正被改写。
    // 这就是今天早上实测到的那条假红。
    //
    // `buildDistTest()` 内部会 `waitForReadersToLeave()` ——
    // 与 `buildDist()` 里 `rmSync(dist)` 之前那一步同款。
    buildDistTest(root);
  });
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}

// ── 第 2 段：跑测试（**读者租约**内，不排他）──────────────────────────
//
// ── 为什么不再占着排他写锁（2026-12-08 改）──────────────────────────
//
// 此前整段测试都在 `withBuildLock` 里 —— 那是**排他**的。
// 后果：这段时间里任何 `npm run build` 都被挡住：
//
//     [zelto] 已在等待构建 1m0s（持有者 pid 33716 …）
//
// 实测（2026-12-08）：两个会话同时跑 `npm test` / `npm run build`，
// 后者被挡 10 分钟起步 —— 而**它们根本不冲突**：
// 一个在跑测试（只读 `dist/`），一个在重建 `dist/`。
//
// 读者租约把这两件事分开（与 `test-quick.mjs` 同款）：
//   - 读者登记自己（不排他）→ 多个读者可以同时跑测试；
//   - 写者在**动手删 `dist/` 之前**先等读者退场。
//
// 于是「跑测试」不再占着写锁；构建要等读者读完 ——
// 而那个等待是**必要且短暂**的（读者读完就退出）。
//
// ── 登记租约的**顺序不能反** ─────────────────────────────────────────
//
// **先登记租约，再检查有没有写者**。
// 反过来的话：「读者说没人写 → 写者建锁 → 写者说没人读」——
// 那个窗口就是「读到一半的目录」。
if (process.exitCode === 1) {
  // 第 1 段失败了 —— 别去跑测试（那会拿旧产物报绿）
} else {
  let releaseReader = null;
  try {
    releaseReader = registerReaderLease(root, 'npm test');

    // ── 发现有活着的写者 → **撤销租约**（解除死锁）────────────────────
    //
    // 死锁的形状（2026-12-08 实测发现）：
    //
    //   写者 W：拿着写锁 → `buildDistTest()` → 等读者退场
    //   读者 R：挂着租约 → 等写者退场
    //
    // A 等 B，B 等 A —— 环闭上了。
    //
    // 解法：读者发现写者活着时，**先撤销自己的租约**。
    // 租约的语义是「我正在读产物目录」；还没开始读就挂着它是**撒谎** ——
    // 撒谎会让写者以为有人在读，从而一直等下去。
    //
    // 撤销后写者能推进到重建、释放锁；本进程下一轮重新读 owner，
    // 确认没人写 → 开跑。
    const revokeLease = () => {
      if (releaseReader) {
        releaseReader();
        releaseReader = null;
      }
    };
    waitForWriterToLeave(root, undefined, revokeLease);

    // 写者可能刚走 —— 重新登记租约（刚才撤销过）
    while (!releaseReader) {
      releaseReader = registerReaderLease(root, 'npm test');
      waitForWriterToLeave(root, undefined, revokeLease);
    }

    runTests();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  } finally {
    if (releaseReader) releaseReader();
  }
}

/**
 * 跑测试（单元 + 验收）。
 *
 * 拆成独立函数，是因为第 2 段的控制流要**清晰**：
 * 「租约 → 等写者 → 跑 → 释放租约」四步不该和构建混在一个大闭包里。
 */
function runTests() {
  {
    // 4. 跑测试
    //
    // ── 为什么要**枚举文件**而不是用 glob（2026-12-08 改）──────────────
    //
    // 原实现：`node --test "dist-test/tests/**/*.test.js"`。
    //
    // 那个 glob 由 **shell** 展开（Windows 上是 `cmd.exe`）——
    // 于是「哪些文件被跑」取决于 shell 的 glob 实现。
    // 而**拆分独占测试**要求「哪些文件跟谁一起跑」是**精确可控**的，
    // glob 给不了这个。
    //
    // 枚举还有一个好处：**0 个文件必须失败**（不许报绿）。
    // glob 匹配到 0 个文件时 `node --test` 会**静默通过**——
    // 那正是 CI 里「全绿但一个测试都没跑」那个坑（见 ci.yml 的注释）。
    //
    // ── 为什么要**拆成两个进程**（2026-12-08 改）───────────────────────
    //
    // 「要独占资源」的测试（`npm install` 本地 tarball、真跑 `pnpm install`）
    // 与 949 个 suite 挤在同一个 `node --test` 进程里时，会被挤到超时：
    //
    //     Error: spawnSync cmd.exe ETIMEDOUT
    //     Error: EPERM, Permission denied: ...\zelto-install-XXXX
    //
    // 那两条是**环境噪声**（并发争抢 + Windows 文件句柄），
    // 却伪装成「代码坏了」—— 实测单跑该 suite 是 10/10 全绿。
    //
    // 修法：把要独占的**单独**跑一个 `node --test` 进程。
    // 名单与判据见 `test-isolation.mjs`（单一真源，`test-quick.mjs` 也用它）。
    const testDir = join(root, 'dist-test', 'tests');
    const allTestFiles = collectTestFiles(testDir).sort();
    if (allTestFiles.length === 0) {
      throw new Error(
        `dist-test/tests/ 下没有找到任何 *.test.js（${testDir}）。` +
          '这说明要么编译没产出，要么 include 范围变了 —— 不许报绿。',
      );
    }

    const { exclusive, shared } = partitionExclusive(allTestFiles);
    console.log(
      `[zelto] 测试：${allTestFiles.length} 个文件` +
        `（并行 ${shared.length} 个 + 独占 ${exclusive.length} 个）`,
    );

    // 4a. 并行组 —— 挤在一起跑（绝大多数测试）
    //
    // 注意 `shared.length === 0` 时**不能**跑 `node --test`（不带文件参数）：
    // 那样 Node 会去**扫描整个仓库**找测试文件 —— 跑到 `dist-test/` 之外的东西，
    // 而且跑的根本不是我们枚举出来的那份集合。
    //
    // ── 为什么**先记住失败、而不是直接抛** ─────────────────────────────
    //
    // 并行组红了就抛出去的话，后面的独占组**根本没跑** ——
    // 于是「某个用例压根没跑」这件事会被藏起来：
    // 报告里只说「并行组有失败」，没人知道还有一组没跑。
    //
    // 所以：**先跑完全部，再决定报什么错**。
    let sharedFailed = false;
    if (shared.length > 0) {
      try {
        execFileSync(process.execPath, ['--test', ...shared.map((file) => relative(root, file))], {
          cwd: root,
          stdio: 'inherit',
        });
      } catch {
        sharedFailed = true;
      }
    }

    // 4b. 独占组 —— **每个文件一个进程**，互不干扰
    //
    // 为什么「每个文件一个进程」而不是「独占组合跑一个进程」：
    // 独占的理由就是「要独占」—— 两个都要 `npm install` 的文件
    // 放在同一个进程里仍然是挤在一起的，只是从 949 个降到 2 个。
    // 逐个跑，每个都拿到整个机器。
    //
    // ── 为什么**并行组红了也要跑完独占组** ─────────────────────────────
    //
    // 否则「某个用例根本没跑」这件事会被藏起来。
    // 独占组自己红了就记下来，但**继续跑下一个**独占文件
    // （一个文件红了不该让另一个文件根本没跑）。
    let exclusiveFailed = false;
    for (const file of exclusive) {
      console.log(`[zelto] 独占跑：${file.replace(root, '.')}`);
      try {
        execFileSync(process.execPath, ['--test', file], {
          cwd: root,
          stdio: 'inherit',
        });
      } catch {
        exclusiveFailed = true;
      }
    }

    // 两组都跑完了，现在才决定报什么错
    if (sharedFailed) throw new Error('并行测试里有失败（详见上面的输出）');
    if (exclusiveFailed) throw new Error('独占测试里有失败（详见上面各独占进程的输出）');

    // 4.5 跑 `.cjs` 写的验收测试（**原来一个都没跑过**）
    //
    // ── 病灶 ──────────────────────────────────────────────────────────
    //
    //   验收测试分两种写法：
    //     - `.ts` 写的 → `tsc` 编译进 `dist-test/tests/**` → 被上面那条 glob 覆盖
    //     - `.cjs` 写的 → **不在 `dist-test/` 里** → **从来没被跑过**
    //
    //   实测（2026-11-24）：源目录 41 个验收测试，`dist-test` 里只有 29 个。
    //   缺席的 14 个全在 `v1-*` / `v2-*` / `v3-*` 目录里 ——
    //   包含哈希链、audit verify、写保护 e2e、CI pipeline、help 系统。
    //
    //   为什么没被编译：`tsconfig.test.json` 的 include 是 `tests/**/*.ts`，
    //   `.cjs` 不在其中；而 `copyAssets` 只复制前端资源，不复制 `.cjs`。
    //
    //   后果：「CI 绿灯」这件事**没覆盖到这些验收标准**。
    //   14 个里有 4 条是坏的（从没跑过，所以坏了没人知道）——
    //   **绿灯不代表验过，只代表没被验。**
    //
    // ── 为什么原地跑而不是复制进 dist-test ────────────────────────────
    //
    //   这些 `.cjs` 用 `require` + `__dirname` 定位 `dist/` 与仓库根，
    //   **设计就是原地运行**（`__dirname` 变了，相对路径就全错）。
    //   所以正确做法是**在源目录跑它们**，而不是搬到 `dist-test/`。
    //
    // ── 为什么不是「全部搬进 dist-test」─────────────────────────────
    //
    //   `.ts` 写的验收测试**需要**编译（它们 import `src/` 的 TS 模块）。
    //   `.cjs` 写的**不需要**（它们 require `dist/` 的 JS 产物）。
    //   两种写法各有各的定位方式，混在一起搬会破坏其中一种。
    //
    // ── 与 `test:quick` 的关系 ────────────────────────────────────────
    //
    //   `test:quick`（Windows CI 跑的那个）**仍然不跑这 14 个** ——
    //   它要快。Linux CI 跑的是 `pnpm test`（全量），会跑到。
    //   这是刻意的：Windows job 的定位是「快 + 跨平台坑」，
    //   不是「全量验收」。
    //
    // ── 收窄到 git 已跟踪的（2026-11-24，v1-version-align 事故）──────────
    //
    //   收「工作区里所有 `.cjs`」会**把不属于当前分支的验收契约拉进 CI**：
    //   已合并进 `version/v1` 的切片的验收文件，在 main 的工作区里是未跟踪的，
    //   而它断言的 `0.7.1` + `package-lock.json` 在 main 上都不成立 → 必红。
    //
    //   判据：**验收测试没进仓库，就不属于这个仓库的契约。**
    //   详见 `collectCjsAcceptanceTests()` 的说明。
    const cjsAcceptance = collectCjsAcceptanceTests(root);
    if (cjsAcceptance.length > 0) {
      console.log(`[zelto] 跑 ${cjsAcceptance.length} 个 .cjs 验收测试（源目录，原地运行）`);
      execFileSync(process.execPath, ['--test', ...cjsAcceptance], {
        cwd: root,
        stdio: 'inherit',
      });
    }
  }
}
