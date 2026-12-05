// 合并的**结构化输出** —— 让驾驶舱能解析结果，而不是解析人话
//
// ADR-147 决策十二：merge / ship 走「拉起 CLI 进程」这条路
// （ADR-086 的 `run` 就是这么做的）。但 ADR-086 那条路是**解析人话**
// （正则捞 task id）—— 那是权宜之计，本 ADR 不复制它。
//
// 原因：人话是**给人看**的，改文案是常事。
// 驾驶舱若靠正则捞「✅ Merge complete (2 phases, 3 slices)」，
// 那 CLI 改一次措辞，驾驶舱就瞎了 —— 而且是**静默**瞎了
// （捞不到就当没合，于是待办里那一条永远在）。
//
// 所以这里给出**稳定的数据契约**：
//   · `--json` 时，所有人话**收进** `messages` 数组（不丢信息）
//   · 结论放在**具名字段**里（`ok` / `merged` / `conflicts` / `targetBranch`）
//
// C3：判定仍确定性 —— 这里只改**怎么呈现**，不改**怎么判**。

import type { MergeRefusal } from '../../core/merge/refusal.js';

/** 结构化输出的收集器。 */
export interface MergeOutput {
  /** 人话（正常路径直接打印；JSON 路径收进 messages） */
  say(text: string): void;
  /** 人话错误（同上） */
  err(text: string): void;
  /** 结论 —— JSON 路径下这是顶层字段 */
  result: MergeResult;
}

/** 合并的结构化结论。 */
export interface MergeResult {
  /** 成功了吗 */
  ok: boolean;
  /** 阶段数 */
  phases: number;
  /** 合进去了哪些切片 */
  merged: string[];
  /** 冲突详情 */
  conflicts: Array<{ sliceId: string; files: string[]; message: string }>;
  /** 中止原因（工作区脏 / 冲突） */
  abortReason: string | null;
  /** 合并目标分支；null = 主仓当前分支 */
  targetBranch: string | null;
  /** 合并目标的标识（`main` 或 `version/<label>`） */
  targetLabel: string | null;
  /** 计划里的切片 */
  slices: string[];
  /** 合并策略 */
  strategy: string | null;
  /** 走空操作合并的切片（产物已在目标分支，ADR-071） */
  noopSlices: string[];
  /** 合并计划（`--json` 时给出 —— 驾驶舱的预览要它） */
  plan?: unknown;
  /** 这是**预览**还是**执行**（ADR-147 决策二） */
  preview: boolean;
  /** 失败时的原因（人话） */
  error: string | null;
  /**
   * 成功时的说明（人话）。
   *
   * **为什么 `error` 与 `reason` 要分开**：
   * `error` 是**失败**时的一句话摘要，`reason` 是**成功**时的一句话摘要。
   * 合成一个字段就要靠「有没有值」去猜是成是败 —— 而驾驶舱
   * （`api.ts` 的 `stashBlocking`）读的正是 `data.reason`：
   * 那边**已经在读** `reason` 了，CLI 不给这个字段，
   * 驾驶舱就永远只能显示兜底文案。
   *
   * **为什么不复用 `messages`**：`messages` 是**流水**（多条），
   * 而 `reason` 是**结论**（一条）—— 一个给眼睛扫，一个给程序取。
   */
  reason: string | null;
  /** 人话流水（JSON 模式下这里才有） */
  messages: string[];
  /**
   * 逐片的拒绝原因（ADR-158）。
   *
   * **为什么是数组而不是把码塞进 `error`**：`error` 是自由文本 ——
   * 塞进码就等于**让人去解析字符串**，那正是 ADR-147 决策十二要消除的东西。
   *
   * **为什么 `error` 保留**：它是**人话摘要**（第一行），给人看的；
   * `refusals` 才是给机器看的。两者并存不矛盾 —— 一个是给眼睛的，一个是给代码的。
   */
  refusals: MergeRefusal[];
  /**
   * 暂存了哪些路径（`zelto merge stash`）。
   *
   * **为什么单独列出来而不是塞进 `merged`**：
   * 暂存**不是**合并 —— 它没把任何切片合进任何分支。
   * 混进 `merged` 会让驾驶舱显示「已合入：xxx」，那是**假的**。
   */
  stashed: string[];
  /**
   * 留下了哪些未跟踪文件（`zelto merge stash`）。
   *
   * 未跟踪文件**不暂存** —— 暂存等于把人写的东西从工作区拿走。
   * 这里报出来，让人自己决定（删 / 提交 / 改名）。
   */
  leftUntracked: string[];
}

/**
 * 造一个输出收集器。
 *
 * @param asJson JSON 模式 —— 人话不直接打印，收进 `messages`。
 * @param print 人话模式的打印函数（默认 `console.log`）。
 */
export function createMergeOutput(
  asJson: boolean,
  print: (text: string) => void = (t) => console.log(t),
  printErr: (text: string) => void = (t) => console.error(t),
): MergeOutput {
  const result: MergeResult = {
    ok: false,
    phases: 0,
    merged: [],
    conflicts: [],
    abortReason: null,
    targetBranch: null,
    targetLabel: null,
    slices: [],
    strategy: null,
    noopSlices: [],
    preview: false,
    error: null,
    reason: null,
    messages: [],
    refusals: [],
    stashed: [],
    leftUntracked: [],
  };

  return {
    say(text: string) {
      result.messages.push(text);
      if (!asJson) print(text);
    },
    err(text: string) {
      result.messages.push(text);
      if (!asJson) printErr(text);
    },
    result,
  };
}

/** 把结构化结论打成 JSON —— **只打这一份**，别让人话混进来。 */
export function printMergeJson(result: MergeResult): void {
  console.log(JSON.stringify(result, null, 2));
}
