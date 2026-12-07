/**
 * 规格漂移的**归因** —— ADR-162 决策 1/2。
 *
 * ── 为什么需要归因 ────────────────────────────────────────────────────
 *
 * `spec.hash_mismatch` 说的是「今天的规格 ≠ 冻结时的规格」。
 * 这句话本身**没说**改动是什么、能不能追溯。
 *
 * 人拿到这条 issue 只会做一件事：去查「谁改了规格」。
 * 于是归因必须回答那件事 —— 否则排查从第一步就走错方向。
 *
 * ── 三档 ──────────────────────────────────────────────────────────────
 *
 * | 档 | 判据 | 含义 |
 * |---|---|---|
 * | `committed` | 冻结**后**有提交动过规格文件 | 改动**有据可查** —— 审计链断得对 |
 * | `uncommitted` | 工作区有未提交改动 | 改动**不在任何提交里** —— 没人评审过 |
 * | `unknown` | 两者都不是 | **查不到** —— 要么基线是假的，要么历史被改写 |
 *
 * `unknown` 之所以**不是**「committed」的默认分支：
 * 「冻结后没人动过它」+「今天的哈希对不上」= **基线本身有问题**
 * （假哈希、或冻结时的文件已被回滚/替换）。
 * 那不是「规格被改过」，那是**基线不可信** —— 归因必须说清楚。
 *
 * ── 为什么用「提交佐证」而不是「时间戳」 ──────────────────────────────
 *
 * 时间戳可以改、可以倒填，**不可审计**。
 * commit 是一条**不可变的历史记录** —— 它证明「这个改动被人提交过、进了版本库」。
 * 这与 ADR-159 §7.2.1 对验收目录用的是**同一把尺子**。
 *
 * C1: 只读文件与 git 历史，不写任何状态
 * C2: 只用 Node 内置模块
 * C3: 确定性 —— 同样的输入给同样的结论
 */

import { execFileSync } from 'node:child_process';

export type SpecDriftAttribution = 'committed' | 'uncommitted' | 'unknown';

export interface SpecDriftEvidence {
  /** 三档归因。 */
  attribution: SpecDriftAttribution;
  /** 佐证提交（`committed` 档才有）—— 短哈希 + 提交时刻 + 标题。 */
  commits: { hash: string; at: string; subject: string }[];
  /** 工作区有没有未提交改动。 */
  dirty: boolean;
}

/**
 * 规格漂移归因。
 *
 * @param specPath    规格文件路径（相对仓库根）
 * @param frozenAt    冻结时刻（ISO）—— 提交要比它**晚**才算「冻结后改的」
 * @param repoRoot    仓库根 —— git 命令在这儿跑
 */
export function attributeSpecDrift(
  specPath: string,
  frozenAt: string | null | undefined,
  repoRoot: string,
): SpecDriftEvidence {
  const empty: SpecDriftEvidence = { attribution: 'unknown', commits: [], dirty: false };

  if (!specPath) return empty;

  const frozenMs = frozenAt ? Date.parse(frozenAt) : Number.NaN;
  const haveFreeze = Number.isFinite(frozenMs);

  // ── 工作区有没有未提交改动 ─────────────────────────────────────────
  //
  // 「有未提交改动」= 今天的内容**不在任何提交里** = 没人评审过。
  let dirty = false;
  try {
    dirty =
      execFileSync('git', ['status', '--porcelain', '--', specPath], {
        encoding: 'utf-8',
        cwd: repoRoot,
        timeout: 10000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim().length > 0;
  } catch {
    // 不是 git 仓库 / git 不可用 —— 归因落到 unknown
    return empty;
  }

  // ── 冻结之后有提交动过它吗 ─────────────────────────────────────────
  let raw: string;
  try {
    raw = execFileSync('git', ['log', '--format=%H%x09%cI%x09%s', '--', specPath], {
      encoding: 'utf-8',
      cwd: repoRoot,
      timeout: 10000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return { attribution: dirty ? 'uncommitted' : 'unknown', commits: [], dirty };
  }

  const commits = raw
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [hash = '', at = '', ...rest] = line.split('\t');
      return { hash, at, subject: rest.join('\t') };
    })
    // 严格晚于冻结时刻 —— 冻结**当时**那次提交不算（它冻结的就是那个内容）
    .filter((c) => !haveFreeze || Date.parse(c.at) > frozenMs)
    .map((c) => ({ hash: c.hash.slice(0, 7), at: c.at, subject: c.subject }));

  if (commits.length > 0) {
    return { attribution: 'committed', commits, dirty };
  }
  if (dirty) {
    return { attribution: 'uncommitted', commits: [], dirty };
  }
  return { attribution: 'unknown', commits: [], dirty };
}

/**
 * 把归因写成人话。
 *
 * 归因改变的是「人去查什么」：
 *   - `committed`   → 去查那个提交（**改了什么、谁改的、为什么改**，都在提交里）
 *   - `uncommitted` → 工作区里有没提交的东西 —— 没人评审过
 *   - `unknown`     → **基线不可信** —— 冻结时钉的可能不是这份文件
 */
export function describeSpecDrift(evidence: SpecDriftEvidence): string {
  switch (evidence.attribution) {
    case 'committed': {
      const list = evidence.commits
        .slice(0, 3)
        .map((c) => `${c.hash} (${c.at})`)
        .join(', ');
      const more = evidence.commits.length > 3 ? ` 等 ${evidence.commits.length} 个提交` : '';
      return `规格在冻结后被提交改过（有据可查）：${list}${more}`;
    }
    case 'uncommitted':
      return '规格在工作区有**未提交**改动 —— 今天的规格不在任何提交里，没人评审过';
    case 'unknown':
      return '规格与冻结时的哈希对不上，但**查不到**任何改动记录 —— 冻结时钉的基线可能本身就不对';
  }
}
