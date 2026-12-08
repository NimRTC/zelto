// 快测的失败报告 —— 把 TAP 里的失败详情汇总成一段可读的文本。
//
// ── 病灶（P2）─────────────────────────────────────────────────────────
//
// `test-quick.mjs` 把 TAP 输出重定向进 `test-output.tap`（不进 stdout），
// 而失败时只抛一句：
//
//     快测失败
//
// 于是本地开发者看到的是**一行没有任何信息**的报错：
// 哪条用例挂了、挂在哪个文件、报了什么断言，全都不知道。
// 得自己再去翻 `test-output.tap` —— 而那个文件**会被下一次运行覆盖**。
//
// CI 侧已经有诊断步骤 + artifact 上传
// （见 `.github/workflows/ci.yml` 的
// `Cross-platform quick test diagnostics` / `Upload quick test TAP output`），
// 但**本地是另一条路径** —— 脚本自己也必须把详情打出来。
//
// ── 为什么按**行为**测，而不是读源码 ─────────────────────────────────
//
// 判据是「报告里到底说了什么」，不是「源码里有没有那句话」。
// 用源码正则去判，注释里写一句「零缩进 + not ok = 顶层失败用例」
// 就能让判据假绿 —— 那样的守卫守不住任何东西。
//
// ── 为什么还要钉「只认顶层失败用例」────────────────────────────────
//
// TAP 里 `not ok` 有两种：
//
//     not ok 1 - 顶层用例          ← 挂掉的用例
//         not ok 1 - 嵌套子用例    ← 顶层用例的子步骤
//
// 只按 `not ok` 匹配会把嵌套子步骤也捞进来 ——
// 一条顶层失败能刷出十几行噪声，把用例名淹掉。
// 顶层行**顶格**（零缩进），嵌套行**带缩进** —— 位置本身就是判据。

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

// ── 为什么用**运行时**动态 import ─────────────────────────────────────
//
// 被测模块是 `scripts/tap-failure-report.mjs`（纯 ESM 的脚本侧模块，
// 不在 `tsconfig.test.json` 的 include 里，也就不在 `dist-test/` 里）。
//
// 静态 import 有两个问题：
//   1. TS 找不到 `.mjs` 的类型声明 → `TS7016` 隐式 any；
//   2. 编译产物在 `dist-test/tests/`，`../scripts/...` 会解析到
//      `dist-test/scripts/...` —— 那里**什么都没有**。
//
// 运行时按**仓库根**解析路径（与 `scripts/test-quick.mjs` 自己的位置一致），
// 绕开这两个问题。

interface FailureReportModule {
  buildFailureReport(tap: string, status: number, tapFile: string): string;
  extractTopLevelFailures(tap: string): string[];
  extractTopLevelSummary(tap: string): string;
  FAILED_LIMIT: number;
}

const mod = (await import(
  pathToFileURL(join(process.cwd(), 'scripts', 'tap-failure-report.mjs')).href
)) as FailureReportModule;

const { buildFailureReport, extractTopLevelFailures, extractTopLevelSummary, FAILED_LIMIT } = mod;

/** 一段真实的 TAP 输出形状：顶层失败 + 嵌套子步骤失败 + 摘要。 */
const TAP_WITH_FAILURES = [
  'TAP version 13',
  '# Subtest: 外层用例',
  '    not ok 1 - 嵌套子步骤挂了',
  '      ---',
  '      error: 断言失败',
  '      ...',
  'not ok 1 - 顶层用例 A 挂了',
  '  ---',
  '  error: expected 1 to equal 2',
  '  ...',
  'not ok 2 - 顶层用例 B 挂了',
  '  ---',
  '  error: boom',
  '  ...',
  '# tests 10',
  '# pass 8',
  '# fail 2',
  '',
].join('\n');

describe('快测失败报告 · 只认顶层失败用例', () => {
  it('顶层失败用例被抽出来，嵌套子步骤**不算**', () => {
    const failures = extractTopLevelFailures(TAP_WITH_FAILURES);
    assert.equal(
      failures.length,
      2,
      `应只认出 2 条顶层失败，实际 ${failures.length}：${failures.join(' | ')}`,
    );
    assert.ok(
      failures.every((l) => l.startsWith('not ok ')),
      '抽出来的必须是顶格的 not ok 行',
    );
    assert.ok(
      !failures.some((l) => l.includes('嵌套子步骤')),
      '嵌套子步骤被当成了顶层失败 —— 它会把真正的用例名淹掉',
    );
  });

  it('摘要取的是**顶层**那一行，不是子测试的计数', () => {
    // 缩进的 `# tests 12` 是子测试自己的计数 —— 顶层才是总数。
    const tap = ['# Subtest: something', '    # tests 12', '# tests 4010', '# fail 0', ''].join(
      '\n',
    );
    assert.equal(extractTopLevelSummary(tap), '# tests 4010');
  });

  it('报告里说清了「挂的是谁」和「摘要是多少」', () => {
    const report = buildFailureReport(TAP_WITH_FAILURES, 1, 'test-output.tap');
    assert.match(report, /顶层用例 A 挂了/, '报告里没有失败用例名');
    assert.match(report, /顶层用例 B 挂了/, '报告里漏了失败用例名');
    assert.match(report, /失败用例（2 条）/, '报告没说清失败条数');
    assert.match(report, /# tests 10/, '报告里没有摘要');
    assert.match(report, /test-output\.tap/, '报告没告诉人去哪儿看 TAP 原文');
  });

  it('认不出失败用例时**如实说**，不谎报「没有失败用例」', () => {
    // 进程崩溃 / 被 kill / 输出被截断 → 一条顶层 not ok 都没有。
    const report = buildFailureReport('# tests 0\n# pass 0\n', 137, 'test-output.tap');
    assert.match(report, /没有顶层 `not ok` 行/, '没有如实说明「认不出来」');
    assert.doesNotMatch(
      report,
      /失败用例（0 条）/,
      '谎报了「0 条失败用例」—— 会把人引向错误的方向',
    );
  });

  it('条数有上限（不能把几百行塞进日志）', () => {
    const many = Array.from(
      { length: FAILED_LIMIT + 25 },
      (_, i) => `not ok ${i + 1} - 用例 ${i + 1}`,
    ).join('\n');
    const report = buildFailureReport(many, 1, 'test-output.tap');
    assert.match(report, new RegExp(`另有 ${25} 条`), '超出上限的条数没有如实交代');
    assert.ok(
      !report.includes(`用例 ${FAILED_LIMIT + 1}`),
      '上限外的用例还是被塞进了报告 —— 日志会被冲爆',
    );
  });
});

describe('快测脚本 · 失败时抛的不是光秃秃一句', () => {
  it('脚本里没有「只抛一句快测失败」那条路径', () => {
    const source = readFileSync(join(process.cwd(), 'scripts', 'test-quick.mjs'), 'utf-8');
    // 病灶的**精确形状**：抛一个只有固定字面量、不带任何详情的消息。
    assert.doesNotMatch(
      source,
      /throw new Error\(\s*['"`]快测失败['"`]\s*\)/,
      '失败时仍只抛一句「快测失败」—— 本地看不到任何用例名',
    );
    // 而它**必须**走报告那条路。
    assert.match(source, /buildFailureReport\(/, '失败时没有走失败报告 —— 详情仍然被吞掉');
  });
});

describe('快测的 TAP 文件 · 并发安全', () => {
  it('TAP 文件名带 PID —— 两个并发跑不会把 TAP 交错写在一起', () => {
    const source = readFileSync(join(process.cwd(), 'scripts', 'test-quick.mjs'), 'utf-8');

    // 固定名 → 两个进程各开一个 fd 指向同一文件（'w' 模式各自从 0 开始写）
    // → 两份 TAP 交错 → 判据读到「别人那份」。
    //
    // 实测（2026-12-08）：一个 TAP 文件里出现两份顶层摘要，
    // 顶层序号 882/883 各有两个不同的名字 —— 交错写的典型特征。
    assert.doesNotMatch(
      source,
      /join\(root,\s*['"`]test-output\.tap['"`]\)/,
      'TAP 文件名是固定的 —— 两个并发跑的 test:quick 会把 TAP 交错写在一起',
    );
    assert.match(
      source,
      /test-output-\$\{process\.pid\}\.tap/,
      'TAP 文件名没带 PID —— 并发跑会互相覆盖',
    );
  });

  it('CI 的诊断与上传步骤按 glob 找 TAP 文件', () => {
    const ci = readFileSync(join(process.cwd(), '.github', 'workflows', 'ci.yml'), 'utf-8');
    // CI 读不到带 PID 的固定名 → 诊断步骤会找不到文件 → 报「没跑到任何测试」。
    assert.match(
      ci,
      /test-output\*\.tap/,
      'CI 没有按 glob 找 TAP 文件 —— 脚本改名后诊断步骤会找不到',
    );
  });

  it('.gitignore 忽略带 PID 的 TAP 文件', () => {
    const ignore = readFileSync(join(process.cwd(), '.gitignore'), 'utf-8');
    assert.match(
      ignore,
      /test-output\*\.tap/,
      '.gitignore 没忽略带 PID 的 TAP 文件 —— 每次跑快测都会脏一次工作树',
    );
  });
});
