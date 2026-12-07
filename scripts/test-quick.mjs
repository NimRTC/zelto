#!/usr/bin/env node
// `test:quick` —— **跨平台快测**（Windows CI 跑的那个）。
//
// ── 为什么单独一个脚本，而不是直接 `node --test "dist-test/tests/**/*.test.js"` ──
//
//   原来的写法有个致命缺陷：**它不构建 `dist-test/`**。
//
//   `pnpm build` 只产 `dist/`（CLI 二进制），`dist-test/`（单元测试产物）
//   只由 `tsc -p tsconfig.test.json` 产 —— 而那步**只在 `scripts/test.mjs` 里**。
//
//   于是 Windows CI 的实际流程是：
//
//     pnpm install → pnpm build（产 dist/） → pnpm test:quick（找 dist-test/）
//
//   全新 runner 上 `dist-test/` **根本不存在** → glob 匹配到 0 个文件 →
//
//     # tests 0
//     # pass 0
//     # fail 0
//
//   **全绿，但一个测试都没跑。**
//
//   实测（2026-12-03，run 47084723406）：Windows job 的日志正是这四行。
//   所谓「跨平台覆盖」是**名义上的** —— Windows 特有的坑（路径大小写、
//   CRLF、盘符、worktree 删除失败）恰恰是这个 job 存在的理由，
//   而它什么都测不到。
//
//   **绿灯不代表验过，只代表没被验** —— 与 `scripts/test.mjs` 文件头
//   记的那 14 个 `.cjs` 验收测试是同一个病。
//
// ── 两道防线 ────────────────────────────────────────────────────────────
//
//   1. **先构建**：`tsc -p tsconfig.test.json` + 复制静态资源。
//      不构建就不会有「匹配到 0 个文件」这个状态。
//
//   2. **0 个测试就失败**：即便构建成功，一个测试文件都没有时
//      **必须红**。这不是「谨慎」，是**判据**——
//      一个声称「跑了测试」的 job，若实际跑了 0 个，它报绿就是在说假话。
//      （与 ADR-144「文档与代码漂移要靠测试守住」同源：
//      靠人记着必然复发。）
//
// ── 为什么跑「快的」子集 ────────────────────────────────────────────────
//
//   `scripts/filter-tests.mjs` 的默认模式（fast）排除 SLOW_PATTERNS
//   里的那些（spawn / SDK / e2e）。Windows CI 的定位是「快 + 跨平台坑」，
//   不是「全量验收」—— 全量由 Linux job 的 `pnpm test` 负责。
//
// C1/C3：只读文件 + 纯计算 + 调 tsc，不触网、不调模型。

import { spawnSync } from 'node:child_process';
import { closeSync, openSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { copyAssets } from './build-dist.mjs';
import { withBuildLock } from './build-lock.mjs';
import { buildFailureReport } from './tap-failure-report.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const testDir = join(root, 'dist-test', 'tests');

/**
 * 慢测试名单 —— 与 `scripts/filter-tests.mjs` 的 `SLOW_PATTERNS` **保持一致**。
 *
 * 为什么在这里重复一份而不是 import：
 *   `filter-tests.mjs` 是**脚本**（顶层就 `process.exit`），
 *   import 它会连带执行它的顶层代码 —— 那会把整个脚本提前跑掉。
 *   所以这里复制名单，并用 `assertSlowListsMatch()` **守住它不漂移**。
 */
const SLOW_PATTERNS = [
  'executor-adapter',
  'claude-agent-sdk-adapter',
  'ai-pipeline-cli',
  'agent-execution',
  'auto-flow',
  'hook-executable',
  'spec-md-executor-e2e',
  'abandon-command',
  'clarify-command',
  'config-loading',
  'create-command',
  'event-emission',
  'init-command',
  'patch-content',
  'start-command',
];

/**
 * 慢测试名单必须与 `filter-tests.mjs` 一致 —— 否则两处漂移，
 * Windows CI 跑的集合就与本地的不是同一个东西。
 *
 * 做法：读 `filter-tests.mjs` 源码，把 `SLOW_PATTERNS` 数组抠出来，
 * 解析成字符串列表，与本文件的名单逐项比对。
 *
 * 为什么用「读源码比对」而不是「把名单抽到共享模块」：
 *   共享模块本身是**对的结构**，但抽取会动 `filter-tests.mjs` 的行为边界
 *   （它现在是可独立跑的脚本）。读源码比对**不改任何现有行为**，
 *   漂移照样会被拦住。
 */
function assertSlowListsMatch() {
  const src = join(root, 'scripts', 'filter-tests.mjs');
  let text;
  try {
    text = readFileSync(src, 'utf-8');
  } catch {
    console.error(
      '[zelto] 读不到 scripts/filter-tests.mjs —— 无法核对慢测试名单（保守起见不跑）。',
    );
    process.exit(1);
  }
  const m = text.match(/const SLOW_PATTERNS = \[([\s\S]*?)\];/);
  if (!m) {
    console.error(
      '[zelto] scripts/filter-tests.mjs 里找不到 SLOW_PATTERNS —— 名单解析不了（不跑）。',
    );
    process.exit(1);
  }
  const upstream = m[1]
    .split(',')
    .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
    .filter(Boolean);
  const local = SLOW_PATTERNS.slice().sort();
  const other = upstream.slice().sort();
  if (local.join('\n') !== other.join('\n')) {
    console.error('[zelto] 慢测试名单与 scripts/filter-tests.mjs 不一致：');
    console.error(`  本地：${local.join(', ')}`);
    console.error(`  上游：${other.join(', ')}`);
    console.error('  两处漂移会让 Windows CI 跑的集合与本地不是同一个东西。');
    process.exit(1);
  }
}

/**
 * **挂住名单**也必须被排除 —— 而且必须**显式**排除，不能靠「碰巧也在慢名单里」。
 *
 * `filter-tests.mjs` 有两份名单，作用不同：
 *   - `SLOW_PATTERNS`    —— 跑得慢（排除它们是为了快）
 *   - `HANGING_PATTERNS` —— **跑不完**（排除它们是为了不吊死）
 *
 * 「慢」和「挂住」是**两件事**：一个慢测试跑 3 分钟，一个挂住测试永不退出。
 * 今天 `claude-agent-sdk-adapter` 恰好**同时**在两份名单里，
 * 所以本脚本只过滤慢名单也照样能排除它 —— 但那是**巧合**，不是保证。
 *
 * 哪天有人为了「让 CI 多跑一点」把 `claude-agent-sdk-adapter`
 * 从慢名单里去掉，挂住测试就会**直接进** Windows 快测集 ——
 * 而 `node --test` 会**一直等它**，直到 GitHub 把整个 job 砍掉。
 *
 * 所以这里把挂住名单也抠出来，**逐项断言它已被慢名单覆盖**。
 * 覆盖不了就红 —— 宁可现在红，也好过 CI 上吊死两小时。
 */
function assertHangingListCovered() {
  const src = join(root, 'scripts', 'filter-tests.mjs');
  let text;
  try {
    text = readFileSync(src, 'utf-8');
  } catch {
    console.error('[zelto] 读不到 scripts/filter-tests.mjs —— 无法核对挂住名单（保守起见不跑）。');
    process.exit(1);
  }
  const m = text.match(/const HANGING_PATTERNS = \[([\s\S]*?)\];/);
  if (!m) {
    console.error(
      '[zelto] scripts/filter-tests.mjs 里找不到 HANGING_PATTERNS —— 挂住名单解析不了（不跑）。',
    );
    process.exit(1);
  }
  const hanging = m[1]
    .split(',')
    .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
    .filter(Boolean);

  const uncovered = hanging.filter((p) => !SLOW_PATTERNS.includes(p));
  if (uncovered.length > 0) {
    console.error(
      '[zelto] 挂住名单里有条目没被慢名单覆盖：' +
        uncovered.join(', ') +
        ' —— 这些测试会跑不完，会让 Windows CI 整个吊死。',
    );
    console.error(
      '  修法：把它们加进本文件的 SLOW_PATTERNS（或从 filter-tests.mjs 的慢名单里去掉对应项）。',
    );
    process.exit(1);
  }
}

/** 递归收集 `*.test.js`。 */
function collectTestFiles(dir) {
  const results = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTestFiles(full));
    } else if (entry.name.endsWith('.test.js')) {
      results.push(full);
    }
  }
  return results;
}

// ── 主流程 ──────────────────────────────────────────────────────────────
//
// 与 `scripts/test.mjs` 一样：**在构建锁内**（ADR-080）——
// `tsc -p tsconfig.test.json` 写 `dist-test/`，与别的进程读它不重叠。

try {
  withBuildLock(root, () => {
    assertSlowListsMatch();
    assertHangingListCovered();

    // 1. 编译单元测试产物（**这一步原来根本不存在**）
    const tscBin = join(root, 'node_modules', 'typescript', 'bin', 'tsc');
    const r = spawnSync(process.execPath, [tscBin, '-p', 'tsconfig.test.json'], {
      cwd: root,
      stdio: 'inherit',
    });
    if (r.status !== 0) {
      throw new Error('编译 dist-test/ 失败（tsconfig.test.json）');
    }

    // 2. 复制静态资源（ADR-093）—— 与 `test.mjs` 同一份实现
    copyAssets(root, 'dist-test', 'src');

    // 3. 收集测试文件
    const all = collectTestFiles(testDir).sort();
    if (all.length === 0) {
      throw new Error(
        `dist-test/tests/ 下没有找到任何 *.test.js（${testDir}）。` +
          '这说明要么编译没产出，要么 include 范围变了 —— 不许报绿。',
      );
    }
    const selected = all.filter((f) => !SLOW_PATTERNS.some((p) => f.includes(p)));
    if (selected.length === 0) {
      throw new Error(
        `慢测试名单把 ${all.length} 个测试文件全过滤掉了 —— 没有任何测试可跑（不许报绿）。`,
      );
    }

    console.log(
      `[zelto] 快测：${selected.length} 个测试文件（共 ${all.length}，排除慢名单 ${all.length - selected.length} 个）`,
    );

    // 4. 跑测试
    //
    // 不传 `--test-force-exit`（见 `filter-tests.mjs` 文件头，ZD-063）。
    //
    // ── 为什么显式钉 `--test-reporter=tap` ──────────────────────────────
    //
    // Node 22 的**默认** reporter 不是 TAP —— 它写的是 `ℹ tests 4010`
    //（U+2139 前缀），而经典 TAP 写的是 `# tests 4010`。
    // 实测（本机 Node 22）：
    //   默认          → `ℹ tests 4`
    //   --test-reporter=tap → `# tests 4`
    //
    // 不钉的话，CI 里那两处 `grep`（`not ok` 找失败用例、`tests [1-9]` 找摘要）
    // 就得同时认**两种**格式 —— 而其中一种是「默认 reporter 恰好长这样」，
    // 不是「TAP 规范规定的」。换 Node 版本、或者 Node 改了默认 reporter，
    // 这两处 grep 会**静默失效**：找不到失败用例 ⇒ 日志里一条都没有。
    //
    // 钉死之后，输出格式是**我们自己选的**，不再依赖 Node 的默认值 ——
    // 判据由我们定，不由版本定。
    //
    // 输出同时落一份 TAP 文件 —— CI 要**断言真的跑了测试**
    // （见 `.github/workflows/ci.yml` 的 Windows job）。
    // 为什么不在 CI 里靠肉眼看日志：没人会看，而判据必须是**可执行的**。
    const tapFile = join(root, 'test-output.tap');
    const out = openSync(tapFile, 'w');
    let result;
    try {
      result = spawnSync(
        process.execPath,
        ['--test', '--test-reporter=tap', '--test-timeout=600000', ...selected],
        {
          stdio: ['inherit', out, 'inherit'],
          cwd: root,
        },
      );
    } finally {
      closeSync(out);
    }
    if (result.status !== 0) {
      // ── 失败详情必须**当场可见**（P2）────────────────────────────────
      //
      // 病灶：TAP 被重定向进了文件，而这里只抛一句「快测失败」。
      // 于是本地开发者看到的是：
      //
      //     [zelto] 快测失败
      //
      // **一个用例名都没有** —— 哪条挂了、挂在哪、报了什么，全都不知道。
      // 得自己再去翻 `test-output.tap`（而且那文件被下一次运行覆盖）。
      //
      // CI 侧已经有诊断步骤 + artifact 上传（见 `.github/workflows/ci.yml`
      // 的 `Cross-platform quick test diagnostics` / `Upload quick test TAP output`），
      // 但**本地是另一条路径** —— 脚本自己也必须把详情打出来。
      //
      // 注意这跟「第二道防线」是**两件事**：
      //   - 「第二道防线」拦的是「全绿但一个用例都没执行」；
      //   - 这里拦的是「测试挂了但没人知道挂在哪」。
      // 前者判「跑没跑」，后者判「挂的是谁」—— 缺一不可。
      let tap = '';
      try {
        tap = readFileSync(tapFile, 'utf-8');
      } catch {
        // 读不到 TAP 文件 —— 说明测试进程连输出都没写出来。
        throw new Error(
          `快测失败（退出码 ${result.status}）—— 且读不到 ${tapFile}（测试进程可能没启动起来）`,
        );
      }
      throw new Error(buildFailureReport(tap, result.status, tapFile));
    }

    // 5. 断言真的跑了测试（**第二道防线**）
    //
    // 脚本里已经拦了「0 个测试文件」；这一道拦的是**「跑了文件但一个用例都没执行」**
    // —— 那种情况下摘要里 `tests 0`，而退出码是 0（node --test 认为无事可做）。
    //
    // 为什么要单独一道：`node --test` 对「0 个测试」报绿，
    // 而「这个 job 声称跑了跨平台测试」这句话必须是**可证伪的**。
    //
    // ── 摘要前缀为什么不能写死成 `#` ──────────────────────────────────
    //
    // Node 的 TAP 报告器有两种前缀：
    //   - `# tests 4010`   —— 经典 TAP 注释式（部分版本 / 某些 reporter）
    //   - `ℹ tests 4010`   —— Node 22 默认 reporter 用的（U+2139 INFORMATION SOURCE）
    //
    // 只认 `#` 的话，判据在某个 Node 版本上**静默失效** ——
    // 而失效的方向是「读到 null → 判 0 → 报红」，会让人以为测试坏了。
    //
    // 更好的做法是**不认前缀**：只找 `tests <数字>` 这个形状。
    // 前缀只是给人看的，数字才是判据。
    //
    // ── 但「不认前缀」不等于「不认位置」 ─────────────────────────────────
    //
    // 原判据 `/(?:^|\n)[^\S\n]*\S*[^\S\n]*tests[^\S\n]+(\d+)/` 的问题是
    // **它会匹配到缩进层级的嵌套行** —— TAP 里子测试的摘要行是**缩进**的：
    //
    //     # Subtest: something
    //       # tests 0
    //     # tests 4010
    //
    // 上面那个正则匹配到的是**第一个** `tests` 行（嵌套那个），
    // 于是拿到的数字是 0（子测试自己的计数），而不是 4010。
    // 后果：真跑了几千个用例，却被判成「一个都没执行」⇒ **假红**。
    //
    // 反过来更糟：嵌套行里若写着 `tests 12`，就会被当成总数 ——
    // 「断言真的跑了测试」这道防线就变成了**随机数**。
    //
    // 修法：**只认顶层（行首无任何空白）的摘要行**。
    // 摘要行在 TAP 里一定顶格，子测试的行一定带缩进 —— **位置本身就是判据**。
    //
    // 注意：这里必须**不许**摘要行前面有任何空白。
    // 之前那版写成 `[^\S\n]*[#ℹ]...`（前缀前允许缩进）——
    // 那等于把嵌套行又放了回来：实测 `    # tests 12` 照样命中，
    // 拿到的是子测试自己的计数 12，而不是总数 4010。
    // 「不许缩进」就是「只认顶层」的全部含义。
    const summary = readFileSync(tapFile, 'utf-8');
    // 顶层 = 行首**零**空白。`#` / `ℹ` 只是给人看的前缀，不参与判据。
    const m = summary.match(/^(?:[#ℹ][^\S\n]*)?tests[^\S\n]+(\d+)/m);
    const testCount = m ? Number(m[1]) : 0;
    if (testCount === 0) {
      throw new Error(
        'TAP 输出里没有「tests <正整数>」这一行 —— 测试进程跑了但一个用例都没执行（不许报绿）。',
      );
    }
    console.log(`[zelto] 快测完成：${testCount} 个用例通过断言。`);
  });
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}
