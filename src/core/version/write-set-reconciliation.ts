// 写集对账 —— 「计划里的写集」与「合并提交实际改了什么」的差集比对
//
// ADR-128 决策一（2026-12-02 人拍板）。
//
// ── 为什么需要这个模块 ─────────────────────────────────────────────────
//
// ADR-127 修计划时逐片核对「计划里的 `writes` 与合并时实际带进
// `version/v3` 的文件」，**7 片没有一片对得上**：
//
//   - `v1-ice-recovery` 计划写 `3` 条（`src/engine/**` 之类的宽口径），
//     合并提交实际带进 `15` 个文件；
//   - `v1-macos-install-proof` 计划里的 `docs/api/public_headers.manifest`
//     在版本分支上**根本不存在**；
//   - `v1-install-tree-video-deps` 计划里的 `docs/api/engine_api.md`
//     在这两片的合并提交里**没被改过**。
//
// 这些写集是**当初填计划时的名义值**。没有任何机制在合并那一刻
// 把它与「这一片到底改了什么」对账 —— 于是计划里的写集只是一句
// 「打算改」，而不是「改了什么」的证据。
//
// 写集不是展示字段 —— C9 规定写集预约**运行时强制**。
// 计划写集偏离实际时：
//
//   - 审核的人看到的是错误边界（宽了会以为安全，窄了会漏掉真实改动）；
//   - 下一个切片的写集设计可能建立在错的「历史边界」上；
//   - 审计（`zelto audit`）只能看到 `.zelto/slices/` 的写集，
//     而那份也在 `.gitignore` 里。
//
// ── 为什么不让 `merge` 自动改写集（ADR-128 §决策）────────────────────
//
// 写集是**人批准过的边界**（规格的一部分）；自动改把它变成「事后追认」——
// 追溯链上「批准的是这个边界」这句话就消失了。
// ADR-121 已明确：**计划态**与**盘上事实**分开呈现，自动回写是同一个反模式。
//
// 所以分工是：
//
//   - `merge`      只负责**留下证据**（合并提交的 sha 写进事件）；
//   - `plan patch` 负责**人确认后修正**（把 sha 钉进计划 + 修写集）；
//   - 本模块      负责**查出不一致**（差集 → 失败，不自动改）。
//
// ── 对账口径（ADR-128 决策二）──────────────────────────────────────────
//
// 差集**包含** `docs/` 与 `specs/` —— 文档切片时这两类文件本来就是
// 写集的一部分，排除反而失真。
//
// C2/C3：core/ 内，只用 Node 内置；判定只读文件 + 纯计算，不调模型、不触网。

import { commitExists, git } from '../git/facts.js';

/** 路径归一：统一正斜杠（跨平台比较的前提） */
function toPosix(p: string): string {
  return p.replace(/\\/g, '/');
}

/**
 * 写集条目是否覆盖某个实际改动的路径。
 *
 * 口径（与门禁①的写集语义一致，但**更宽**）：
 *
 * - 具体路径（`src/a.ts`）→ 字面相等，或它是该路径的**父目录**
 *   （`src/` 覆盖 `src/a.ts`）；
 * - glob（`src/**`）→ 按 glob 语义匹配（`**` 跨目录、`*` 不跨）；
 * - 目录式（`src/engine/`）→ 该路径在它下面。
 *
 * 为什么「更宽」：写集是**授权边界**，可以写得粗（`src/engine/**`）；
 * 而实际改动是逐文件的细粒度。要拿细粒度去要求粗粒度完全相等，
 * 报出来的差异全是噪音 —— 那不是「对账」，是「找茬」。
 *
 * 但 `*` 与 `**` 的区别**必须保留**：`src/*` 的作者明确说了「只这一层」，
 * 把它当成 `src/**` 就等于替人放宽了授权边界。
 */
export function patternCovers(pattern: string, changedPath: string): boolean {
  const p = toPosix(pattern.trim());
  const target = toPosix(changedPath);
  if (!p || !target) return false;

  // 具体路径 / 目录式：字面相等，或目标在它下面
  if (!p.includes('*') && !p.includes('?')) {
    const dir = p.endsWith('/') ? p.slice(0, -1) : p;
    return target === dir || target.startsWith(`${dir}/`);
  }

  // glob：**只**用 glob 语义匹配。
  //
  // 这里**不能**走「字面前缀」那条捷径 —— 那是 `src/*` 变成 `src/**` 的地方：
  // `src/*` 的字面前缀是 `src/`，任何 `src/` 下的路径都命中，
  // 于是 `*`（不跨目录）与 `**`（跨目录）**没有区别**。
  //
  // `src/*` 不该覆盖 `src/deep/a.txt` —— 那是 `**` 的语义。
  // 「写集是粗粒度授权」这个理由只对 `**` 成立，
  // 而 `*` 的作者明确说了「只这一层」。
  return globMatch(p, target);
}

/**
 * 极简 glob 匹配 —— 支持 `*`（不跨 `/`）与 `**`（跨 `/`）。
 *
 * 为什么不用 `core/policy/engine.ts` 的 `matchPath`：
 * 那个是**保护域**判定，要求「整段匹配」且收紧；
 * 这里要的是「路径模式覆盖路径」的**包含**语义。
 * 两者口径不同，混用会让对账结果失真。
 */
function globMatch(pattern: string, target: string): boolean {
  const regex = globToRegex(pattern);
  return regex.test(target);
}

/** glob → 正则（`**` 跨目录，`*` 不跨，`?` 单字符） */
function globToRegex(pattern: string): RegExp {
  let out = '^';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        // `**` —— 跨目录
        i++;
        // `**/` 匹配零个或多个目录段
        if (pattern[i + 1] === '/') {
          i++;
          out += '(?:.*/)?';
        } else {
          out += '.*';
        }
      } else {
        out += '[^/]*';
      }
      continue;
    }
    if (ch === '?') {
      out += '[^/]';
      continue;
    }
    out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  out += '$';
  return new RegExp(out);
}

/**
 * 取一个合并提交相对**第一父**的差集文件列表。
 *
 * 为什么是「第一父」：合并提交把一条分支合进来时，
 * 相对第一父的差集就是「**这次合并带进了什么**」。
 * 相对第二父会看到「目标分支原本有什么」—— 那是反方向。
 *
 * 拿不到（提交不存在 / 不是合并提交 / git 失败）→ 返回 null，
 * **不返回空数组** —— 「不知道」与「没有改动」必须分得开
 * （ADR-033 的同一原则）。
 */
export function filesChangedByMerge(mergeCommit: string, repoRoot: string): string[] | null {
  // 先确认提交存在 —— 不存在就是「查不到」，不是「没改动」
  //
  // 用既有的 `commitExists`（core/git/facts.ts）而不是自己写一遍 `rev-parse` ——
  // 同一问题只该有一处判定（ADR-106 §5 的同一条纪律）。
  if (!commitExists(mergeCommit, repoRoot)) return null;

  // 差集：第一父 → 合并提交
  //
  // ⚠️ **`--no-renames` 是必须的**（实测 2026-12-04）：
  //
  //   git diff 默认开 rename detection —— 重命名**只报新路径**，旧路径消失。
  //   实测本仓真实重命名提交（38d2f7e，`src/cli/commands/merge-plan.ts`
  //   → `src/core/sched/merge-plan.ts`）：
  //
  //     默认          → 只有 `src/core/sched/merge-plan.ts`
  //     --no-renames  → 两个都在
  //
  //   为什么这会**让对账失真**：计划里的写集是**人填计划时的名义值**，
  //   重命名场景下人填的通常是**旧路径**（文件还在那儿的时候填的）。
  //   差集里没有旧路径 → 旧路径算「写集覆盖了但实际没改」（没兑现），
  //   新路径算「实际改了但不在写集内」（越界）—— **两处都报**，
  //   而实际这次合并就是一次干净的重命名。
  //
  //   语义上「这次合并动过的路径」应该同时包含**删掉的旧路径**与
  //   **加的新路径** —— 那正是 `--no-renames` 给的。
  const diff = git(
    [
      '-c',
      'core.quotePath=false',
      'diff',
      '--no-renames',
      '--name-only',
      `${mergeCommit}^1`,
      mergeCommit,
    ],
    repoRoot,
  );
  if (!diff.ok) {
    // 非合并提交（没有第一父）→ 退回「与空树比」，
    // 那就是「这个提交自己改了什么」。
    const againstEmpty = git(
      [
        '-c',
        'core.quotePath=false',
        'diff',
        '--no-renames',
        '--name-only',
        '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
        mergeCommit,
      ],
      repoRoot,
    );
    if (!againstEmpty.ok) return null;
    return parsePathList(againstEmpty.stdout);
  }

  const paths = parsePathList(diff.stdout);
  // 合并提交相对第一父**可能没有差集**（空合并）——
  // 那不是「查不到」，是「这次合并没带进任何文件」。
  return paths;
}

/** 解析 git 的 `--name-only` 输出（去空行、去重、统一正斜杠） */
function parsePathList(stdout: string): string[] {
  const seen = new Set<string>();
  for (const raw of stdout.split('\n')) {
    const p = raw.trim();
    if (!p) continue;
    seen.add(toPosix(p));
  }
  return [...seen].sort();
}

/** 一片的写集对账结果 */
export interface WriteSetReconciliation {
  /** 切片 id */
  sliceId: string;
  /** 合并提交（sha） */
  mergeCommit: string;
  /** 计划里声明的写集 */
  plannedWrites: string[];
  /** 合并提交实际改动的文件 */
  actualFiles: string[];
  /** 实际改了、但**不在**计划写集覆盖范围内的文件 —— 越界 */
  uncovered: string[];
  /** 计划写集覆盖的、但**实际没改**的条目 —— 声明了没兑现 */
  unused: string[];
  /** 能不能判定（git 查不到提交时为 false） */
  verifiable: boolean;
  /** 判定说明（不可判定的原因） */
  note?: string;
}

/**
 * 对账一片的写集。
 *
 * @param sliceId 切片 id（用于报错）
 * @param plannedWrites 计划里声明的写集
 * @param mergeCommit 合并提交 sha
 * @param repoRoot 仓库根
 */
export function reconcileWriteSet(
  sliceId: string,
  plannedWrites: string[],
  mergeCommit: string,
  repoRoot: string,
): WriteSetReconciliation {
  const planned = plannedWrites.map((w) => w.trim()).filter(Boolean);
  const actualFiles = filesChangedByMerge(mergeCommit, repoRoot);

  if (actualFiles === null) {
    return {
      sliceId,
      mergeCommit,
      plannedWrites: planned,
      actualFiles: [],
      uncovered: [],
      unused: [],
      verifiable: false,
      note: `合并提交 ${mergeCommit} 在仓库里查不到（可能还没 push，或已被 rebase 改写）`,
    };
  }

  // 越界：实际改了，但没被任何写集条目覆盖
  const uncovered = actualFiles.filter(
    (file) => !planned.some((pattern) => patternCovers(pattern, file)),
  );

  // 声明了没兑现：写集覆盖的文件，实际一个都没改
  //
  // 口径：一条写集条目算「没兑现」当且仅当它**一个实际文件都没覆盖**。
  // 「覆盖了但只改了一部分」不算 —— 写集是授权边界，不是必须全改的清单。
  const unused = planned.filter(
    (pattern) => !actualFiles.some((file) => patternCovers(pattern, file)),
  );

  return {
    sliceId,
    mergeCommit,
    plannedWrites: planned,
    actualFiles,
    uncovered,
    unused,
    verifiable: true,
  };
}

/**
 * 对账一批切片的写集。
 *
 * @param slices 每片：id / 计划写集 / 合并提交
 */
export function reconcileWriteSets(
  slices: Array<{ id: string; writes: string[]; mergeCommit?: string | null }>,
  repoRoot: string,
): WriteSetReconciliation[] {
  const results: WriteSetReconciliation[] = [];
  for (const slice of slices) {
    // 没有钉合并提交 → 不对账（ADR-128 决策三：历史切片不补）
    if (!slice.mergeCommit) continue;
    results.push(reconcileWriteSet(slice.id, slice.writes, slice.mergeCommit, repoRoot));
  }
  return results;
}
