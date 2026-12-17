// 状态投影 —— 从 append-only 事件链派生一份「人读得懂」的状态视图
//
// ── 为什么要有这个模块 ────────────────────────────────────────────────
//
// 事件是真源（C4：append-only，是追溯的唯一证据载体），但**人读不了**它：
// 一个跑了几十轮的切片有上千条事件，跨会话恢复时人得自己拼
// 「archive 里有什么 + 活动文件里有什么 + 切片 json 里写了什么」，
// 拼出来的结论还各人各样。
//
// 这里把那些事实压成**一个文件**：当前阶段 / 下一步 / 最近 N 条。
// 恢复 = 读这一个文件。
//
// ── 三条硬纪律 ────────────────────────────────────────────────────────
//
// 1. **投影不是真源。** 它是派生物，随时可以删掉重算。
//    任何判定都不许读它（判定读切片状态与事件链）——
//    否则它就变成了第二个真源，两者一旦不一致就没人知道该信哪个。
//    这也是为什么它落在 `.zelto/events/<id>/status.md`（事件目录内），
//    并带一行「派生物，可重建」的抬头。
//
// 2. **不引入第二个状态源。** 投影只从既有事实派生：
//    切片状态文件（`SliceData`）+ 事件链（`EventStream.read`）。
//    它不自己记状态、不做状态迁移、不写回任何东西。
//
// 3. **确定性（C3）。** 同样的输入得到逐字节相同的输出 ——
//    不读时钟、不读随机数、不读环境。时间戳只从事件里取。
//
// C1：状态只在文件里（投影也是一个文件，不是内存态）。
// C2：只用 Node 内置，不 import `adapters/`。
// C3：不调模型、不触网，纯计算 + 纯渲染。

import type { EventEnvelope } from '../events/stream.js';
import type { SliceData } from '../slice/store.js';

/** 投影里列出的「最近 N 条」默认条数。 */
export const DEFAULT_RECENT_EVENTS = 12;

/**
 * 一个事件在投影里的一行。
 *
 * `summary` 复用审计摘要（`core/audit/trail.ts` 的 `summarizeEvent`）——
 * 同一件事在全仓只有一种说法，不另写一份措辞。
 */
export interface ProjectedEvent {
  ts: string;
  type: string;
  actor: string;
  summary: string;
}

/**
 * 「下一步」—— 从状态与事实推出的、确定性的建议。
 *
 * `action` 是**可照着敲的命令**，不是泛泛的「继续做」：
 * 说得出具体命令的才给，说不出的就给 `null` 并说明为什么。
 */
export interface NextStep {
  /** 这一步在做什么（人话） */
  prepare: string;
  /** 具体命令；`null` = 没有确定性的命令可给 */
  action: string | null;
  /** 为什么是这一步 */
  reason: string;
}

/** 一份状态投影。 */
export interface StatusProjection {
  sliceId: string;
  title: string;
  /** 切片状态（来自切片状态文件，**不是**这里推出来的） */
  state: SliceData['state'];
  /** 停机分类；`null` = 没停机 */
  stallClass: string | null;
  /** 最近一次状态迁移的时间（事件里取；没有事件时为 `null`） */
  lastTransitionAt: string | null;
  /** 事件总数（归档 + 活动，去重后） */
  eventCount: number;
  /** 下一步 */
  next: NextStep;
  /** 最近 N 条事件（时间正序，最新在最后） */
  recent: ProjectedEvent[];
}

/**
 * 事件里能表达「状态迁移」的类型 —— 取最后一条的时间当 `lastTransitionAt`。
 *
 * 为什么用事件而不是切片文件的 `updatedAt`：`updatedAt` 会被**任何**
 * 写入刷新（比如补写 runs），它回答不了「上一次状态变化是什么时候」。
 */
const TRANSITION_EVENT_TYPES = new Set([
  'slice.state.changed',
  'spec.frozen',
  'run.started',
  'run.finished',
  'run.aborted',
  'run.stalled',
  'gate.result',
  'sign.approved',
  'sign.rejected',
  'sign.revised',
  'sign.returned',
]);

/**
 * 推出「下一步」。
 *
 * 纯查表：输入是切片状态 + 停机分类，输出是一条建议。
 * 判据尽可能复用既有命令的语义（`zelto next` 给的也是这些命令），
 * 但这里**不**去读待办清单 —— 投影只回答这一片自己的事。
 *
 * `running` 且停机：先处理停机现场（`resume` 的唯一正确用途是「停过机」）。
 */
export function deriveNextStep(slice: SliceData): NextStep {
  const id = slice.id;

  if (slice.stall.class !== null) {
    return {
      prepare: '处理停机现场',
      action: `zelto stall ${id}`,
      reason: `停机分类 ${slice.stall.class} —— 人已被交还控制权`,
    };
  }

  switch (slice.state) {
    case 'draft':
      return {
        prepare: '检查并冻结规格',
        action: `zelto check ${id} && zelto freeze ${id}`,
        reason: '规格还没冻结，跑了也白跑',
      };
    case 'clarifying':
      return {
        prepare: '回答澄清问题',
        action: `zelto clarify ${id}`,
        reason: '规格里有还没答清的问题',
      };
    case 'frozen':
      return {
        prepare: '执行切片',
        action: `zelto run ${id}`,
        reason: '规格已冻结，等人起跑',
      };
    case 'running':
      return {
        prepare: '盯一下执行进度',
        action: `zelto events ${id} --tail 20`,
        reason: 'agent 正在跑',
      };
    case 'completed':
      return {
        prepare: '签字或合并',
        action: `zelto sign ${id} --approve`,
        reason: '门禁过了，等人签字（签字不改主干，合并要另跑 zelto merge）',
      };
    case 'abandoned':
      return {
        prepare: '无需动作',
        action: null,
        reason: '切片已放弃 —— 终态',
      };
    default:
      return {
        prepare: '看看这片',
        action: `zelto slice-status ${id}`,
        reason: `状态 ${String(slice.state)} 没有对应的确定性动作`,
      };
  }
}

/**
 * 从**既有事实**派生投影。
 *
 * 纯函数：不读文件、不读时钟、不读环境。
 * 调用方负责把切片与事件读出来（见 `cli/commands/slice-status.ts`）。
 *
 * @param slice 切片状态（真源之一）
 * @param events 这条切片的整条逻辑流（归档 + 活动，已去重、时间正序）
 * @param summarize 事件 → 一句人话（注入，避免 core 内成环依赖）
 * @param recentCount 最近 N 条的条数
 */
export function projectStatus(
  slice: SliceData,
  events: EventEnvelope[],
  summarize: (e: EventEnvelope) => string,
  recentCount: number = DEFAULT_RECENT_EVENTS,
): StatusProjection {
  let lastTransitionAt: string | null = null;
  for (const e of events) {
    if (!TRANSITION_EVENT_TYPES.has(e.type)) continue;
    if (typeof e.ts !== 'string' || !e.ts) continue;
    if (lastTransitionAt === null || e.ts > lastTransitionAt) lastTransitionAt = e.ts;
  }

  const tail = recentCount > 0 ? events.slice(-recentCount) : [];
  const recent: ProjectedEvent[] = tail.map((e) => ({
    ts: typeof e.ts === 'string' ? e.ts : '',
    type: e.type,
    actor: e.actor,
    summary: summarize(e),
  }));

  return {
    sliceId: slice.id,
    title: slice.title,
    state: slice.state,
    stallClass: slice.stall.class,
    lastTransitionAt,
    eventCount: events.length,
    next: deriveNextStep(slice),
    recent,
  };
}

/**
 * 把投影渲染成 Markdown。
 *
 * **逐字节确定性**：不写「生成于 <现在>」这种话 —— 那会让同一份输入
 * 每次渲染出不同内容，投影就永远「有变化」，人也分不清是真变化还是噪声。
 * 时间只从事件里取（`lastTransitionAt` / 每行的 `ts`）。
 */
export function renderStatusProjection(p: StatusProjection): string {
  const lines: string[] = [];
  lines.push(`# ${p.sliceId} — ${p.title}`);
  lines.push('');
  lines.push('> 派生物，可重建：由事件链与切片状态派生，不参与任何判定。');
  lines.push(`> 真源是 \`.zelto/slices/${p.sliceId}.json\` 与 \`.zelto/events/${p.sliceId}/\`。`);
  lines.push('');
  lines.push(`- 状态：**${p.state}**`);
  if (p.stallClass !== null) lines.push(`- 停机：**${p.stallClass}**`);
  lines.push(`- 最近一次迁移：${p.lastTransitionAt ?? '(事件里没有)'}`);
  lines.push(`- 事件总数：${p.eventCount}`);
  lines.push('');
  lines.push('## 下一步');
  lines.push('');
  lines.push(p.next.prepare);
  if (p.next.action) {
    lines.push('');
    lines.push('```');
    lines.push(p.next.action);
    lines.push('```');
  }
  lines.push('');
  lines.push(`_${p.next.reason}_`);
  lines.push('');
  lines.push(`## 最近 ${p.recent.length} 条事件`);
  lines.push('');
  if (p.recent.length === 0) {
    lines.push('（还没有事件）');
  } else {
    for (const e of p.recent) {
      const time = e.ts ? e.ts.replace('T', ' ').slice(0, 19) : '?';
      lines.push(`- \`${time}\` **${e.type}** (${e.actor}) — ${e.summary}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}
