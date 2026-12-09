// 运行期一次性产物的判据（ZD-052 / ADR-167）
//
// 「写集」的语义是**防止 agent 动别人的文件**，不是「agent 不许留下任何
// 一次运行自己的产物」。构建日志、临时输出这类路径本来就该随手可写。
//
// 判据用 **git 自己的忽略规则**（`.gitignore` 等），不另立一套清单：
//   - 项目已经用 `.gitignore` 声明了「哪些不是交付物」——那是项目自己的判断，
//     不是 zelto 猜的；
//   - 跟随 ignore 规则意味着新增构建目录不需要改 zelto 的配置；
//   - `git check-ignore` 是纯本地、确定性的查询（C3），不触网、不调模型。
//
// 判不出时**不豁免**（fail closed）：不是 git 仓库、git 不可用、查询超时，
// 一律退回普通文件判定。
//
// C2：只用 Node 内置（node:child_process），零第三方依赖。

import { execFileSync } from 'node:child_process';

/**
 * 某个相对路径是否被 git 忽略。
 *
 * @param worktreeRoot worktree（git 仓库）根目录
 * @param relPath 相对 worktree 的 posix 路径
 * @param cache 单次判定批次内的缓存（同一路径只查一次）
 */
export function isGitIgnored(
  worktreeRoot: string,
  relPath: string,
  cache?: Map<string, boolean>,
): boolean {
  if (!relPath) return false;
  const cached = cache?.get(relPath);
  if (cached !== undefined) return cached;

  let ignored = false;
  try {
    execFileSync('git', ['-C', worktreeRoot, 'check-ignore', '-q', '--', relPath], {
      stdio: 'ignore',
      timeout: 5000,
      windowsHide: true,
    });
    // 退出码 0 = 被忽略
    ignored = true;
  } catch {
    // 退出码 1 = 没被忽略；128 = 不是 git 仓库 / git 不可用 / 超时。
    // 两者都按「不豁免」处理 —— 判不出就不放宽。
    ignored = false;
  }

  cache?.set(relPath, ignored);
  return ignored;
}
