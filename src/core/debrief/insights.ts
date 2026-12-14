// 8 类归因判据（ADR-175 §4）—— **纯函数**，不做 IO
//
// C3: 只读入参、纯计算，不调模型、不触网、不读时钟
// C2: core/ 内，只依赖 Node 内置
//
// ── 阈值是怎么定下来的（这一段别删）────────────────────────────────
//
// ADR-175 §4.3 的纪律：**判据的区分度要先量，不能先写。**
// 初稿的 `gate-slow` 判据是「某命令累计耗时 > 门禁总时长 50%」，
// 在本仓 44/51 次门禁上恒真（p50 = 98%，因为门禁几乎总是
// 「一条慢 test + 几条快 lint/build」）—— 一条每次都命中的判据
// 产出的不是洞察，是噪声。
//
// 所以全部 8 条判据都在本仓 244 片 / 15356 条事件上实跑过一遍，
// 下表是收紧后的命中数（可复现，见 `tests/debrief-insights.test.ts`）：
//
//   gate-slow              3 次      （p90×1.5，样本 ≥5）
//   retry-wasted           0 片      （57 次失败门禁里只有 5 次带失败清单）
//   repeat-question        9 片      （同类停机 ≥2）
//   review-loop            0 片      （全仓只有 1 条退回事件）
//   gate-flaky             1 片      （同运行代内翻转 ≥2 次 —— 放宽到 ≥1 会命中 14 片）
//   churn-writeset         6 片      （同一路径被放行写入 ≥5 次）
//   scope-creep            1 片
//   unverified-acceptance  11 片     （**必须叠加「盘上确有验收目录」**：
//                                      不叠加会命中 58 片，因为老门禁事件
//                                      没有 acceptance 字段，那是「没记」不是「没跑」）
//
// 这些数字就是对「不许为了让它有输出而放宽阈值」这句话的执行记录。

import { createHash } from 'node:crypto';
import {
  commandDurationHistory,
  type DebriefFacts,
  durationHistoryKey,
  percentile90,
} from './facts.js';
import type { Insight } from './types.js';

/** 单次耗时超过该命令**自身历史 p90** 的多少倍算慢（ADR-175 D12）。 */
export const GATE_SLOW_P90_FACTOR = 1.5;

/** 该命令历史样本少于这个数就**不判** —— 「测不到就不判定」。 */
export const GATE_SLOW_MIN_SAMPLES = 5;

/** 同一命令在**同一次运行代**内翻转这么多次才算门禁抖动。 */
export const GATE_FLAKY_MIN_FLIPS = 2;

/** 同一片内同一路径被放行写入这么多次才算白写。 */
export const CHURN_MIN_WRITES = 5;

/** 同一片内同类停机达到这个次数才算反复卡住。 */
export const REPEAT_MIN_STALLS = 2;

/** 同一片被退回达到这个次数才算评审来回。 */
export const REVIEW_MIN_ROUNDS = 2;

/** 证据样例的上限（草稿是给人看的，不是给机器吃的）。 */
const SAMPLE_LIMIT = 5;

/**
 * 判据需要的**切片侧事实**（不在事件流里，得由调用方读出来）。
 *
 * 单独传而不在判据里读文件：`insights.ts` 必须是纯函数，
 * 否则「同样输入同输出」这条（ADR-175 §8 验收标准 1）就没法单测。
 */
export interface SliceSideFacts {
  /** `tests/acceptance/<id>/` 在盘上存不存在 */
  hasAcceptanceDir: boolean;
  /** 切片状态（`completed` / `abandoned` 的片子不报「还能改」类建议） */
  state: string;
}

/** 一次判据计算的完整入参。 */
export interface InsightInput {
  /**
   * 摊平后的事实 —— **全量**（不含 scope 过滤）。
   *
   * 为什么是全量：`gate-slow` 的基线是「该命令的跨切片历史」（ADR-175 D12）。
   * 只喂 scope 内的事实时，scope 只选出一片就必然凑不到 ≥ 5 条样本，
   * 判据会**静默失效** —— 这是 2026-12-12 实测抓到的真缺陷：
   * 同一条 `lint` 慢 4.1s，按切片 scope 跑判得出 2 条 `gate-slow`，
   * 按含该切片的计划 scope 跑却是 0 条（计划内其它片没跑过 `lint` 几次）。
   *
   * 过滤由本函数内的 `sliceIds` 负责 —— 见 `filterFacts`。
   * 这样「算基线用全量、选证据用 scope」两件事不会再次混在一起。
   */
  facts: DebriefFacts;
  /** 参与本次复盘的切片 id（scope 决定的集合） */
  sliceIds: string[];
  /** 切片侧事实（键是切片 id） */
  sliceFacts: Map<string, SliceSideFacts>;
}

/** 判据的产物：建议 + 「判不了」的说明。 */
export interface InsightResult {
  insights: Insight[];
  advisories: string[];
}

/**
 * 跑全部 8 条判据。
 *
 * **没命中就一条不给** —— 空报告是合法结果，不许凑数（ADR-175 §4 末）。
 */
export function computeInsights(input: InsightInput): InsightResult {
  const inScope = new Set(input.sliceIds);
  // 基线必须用**全量**事实算（见 gateSlow 的注释）：
  // scope 只选出一片时，片内样本几乎必然 < 5，用它当基线等于永不判定。
  // 过滤只用来"选证据"，不用来"算基线" —— 这两件事混了就会静默失效。
  //
  // 调用方必须传**全量**事实（`InsightInput.facts` 的注释说明了为什么）：
  // 若传进来的已是 scope 内子集，这里的 `commandDurationHistory` 就是
  // scope 内历史 —— 判据不会报错，只会悄悄不命中。
  const history = commandDurationHistory(input.facts);
  const facts = filterFacts(input.facts, inScope);

  const insights: Insight[] = [];
  const advisories: string[] = [];

  insights.push(...gateSlow(facts, history));
  insights.push(...gateFlaky(facts));
  const retry = retryWasted(facts);
  insights.push(...retry.insights);
  advisories.push(...retry.advisories);
  insights.push(...repeatQuestion(facts));
  insights.push(...reviewLoop(facts));
  insights.push(...churnWriteset(facts));
  insights.push(...scopeCreep(facts));
  insights.push(...unverifiedAcceptance(facts, input.sliceFacts));

  return { insights: sortInsights(insights), advisories: sortStrings(advisories) };
}

// ─── 判据 1：gate-slow ─────────────────────────────────────────────────

/**
 * 单次耗时 > 该命令**自身历史 p90 × 1.5**，且历史样本 ≥ 5。
 *
 * 为什么是「自身历史」而不是「占门禁总时长」：见文件头的实测。
 * 基线取**跨切片**的历史（同一台机器、同一套命令），
 * 不是只在本 scope 内比 —— scope 只选出一片时，片内样本几乎必然 < 5。
 *
 * ── 「历史」必须**不含本次**（2026-12-12 实测修正）───────────────
 *
 * 初版把本次也算了进去，于是「单片一片、样本少」的情形下自证清白：
 * 一条 1000ms 的历史 ×8 加一次 40000ms，p90 取最近秩正好落到 40000，
 * 阈值变成 60000 —— 那次异常永远不会被报出来。
 * 冒烟测试（`tests/debrief-insights.test.ts`）第一轮就撞上了它。
 *
 * 所以基线先**减掉本次观测**再算 p90：判据问的是「这一次与它之前比」。
 * 代价是历史只剩本次一条时不判（`GATE_SLOW_MIN_SAMPLES`）—— 那是对的，
 * 「测不到就不判定」。
 */
function gateSlow(facts: DebriefFacts, history: Map<string, number[]>): Insight[] {
  const out: Insight[] = [];

  for (const run of facts.gateRuns) {
    for (const c of run.commands) {
      if (c.durationMs === null) continue;
      // 基线只取**同口径**样本：串行与并发耗时不可比（见 durationHistoryKey）。
      const samples = history.get(durationHistoryKey(c.command, c.gateMode)) ?? [];
      if (samples.length === 0) continue;
      // 减掉**本次**这一条（值相等时去掉一个出现）—— 基线是「本次之前」。
      const baseline = removeOnce(samples, c.durationMs);
      if (baseline.length < GATE_SLOW_MIN_SAMPLES) continue;
      const p90 = percentile90(baseline);
      if (p90 === null || p90 <= 0) continue;
      const threshold = p90 * GATE_SLOW_P90_FACTOR;
      if (c.durationMs <= threshold) continue;

      out.push({
        id: insightId('gate-slow', `${run.sliceId}|${c.command}|${Math.round(c.durationMs)}`),
        title: `\`${c.command}\` 这次跑了 ${formatMs(c.durationMs)}，是该命令常态（p90 ${formatMs(p90)}）的 ${(
          c.durationMs / p90
        ).toFixed(1)} 倍`,
        kind: 'gate-slow',
        sliceId: run.sliceId,
        evidence: [
          {
            source: 'gate.result',
            count: 1,
            ...(run.ts ? { window: { from: run.ts, to: run.ts } } : {}),
            sample: [
              `${run.sliceId} · ${c.command} · ${Math.round(c.durationMs)}ms`,
              `该命令历史 p90 = ${Math.round(p90)}ms（样本 ${baseline.length} 次，不含本次）`,
            ],
          },
        ],
        target: 'pending-hint',
        proposal:
          `这条命令的历史 p90 是 ${formatMs(p90)}（样本 ${baseline.length} 次），本次 ${formatMs(
            c.durationMs,
          )} 明显偏离常态。\n` +
          `值得先查的是「这一次为什么慢」，而不是调大超时：缓存/构建产物/网络依赖/环境差异。\n` +
          `如果确认是常态（项目确实变大了），把它作为基线更新，而不是每次都当异常。`,
      });
    }
  }

  return out;
}

/**
 * 从一组数值里去掉**一个**等于 `value` 的出现（找不到就原样返回副本）。
 *
 * 为什么是「去掉一个」而不是「全去掉」：同一命令跑出同一个耗时不罕见
 * （缓存命中时几乎逐次相同）。全去掉会把那批样本一起抹掉 ——
 * 基线应当只排除「本次观测」这一条，不是排除它那个值。
 */
function removeOnce(values: number[], value: number): number[] {
  const out = [...values];
  const idx = out.indexOf(value);
  if (idx >= 0) out.splice(idx, 1);
  return out;
}

// ─── 判据 2：gate-flaky ────────────────────────────────────────────────

/**
 * 同一命令在**同一次运行代**内既通过又失败，且翻转 ≥ 2 次。
 *
 * 为什么必须限定「同一次运行代」：跨运行的 过→败 是正常返工
 * （改了代码），不是抖动。加上代际号之后命中从 14 片降到 1 片 ——
 * 那 13 片都是「agent 改完代码重跑」，不是门禁不稳定。
 *
 * 为什么要求 ≥ 2 次翻转：一次翻转等价于「改完再跑」，
 * 两次以上意味着**中间没有有效改动**也变了结论 —— 那才是抖动。
 */
function gateFlaky(facts: DebriefFacts): Insight[] {
  const bySlice = groupBy(facts.gateRuns, (r) => r.sliceId);
  const out: Insight[] = [];

  for (const [sliceId, runs] of bySlice) {
    // command → runGeneration → 历次 passed
    const seen = new Map<string, Map<number, boolean[]>>();
    for (const run of runs) {
      for (const c of run.commands) {
        let gens = seen.get(c.command);
        if (!gens) {
          gens = new Map();
          seen.set(c.command, gens);
        }
        const list = gens.get(run.runGeneration) ?? [];
        list.push(c.passed);
        gens.set(run.runGeneration, list);
      }
    }

    for (const [command, gens] of seen) {
      let flips = 0;
      let evidenceWindow: { from: string; to: string } | undefined;
      for (const [, statuses] of gens) {
        for (let i = 1; i < statuses.length; i += 1) {
          if (statuses[i] !== statuses[i - 1]) flips += 1;
        }
      }
      if (flips < GATE_FLAKY_MIN_FLIPS) continue;

      const tsList = runs
        .map((r) => r.ts)
        .filter(Boolean)
        .sort();
      if (tsList.length > 0) {
        evidenceWindow = { from: tsList[0], to: tsList[tsList.length - 1] };
      }

      out.push({
        id: insightId('gate-flaky', `${sliceId}|${command}`),
        title: `\`${command}\` 在\`${sliceId}\`的同一轮运行里翻转了 ${flips} 次（无改动也变结论）`,
        kind: 'gate-flaky',
        sliceId,
        evidence: [
          {
            source: 'gate.result',
            count: flips,
            ...(evidenceWindow ? { window: evidenceWindow } : {}),
            sample: [`${sliceId} · ${command} · 翻转 ${flips} 次`],
          },
        ],
        target: 'pending-hint',
        proposal:
          `\`${command}\` 在同一轮运行里既通过又失败。先分清两种可能：\n` +
          `1. 用例本身依赖时序/端口/临时目录 —— 那是**不稳定用例**，该修用例；\n` +
          `2. 命令的输入里有没被写集覆盖的东西（生成物、缓存）—— 那是**环境未隔离**。\n` +
          `在查清之前，别把它当「偶发」放过：门禁不稳定会让之后所有「过了」都不可信。`,
      });
    }
  }

  return out;
}

// ─── 判据 3：retry-wasted ──────────────────────────────────────────────

/**
 * 相邻两次失败门禁的**失败用例名集合完全相同**（同用例、同断言）。
 *
 * **不许退化成「比命令名」**（ADR-175 §4.2）：比命令名会产出假命中。
 * 证据不全（失败但无结构化失败清单）时输出 advisory，明说「测不出」——
 * 本仓 57 次失败门禁里 52 次属于这种情况，那是「没记」不是「没浪费」。
 */
function retryWasted(facts: DebriefFacts): InsightResult {
  const bySlice = groupBy(facts.gateRuns, (r) => r.sliceId);
  const insights: Insight[] = [];
  const advisories: string[] = [];

  for (const [sliceId, runs] of bySlice) {
    let prev: { names: string[]; ts: string } | null = null;
    let streak = 0;
    let streakStart: string | null = null;
    let unknownFailures = 0;

    const flush = () => {
      if (streak >= 2 && prev) {
        const names = prev.names;
        const window = streakStart && prev.ts ? { from: streakStart, to: prev.ts } : undefined;
        insights.push({
          id: insightId('retry-wasted', `${sliceId}|${names.join(';')}`),
          title: `\`${sliceId}\` 连续 ${streak} 次门禁卡在同一批失败用例上（${names.length} 个）`,
          kind: 'retry-wasted',
          sliceId,
          evidence: [
            {
              source: 'gate.result',
              count: streak,
              ...(window ? { window } : {}),
              sample: names.slice(0, SAMPLE_LIMIT),
            },
          ],
          target: 'pending-hint',
          proposal:
            `连续 ${streak} 次失败门禁的失败用例名完全一致 —— 中间的重跑没有提供新信息。\n` +
            `失败用例（前 ${Math.min(names.length, SAMPLE_LIMIT)} 个）：\n` +
            `${names
              .slice(0, SAMPLE_LIMIT)
              .map((n) => `  - ${n}`)
              .join('\n')}\n` +
            `下一轮改之前先确认「这次改动确实针对这些用例」，否则重跑只是再确认同一个失败。`,
        });
      }
      streak = 0;
      streakStart = null;
    };

    for (const run of runs) {
      if (run.passed) {
        flush();
        prev = null;
        continue;
      }
      // 这一轮失败命令的失败用例名全集
      const failing = run.commands.filter((c) => !c.passed);
      const names = [...new Set(failing.flatMap((c) => c.failureNames))].sort();
      if (names.length === 0) {
        // 证据缺失 —— 不许当成「没有重复的失败」
        unknownFailures += 1;
        flush();
        prev = null;
        continue;
      }
      if (prev && sameSet(prev.names, names)) {
        streak += 1;
      } else {
        flush();
        streak = 1;
        streakStart = run.ts || null;
      }
      prev = { names, ts: run.ts };
    }
    flush();

    if (unknownFailures > 0) {
      advisories.push(
        `\`${sliceId}\` 有 ${unknownFailures} 次门禁失败**没有结构化失败清单**（` +
          `gate.result.results[].failures 为空）—— 无法判断是否在重复确认同一个失败。` +
          `这多半是事件早于 ZD-027（失败清单入库）时留下的，不是「没有浪费」。`,
      );
    }
  }

  return { insights, advisories };
}

// ─── 判据 4：repeat-question ───────────────────────────────────────────

/** 同一切片出现 ≥ 2 次**同类**停机。 */
function repeatQuestion(facts: DebriefFacts): Insight[] {
  const counts = new Map<string, Map<string, string[]>>();
  for (const s of facts.stalls) {
    let perClass = counts.get(s.sliceId);
    if (!perClass) {
      perClass = new Map();
      counts.set(s.sliceId, perClass);
    }
    const ts = perClass.get(s.stallClass) ?? [];
    ts.push(s.ts);
    perClass.set(s.stallClass, ts);
  }

  const out: Insight[] = [];
  for (const [sliceId, perClass] of counts) {
    for (const [stallClass, timestamps] of perClass) {
      if (timestamps.length < REPEAT_MIN_STALLS) continue;
      const ts = timestamps.filter(Boolean).sort();
      out.push({
        id: insightId('repeat-question', `${sliceId}|${stallClass}`),
        title: `\`${sliceId}\` 反复卡在同一类停机：\`${stallClass}\` ${timestamps.length} 次`,
        kind: 'repeat-question',
        sliceId,
        evidence: [
          {
            source: 'stall.classified',
            count: timestamps.length,
            ...(ts.length > 0 ? { window: { from: ts[0], to: ts[ts.length - 1] } } : {}),
            sample: [`${sliceId} · ${stallClass} · ${timestamps.length} 次`],
          },
        ],
        target: 'spec-fragment',
        proposal:
          `同一片在同一类停机（\`${stallClass}\`）上卡了 ${timestamps.length} 次。\n` +
          `下一次给这片写规格时，先写下「这类停机上次是怎么解的」——` +
          `否则下一轮会从同一个坑重新开始。`,
      });
    }
  }
  return out;
}

// ─── 判据 5：review-loop ───────────────────────────────────────────────

/** 同一片出现 ≥ 2 次 `sign.revised` / `sign.returned`。 */
function reviewLoop(facts: DebriefFacts): Insight[] {
  const bySlice = groupBy(facts.signLoops, (s) => s.sliceId);
  const out: Insight[] = [];

  for (const [sliceId, loops] of bySlice) {
    if (loops.length < REVIEW_MIN_ROUNDS) continue;
    const ts = loops
      .map((l) => l.ts)
      .filter(Boolean)
      .sort();
    out.push({
      id: insightId('review-loop', sliceId),
      title: `\`${sliceId}\` 被退回 ${loops.length} 次 —— 规格与验收标准的理解没对齐`,
      kind: 'review-loop',
      sliceId,
      evidence: [
        {
          source: 'sign.revised + sign.returned',
          count: loops.length,
          ...(ts.length > 0 ? { window: { from: ts[0], to: ts[ts.length - 1] } } : {}),
          sample: loops.slice(0, SAMPLE_LIMIT).map((l) => `${l.type} @ ${l.ts || '?'}`),
        },
      ],
      target: 'spec-fragment',
      proposal:
        `这片被退回了 ${loops.length} 次。退回意味着「方向对但细节不对」或「方向不对」，` +
        `两种的修法完全不同 —— 下一次写同类切片规格时，把上次退回的具体意见抄进验收标准，` +
        `让「对不对」在冻结前就能判定，而不是等到退货。`,
    });
  }
  return out;
}

// ─── 判据 6：churn-writeset ────────────────────────────────────────────

/**
 * 写集内某路径在多次 `policy.decision` 里反复被放行写入。
 *
 * 判的是「同一路径被写的次数」而不是「结果对不对」——
 * 反复改同一处通常意味着**边界没想清**（要么太大、要么在试探）。
 */
function churnWriteset(facts: DebriefFacts): Insight[] {
  const bySlice = groupBy(facts.writes, (w) => w.sliceId);
  const out: Insight[] = [];

  for (const [sliceId, writes] of bySlice) {
    const counts = new Map<string, string[]>();
    for (const w of writes) {
      const ts = counts.get(w.path) ?? [];
      ts.push(w.ts);
      counts.set(w.path, ts);
    }
    for (const [path, timestamps] of counts) {
      if (timestamps.length < CHURN_MIN_WRITES) continue;
      const ts = timestamps.filter(Boolean).sort();
      out.push({
        id: insightId('churn-writeset', `${sliceId}|${path}`),
        title: `\`${path}\` 在 \`${sliceId}\` 里被改了 ${timestamps.length} 次`,
        kind: 'churn-writeset',
        sliceId,
        evidence: [
          {
            source: 'policy.decision',
            count: timestamps.length,
            ...(ts.length > 0 ? { window: { from: ts[0], to: ts[ts.length - 1] } } : {}),
            sample: [`${path} · 放行写入 ${timestamps.length} 次`],
          },
        ],
        // ADR-175 §4 的 target 表：`churn-writeset` → T1（计划备注）。
        // 它问的是「这片的边界是不是写得太粗」，而那正是计划 note 的语义（ADR-127）。
        target: 'plan-note',
        proposal:
          `\`${path}\` 在同一片里被反复改写 ${timestamps.length} 次。\n` +
          `两种常见原因，修法相反：\n` +
          `1. **边界没想清** → 下一片把它拆细，或者先写清「这个文件改成什么样算完成」；\n` +
          `2. **它是共享热点**（清单/注册表/聚合导出）→ 把它从单片写集里移出去，\n` +
          `   否则两片并行时会在这里撞车。`,
      });
    }
  }
  return out;
}

// ─── 判据 7：scope-creep ───────────────────────────────────────────────

/** 提交归属里属于本片、但**不在写集**的路径（`policy.violation` 的 violations 非空）。 */
function scopeCreep(facts: DebriefFacts): Insight[] {
  const bySlice = groupBy(facts.violations, (v) => v.sliceId);
  const out: Insight[] = [];

  for (const [sliceId, violations] of bySlice) {
    const paths = [...new Set(violations.flatMap((v) => v.paths))].sort();
    const ts = violations
      .map((v) => v.ts)
      .filter(Boolean)
      .sort();
    out.push({
      id: insightId('scope-creep', `${sliceId}|${paths.join(';')}`),
      title: `\`${sliceId}\` 有 ${paths.length} 条越界写入（不在写集内）`,
      kind: 'scope-creep',
      sliceId,
      evidence: [
        {
          source: 'policy.violation',
          count: paths.length,
          ...(ts.length > 0 ? { window: { from: ts[0], to: ts[ts.length - 1] } } : {}),
          sample: paths.slice(0, SAMPLE_LIMIT),
        },
      ],
      target: 'plan-note',
      proposal:
        `这 ${paths.length} 条路径越过了这片人批准过的写集：\n` +
        `${paths
          .slice(0, SAMPLE_LIMIT)
          .map((p) => `  - ${p}`)
          .join('\n')}\n` +
        `先判断是哪一种：\n` +
        `1. 写集当初填窄了 → 下一片把边界写对（**不**是回头改这片已批准过的写集）；\n` +
        `2. 改动越界了 → 把越界部分拆成独立切片，让它在自己的边界里被审。`,
    });
  }
  return out;
}

// ─── 判据 8：unverified-acceptance ─────────────────────────────────────

/**
 * 门禁通过但**切片级验收没跑**。
 *
 * **必须叠加「盘上确有 `tests/acceptance/<id>/`」**（实测校准）：
 * 只看 `acceptance.status !== passed/failed` 会命中 58 片 ——
 * 因为大量老门禁事件压根没有 `acceptance` 字段，那是「没记」不是「没跑」。
 * 叠加之后 11 片，每一片都确有验收目录却没在门禁里跑过。
 *
 * 同理，切片状态 `abandoned` / `completed` 的不报 —— 那是历史，
 * 报出来只会让人去翻一件已经结束了的事。
 */
function unverifiedAcceptance(
  facts: DebriefFacts,
  sliceFacts: Map<string, SliceSideFacts>,
): Insight[] {
  const out: Insight[] = [];
  const seen = new Set<string>();

  for (const run of facts.gateRuns) {
    if (!run.passed) continue;
    if (seen.has(run.sliceId)) continue;

    const side = sliceFacts.get(run.sliceId);
    if (!side?.hasAcceptanceDir) continue;
    if (side.state === 'abandoned' || side.state === 'completed') continue;

    const ran = run.acceptanceStatus === 'passed' || run.acceptanceStatus === 'failed';
    if (ran || run.acceptanceRanViaCommand) continue;

    seen.add(run.sliceId);
    out.push({
      id: insightId('unverified-acceptance', run.sliceId),
      title: `\`${run.sliceId}\` 门禁通过，但切片级验收没跑（盘上有验收目录）`,
      kind: 'unverified-acceptance',
      sliceId: run.sliceId,
      evidence: [
        {
          source: 'gate.result',
          count: 1,
          ...(run.ts ? { window: { from: run.ts, to: run.ts } } : {}),
          sample: [
            `${run.sliceId} · acceptance.status = ${run.acceptanceStatus ?? '(字段缺失)'}`,
            `tests/acceptance/${run.sliceId}/ 存在`,
          ],
        },
      ],
      target: 'spec-fragment',
      proposal:
        `这片有验收目录，但门禁那一轮的结论里没有验收的执行结果。\n` +
        `两种可能，两件事：\n` +
        `1. 没配 \`gate.acceptance\` → **门禁通过并不代表这片被验收过**，签字前要先补跑；\n` +
        `2. 配了但事件里没记（老事件） → 事件流缺这一环，事后审计查不到「验没验」。`,
    });
  }

  return out;
}

// ─── 工具 ──────────────────────────────────────────────────────────────

/** 只保留 scope 内切片的证据。 */
function filterFacts(facts: DebriefFacts, inScope: Set<string>): DebriefFacts {
  const keep = <T extends { sliceId: string }>(items: T[]): T[] =>
    items.filter((i) => inScope.has(i.sliceId));
  return {
    gateRuns: keep(facts.gateRuns),
    stalls: keep(facts.stalls),
    signLoops: keep(facts.signLoops),
    violations: keep(facts.violations),
    writes: keep(facts.writes),
  };
}

/**
 * 稳定 id —— `ins-<12 位十六进制>`。
 *
 * 为什么用哈希而不是序列号：同一份事实重跑必须得到同一个 id
 * （ADR-175 D4），序列号会随「这一轮有几条建议」变化。
 */
export function insightId(kind: string, key: string): string {
  return `ins-${createHash('sha256').update(`${kind}\u0000${key}`, 'utf8').digest('hex').slice(0, 12)}`;
}

/** 排序：先 kind（固定顺序），再 id —— 保证逐字节可比。 */
function sortInsights(insights: Insight[]): Insight[] {
  const order: Record<string, number> = {
    'gate-flaky': 0,
    'gate-slow': 1,
    'retry-wasted': 2,
    'repeat-question': 3,
    'churn-writeset': 4,
    'review-loop': 5,
    'scope-creep': 6,
    'unverified-acceptance': 7,
  };
  return [...insights].sort((a, b) => {
    const ka = order[a.kind] ?? 99;
    const kb = order[b.kind] ?? 99;
    if (ka !== kb) return ka - kb;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

function sortStrings(items: string[]): string[] {
  return [...items].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function groupBy<T>(items: T[], keyOf: (item: T) => string): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const list = map.get(key) ?? [];
    list.push(item);
    map.set(key, list);
  }
  return map;
}

function sameSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

function formatMs(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  return `${Math.floor(s / 60)}m${Math.round(s % 60)}s`;
}

/**
 * 给建议加一句「落在哪个版本计划」——
 * 只改 `proposal` 的收尾，不改 `id` / `evidence`（那是判据的产物）。
 *
 * 导出给 `build.ts` 用：归属版本要读计划文件，判据层不碰文件（C3）。
 */
export function annotateVersionTarget(
  insight: Insight,
  owner: { planId: string; version: string },
): void {
  insight.proposal += `\n采纳后可落点：版本计划 \`${owner.planId}\` 的 \`${owner.version}\` / \`${insight.sliceId}\` 的 note。`;
}
