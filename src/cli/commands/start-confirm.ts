// `zelto start` 的起跑确认。
//
// 从 core-slice.ts 拆出来（文件大小棘轮：存量巨文件只许变小）。
//
// ── 为什么文案要按实际状态生成 ─────────────────────────────────────────
//
// 原来无论切片处于什么状态，都固定打印
//   This will: create → freeze → run an AI agent
// 而紧接着就会打印 `?? Already exists` / `?? Already frozen` ——
// 同一段输出里自相矛盾。人对着一个不会发生的动作点头，
// 这次确认就退化成敲回车：问是问了，信息量是零。
//
// 确认点的价值全在「它让人看见了什么」。看不见真实后果的确认
// 不但是噪音，还会训练人无条件按 y。

import { createInterface } from 'node:readline';

export interface StartConfirmInput {
  id: string;
  title: string;
  /** 切片当前状态；切片不存在时为 null。 */
  existingState: string | null;
}

export interface StartConfirmPlan {
  /** 这次真要做的步骤（人话）。空数组 = 无事可做。 */
  steps: string[];
}

/** 按切片当前状态算出「这次真要做什么」。纯函数，便于单独测。 */
export function planStartSteps(existingState: string | null): string[] {
  const steps: string[] = [];
  if (existingState === null) steps.push('create');
  else if (existingState === 'draft' || existingState === 'clarifying') steps.push('freeze');
  if (existingState === null || existingState !== 'running') steps.push('run an AI agent');
  return steps;
}

/**
 * 问人要不要继续。
 *
 * @returns true = 继续；false = 人取消，或本来就没有可做的事。
 *          `proceeded` 用来区分「取消」与「无事可做」的提示语。
 */
export async function confirmStart(
  input: StartConfirmInput,
): Promise<{ proceed: boolean; nothingToDo: boolean }> {
  const steps = planStartSteps(input.existingState);

  console.log(`About to execute slice "${input.id}" ("${input.title}")`);
  if (input.existingState !== null) console.log(`  Current state: ${input.existingState}`);
  if (steps.length === 0) {
    // 无事可做就不必问 —— 没有可确认的后果。
    console.log(`  Nothing to do: "${input.id}" is already running.`);
    return { proceed: false, nothingToDo: true };
  }
  console.log(`  This will: ${steps.join(' → ')}`);
  if (steps.includes('run an AI agent')) {
    console.log('  The agent may modify files and incur API costs.');
  }
  console.log('');

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise<string>((resolve) => {
    rl.question('  Proceed? [y/N] ', resolve);
  });
  rl.close();

  const yes = answer.trim().toLowerCase();
  return { proceed: yes === 'y' || yes === 'yes', nothingToDo: false };
}
