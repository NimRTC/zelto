// 快测的失败报告 —— 把 TAP 里的失败详情汇总成一段可读的文本。
//
// ── 为什么单独一个模块 ────────────────────────────────────────────────
//
// 病灶：TAP 输出被重定向进 `test-output.tap`（不进 stdout），
// 而失败时只抛一句「快测失败」—— 本地开发者看到的是一行**没有任何信息**的报错：
// 哪条用例挂了、挂在哪、报了什么断言，全都不知道。
//
// 拆出来是因为这条逻辑**值得被行为测试**：判据是「报告里到底说了什么」，
// 而不是「源码里有没有那句话」。用源码正则去判，注释里写一句
// 「零缩进 + not ok = 顶层失败用例」就能让判据假绿 ——
// 那样的守卫守不住任何东西。
//
// ── 判据：只认**顶层**的失败用例 ─────────────────────────────────────
//
// TAP 里失败用例的行有两种：
//
//     not ok 1 - 顶层用例          ← 这才是「挂掉的用例」
//         not ok 1 - 嵌套子用例    ← 顶层用例的**子步骤**
//
// 顶层行**顶格**（零缩进），嵌套行**带缩进** —— 位置本身就是判据。
// 只按 `not ok` 匹配会把嵌套子步骤也捞进来，
// 一条顶层失败能刷出十几行噪声，把真正的用例名淹掉。
//
// ── 边界：失败在用例之外 ────────────────────────────────────────────
//
// 有失败但一条顶层 `not ok` 都没有 = 进程崩溃 / 被 kill / 输出被截断。
// 这时**不能**报「没有失败用例」（那是假话）——
// 必须如实说「认不出来」，并把 TAP 末尾贴出来。

/** 报告里最多列多少条失败用例（其余交给 TAP 原文 / artifact）。 */
export const FAILED_LIMIT = 30;

/**
 * 从 TAP 文本里抽出**顶层**失败用例行。
 *
 * 顶层 = 行首**零**空白 + `not ok <序号>`。
 * 嵌套子步骤自带缩进 → 不算。
 *
 * @param {string} tap TAP 全文
 * @returns {string[]} 顶层失败用例行
 */
export function extractTopLevelFailures(tap) {
  const failures = [];
  for (const line of String(tap).split('\n')) {
    if (/^not ok \d+/.test(line)) failures.push(line);
  }
  return failures;
}

/**
 * 从 TAP 文本里抽出**顶层**摘要行（tests / pass / fail …）。
 *
 * 顶层摘要行顶格；子测试的摘要行带缩进 —— 那行是子测试自己的计数，
 * 不是总数。
 *
 * @param {string} tap TAP 全文
 * @returns {string} 摘要行（找不到返回空串）
 */
export function extractTopLevelSummary(tap) {
  for (const line of String(tap).split('\n')) {
    if (/^(?:[#ℹ][^\S\n]*)?(?:tests|pass|fail)[^\S\n]+\d+/.test(line)) {
      return line.trim();
    }
  }
  return '';
}

/**
 * 把 TAP 汇总成一段可读的失败报告。
 *
 * @param {string} tap TAP 全文
 * @param {number} status 测试进程退出码
 * @param {string} tapFile TAP 文件路径（用于告诉人「去哪儿看原文」）
 * @returns {string} 失败报告
 */
export function buildFailureReport(tap, status, tapFile) {
  const lines = [];
  const summary = extractTopLevelSummary(tap);
  const failures = extractTopLevelFailures(tap);

  lines.push(`快测失败（退出码 ${status}）。`);
  if (summary) lines.push(`摘要：${summary}`);

  if (failures.length === 0) {
    // 有失败但一条顶层 `not ok` 都没有 —— 说明失败发生在**用例之外**
    // （进程崩溃 / 被 kill / 输出被截断）。
    // 这时**不说「没有失败用例」**，而是如实说「认不出来」。
    lines.push('');
    lines.push('TAP 里没有顶层 `not ok` 行 —— 失败可能发生在用例之外');
    lines.push('（进程崩溃 / 被 kill / 输出被截断）。TAP 原文末尾：');
    const tail = String(tap).split('\n').slice(-20).filter(Boolean);
    lines.push(...tail);
    return lines.join('\n');
  }

  lines.push('');
  lines.push(`失败用例（${failures.length} 条）：`);
  for (const line of failures.slice(0, FAILED_LIMIT)) lines.push(`  ${line}`);
  if (failures.length > FAILED_LIMIT) {
    lines.push(`  …… 另有 ${failures.length - FAILED_LIMIT} 条，见 ${tapFile}`);
  }
  lines.push('');
  lines.push(`TAP 原文：${tapFile}`);
  return lines.join('\n');
}
