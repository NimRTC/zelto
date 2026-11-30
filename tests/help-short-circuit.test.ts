// `-h` 必须被当成帮助请求（不是「意图路由」）
//
// ── 病灶（实测 2026-11-30）────────────────────────────────────────────
//
// `zelto --help` 正常，但 `zelto -h` 掉进了 **LLM 意图路由**：
//
//     $ zelto -h
//     🤔 正在理解你的意图...
//     💬 输入 '-h' 是帮助请求，不是可执行的 zelto 任务意图，无法路由到具体命令。
//     exit=1
//
// 三个问题叠在一起：
//
//   1. **退出码不是 0** —— 需求「功能5」明写「退出码为 0」。
//   2. **触网调模型** —— 一个纯本地帮助请求付了一次 LLM 调用的代价，
//      还**依赖 LLM 可用**：没配 key 时行为完全不同。
//   3. **不可复现** —— 同一句话每次可能得到不同的路由结果。
//
// 根因：`src/cli/commands/index.ts` 只判了 `cmd === '--help'`，
// **漏了 `cmd === '-h'`**。`-h` 于是落到「未知命令」分支 → LLM 路由。
//
// 讽刺的是：`-h` 在**子命令**层面到处都判了
// （`zelto run -h` / `zelto web -h` / `zelto arch -h` …），
// 偏偏**顶层**漏了 —— 顶层恰好是最该短路的那一层。
//
// ── 为什么这个测试是**行为**测试 ─────────────────────────────────────
//
// 判据不能是「源码里有 `cmd === '-h'`」—— 那是形状，不是行为。
// 这里真的**跑 CLI 进程**，看它输出什么、退出码是几。
//
// C3：不调模型、不触网 —— `-h` 短路之后根本不该走到路由。

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..', '..');
const CLI = join(ROOT, 'dist', 'cli', 'index.js');

/** 跑一次 CLI，返回 { code, stdout, stderr }（不抛 —— 退出码非 0 也是被测行为）。 */
function runCli(args: string[]): { code: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync('node', [CLI, ...args], {
      cwd: ROOT,
      encoding: 'utf-8',
      timeout: 60_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { code: 0, stdout, stderr: '' };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; status?: number };
    return { code: e.status ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

describe('zelto -h 短路为帮助请求', () => {
  it('dist 存在（验收测试跑真实 CLI 进程 —— 先构建）', () => {
    assert.ok(existsSync(CLI), `找不到 ${CLI} —— 先跑 npm run build`);
  });

  it('`-h` 退出码是 0', () => {
    // 需求「功能5」：当输入 `--help` 或 `-h` 时，正常退出且退出码为 0。
    const r = runCli(['-h']);
    assert.equal(r.code, 0, `-h 的退出码应为 0 —— 实际 ${r.code}\n${r.stderr}`);
  });

  it('`-h` 输出帮助（不是「正在理解你的意图」）', () => {
    const r = runCli(['-h']);
    assert.match(r.stdout, /Usage:/, '-h 应输出帮助正文');
    assert.doesNotMatch(
      r.stdout + r.stderr,
      /正在理解你的意图|无法路由到具体命令/,
      '-h 不该落进 LLM 意图路由',
    );
  });

  it('`-h` 与 `--help` 输出一致', () => {
    const short = runCli(['-h']).stdout;
    const long = runCli(['--help']).stdout;
    assert.equal(short, long, '-h 与 --help 应当是同一份帮助');
  });

  it('`-h` 不触网（输出里没有 LLM 路由的任何痕迹）', () => {
    // 触网的证据是那句「🤔 正在理解你的意图...」——
    // 它由 llm-router 打印。没它就没走到路由。
    const r = runCli(['-h']);
    assert.doesNotMatch(
      r.stdout + r.stderr,
      /正在理解你的意图|Thinking|LLM/,
      '-h 是纯本地帮助请求，不该有任何 LLM 痕迹',
    );
  });
});

describe('帮助正文满足 --help 需求的验收标准', () => {
  it('功能1：头部有工具名、版本号、描述', () => {
    const r = runCli(['--help']);
    assert.match(r.stdout, /zelto/, '头部应有工具名');
    assert.match(r.stdout, /版本\s*\d+\.\d+\.\d+/, '头部应有版本号');
    assert.match(r.stdout, /Cockpit|驾驶舱/, '头部应有简短描述');
  });

  it('功能4：有典型使用示例', () => {
    const r = runCli(['--help']);
    assert.match(r.stdout, /示例/, '帮助正文应有「示例」段');
    assert.match(r.stdout, /zelto init/, '示例应是可照抄的真命令');
  });

  it('功能7：输出到 stdout（管道可用），不污染 stderr', () => {
    const r = runCli(['--help']);
    assert.match(r.stdout, /Usage:/, '帮助正文必须在 stdout');
    assert.equal(r.stderr.trim(), '', `stderr 应为空 —— 实际：${r.stderr.slice(0, 200)}`);
  });

  it('功能6：行数在合理长度内（不超过 200 行）', () => {
    const r = runCli(['--help']);
    const lines = r.stdout.split('\n').length;
    assert.ok(lines <= 200, `帮助输出应控制在 200 行内 —— 实际 ${lines} 行`);
  });
});
