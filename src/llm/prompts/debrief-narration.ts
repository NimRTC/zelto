// 复盘说明的提示词（ADR-175 D8）—— 给每条建议补一段「人话解释」
//
// ── 为什么是「补一段说明」而不是「写结论」────────────────────────────
//
// 结论与证据来自确定性判据（`core/debrief/insights.ts`），那是**判定**；
// 模型写的自然语言只帮人读懂，不参与任何判定，也不参与 `accept` 的写入内容（C7）。
//
// 所以这里给模型的材料是**已经算好的一条建议**，要它做的只有一件事：
// 用两三句话解释「这条建议在说什么、先查什么」。
// 提示词里必须明确禁止改数字、改证据、改结论 —— 否则模型会以为自己在提建议。

/** 系统提示词：只解释，不改写。 */
export function buildDebriefNarrationSystemPrompt(): string {
  return [
    '你是一个 AI 编程驾驶舱的复盘解释器。',
    '',
    '你会拿到一条**已经由确定性判据算出**的复盘建议（含标题、类别、证据与建议内容）。',
    '你的唯一任务：用 2–4 句中文解释这条建议在说什么、人应该先查什么。',
    '',
    '严格禁止：',
    '- 不要改标题、不要改类别、不要新增或删除任何数字',
    '- 不要编造证据里没有的事实（文件、用例名、耗时都要来自原文）',
    '- 不要给出「已经确认的结论」，只能给「值得先看哪里」',
    '- 不要输出 JSON 以外的任何文字',
    '',
    '输出格式（JSON 对象，键是建议 id，值是那一段解释）：',
    '{ "<insight-id>": "解释……" }',
    '',
    '如果某条建议你解释不了，就**不要放那个键** —— 缺一条比编一条好。',
    '所有条目都解释不了时输出 {}。',
  ].join('\n');
}

/** 用户提示词：把建议原样交给模型。 */
export function buildDebriefNarrationUserPrompt(
  items: Array<{
    id: string;
    title: string;
    kind: string;
    sliceId?: string;
    evidence: Array<{ source: string; count: number; sample: string[] }>;
    proposal: string;
  }>,
): string {
  const lines: string[] = ['下面这些是已经算好的复盘建议。请为每条写一段解释。', ''];

  for (const item of items) {
    lines.push(`--- 建议 ${item.id} ---`);
    lines.push(`标题：${item.title}`);
    lines.push(`类别：${item.kind}`);
    if (item.sliceId) lines.push(`切片：${item.sliceId}`);
    lines.push('证据：');
    for (const ev of item.evidence) {
      lines.push(`  - ${ev.source}：命中 ${ev.count} 条`);
      for (const s of ev.sample) lines.push(`    · ${s}`);
    }
    lines.push('建议内容：');
    for (const line of item.proposal.split('\n')) lines.push(`  ${line}`);
    lines.push('');
  }

  lines.push('请只输出 JSON 对象，键是建议 id。');
  return lines.join('\n');
}
