// 工作区**实际状态**的探测（ZD-068 修法 B）
//
// 病灶（NimRTC Track R，2026-12-02，R4 切片）：
//
//   超预算时 zelto 打印：
//
//     ✖ 预算耗尽（$15.34 / 上限 $6.00）——未进入 gate，等人处理
//         这些依赖在 worktree 里可能是空的 —— 门禁可能会因此失败
//
//   「**可能是空的**」—— 实际上**不空**。
//   那次 worktree 里的产物完整可用（人手工验证：build 通过、
//   2778 个 ctest 全绿、验收 9 条全过、写集 100% 合规）。
//
//   这句话会误导人：它让人以为「产物可能是废的」，
//   从而倾向**放弃这一片、重写规格、重跑一遍** —— 那才是真正的浪费。
//   超支 5 倍的钱已经花了，再重跑一轮就是 10 倍。
//
// ── 修法 ─────────────────────────────────────────────────────────────
//
//   把「猜测」换成「**实际检查**」：
//   说清楚「产物已落地，N 个写集文件有改动」还是「worktree 里没有改动」。
//
//   关键是**基于事实**，而不是基于「可能」：
//   - 探测到有改动 → 说「产物已落地」+ 给出下一步（补跑门禁）；
//   - 探测不到 → 说「worktree 里没有改动，产物可能没落地」。
//
// C3：确定性 —— 只读文件系统 + git status，不调模型、不触网。

import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * 一个 submodule 目录里**有没有实际内容**。
 *
 * 为什么不能只看「目录存在」：
 *   `git worktree add` 建的 submodule 目录是**空壳** ——
 *   gitlink 只记一个 commit 指针，源码树住在 submodule 自己的仓库里。
 *   目录在、内容不在 → 门禁必然失败（找不到头文件）。
 *
 * 判据：**递归看有没有非 `.git` 的实体**。
 * 只看一层不够 —— 有些 submodule 顶层就是几个目录。
 *
 * @param dir submodule 在 worktree 里的绝对路径
 */
export function submoduleHasContent(dir: string): boolean {
  if (!existsSync(dir)) return false;
  try {
    // `.git` 本身不算内容 —— 它是**指针文件**，不是源码。
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === '.git') continue;
      if (entry.isFile()) return true;
      // 目录：再往里看一层（有些 submodule 顶层只有目录）
      const child = join(dir, entry.name);
      try {
        if (statSync(child).isFile()) return true;
        const grandChildren = readdirSync(child);
        if (grandChildren.some((g) => g !== '.git')) return true;
      } catch {
        /* 读不了就当没有 */
      }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * worktree 里那几个**没同步上**的 submodule，实际有没有内容。
 *
 * @param worktreePath worktree 的绝对路径
 * @param submodulePaths 没同步上的 submodule 路径（相对仓库根）
 */
export function probeSubmoduleContents(
  worktreePath: string,
  submodulePaths: string[],
): { path: string; hasContent: boolean }[] {
  return submodulePaths.map((path) => ({
    path,
    hasContent: submoduleHasContent(join(worktreePath, path)),
  }));
}

/**
 * 把「submodule 状态」渲染成人能看的话（ZD-068 修法 B）。
 *
 * 病灶：原来那句「这些依赖在 worktree 里可能是空的 —— 门禁可能会因此失败」
 * 是个**猜测**，而且猜**错了**（实测产物完整可用）。
 *
 * 现在基于**实际检查**说话：
 *   - 有内容 → 「已同步（内容完整）」，并说清这**不影响**门禁；
 *   - 没内容 → 「是空的」，并说清门禁**会**因此失败。
 *
 * 「可能是」这个词本身就该从这条消息里消失 ——
 * **能检查就别猜**。
 */
export function renderSubmoduleStatus(probe: { path: string; hasContent: boolean }[]): string[] {
  const withContent = probe.filter((p) => p.hasContent);
  const empty = probe.filter((p) => !p.hasContent);

  const lines: string[] = [];

  if (withContent.length > 0) {
    lines.push(
      `     ${withContent.length} 个已同步（内容完整）：` +
        withContent
          .slice(0, 4)
          .map((p) => p.path)
          .join('、') +
        (withContent.length > 4 ? ` … 等 ${withContent.length} 个` : ''),
    );
  }

  if (empty.length > 0) {
    lines.push(
      `     ⚠️ ${empty.length} 个**是空的**（目录在、源码不在）：` +
        empty
          .slice(0, 4)
          .map((p) => p.path)
          .join('、') +
        (empty.length > 4 ? ` … 等 ${empty.length} 个` : ''),
    );
    lines.push('     → 门禁会因此失败（找不到这些依赖的头文件/源码）。');
    lines.push('     → 这些依赖在主仓里若已初始化，重新建 worktree 即可补上。');
  }

  return lines;
}
