// 复盘草稿的 Markdown 渲染（ADR-175 D2）
//
// C3：同一份报告永远渲染成同样的文本 —— 人可以直接把它 diff 起来看
//     「这次复盘与上次差在哪」。
//
// ── 为什么同时给 JSON 与 Markdown ──────────────────────────────────
//
// JSON 给机器（`accept` 读它、驾驶舱读它、测试断言它）；
// Markdown 给人（用编辑器打开就能读，不必启动任何东西）。
// 两份从同一份报告渲染，**不许手写**—— 手写的那份迟早与 JSON 分叉。

import type { DebriefReport, Insight, InsightKind } from './types.js';

/** 归因类别的中文名 —— 报告是给人读的，不给一串 kebab-case。 */
export const KIND_LABELS: Record<InsightKind, string> = {
  'gate-flaky': '门禁抖动',
  'gate-slow': '门禁变慢',
  'retry-wasted': '重试白费',
  'repeat-question': '反复卡住',
  'churn-writeset': '同一处反复改',
  'review-loop': '评审来回',
  'scope-creep': '越界写入',
  'unverified-acceptance': '验收没跑',
};

/** 渲染一份完整草稿（Markdown）。 */
export function renderMarkdown(report: DebriefReport): string {
  const lines: string[] = [];
  const decisionOf = new Map(report.decisions.map((d) => [d.insightId, d]));

  lines.push(`# 复盘：${describeScope(report)}`);
  lines.push('');
  lines.push(`- 报告 id：\`${report.id}\``);
  lines.push(`- 生成时刻：${report.generatedAt}`);
  lines.push(`- 参与切片：${report.sliceCount} 片`);
  lines.push(`- 事实摘要：\`${report.factsDigest}\``);
  if (report.window) {
    lines.push(`- 时间窗：${report.window.from} ~ ${report.window.to}`);
  }
  lines.push('');
  lines.push('> 这份报告是**草稿**：结论由确定性判据算出，采纳与否由人决定。');
  lines.push('> 采纳只写三类位置（计划 note / 规格片段 / 待办提示），不碰规格、写集与策略。');
  lines.push('');

  if (report.insights.length === 0) {
    lines.push('## 建议');
    lines.push('');
    lines.push('本轮没有命中的归因类别 —— **空报告是合法结果**，不凑数。');
    lines.push('');
  } else {
    lines.push(`## 建议（${report.insights.length} 条）`);
    lines.push('');
    for (const insight of report.insights) {
      lines.push(...renderInsight(insight, decisionOf.get(insight.id), report.narration));
      lines.push('');
    }
  }

  if (report.advisories.length > 0) {
    lines.push('## 判不了的事实（不是「没问题」）');
    lines.push('');
    for (const a of report.advisories) {
      lines.push(`- ${a}`);
    }
    lines.push('');
  }

  const decided = report.decisions.length;
  if (decided > 0) {
    lines.push(`## 已做的决定（${decided} 条）`);
    lines.push('');
    for (const d of report.decisions) {
      const what = d.decision === 'accepted' ? '采纳' : '拒绝';
      const target = d.writtenTo ? ` → \`${d.writtenTo}\`` : '';
      const reason = d.reason ? `（${d.reason}）` : '';
      lines.push(`- \`${d.insightId}\` ${what}${target} · ${d.at}${reason}`);
    }
    lines.push('');
  }

  if (report.insights.length > 0) {
    lines.push('## 怎么采纳 / 拒绝');
    lines.push('');
    lines.push('```');
    lines.push(`zelto debrief accept ${report.id} <insight-id> [<insight-id> ...]`);
    lines.push(`zelto debrief reject ${report.id} <insight-id> --reason "为什么不采纳"`);
    lines.push('```');
    lines.push('');
  }

  return `${lines.join('\n')}\n`;
}

/** 渲染一条建议。 */
function renderInsight(
  insight: Insight,
  decision: { decision: 'accepted' | 'rejected'; reason: string | null } | undefined,
  narration: Record<string, string> | undefined,
): string[] {
  const lines: string[] = [];
  const status =
    decision === undefined ? '' : decision.decision === 'accepted' ? ' ✅ 已采纳' : ' ❌ 已拒绝';
  lines.push(`### ${insight.title}${status}`);
  lines.push('');
  lines.push(`- id：\`${insight.id}\``);
  lines.push(`- 类别：${KIND_LABELS[insight.kind]}（\`${insight.kind}\`）`);
  if (insight.sliceId) lines.push(`- 切片：\`${insight.sliceId}\``);
  lines.push(`- 采纳落点：\`${insight.target}\``);
  lines.push('');
  lines.push('证据：');
  for (const ev of insight.evidence) {
    const window = ev.window ? `，${ev.window.from} ~ ${ev.window.to}` : '';
    lines.push(`- 来源 \`${ev.source}\`，命中 ${ev.count} 条${window}`);
    for (const s of ev.sample) {
      lines.push(`  - ${s}`);
    }
  }
  lines.push('');
  lines.push('建议内容：');
  lines.push('');
  for (const line of insight.proposal.split('\n')) {
    lines.push(line ? `> ${line}` : '>');
  }
  if (narration?.[insight.id]) {
    lines.push('');
    lines.push('补一段说明（LLM 生成，**不参与判定**）：');
    lines.push('');
    for (const line of narration[insight.id].split('\n')) {
      lines.push(line ? `> ${line}` : '>');
    }
  }
  return lines;
}

/** scope 的人话描述。 */
export function describeScope(report: Pick<DebriefReport, 'scope'>): string {
  switch (report.scope.kind) {
    case 'slice':
      return `切片 \`${report.scope.id}\``;
    case 'version':
      return `版本 \`${report.scope.label}\``;
    case 'plan':
      return `版本计划 \`${report.scope.id}\``;
  }
}
