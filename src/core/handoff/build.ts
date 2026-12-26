// 交接单 —— 把「这一片现在是什么状况」写成另一个窗口能直接接手的一份文本
//
// ## 为什么需要它
//
// 多窗口并行时，换窗口/换模型接手同一片的真实成本不在「重新理解需求」，
// 而在**重新发现那些已经踩过的坑**：上一轮跑到哪、为什么停下、哪些路径不能碰、
// 验收到底怎么算过。这些事实 zelto 全都有（切片状态、事件流、写集、stall），
// 但它们散在四个地方，人只能凭记忆复述 —— 复述漏掉的那一条，就是下一个窗口重踩的坑。
//
// 所以这份交接单只做一件事：**把已有事实按接手者的阅读顺序排好**，
// 一个字都不编。
//
// ## 硬约束
//
// - **不调模型**（C3）：全部文字由模板拼接，事实全部来自入参；
// - **不改状态**：它是读出来的文本，不写切片、不改写集；
// - **不猜**：某项没有事实就写「未记录」，不留空、不补默认值。

export interface HandoffStall {
  class: string;
  /** 分类器给出的一句话原因。 */
  reason?: string | null;
  attempts?: number;
  /** 配额墙的重置时间（agent 自己报的绝对时间，没有就不写）。 */
  resetAt?: string | null;
}

export interface HandoffEvent {
  ts: string;
  type: string;
  summary: string;
}

export interface HandoffRebind {
  to: string;
  reason: string;
  why?: string;
}

export interface HandoffInput {
  sliceId: string;
  title: string;
  /** 切片当前状态（draft/frozen/running/completed…）。 */
  state: string;
  /** 写集（这一片允许改的路径）。 */
  writes: string[];
  /** 验收目录（`acceptance.dir`）；没有就 null。 */
  acceptanceDir: string | null;
  /** 验收判据来源（external/human/model-transcribed）；没有就 null。 */
  acceptanceOracle: string | null;
  /** 硬保护路径（C5，policy 不可覆盖）。 */
  protectedPaths: readonly string[];
  stall: HandoffStall | null;
  /** 最近的事件（时间正序，调用方已截断）。 */
  recentEvents: HandoffEvent[];
  /** 待消费/已消费的改绑（有就写进「下一步」）。 */
  rebind: HandoffRebind | null;
  /** 目标后端（`--to`）；null 表示不指定。 */
  to: string | null;
  generatedAt: string;
}

export interface HandoffDocument {
  markdown: string;
  /** 行数（事件里记一下，便于判断是不是空壳）。 */
  lines: number;
}

function bullet(items: readonly string[], empty = '（未记录）'): string {
  if (items.length === 0) return `- ${empty}`;
  return items.map((i) => `- ${i}`).join('\n');
}

/**
 * 渲染一份交接单。
 *
 * 章节顺序按接手者的真实顺序排：先知道要干什么 → 现在卡在哪 → 不许碰什么 →
 * 已经试过什么 → 怎么算过 → 下一步。
 */
export function buildHandoff(input: HandoffInput): HandoffDocument {
  const lines: string[] = [];
  const target = input.to ? ` → ${input.to}` : '';

  lines.push(`# 交接单：${input.sliceId}${target}`);
  lines.push('');
  lines.push(`> 由 zelto 生成（ADR-190）· ${input.generatedAt} · 只搬运已有事实，不含推测`);
  lines.push('');

  lines.push('## 1. 要做什么');
  lines.push('');
  lines.push(`- 切片：\`${input.sliceId}\` — ${input.title}`);
  lines.push(`- 当前状态：\`${input.state}\``);
  lines.push('');

  lines.push('## 2. 现在卡在哪');
  lines.push('');
  if (input.stall) {
    lines.push(`- 停机类别：\`${input.stall.class}\``);
    if (input.stall.reason) lines.push(`- 原因：${input.stall.reason}`);
    if (typeof input.stall.attempts === 'number')
      lines.push(`- 已尝试轮次：${input.stall.attempts}`);
    if (input.stall.resetAt) lines.push(`- agent 报的配额重置时间：${input.stall.resetAt}`);
    lines.push('');
    lines.push(
      '> 注意：配额墙（`usage_limit`）**不会因为重试而消失**（ADR-142 决策六）。' +
        '要么等重置，要么换后端接手 —— 不要原地再试一次。',
    );
  } else {
    lines.push('- 未记录停机（可能这一轮正常结束，或还没跑过）');
  }
  lines.push('');

  lines.push('## 3. 只能改这些路径');
  lines.push('');
  lines.push(bullet(input.writes));
  lines.push('');
  lines.push('以下路径**硬保护**，任何切片都不许写（C5，policy 不能覆盖）：');
  lines.push('');
  lines.push(bullet(input.protectedPaths));
  lines.push('');

  lines.push('## 4. 已经发生过什么（最近事件）');
  lines.push('');
  if (input.recentEvents.length === 0) {
    lines.push('- （事件流里没有这一片的记录）');
  } else {
    for (const event of input.recentEvents) {
      lines.push(`- \`${event.ts}\` ${event.summary} \`[${event.type}]\``);
    }
  }
  lines.push('');

  lines.push('## 5. 怎么算过');
  lines.push('');
  if (input.acceptanceDir) {
    lines.push(`- 验收目录：\`${input.acceptanceDir}\``);
    lines.push(`- 判据来源：${input.acceptanceOracle ?? '未记录'}`);
    lines.push('- 跑法：`zelto gate <slice-id>`（判定由命令退出码决定，不由谁写的代码决定）');
  } else {
    lines.push('- 未绑定验收目录：这一片的「过」还没有可判定的凭据，先补验收再谈完成');
  }
  lines.push('');

  lines.push('## 6. 下一步');
  lines.push('');
  if (input.rebind) {
    const why = input.rebind.why ? `：${input.rebind.why}` : '';
    lines.push(
      `- 已登记改绑到 \`${input.rebind.to}\`（原因 \`${input.rebind.reason}\`${why}）。` +
        '`zelto run <slice-id>` 会用它一次，用后作废。',
    );
  } else if (input.to) {
    lines.push(
      `- 建议先登记改绑，再让新后端接手：` +
        `\`zelto rebind ${input.sliceId} --to ${input.to} --why "换窗口接手"\``,
    );
  } else {
    lines.push(`- 从这里接着干：\`zelto run ${input.sliceId}\``);
  }
  lines.push('');
  lines.push('---');
  lines.push('');
  lines.push('接手者请先读第 3 节（写集与硬保护路径），它是唯一会让整轮白干的一条。');

  const markdown = `${lines.join('\n')}\n`;
  return { markdown, lines: lines.length };
}
