// 给 agent 的约束指令 —— 从 Scheduler 里抽出来的纯渲染函数。
//
// 为什么单独一个文件：`engine.ts` 已经贴着文件大小棘轮的基线，
// 再往里加规则就是把存量文件撑大。渲染逻辑本身是纯字符串拼接，
// 与准入控制无关，抽出来也让「agent 被要求了什么」集中在一处可读。
//
// C3：纯计算，不调模型、不触网。

import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { renderGateFeedback } from '../gate/feedback.js';
import { resolveRepoRoot } from '../project/repo-root.js';
import { QUESTION_INSTRUCTIONS } from '../question/index.js';
import { renderHumanFeedback } from '../review/human-feedback.js';
import type { SliceData } from '../slice/store.js';
import type {
  AffinityContext,
  GateCommandSummary,
  GateFeedback,
  GateScopeSummary,
  HumanFeedback,
} from './types.js';

/**
 * 找出写集里那个「全是 test.todo 的验收骨架」。
 *
 * 判据是**路径形态**而不是读文件内容：骨架固定叫 `acceptance.test.cjs`，
 * 落在 `tests/acceptance/` 下面。读内容反而更脆（agent 改了一半，
 * 文件里有真断言也有 todo，那就不是「只有 todo」了）。
 */
function acceptanceSkeletonInWriteSet(slice: SliceData): string | null {
  for (const w of slice.writes) {
    const normalized = w.replace(/\\/g, '/');
    if (!normalized.endsWith('acceptance.test.cjs')) continue;
    // 判据不能只看路径：冻结时可能是骨架，但续跑/重跑时人可能已经
    // 把它补成真断言。若还照旧喊「只有 test.todo」，agent 会花十几分钟
    // 反复核对这个不存在的矛盾（实测 Claude 16 分钟只读不写）。
    // 因此这里读文件内容：仍有 todo 才返回，让下方给出替换指令。
    const absolute = isAbsolute(w) ? w : resolve(resolveRepoRoot(), w);
    if (!existsSync(absolute)) return w;
    const content = readFileSync(absolute, 'utf-8');
    if (/\btest\s*\.\s*todo\s*\(/.test(content)) return w;
  }
  return null;
}

/** 单个文件的纪律上限（行数）—— 与 tests/file-size-guard.test.ts 的棘轮一致。 */
const FILE_SIZE_DISCIPLINE_LINES = 800;

export function buildInstructions(
  slice: SliceData,
  affinity?: AffinityContext | null,
  gateCommands?: GateCommandSummary[],
  gateFeedback?: GateFeedback[],
  humanFeedback?: HumanFeedback[],
  gateScope?: GateScopeSummary,
): string {
  const lines = [
    `You are implementing slice "${slice.id}": ${slice.title}`,
    '',
    `## Execution timebox`,
    `Spend at most 20% of your exploration budget on reading. Prefer small, concrete edits over exhaustive analysis.`,
    `You MUST make the first in-write-set Edit/Write within 5 minutes. If you cannot, ask a ZELTO_QUESTION or stop; do not keep reading.`,
    '',
    `## Spec`,
    `Read the spec at \`${slice.spec.path}\` (frozen at ${slice.spec.frozenHash ?? 'N/A'}).`,
    '',
    `## Write-set`,
    `You may only modify these paths:`,
    ...slice.writes.map((w) => `  - \`${w}\``),
    '',
    `## Protected paths (DO NOT MODIFY)`,
    `  - policy/`,
    `  - .zelto/`,
    `  - AGENTS.md`,
    `  - .cursor/rules/`,
    '',
    `## Acceptance tests`,
    `Run \`${slice.acceptance.dir}\` tests to verify your implementation.`,
    '',
  ];

  // 验收骨架要变成真断言（ADR-046）。
  //
  // 骨架里全是 `test.todo` —— 门禁②不认 todo（「todo 与 skip 不算
  // 验证」），所以骨架不改，这片就永远过不了门禁②。
  //
  // 骨架在写集里（`zelto spec draft` 时自动加入），所以 agent 改它
  // 不会被 hook 拦。但「在写集里」不等于「会去改」—— 指令不说，
  // agent 就可能只写实现、把骨架留成 todo，然后门禁②判 failed。
  const skeleton = acceptanceSkeletonInWriteSet(slice);
  if (skeleton) {
    lines.push(
      `The acceptance file \`${skeleton}\` contains only \`test.todo\` placeholders.`,
      `**Replace every \`test.todo\` with a real assertion** that actually checks`,
      `the behaviour described in its name. The gate rejects an acceptance file`,
      `where no test really ran — todos and skips do not count as verification.`,
      '',
    );
  }

  // 人的意见（ADR-094 §5.3）—— 放在门禁命令**之前**。
  //
  // 顺序理由：人的意见是**这轮要做什么**的指令，门禁失败是
  // **上一轮为什么没过**的证据。指令在前，agent 先知道要改什么，
  // 再看上次崩在哪。
  //
  // 反过来放（先证据后意见）会让 agent 把「上次门禁怎么挂的」
  // 当成这轮的重点 —— 而人的意见可能根本不是关于门禁的
  // （「3 号那个 null 处理不对」说的是实现细节，不是测试挂了）。
  if (humanFeedback && humanFeedback.length > 0) {
    lines.push(...renderHumanFeedback(humanFeedback));
  }

  // 门禁命令原文（ADR-045）：agent 必须用同一套命令验证自己的产物。
  // 否则门禁②会在 agent 留下的现场上失败 —— 而失败的报错指向
  // 「环境不对」，不指向「产物不对」，白跑一轮。
  if (gateCommands && gateCommands.length > 0) {
    lines.push(
      `## How the gate will verify your work`,
      `The gate runs these commands, in this order, in this directory:`,
      '',
    );
    for (const cmd of gateCommands) {
      lines.push(`- \`${cmd.name}\`: \`${cmd.run}\``);
    }
    lines.push(
      '',
      `Use the **same** commands to verify your implementation. Do not reconfigure`,
      `the build tree with a different generator or a different binary directory —`,
      `the gate reuses the tree you leave behind, and a mismatched configuration`,
      `makes the gate fail for reasons that have nothing to do with your code.`,
      '',
    );
  }

  // 门禁作用域（ADR-097）—— 门禁会验**哪些用例**。
  //
  // 放在门禁命令**之后**：先说「跑哪条命令」，再说「这条命令验哪些用例」。
  //
  // 为什么必须说：门禁按写集**收窄**（ADR-097），而上面的命令原文是
  // **项目级**的（跑全部用例）。agent 不知道收窄，就会以为「门禁跑全量、
  // 我跑 3 个用例就行」—— 两边口径不一致，追溯链就断了。
  if (gateScope) {
    if (gateScope.scoped) {
      lines.push(
        `## Which tests the gate will run`,
        `The gate narrows its test run to the ones related to your write-set.`,
        `Labels: ${gateScope.labels.map((l) => `\`${l}\``).join(', ')}.`,
        `Reason: ${gateScope.reason}`,
        '',
        `Verify against **the same scope**. Running only a handful of tests and`,
        `assuming the rest are fine is exactly what the gate would not accept.`,
        `Running the whole suite is allowed (it is strictly more than the gate does),`,
        `but it is slower — prefer the scoped set when you can.`,
        '',
      );
    } else {
      lines.push(
        `## Which tests the gate will run`,
        `The gate runs the **full** test suite this time (${gateScope.reason}).`,
        `Verify against the full suite.`,
        '',
      );
    }
  }

  // 上一轮的失败证据（ZD-013）—— 放在门禁命令**之后**：
  // agent 先知道「门禁会怎么验」，再知道「上次哪里没验过」。
  if (gateFeedback && gateFeedback.length > 0) {
    lines.push(...renderGateFeedback(gateFeedback));
  }

  // 亲和上下文只是只读建议（C7）：前片做了什么、供参考，不参与任何判定
  if (affinity && affinity.summaries.length > 0) {
    lines.push(`## Related slices (read-only context, advisory only)`);
    lines.push(`Same affinity group \`${affinity.groupId}\` — earlier slices in this group:`);
    for (const s of affinity.summaries) {
      lines.push(`  - \`${s.sliceId}\`: ${s.summary}`);
    }
    lines.push(`Do NOT modify their files; follow your own frozen spec.`);
    lines.push('');
  }

  lines.push(
    `## Rules`,
    `1. Do not modify files outside your write-set.`,
    `2. Do not modify protected paths.`,
    `3. All code must trace back to the spec.`,
    `4. Run acceptance tests before declaring completion.`,
    `5. Do not grow a file past ${FILE_SIZE_DISCIPLINE_LINES} lines. If your change`,
    `   would cross that, split the module first (new file in your write-set)`,
    `   instead of appending. Existing large files may only shrink.`,
    '',
    QUESTION_INSTRUCTIONS,
  );
  return lines.join('\n');
}
