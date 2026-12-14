// 规格逐行差异 —— 纯计算、确定性（v1-slice-state）
//
// 为什么自己写而不引第三方 diff 库：C2 要求 core/ 零第三方运行时依赖。
// 为什么用 LCS 而不用更花哨的算法：规格文件通常几百行，LCS 的 O(n·m)
// 足够快，且输出**确定性**（同一输入永远同一输出，C3）。
//
// 输出是 `SpecDiffLine[]` —— 按行序排列的 context / add / del，
// 消费方（审计、展示、spec.diff 事件载荷）直接能用。
//
// C2: 只用 Node 内置
// C3: 纯计算，不调模型、不触网

import type { SpecDiffLine } from '../slice/store.js';

/**
 * 两个文本的逐行差异。
 *
 * @param oldText 快照时刻的内容
 * @param newText 当前实际内容
 * @returns 按行序的差异行；两文本相同返回空数组
 */
export function diffLines(oldText: string, newText: string): SpecDiffLine[] {
  // 相同文本 → 空差异：record 契约里「未变」就是空数组，
  // 不能让消费方在一堆 context 行里自己数「其实没变」
  if (oldText === newText) return [];
  const a = oldText.length === 0 ? [] : oldText.split('\n');
  const b = newText.length === 0 ? [] : newText.split('\n');
  const m = a.length;
  const n = b.length;

  // LCS 长度表 —— dp[i][j] = a[i..] 与 b[j..] 的最长公共子序列长度。
  // 从末尾向前填，backtrack 时从前往后走，保证输出按行序。
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const out: SpecDiffLine[] = [];
  let i = 0;
  let j = 0;
  let oldNo = 0;
  let newNo = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      out.push({ type: 'context', line: newNo + 1, text: a[i] });
      i += 1;
      j += 1;
      oldNo += 1;
      newNo += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      // 删旧行；平局优先删（确定性）
      out.push({ type: 'del', line: oldNo + 1, text: a[i] });
      i += 1;
      oldNo += 1;
    } else {
      // 增新行
      out.push({ type: 'add', line: newNo + 1, text: b[j] });
      j += 1;
      newNo += 1;
    }
  }
  while (i < m) {
    out.push({ type: 'del', line: oldNo + 1, text: a[i] });
    i += 1;
    oldNo += 1;
  }
  while (j < n) {
    out.push({ type: 'add', line: newNo + 1, text: b[j] });
    j += 1;
    newNo += 1;
  }
  return out;
}
