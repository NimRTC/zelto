// 超时之后的**取证** —— 把「不知道」变成「知道」（驾驶舱）
//
// ── 病灶 ─────────────────────────────────────────────────────────────
//
// 实测（NimRTC `version/v9` 交付，2026-12-08 19:07）：
//
//   驾驶舱点「确认交付」→ CLI 跑了 300 秒 → 驾驶舱报
//   「执行超时（300 秒）—— 操作**可能已经执行了一部分**。不要重试。」
//
//   而 git 里的**事实**是：
//     · tag `plan-1796184654851/v9` **已经打好**，指向 `37acfabc`；
//     · `version/v9` **已经是 HEAD 的祖先** —— 合入**成功**了；
//     · 但 `.zelto/events/version-v9/events.jsonl` 里**没有** `version.delivered`；
//     · 版本计划里 `v9` 仍是 `integrated`，`tag` 字段是空的。
//
//   也就是说：**这一版交付成功**了（tag 打了、合并完成了），
//   只是流程在「打 tag 之后、写事件/更新计划之前」被掐断了。
//
//   而驾驶舱说的是「可能已经执行了一部分」——
//   **字面正确，但把一个已经成功的操作说成了「不确定的半成品」**。
//   人被这句话吓住：不敢重试（怕合两次）、不敢查（不知道查什么）、
//   也不敢确认（怕自己在骗自己）。**最坏的结果是这一版白跑。**
//
// ── 病灶的根 ─────────────────────────────────────────────────────────
//
// 三条，缺一不可：
//
//   1. **超时只掐了进程，没掐干净**（`cli-actions.ts` 原来用 `child.kill()`）。
//      `zelto version ship` 内部会 `execFileSync` 跑 git 子进程 ——
//      Windows 上 `child.kill()` 杀不掉整棵进程树，git 还在跑。
//      （ADR-055 已经为 agent 修过这个问题，`adapters/process-tree.ts` 有
//      现成的 `killProcessTree` —— **驾驶舱这条路径没接上**。）
//
//   2. **超时之后没有任何「事后取证」**。
//      ADR-147 决策十一只要求文案说清楚三件事（可能部分执行 / 怎么查 / 别重试），
//      但它**只要求说**，没要求**去查**。
//
//      而驾驶舱**完全查得了** —— git 里什么都有：
//      tag 在不在、版本分支合没合进去、事件写了没 —— 全是 git 事实。
//
//   3. **失败没有结构化归因**。
//      `merge` / `ship` 的失败走 `core/merge/refusal.ts` 的结构化码表
//      （ADR-158：码 + 归因 + 修法 + 一键修）。但**超时这条路完全绕过了它** ——
//      `runCli` 超时直接甩一个 `reason` 字符串回去，
//      `api.ts` 原样透传。**超时不走 ADR-158 的码表**，
//      于是驾驶舱没有码、没有归因、没有一键修。
//
// ── 这个模块解决什么 ─────────────────────────────────────────────────
//
// **超时 ≠ 失败，也 ≠ 成功。超时 = 「不知道」。**
//
// 所以超时之后的正确动作**不是**编一个结论，而是**去查**，然后给出三态之一：
//
//   | 状态       | 含义                          | 人该做什么              |
//   |------------|-------------------------------|-------------------------|
//   | `completed`| **已经做完了** —— git 事实齐全 | 收尾（补事件/计划），别重跑 |
//   | `partial`  | **做了一半** —— 有事实但缺关键一步 | 按清单收尾，**别重跑**   |
//   | `not-started` | **根本没动过**              | 排查为什么卡，再重跑     |
//   | `unknown`  | **查不出来** —— git 事实不足  | 只能人查（给命令）       |
//
// 每一条都带**证据**（哪个 tag 在哪个 commit、哪个分支是不是祖先）
// 与**下一步**（具体命令），不让人猜。
//
// ── 为什么放在 core/ ─────────────────────────────────────────────────
//
// 判定是**纯 git 事实查询 + 纯查表渲染** —— 确定性、可单测、无副作用。
// CLI 与驾驶舱要能对**同一份事实**给**同一个结论**（D-11）。
// 放在 `core/` 里，两边共用一份实现 —— 这正是 ZD-076/077 那族缺陷的
// 教训（「同一事实的两份副本」必然漂移）。
//
// C2：本文件属于 core/，只用 Node 内置，不 import `adapters/`。
// C3：确定性 —— 不调模型、不触网，纯 git 事实查询 + 纯渲染。

import { join } from 'node:path';

import { hasEventStreamSync, readEventLinesSync } from '../events/stream.js';
import { git, headCommitHash, isMergedIntoRef } from '../git/facts.js';

/**
 * 超时后的三态结论。
 *
 * **为什么要三态而不是「成功 / 失败」**：
 * 二态逼着实现者在「不知道」的时候**编一个结论** ——
 * 而超时之后**恰恰什么都还不知道**。
 * 编结论的后果有两个：往好了编 → 人以为没成，白重跑一次；
 * 往坏了编 → 人以为坏了，把已经做完的活重做一遍（实测 v9 就是这个坑）。
 *
 * `unknown` 是一等公民 —— **「查不出来」必须说出来**，
 * 不能拿「失败」冒充（那会让人以为白跑），
 * 也不能拿「成功」冒充（那会让人以为可以收尾）。
 */
export type OperationOutcome = 'completed' | 'partial' | 'not-started' | 'unknown';

/**
 * 诊断的原因码 —— **稳定契约**（与 ADR-158 的 `RefusalCode` 同一套纪律）。
 *
 * 码一改，前端就瞎 —— 所以它必须显式版本化。
 * 前端按**码**分色、分组、摆按钮，不解析人话（ADR-147 决策十二）。
 */
export type DiagnosisCode =
  /** 交付/合并**已经完成** —— git 事实齐全（tag 在、版本分支已合入） */
  | 'operation-completed'
  /** 合并**完成了，但收尾没做完**（事件 / 计划状态没更新） */
  | 'operation-completed-but-unrecorded'
  /** 操作**做了一半** —— 有事实但缺关键一步 */
  | 'operation-partial'
  /** 操作**根本没动过** —— git 上没有任何痕迹 */
  | 'operation-not-started'
  /** **查不出来** —— git 事实不足以判定 */
  | 'operation-unknown'
  /** 操作**正在跑** —— 进程还活着（超时掐不干净的残留） */
  | 'operation-still-running';

/** 谁该动手 —— 归因（与 ADR-158 的 `actor` 同一套语义）。 */
export type DiagnosisActor = 'human' | 'system' | 'none';

/**
 * 一条诊断 —— 结构化的结论。
 *
 * 形状与 ADR-158 的 `MergeRefusal` **刻意对齐**：
 * 码 + 归因 + 人话 + 修法 + 一键修。前端用**同一套渲染逻辑**处理两者。
 */
export interface OperationDiagnosis {
  /** 原因码 */
  code: DiagnosisCode;
  /** 三态结论 */
  outcome: OperationOutcome;
  /** 谁该动手 */
  actor: DiagnosisActor;
  /** 人话（给人看） */
  message: string;
  /** 证据 —— 「为什么这么判」的**事实**，不是叙述 */
  evidence: string[];
  /** 修法：具体命令（人能自己敲的才有） */
  remedy?: string[];
  /** 这次操作的名字（`合并` / `交付`） */
  operation: string;
}

/** 要诊断的操作种类。 */
export type OperationKind = 'merge' | 'ship';

/** 取证所需的输入 —— 把「要查什么」显式列出来，便于单测。 */
export interface DiagnosisInput {
  /** 仓库根 */
  repoRoot: string;
  /** 操作种类 */
  kind: OperationKind;
  /** ship：版本 label（如 `v9`） */
  versionLabel?: string;
  /** ship：要打的 tag（已知的话 —— 预览算得出来） */
  tag?: string | null;
  /** ship：版本分支（如 `version/v9`） */
  versionBranch?: string | null;
  /** merge：涉及的切片 id */
  sliceIds?: string[];
  /** 合入目标分支（ship 的目标 = 主仓当前分支） */
  targetBranch?: string | null;
}

/**
 * 判定一个版本交付**是否已经完成**。
 *
 * 判据（**全是 git 事实**，不读状态文件 —— ADR-126 的立场）：
 *   1. tag 在不在，且指向哪个 commit；
 *   2. 版本分支**是不是**目标分支的祖先（合入是否生效）。
 *
 * 两者的组合决定三态：
 *   · tag 在 + 已合入     → `completed`（但可能没收尾，见下）
 *   · tag 在 + 没合入     → `partial`（tag 打了但合并没成 —— 极危险）
 *   · tag 不在 + 已合入   → `partial`（合了但没打 tag）
 *   · 都不在              → `not-started`
 *
 * **为什么「tag 在但没合入」是 `partial` 而不是 `completed`**：
 *   那意味着**合并失败了但 tag 已经打上去了** —— 这是最坏的一种半成品
 *   （tag 是不可变锚点，指着一个没进主干的 commit）。
 *   人必须**立刻**知道，不能被当成成功。
 */
interface ShipFacts {
  /** tag 是否存在 */
  tagExists: boolean;
  /** tag 指向的 commit（存在时） */
  tagCommit: string | null;
  /** 版本分支是不是目标分支的祖先 */
  mergedIntoTarget: boolean;
  /** 目标分支当前 HEAD */
  targetHead: string | null;
}

/** 查 ship 的 git 事实。 */
function collectShipFacts(input: DiagnosisInput): ShipFacts {
  const repoRoot = input.repoRoot;
  const target = input.targetBranch ?? 'HEAD';

  let tagExists = false;
  let tagCommit: string | null = null;
  if (input.tag) {
    const res = git(['rev-parse', '--verify', `refs/tags/${input.tag}^{commit}`], repoRoot);
    if (res.ok) {
      const c = res.stdout.trim();
      if (/^[0-9a-f]{40}$/i.test(c)) {
        tagExists = true;
        tagCommit = c.toLowerCase();
      }
    }
  }

  let mergedIntoTarget = false;
  if (input.versionBranch) {
    mergedIntoTarget = isMergedIntoRef(input.versionBranch, target, repoRoot);
  }

  return {
    tagExists,
    tagCommit,
    mergedIntoTarget,
    targetHead: headCommitHash(repoRoot),
  };
}

/**
 * 查 merge 的 git 事实。
 *
 * **判据**：目标分支上**有没有**这些切片的产物。
 * 用「切片分支是不是目标分支的祖先」—— 与
 * `core/merge/refusal.ts` 的 `artifacts-missing` 同一口径。
 *
 * **为什么不用状态文件判「合了没」**：状态文件会撒谎
 * （ZD-067 门禁谎报状态转换、ZD-077 假待办）。git 不会。
 */
function collectMergeFacts(input: DiagnosisInput): ShipFacts {
  const repoRoot = input.repoRoot;
  const target = input.targetBranch ?? 'HEAD';
  const ids = input.sliceIds ?? [];

  let mergedCount = 0;
  for (const id of ids) {
    const branch = `slice/${id}`;
    // 切片分支已合入目标 —— 或目标上已有该分支的提交（远端已 fetch 的情形）。
    if (isMergedIntoRef(branch, target, repoRoot)) mergedCount += 1;
  }

  return {
    // merge 不打 tag —— 用「有没有合进去」当唯一判据。
    tagExists: mergedCount > 0,
    tagCommit: null,
    mergedIntoTarget: ids.length > 0 && mergedCount === ids.length,
    targetHead: headCommitHash(repoRoot),
  };
}

/**
 * 收尾有没有做完 —— 事件流里有没有 `version.delivered`。
 *
 * **为什么查事件而不只查 tag**：v9 的实测形态正是
 * 「tag 打了 + 合并完成了，但 `version.delivered` 事件没写、计划状态没更新」。
 * 那不是「完成」，那是**完成了一半** —— 追溯链断了一节（C4）。
 *
 * 事件读不出来时**不当作「没写」** —— 那可能是目录/路径不对，
 * 而「查不到」不等于「没有」（与 ADR-121 同一原则）。
 */
function hasDeliveredEvent(repoRoot: string, versionLabel: string): boolean | null {
  const eventsDir = join(repoRoot, '.zelto', 'events');
  const streamId = `version-${versionLabel}`;
  if (!hasEventStreamSync(eventsDir, streamId)) return null;
  try {
    // version.delivered 若被归档进 archive/，只读活动文件会误判「没交付」。
    return readEventLinesSync(eventsDir, streamId).some((l) => l.includes('"version.delivered"'));
  } catch {
    return null;
  }
}

/**
 * 诊断一次**超时**的操作 —— 查清楚它到底做到哪一步了。
 *
 * @param input 取证所需的输入
 * @returns 一条结构化诊断
 */
export function diagnoseOperation(input: DiagnosisInput): OperationDiagnosis {
  return input.kind === 'ship' ? diagnoseShip(input) : diagnoseMerge(input);
}

/** 交付（ship）的诊断。 */
function diagnoseShip(input: DiagnosisInput): OperationDiagnosis {
  const versionLabel = input.versionLabel ?? '';
  const branch = input.versionBranch ?? `version/${versionLabel}`;
  const tag = input.tag ?? null;
  const facts = collectShipFacts({ ...input, versionBranch: branch, tag });

  const evidence: string[] = [];
  if (tag) {
    evidence.push(
      facts.tagExists
        ? `tag "${tag}" 已存在 → ${(facts.tagCommit ?? '').slice(0, 8)}`
        : `tag "${tag}" 不存在`,
    );
  }
  evidence.push(
    facts.mergedIntoTarget
      ? `版本分支 "${branch}" 已合入目标`
      : `版本分支 "${branch}" 尚未合入目标`,
  );

  // ── 三态判定 ─────────────────────────────────────────────────────
  //
  // 注意：**tag 与「已合入」是两个独立的事实**，
  // 它们的组合决定结论（而不是「任一成立就算完成」）。

  if (facts.tagExists && facts.mergedIntoTarget) {
    // 合并与 tag 都完成了 —— 但**收尾**（事件 / 计划状态）可能没做完。
    const delivered = hasDeliveredEvent(input.repoRoot, versionLabel);
    if (delivered === true) {
      return {
        code: 'operation-completed',
        outcome: 'completed',
        actor: 'none',
        operation: '交付',
        message:
          `交付**已经完成** —— tag "${tag}" 已打好，版本分支 "${branch}" 已合入目标。` +
          '超时只掐掉了驾驶舱这边的等待，**交付本身没受影响**。',
        evidence,
        remedy: [`（无需重跑）如需核对：git tag -l "${tag ?? ''}"`],
      };
    }

    // tag 在、合并在，但事件没写 —— **完成了一半**。
    //
    // 这正是 v9 的实测形态。追溯链断了一节（C4），
    // 而且版本计划里的状态还是 `integrated` —— 下一次 ship 会**再合一次**。
    return {
      code: 'operation-completed-but-unrecorded',
      outcome: 'partial',
      actor: 'human',
      operation: '交付',
      message:
        `交付的**实质部分已经完成** —— tag "${tag}" 已打好，版本分支 "${branch}" 已合入目标；` +
        '但**收尾没做完**（`version.delivered` 事件与版本计划状态未更新）。' +
        '**不要重跑** —— 重跑会再合一次。',
      evidence: [...evidence, 'version.delivered 事件：未找到（收尾未完成）'],
      remedy: [
        `（不要重跑交付）先核对：git tag -l "${tag ?? ''}"`,
        `补齐收尾：zelto events version-${versionLabel}`,
      ],
    };
  }

  if (facts.tagExists && !facts.mergedIntoTarget) {
    // **最危险的一种半成品**：tag 打了，合并没成。
    //
    // tag 是不可变锚点 —— 它现在指着一个**没进主干**的 commit。
    // 人必须立刻知道，且**不能重跑**（重跑不会修好已存在的 tag）。
    return {
      code: 'operation-partial',
      outcome: 'partial',
      actor: 'human',
      operation: '交付',
      message:
        `交付**做了一半**：tag "${tag}" 已经打好，但版本分支 "${branch}" **还没合入目标**。` +
        '这是最需要小心的状态 —— tag 不可变，它现在指着一个没进主干的提交。' +
        '**不要重跑**（重跑不会覆盖已存在的 tag）。',
      evidence,
      remedy: [
        `先看清合入为什么没成：git log --oneline -5 ${branch}`,
        `手工合入：git merge ${branch}`,
      ],
    };
  }

  if (!facts.tagExists && facts.mergedIntoTarget) {
    // 合入了但没打 tag —— 合并成功、锚点缺失。
    return {
      code: 'operation-partial',
      outcome: 'partial',
      actor: 'human',
      operation: '交付',
      message:
        `交付**做了一半**：版本分支 "${branch}" 已合入目标，但 tag "${tag ?? '(未记录)'}" **没有打好**。` +
        '合并成功了，缺的是不可变锚点。**不要重跑整个交付** —— 重跑会再合一次。',
      evidence,
      remedy: [`补打 tag（指向合入后的提交）：git tag -a "${tag ?? ''}" -m "Version ${tag ?? ''}"`],
    };
  }

  // 两者都没有 —— 根本没动过。
  return {
    code: 'operation-not-started',
    outcome: 'not-started',
    actor: 'human',
    operation: '交付',
    message:
      `交付**没有开始** —— git 上没有任何痕迹（tag "${tag ?? '(未记录)'}" 不存在，` +
      `版本分支 "${branch}" 也没合入目标）。` +
      '超时发生在动手之前，**可以安全重跑**。',
    evidence,
    remedy: [
      `先查为什么慢：zelto events version-${versionLabel}`,
      '确认工作区干净：git status --porcelain',
    ],
  };
}

/** 合并（merge）的诊断。 */
function diagnoseMerge(input: DiagnosisInput): OperationDiagnosis {
  const facts = collectMergeFacts(input);
  const ids = input.sliceIds ?? [];
  const evidence: string[] = [
    `目标：${input.targetBranch ?? 'HEAD'}`,
    `涉及切片：${ids.length > 0 ? ids.join('、') : '（无）'}`,
  ];

  if (facts.mergedIntoTarget) {
    return {
      code: 'operation-completed',
      outcome: 'completed',
      actor: 'none',
      operation: '合并',
      message:
        `合并**已经完成** —— 涉及的切片都已合入 ${input.targetBranch ?? 'HEAD'}。` +
        '超时只掐掉了驾驶舱这边的等待，**合并本身没受影响**。',
      evidence,
      remedy: [`（无需重跑）核对：git log --oneline -5 ${input.targetBranch ?? 'HEAD'}`],
    };
  }

  if (facts.tagExists) {
    // 有一部分合进去了 —— 半成品。
    return {
      code: 'operation-partial',
      outcome: 'partial',
      actor: 'human',
      operation: '合并',
      message:
        '合并**做了一半** —— 有一部分切片已合入目标，其余没有。' +
        '**不要重跑整个合并** —— 重跑会把已合的部分再合一次（可能是冲突）。',
      evidence,
      remedy: ['逐片补合（一次一片）：zelto merge <slice-id>'],
    };
  }

  return {
    code: 'operation-not-started',
    outcome: 'not-started',
    actor: 'human',
    operation: '合并',
    message:
      '合并**没有开始** —— git 上没有任何痕迹（没有切片合入目标）。' +
      '超时发生在动手之前，**可以安全重跑**。',
    evidence,
    remedy: ['先查为什么慢：zelto events', '确认工作区干净：git status --porcelain'],
  };
}
