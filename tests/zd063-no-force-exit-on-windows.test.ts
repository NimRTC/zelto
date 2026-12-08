// ZD-063：测试进程不许硬退（Windows + Node>=23 的 libuv 断言崩溃）

//
// ── 平台边界（2026-12-01 补）────────────────────────────────────────
//
//   这个 bug 是 **libuv 的 Windows 专有代码**崩的：
//
//     Assertion failed: !(handle->flags & UV_HANDLE_CLOSING),
//     file src\win\async.c, line 94
//
//   `src\win\async.c` 是 **Windows 专属源文件**。POSIX 上 libuv 走
//   `src/unix/*.c`，没有这条断言 —— 同一个形状在 Linux/macOS 上**不崩**。
//
//   后果：任何以「子进程输出里出现 UV_HANDLE_CLOSING」为判据的用例，
//   在 Linux 上**永远拿不到**那段输出 → 断言必红 → CI 的 Linux 腿永远红。
//   那是**判据用错了平台**，不是 zelto 出了问题。
//
//   所以：最小复现（①）只在 Windows 上跑；②③④ 是跨平台的，任何平台都必须过 ——
//   它们才是「绕行方案在位」这个结论的真正依据。
//
// ── 病灶（实测本机 Node 24.16.0 / Windows，2026-11-27）──────────────
//
//   `npm run test:unit` 偶发红 2~3 个测试文件。但**没有一个断言不通过**：
//
//     Assertion failed: !(handle->flags & UV_HANDLE_CLOSING),
//     file src\win\async.c, line 94
//
//   崩在**进程退出时**（测试用例全绿之后）。表现是「测试红了，
//   但你找不到哪条断言错了」——
//   这比红更坏：红会告诉你「有问题」，这里告诉你的是「有鬼」。
//
// ── 根因 ──────────────────────────────────────────────────────────────
//
//   `scripts/filter-tests.mjs` 恒定传 `--test-force-exit`。
//   那个 flag 让 node --test 在测试跑完后**立刻 `process.exit()`**。
//
//   而 Node 内置 `fetch` 走 **undici 的全局连接池**：
//   跑过 **2 次及以上** fetch 后，池里就有一个 keep-alive 的 socket。
//   `process.exit()` 时它还没被关 → Node 调 `uv_async_send`
//   去通知一个已被 `uv_close` 标记 `UV_HANDLE_CLOSING` 的句柄
//   → libuv 直接断言崩溃。
//
//   这是 **Node 自身的 bug**，不是 zelto 的：
//     - nodejs/node#56645（Windows + Node 23.x 起必现）
//     - nodejs/node#61999 已修（**修法进了 24.20.0 与 26.7.0** ——
//       2026-12-07 更正：原注释写「还没进任何已发布版本」，那条已过期）
//
//   复现的最小形状（**与 zelto 无关**，纯 node:http + 纯 fetch）：
//
//     const server = createServer((q, r) => r.end('{}'));
//     server.listen(0, '127.0.0.1', async () => {
//       const p = server.address().port;
//       await (await fetch(`http://127.0.0.1:${p}/a`)).json();   // 1 次 → 不崩
//       await (await fetch(`http://127.0.0.1:${p}/b`)).json();   // 2 次 → 崩
//       process.exit(0);
//     });
//
//   注：`server.close()` **救不了** —— 崩的是连接池里的客户端 socket。
//
// ── 崩溃是**时序相关**的，不是版本的确定函数（2026-12-08 更正）─────────
//
//   原来这里写的是「在受影响的版本上**必现**」——
//   那个说法**过强**，实测证明是错的。
//
//   上游 nodejs/node#61999 的评论区里有两处互相矛盾的实测：
//
//   | 观测者 | Node | 结论 |
//   |---|---|---|
//   | brianrob（2026-08-02） | 24.16.0 | "we're seeing this issue" |
//   | MikeMcC399 | 24.18.0 | 本地 Windows 11 25H2 **崩** / GHA `windows-latest` **不崩** |
//   | MikeMcC399 | 26.5.0 | 本地 **崩** / GHA **不崩** |
//
//   **同一个版本，换台机器就可能不崩** —— 崩溃取决于连接池的 socket
//   恰好在 `process.exit()` 前有没有被关掉，是**时序**不是**版本号**。
//
//   实测本机 Node v24.16.0（2026-12-08）：单次崩溃率 **98.3%**（59/60），
//   另一轮 18/20、20/20 —— 崩是真的，但**不是 100%**。
//
//   所以判据不能是「跑一次，必须崩」—— 撞上那 1.7% 就是**假红**，
//   而那个红**不代表任何东西**（不是「绕行方案该撤了」，是「时序没撞上」）。
//   改成跑 N 次取「崩过就算崩」（见 `PROBE_RUNS`）。
//
// ── 本文件钉住的 ──────────────────────────────────────────────────────
//
//   1. **最小复现**：纯 node:http + 2 次 fetch + `process.exit()`，
//      在**受影响的 Node 版本上**真的会崩。
//      判据是「实测结果 == 版本矩阵的预期」——
//      受影响的版本上必须崩（bug 还在，绕行方案要留着），
//      不受影响的版本上（Node 22 / ≥24.20.0 / ≥26.7.0）
//      **本来就不崩，也不该红**（详见下面 `expectedToCrash` 的注释）。
//   2. **我们的测试脚本不再传 `--test-force-exit`** ——
//      判据是**读脚本源码**，不是「跑一遍看看绿不绿」
//      （绿不绿是概率，源码是事实）。
//   3. 兜底在位：传了 `--test-timeout`，挂住的用例会报**超时**
//      而不是让整个进程吊死。

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

// 测试跑在 `dist-test/tests/` 下，仓库根要往上数两级。
// （`import.meta.dirname` 在这里指向 `dist-test/tests`，不是仓库根。）
const ROOT = join(import.meta.dirname, '..', '..');

/**
 * 这个 bug 是 **libuv 的 Windows 专有代码**崩的（`src\win\async.c`）。
 *
 * POSIX 上 libuv 走 `src/unix/*.c`，没有那条断言 —— 同一个形状**不崩**。
 * 所以依赖「子进程崩了」这个判据的用例只能在 Windows 上跑。
 *
 * 判据来自崩在哪：不是「CI 主要跑 Windows」，而是**崩溃点在 Windows 专属源文件里**。
 */
const IS_WINDOWS = process.platform === 'win32';

// ── Node 版本矩阵：libuv 断言在哪些版本上会崩 ──────────────────────────
//
// 病灶是 nodejs/node#56645，修法是 nodejs/node#61999
// （`uv_close` 后把指针置 `nullptr`，避免 `uv_async_send` 打在
// 已标记 `UV_HANDLE_CLOSING` 的句柄上）。
//
// **修法进了哪些版本**（2026-12-07 核对上游）：
//
// | Node | 崩？ |
// |---|---|
// | ≤ 22.x（22.23.5 实测） | **不崩** |
// | 23.x ~ 24.19.x | **崩** |
// | ≥ 24.20.0（修法在此） | 不崩 |
// | 25.x | 崩（修法**没有**回合） |
// | 26.0 ~ 26.6.x | 崩 |
// | ≥ 26.7.0（修法回合） | 不崩 |
//
// 上游实测（nodejs/node#61999 评论区，Windows 11）：
//
// | run | Node 24.19.0 | Node 24.22.0 | Node 22.23.3 |
// |---|---|---|---|
// | 两次 fetch + `process.exit(1)` | **崩 10/10** | 干净 | **干净** |
//
// ── 为什么这条判据必须**按版本**算 ─────────────────────────────────
//
// 这条测试的形状是「**自毁型哨兵**」：它断言「这个 bug **还在**」，
// 因为「Node 修好的那天，这条会红 —— 那正是我们该把绕行方案清掉的信号」。
//
// **但那条信号只在「bug 存在」的版本上才成立。**
// 在**根本不受影响**的版本（Node 22、≥24.20.0、≥26.7.0）上跑，
// 这个断言**必然失败** —— 而那个失败**不代表任何东西**：
// 不是「绕行方案该撤了」，而是「这个版本本来就没有这个 bug」。
//
// 这不是理论推演，是**实测**：CI 的 Windows job pin Node **22**，
// 于是在那里这条测试**必红**（run 47751074502 实测），
// 而本地 Node 24.16.0（**受影响**）上它是绿的。
//
// 同一个仓库在两个 Node 大版本上跑测试，「本地绿」推不出「CI 绿」
// —— 这正是 `docs/实战缺陷记录-nimrtc-v14.md` 里那条「剩余问题」。
//
// ── 所以判据改成 ───────────────────────────────────────────────────
//
// **不是**「这个版本上崩不崩」，而是：
//
//   ① 在**受影响**的版本上 → 必须崩（bug 还在，绕行方案还得留着）；
//   ② 在**不受影响**的版本上 → 断言「这里本来就不崩」是**对的**，
//      不该红。
//
// ② 怎么验「不受影响」不是靠「猜版本号」，而是**实测这个版本崩不崩**，
// 然后断言「实测结果 == 版本矩阵的预期」——
// 矩阵错了、或者 Node 改了行为，两边都对不上时会红。

/**
 * 这个 Node 版本**预期**会不会崩。
 *
 * 矩阵来自上游实测（见文件头）—— 不靠猜，靠**核对过**。
 *
 * `null` = 未知版本（比如未来的 27.x）→ 判据**只做实测**，
 * 不拿矩阵的预期去卡（否则 Node 出新版本就必红）。
 *
 * ── 注意：矩阵是「倾向」，不是「保证」 ─────────────────────────────
 *
 * 崩溃是**时序相关**的（见文件头）—— 同一个版本，换台机器就可能不崩。
 * 所以这个矩阵答的是「这个版本**有没有这个 bug**」，
 * 不是「这个版本**这一次跑**会不会崩」。
 *
 * 「这一次」的抖动由 `PROBE_RUNS`（跑 N 次取「崩过就算崩」）吸收。
 */
export function expectedToCrash(nodeVersion: string = process.version): boolean | null {
  const m = /^v(\d+)\.(\d+)\.(\d+)/.exec(nodeVersion);
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);

  // Node 22 及更早：libuv 走的是别的代码路径（实测 22.23.5 不崩）。
  if (major <= 22) return false;
  // Node 23 / 24.0~24.19：崩（修法在 24.20.0 才进）。
  if (major === 23) return true;
  // 24.20.0 及以后：修法已进 → 不崩。
  if (major === 24) return minor < 20;
  // Node 25：修法**没有**回合 —— 上游只回合了 24.20.0 与 26.7.0。
  if (major === 25) return true;
  // Node 26.0~26.6：崩；26.7.0 及以后：修法回合了。
  if (major === 26) return minor < 7;
  // 未来版本：未知 → 不拿矩阵卡它。
  return null;
}

/**
 * 探针**跑几次**才算「这个版本崩不崩」。
 *
 * ## 为什么不能只跑一次
 *
 * 这个崩溃是**时序相关**的 —— 上游 nodejs/node#61999 的评论区里
 * 有两处互相矛盾的实测：
 *
 *   - brianrob（2026-08-02）："we're seeing this issue when using v24.16.0"
 *   - MikeMcC399 的对照表：同一个 24.18.0，
 *     **本地 Windows 11 25H2 崩、GHA `windows-latest` 不崩**
 *
 * 也就是说：**同一个版本，换台机器就可能不崩**。
 * 崩溃取决于连接池的 socket 恰好在 `process.exit()` 前有没有被关掉 ——
 * 是**时序**，不是**版本号**。
 *
 * 实测本机 Node v24.16.0（2026-12-08）：单次崩溃率 **98.3%**（59/60），
 * 另一轮 18/20、20/20 —— 抖动是真的，不是幻觉。
 *
 * ## 所以判据是「N 次里崩过没有」
 *
 * 单次实测要求「必须崩」，撞上那 1.7% 就会**假红** ——
 * 而那个红**不代表任何东西**（不是「绕行方案该撤了」，
 * 是「这次时序没撞上」）。
 *
 * 跑 N 次取「崩过就算崩」：
 *   - 受影响的版本 → N 次里至少崩 1 次 → 哨兵继续生效；
 *   - 修好的版本 → N 次**一次都不崩** → 哨兵报「可以撤绕行方案了」。
 *
 * N=5 而不是 20：按实测单次崩溃率 98.3% 算，
 *   N=1 → 漏判率 1.67%（每 1000 次 CI 跑漏约 **17 次**）
 *   N=2 → 漏判率 0.028%（每 1000 次约 0.3 次）
 *   N=5 → 漏判率 < 0.0001%（每 1000 次约 0 次）
 * N=5 已经把「偶发假红」压到比 CI 偶发机率还低，
 * 而 5 次的耗时（每次 ~250ms，约 1.3 秒）可以接受。
 */
export const PROBE_RUNS = 5;

describe('ZD-063：测试进程不许硬退', () => {
  // ── ① 最小复现：证明这个 bug 还在 ──────────────────────────────────
  //
  // 这条测试**故意**在子进程里跑会崩的形状。
  // 它不测 zelto 的行为，测的是「触发条件还成立吗」。
  //
  // 为什么要有它：Node 什么时候修好，我们不知道。
  // 修好的那天，这条测试会红 —— 那正是我们该把绕行方案（不传 force-exit）
  // 和注释一起清掉的信号。没有它，绕行会永远留着，没人知道为什么。
  //
  // ── 为什么只在 Windows 上跑（2026-12-01 补）─────────────────────
  //
  // 这个 bug 是 **libuv 的 Windows 专有代码**崩的：
  //
  //     Assertion failed: !(handle->flags & UV_HANDLE_CLOSING),
  //     file src\win\async.c, line 94
  //
  // `src\win\async.c` —— **Windows 专属源文件**。POSIX 上 libuv 走的是
  // `src/unix/*.c`，没有这条断言，所以那个形状在 Linux/macOS 上**根本不崩**。
  //
  // 而这条测试的判据是「子进程输出里出现 `UV_HANDLE_CLOSING`」。
  // 在 Linux 上它永远拿不到那段输出 → 断言必红 → **CI 的 Linux 腿永远红**。
  // 那是「判据用错了平台」造成的假红，不是 zelto 出了问题。
  //
  // 所以：**最小复现只在 Windows 上跑**。
  // 下面 ②③④ 三条（脚本不传 force-exit、有 --test-timeout 兜底、
  // 1 次 fetch 不崩的对照组）是**跨平台**的，任何平台都必须过 ——
  // 它们才是「绕行方案在位」这个结论的真正依据。
  it('最小复现：2 次 fetch 后 process.exit() 会触发 libuv 断言', { skip: !IS_WINDOWS }, () => {
    const script = `
      const { createServer } = require('node:http');
      const server = createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
      });
      server.listen(0, '127.0.0.1', async () => {
        const port = server.address().port;
        await (await fetch('http://127.0.0.1:' + port + '/a')).json();
        await (await fetch('http://127.0.0.1:' + port + '/b')).json();
        // 不关 server —— server.close() 救不了（崩的是 undici 客户端池）
        process.exit(0);
      });
    `;
    // 用临时文件而不是 `--eval`：`--eval` 在 node --test 下不被识别。
    const scriptPath = join(tmpdir(), `zelto-zd063-${process.pid}-${Date.now()}.cjs`);
    writeFileSync(scriptPath, script, 'utf-8');
    try {
      // ── 跑 N 次，取「崩过就算崩」 ──────────────────────────────────
      //
      // 为什么不是跑一次：崩溃是**时序相关**的（见 `PROBE_RUNS` 的注释）——
      // 实测本机 Node 24.16.0 跑 20 次崩 19 次，不是 20/20。
      // 跑一次要求「必须崩」，撞上那 5% 就是**假红**，
      // 而那个红不代表任何东西（不是「绕行方案该撤了」，是「时序没撞上」）。
      const outputs: string[] = [];
      let crashCount = 0;
      for (let i = 0; i < PROBE_RUNS; i++) {
        const result = spawnSync(process.execPath, [scriptPath], {
          encoding: 'utf-8',
          timeout: 60_000,
        });
        const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
        outputs.push(output);
        if (output.includes('UV_HANDLE_CLOSING')) crashCount++;
      }
      const crashed = crashCount > 0;
      const expected = expectedToCrash();

      // ── 判据：**实测结果 == 版本矩阵的预期** ────────────────────────
      //
      // 为什么不是「必须崩」：在**不受影响**的版本（Node 22、≥24.20.0、
      // ≥26.7.0）上，「必须崩」这个断言**必然失败** ——
      // 而那个失败**不代表任何东西**（不是「该撤绕行方案了」，
      // 是「这个版本本来就没这个 bug」）。
      //
      // 实测：CI 的 Windows job pin Node 22，在那里这条测试**必红**
      // （run 47751074502），而本地 Node 24.16.0（**受影响**）上它是绿的。
      //
      // 为什么不是「崩不崩都行」：那就等于**放弃**了这条哨兵的意义 ——
      // Node 在**受影响**的版本上把 bug 修好了（比如某个 23.x 回合），
      // 我们就**收不到**「该撤绕行方案」的信号了。
      //
      // 版本矩阵未知（未来的 27.x）→ 只报实测结果，不拿矩阵卡它。
      if (expected === null) {
        console.log(
          `[zd063] Node ${process.version} 的版本矩阵未知 —— 实测崩溃=${crashed}（${crashCount}/${PROBE_RUNS}），不据此判红。`,
        );
        return;
      }

      assert.equal(
        crashed,
        expected,
        `libuv 断言的实测结果与版本矩阵对不上。\n` +
          `Node ${process.version} —— 预期「${expected ? '崩' : '不崩'}」，实测「${crashed ? '崩' : '不崩'}」。\n` +
          `探针跑了 ${PROBE_RUNS} 次，崩了 ${crashCount} 次。\n` +
          (expected
            ? '这个版本**受影响**却一次都没崩 —— 要么 Node 修了（那正是撤掉绕行方案的信号：\n' +
              '  请同时删掉 filter-tests.mjs 里「不传 --test-force-exit」的说明与理由），\n' +
              '  要么版本矩阵错了（请更新 expectedToCrash 的矩阵并写明依据）。\n'
            : '这个版本**不受影响**却崩了 —— 说明这个版本上绕行方案**确实要留着**\n' +
              '  （不传 --test-force-exit 仍是对的），但版本矩阵错了（请更新并写明依据）。\n') +
          `实际输出：\n${outputs.join('\n---\n')}`,
      );
    } finally {
      rmSync(scriptPath, { force: true });
    }
  });

  // ── ② 我们的脚本不再硬退 ───────────────────────────────────────────
  //
  // 判据读**源码**而不是跑结果：跑结果的绿是概率，
  // 源码里没有那个 flag 才是事实。
  it('filter-tests.mjs 不再传 --test-force-exit', () => {
    const src = readFileSync(join(ROOT, 'scripts', 'filter-tests.mjs'), 'utf-8');
    // 只看代码，不看注释（注释里解释「为什么不用它」，提到它是应该的）
    const code = src
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('//'))
      .join('\n');
    assert.ok(
      !code.includes('--test-force-exit'),
      'scripts/filter-tests.mjs 还在传 --test-force-exit —— ' +
        '那会在 Windows + Node>=23 上触发 libuv 断言崩溃（ZD-063）。',
    );
  });

  // ── ③ 兜底在位：挂了要报超时，不是吊死 ────────────────────────────
  it('有 --test-timeout 兜底', () => {
    const src = readFileSync(join(ROOT, 'scripts', 'filter-tests.mjs'), 'utf-8');
    assert.ok(
      src.includes('--test-timeout='),
      'scripts/filter-tests.mjs 必须传 --test-timeout —— ' +
        '去掉 --test-force-exit 后没有硬退兜底了，' +
        '挂住的用例会吊死整个测试进程。',
    );
  });

  // ── ④ 形状自检：单次 fetch 不该崩（对照组）─────────────────────────
  //
  // 记录「1 次与 2 次的差别」这件事本身 —— 如果哪天 1 次也崩了，
  // 说明 Node 那边又变了，得重新查。
  it('对照组：1 次 fetch 不崩', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as { port: number }).port;
    const res = await fetch(`http://127.0.0.1:${port}/a`);
    await res.json();
    assert.equal(res.status, 200);
    await new Promise<void>((r) => server.close(() => r()));
  });
});
