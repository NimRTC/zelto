/**
 * repo-root.ts —— 仓库根的统一解析（ADR-156 决策 3）
 *
 * ## 为什么需要它
 *
 * `computeBoundaryHash(slice, repoRoot)` 里的 `acceptance.dir` 是**相对仓库根**的
 * 路径（`tests/acceptance/<id>/`）。所以 `repoRoot` 取错 → 验收目录解析不到 →
 * 摘要变成空 → 与冻结时的值不符 → **报假漂移**。
 *
 * 原实现默认 `process.cwd()`，于是「人在哪个目录敲命令」变成了正确性前提。
 * 那是**人的习惯**，不是契约 —— 把习惯变成隐形规则是错的。
 *
 * （实测：同一切片，repoRoot 取仓库根 = `a009ff4d…`，
 * 取子目录 cwd = `a38f97be…` —— 结论不同。）
 *
 * ## 怎么解析
 *
 * 从给定目录**向上找**含 `.git` 的祖先目录。
 *
 * 为什么找 `.git` 而不是 `.zelto`：`.zelto` 只在 `zelto init` 之后存在，
 * 而 `.git` 是仓库的**天然标记** —— 有 `.git` 就说明「这里（或祖先）是仓库根」。
 *
 * 找不到就退回 `process.cwd()`：不在仓库里时没有「更对」的选择，
 * 退回 cwd 与既有行为一致，不引入新语义。
 *
 * C1：状态只在文件里 —— 这里只读文件系统定位目录，不写任何状态。
 * C2：只用 Node 内置模块。
 * C3：纯文件系统探测，不调模型、不触网。
 */

import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

/**
 * 解析仓库根。
 *
 * @param startDir 起始目录（默认 `process.cwd()`）—— 从这里向上找。
 * @returns 含 `.git` 的祖先目录的绝对路径；找不到时返回 `startDir` 的绝对路径。
 */
export function resolveRepoRoot(startDir?: string): string {
  const start = resolve(startDir ?? process.cwd());
  let current = start;

  // 上溯到文件系统根 —— 每一层都看一眼，找不到就停。
  for (;;) {
    if (existsSync(resolve(current, '.git'))) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) {
      // 到达根目录还没找到 `.git` —— 不在仓库里。
      return start;
    }
    current = parent;
  }
}
