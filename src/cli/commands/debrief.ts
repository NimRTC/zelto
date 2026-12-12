// `zelto debrief` —— 复盘结论回流（ADR-175）
//
// ## 这条命令解决什么
//
// zelto 算得出卡点（`zelto report` 的度量）、留得住人话（`sign.revised` 的退回意见），
// 但**没有一处把两者变成下一次能用的东西**：「这次为什么返工」
// 只能靠人肉复盘，且结论只存在人的记忆里。
//
// `debrief` 从事件流里确定性算出「这次交付的卡点」，产出一份**草稿**；
// 人看过之后**显式采纳**其中某几条 —— 采纳只写三类位置，
// 采纳与拒绝都写 append-only 事件（C4）。
//
// ## 三个子命令
//
// ```
// zelto debrief <slice-id>                    复盘一片
// zelto debrief --version <label>             复盘一个版本
// zelto debrief --plan <plan-id>              复盘整份计划
// zelto debrief list                          列出已有草稿
// zelto debrief show <debrief-id>             看一份草稿（Markdown）
// zelto debrief accept <debrief-id> <insight-id> ...
// zelto debrief reject <debrief-id> <insight-id> ... --reason "..."
// ```
//
// ## 不做的事（D5 的推论 / §6）
//
// - **不评分**（D9）：三个指标各自可读，压成一个数字必然引入无人复核的权重；
// - **不改规格**（§6.1）：规格是人冻结过的基线，工具往里写 = 篡改；
// - **不自动改计划**（§6.5）：写集与合并提交是人批准过的边界；
// - **不让 LLM 决定条目**（D8）：LLM 只能补一段说明，不参与判定。
//
// C1: 状态只落在文件里
// C3: 判定与渲染在 core/debrief/（纯函数）；编排在 core/lifecycle/debrief.ts
// C4: 生成 / 采纳 / 拒绝各写一条事件

import { join } from 'node:path';
import {
  type DebriefScope,
  DebriefStore,
  type Insight,
  renderMarkdown,
} from '../../core/debrief/index.js';
import {
  acceptInsights,
  generateDebrief,
  listAvailableScopes,
  type NarrationPort,
  rejectInsights,
} from '../../core/lifecycle/debrief.js';
import type { LifecycleOutcome } from '../../core/lifecycle/types.js';
import { readVersionPlans } from '../../core/version/branch.js';
import { generateDebriefNarration } from '../../llm/generators/debrief-narration.js';
import { createLlmFromConfig, events, register, store } from './shared.js';

const USAGE = [
  'Usage:',
  '  zelto debrief <slice-id>                复盘一片',
  '  zelto debrief --version <label>         复盘一个版本',
  '  zelto debrief --plan <plan-id>          复盘整份计划',
  '  zelto debrief list [--json]             列出已有草稿',
  '  zelto debrief show <debrief-id>         打印一份草稿（Markdown）',
  '  zelto debrief accept <debrief-id> <insight-id> [<insight-id> ...]',
  '  zelto debrief reject <debrief-id> <insight-id> ... --reason "为什么不采纳"',
  '',
  '选项：',
  '  --describe   用 LLM 给每条建议补一段人话解释（只补说明，不改结论与证据；需要密钥）',
  '  --json       输出 JSON（给脚本用）',
  '',
  '采纳只写三类位置：计划备注 / 规格片段 / 待办提示。',
  '采纳不批准执行、不合并、不改切片状态（ADR-018 同一条纪律）。',
].join('\n');

register('debrief', async (args) => {
  const [first, ...rest] = args;
  if (!first || first === '--help' || first === '-h') {
    console.log(USAGE);
    return first ? 0 : 1;
  }

  const ctx = {
    repoRoot: process.cwd(),
    store,
    events,
    actor: 'cli',
    via: 'cli',
  };

  if (first === 'list') return listDrafts(ctx.repoRoot, rest);
  if (first === 'show') return showDraft(ctx.repoRoot, rest);
  if (first === 'accept') return acceptDraft(ctx, rest);
  if (first === 'reject') return rejectDraft(ctx, rest);

  return generate(ctx, args);
});

// ─── 生成 ─────────────────────────────────────────────────────────────

async function generate(
  ctx: Parameters<typeof generateDebrief>[0],
  args: string[],
): Promise<number> {
  const isJson = args.includes('--json');
  const scope = parseScope(args);

  if ('error' in scope) {
    // D11：不给 scope 就报用法错误，并**列出可复盘的 scope** ——
    // 「不知道有什么可复盘」和「不告诉你就不让跑」是两件不同的事。
    console.error(`❌ ${scope.error}`);
    console.error('');
    const plans = readVersionPlans(join(ctx.repoRoot, '.zelto', 'versions'));
    for (const line of listAvailableScopes(plans)) console.error(line);
    console.error('');
    console.error(USAGE);
    return 1;
  }

  const outcome = await generateDebrief(ctx, scope.scope, {
    // D8：`--describe` 才走通路 B。没配密钥时不报错 —— 草稿本身已经完整。
    ...(args.includes('--describe') ? { describe: buildNarrationPort() } : {}),
  });
  return reportOutcome(outcome, isJson, (facts) => {
    const insights = (facts.insights ?? []) as Array<{
      id: string;
      kind: string;
      title: string;
      target: string;
      sliceId: string | null;
    }>;
    console.log(`\n草稿：${String(facts.json ?? '')}`);
    console.log(`报告：${String(facts.markdown ?? '')}`);
    console.log(`事实摘要：${String(facts.factsDigest ?? '')}`);
    console.log(`参与切片：${String(facts.sliceCount ?? 0)} 片`);
    console.log('');
    if (insights.length === 0) {
      console.log('本轮没有命中的归因类别 —— 空报告是合法结果，不凑数。');
    } else {
      console.log('建议（每条都带证据，采纳前请复核）：');
      for (const i of insights) {
        console.log(`  ${i.id}  [${i.kind}] ${i.title}`);
        console.log(`      落点：${i.target}${i.sliceId ? ` · 切片 ${i.sliceId}` : ''}`);
      }
      console.log('');
      console.log('下一步（显式采纳 / 拒绝，二者都留痕）：');
      console.log(`  zelto debrief accept ${String(facts.debriefId ?? '')} <insight-id>`);
      console.log(
        `  zelto debrief reject ${String(facts.debriefId ?? '')} <insight-id> --reason "..."`,
      );
    }
  });
}

/**
 * D8 的端口：用配置里的 LLM 生成说明。
 *
 * **没配密钥时返回空表，而不是报错** —— `--describe` 是可选增强，
 * 草稿的结论与证据都不依赖它。这与 `createLlmFromConfig` 返回 null 同义。
 */
function buildNarrationPort(): NarrationPort {
  return async (insights) => {
    const llm = createLlmFromConfig('debrief', 'cli');
    if (!llm) {
      console.warn('ℹ️  --describe 需要 LLM 密钥（ZELTO_LLM_API_KEY）—— 本次只出确定性草稿。');
      return {};
    }
    return generateDebriefNarration(llm, insights);
  };
}

/** 解析 scope：`--version` / `--plan` / 裸切片 id。 */
function parseScope(args: string[]): { scope: DebriefScope } | { error: string } {
  const version = optionValue(args, '--version');
  const plan = optionValue(args, '--plan');

  const given = [version ? 'version' : null, plan ? 'plan' : null].filter(Boolean);
  if (given.length > 1) {
    return { error: '一次只复盘一个 scope：--version 与 --plan 不能同时给。' };
  }
  if (version) return { scope: { kind: 'version', label: version } };
  if (plan) return { scope: { kind: 'plan', id: plan } };

  const id = args.find((a) => !a.startsWith('-'));
  if (!id) {
    return { error: '必须显式给一个 scope（切片 id / --version / --plan）。' };
  }
  return { scope: { kind: 'slice', id } };
}

// ─── 列出 ─────────────────────────────────────────────────────────────

async function listDrafts(repoRoot: string, args: string[]): Promise<number> {
  const isJson = args.includes('--json');
  const debriefStore = new DebriefStore(repoRoot);
  const rows: Array<{ scopeDir: string; debriefId: string; report: unknown }> = [];

  for (const scopeDir of debriefStore.listScopesSync()) {
    const latest = debriefStore.latestSync(scopeDir);
    if (!latest) continue;
    const report = await debriefStore.tryReadScopeDir(scopeDir, latest);
    if (!report) continue;
    rows.push({ scopeDir, debriefId: latest, report });
  }

  if (isJson) {
    console.log(
      JSON.stringify(
        rows.map((r) => r.report),
        null,
        2,
      ),
    );
    return 0;
  }

  if (rows.length === 0) {
    console.log('还没有复盘草稿。');
    console.log('  生成一份：zelto debrief <slice-id> | --version <label> | --plan <plan-id>');
    return 0;
  }

  console.log(`已有复盘草稿（${rows.length} 个 scope，各取最新一份）：`);
  for (const row of rows) {
    const report = row.report as {
      generatedAt: string;
      insights: Insight[];
      decisions: unknown[];
      sliceCount: number;
    };
    console.log(
      `  ${row.debriefId}  ${report.generatedAt}  ` +
        `${report.insights.length} 条建议 / ${report.decisions.length} 条已决 · ${report.sliceCount} 片`,
    );
  }
  console.log('');
  console.log('看内容：zelto debrief show <debrief-id>');
  return 0;
}

// ─── 看一份草稿 ───────────────────────────────────────────────────────

async function showDraft(repoRoot: string, args: string[]): Promise<number> {
  const id = args.find((a) => !a.startsWith('-'));
  if (!id) {
    console.error('Usage: zelto debrief show <debrief-id>');
    return 1;
  }

  const debriefStore = new DebriefStore(repoRoot);
  for (const scopeDir of debriefStore.listScopesSync()) {
    const report = await debriefStore.tryReadScopeDir(scopeDir, id.replace(/\.json$/, ''));
    if (!report) continue;
    // 从同一份报告重新渲染：落盘的 `.md` 与这里打印的**必须一致** ——
    // 两份手写迟早分叉（`renderMarkdown` 是唯一实现）。
    process.stdout.write(renderMarkdown(report));
    return 0;
  }

  console.error(`❌ 复盘草稿 ${id} 不存在`);
  console.error('   用 zelto debrief list 看看有哪些。');
  return 1;
}

// ─── 采纳 / 拒绝 ──────────────────────────────────────────────────────

async function acceptDraft(
  ctx: Parameters<typeof acceptInsights>[0],
  args: string[],
): Promise<number> {
  const isJson = args.includes('--json');
  const positional = args.filter((a) => !a.startsWith('-'));
  const [debriefId, ...insightIds] = positional;

  if (!debriefId || insightIds.length === 0) {
    console.error('Usage: zelto debrief accept <debrief-id> <insight-id> [<insight-id> ...]');
    console.error('  采纳只写三类位置：计划备注 / 规格片段 / 待办提示。');
    return 1;
  }

  const outcome = await acceptInsights(ctx, debriefId, insightIds, {});
  return reportOutcome(outcome, isJson, (facts) => {
    const accepted = (facts.accepted ?? []) as Array<{
      insightId: string;
      target: string;
      writtenTo: string;
    }>;
    for (const a of accepted) {
      console.log(`  ${a.insightId} → ${a.writtenTo}  （${a.target}）`);
    }
    console.log(`  ${String(facts.nextStep ?? '')}`);
    return undefined;
  });
}

async function rejectDraft(
  ctx: Parameters<typeof rejectInsights>[0],
  args: string[],
): Promise<number> {
  const isJson = args.includes('--json');
  const reason = optionValue(args, '--reason') ?? '';
  // 位置参数是「`--reason` 的值之外的全部非旗标词」——
  // 否则理由的第一个词会被当成 insight id。
  const reasonWords = new Set(reason.split(/\s+/).filter(Boolean));
  const positional = args.filter(
    (a, i) => !a.startsWith('-') && args[i - 1] !== '--reason' && !reasonWords.has(a),
  );
  const [debriefId, ...insightIds] = positional;

  if (!debriefId || insightIds.length === 0) {
    console.error(
      'Usage: zelto debrief reject <debrief-id> <insight-id> [<insight-id> ...] --reason "为什么不采纳"',
    );
    console.error('  拒绝必须有理由 —— 不给理由的拒绝，事后不知道「凭什么拒」。');
    return 1;
  }

  const outcome = await rejectInsights(ctx, debriefId, insightIds, { reason });
  return reportOutcome(outcome, isJson, () => {
    console.log('  拒绝理由已进事件流 —— 下次同一个形状出现时，人能看到上次的判断依据。');
    return undefined;
  });
}

// ─── 输出 ─────────────────────────────────────────────────────────────

function reportOutcome(
  outcome: LifecycleOutcome,
  isJson: boolean,
  printFacts: (facts: Record<string, unknown>) => void,
): number {
  if (isJson) {
    console.log(
      JSON.stringify(
        {
          ok: outcome.ok,
          reason: outcome.reason,
          details: outcome.details,
          advisories: outcome.advisories,
          ...(outcome.facts ?? {}),
        },
        null,
        2,
      ),
    );
    return outcome.ok ? 0 : 1;
  }

  if (!outcome.ok) {
    console.error(`❌ ${outcome.reason}`);
    for (const d of outcome.details) console.error(`   - ${d}`);
    for (const a of outcome.advisories) console.error(`   ℹ️  ${a}`);
    return 1;
  }

  console.log(`✅ ${outcome.reason}`);
  if (outcome.facts) printFacts(outcome.facts);
  for (const a of outcome.advisories) console.log(`   ℹ️  ${a}`);
  return 0;
}

function optionValue(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx < 0) return undefined;
  const value = args[idx + 1];
  if (value === undefined || value.startsWith('--')) return undefined;
  return value;
}
