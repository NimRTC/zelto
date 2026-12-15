/**
 * template-apply.ts — 流程包模板的应用逻辑（纯计算，不触网）
 *
 * C2: core/ 零第三方依赖。
 * C3: 冲突判定、合并、保护域自检、序列化全在这里 —— 确定性、只读文件、不调模型。
 */

import { isProtectedPath } from './engine.js';
import type { PolicyPackTemplate, TemplateGateCommand, TemplateRule } from './templates/types.js';
import type { PolicyRule } from './types.js';
import { type RuleData, serializeRulesToYaml } from './yaml-writer.js';

/** 一条规则冲突（同 id、内容不同）。 */
export interface RuleConflict {
  ruleId: string;
  /** 人类可读的差异说明 */
  reason: string;
  existing: PolicyRule;
  template: TemplateRule;
}

/** 一次合并的结果。 */
export interface PackMerge {
  /** 冲突 —— 非空时调用方必须拒绝生成提案（AC-04）。 */
  conflicts: RuleConflict[];
  /** 合并后的完整规则集（无冲突时才有意义）：现有规则 + 模板新增规则。 */
  mergedRules: PolicyRule[];
  /** 模板新增的规则（现有策略里没有这个 id）。 */
  addedRules: TemplateRule[];
  /** 模板里已在策略中、且内容一致的规则（重复 apply 时的幂等判定）。 */
  alreadyPresent: TemplateRule[];
}

/**
 * 合并模板规则进现有策略（R3）。
 *
 * 按规则 id 判定：id 不存在 → 新增；id 相同且内容一致 → 已存在（幂等）；
 * id 相同但内容不同 → 冲突。冲突时调用方拒绝生成提案、退出非零。
 */
export function mergePack(pack: PolicyPackTemplate, existing: PolicyRule[]): PackMerge {
  const mergedRules: PolicyRule[] = existing.map((r) => ({ ...r, match: { ...r.match } }));
  const addedRules: TemplateRule[] = [];
  const alreadyPresent: TemplateRule[] = [];
  const conflicts: RuleConflict[] = [];

  for (const rule of pack.rules) {
    const existingRule = mergedRules.find((r) => r.id === rule.id);
    if (!existingRule) {
      mergedRules.push({ ...rule, match: { ...rule.match } });
      addedRules.push(rule);
      continue;
    }
    if (sameRuleContent(existingRule, rule)) {
      alreadyPresent.push(rule);
      continue;
    }
    conflicts.push({
      ruleId: rule.id,
      reason: conflictReason(existingRule, rule),
      existing: existingRule,
      template: rule,
    });
  }

  return { conflicts, mergedRules, addedRules, alreadyPresent };
}

/** 同 id 的规则内容是否逐字段一致（id 已在比较前排除）。 */
function sameRuleContent(existing: PolicyRule, template: TemplateRule): boolean {
  return (
    existing.match.path === template.match.path &&
    existing.match.operation === template.match.operation &&
    (existing.match.harness ?? undefined) === (template.match.harness ?? undefined) &&
    existing.action === template.action &&
    existing.basis === template.basis &&
    (existing.guidance ?? undefined) === (template.guidance ?? undefined) &&
    (existing.priority ?? undefined) === (template.priority ?? undefined) &&
    (existing.description ?? undefined) === (template.description ?? undefined)
  );
}

/** 描述同 id 规则的内容差异（供冲突报告使用）。 */
function conflictReason(existing: PolicyRule, template: TemplateRule): string {
  const parts: string[] = [];
  const em = existing.match;
  const tm = template.match;
  if (em.path !== tm.path) {
    parts.push(`match.path "${em.path ?? '∅'}" → "${tm.path ?? '∅'}"`);
  }
  if (em.operation !== tm.operation) {
    parts.push(`match.operation "${em.operation ?? '∅'}" → "${tm.operation ?? '∅'}"`);
  }
  if ((em.harness ?? undefined) !== (tm.harness ?? undefined)) {
    parts.push(`match.harness "${em.harness ?? '∅'}" → "${tm.harness ?? '∅'}"`);
  }
  if (existing.action !== template.action) {
    parts.push(`action "${existing.action}" → "${template.action}"`);
  }
  if (existing.basis !== template.basis) {
    parts.push(`basis "${existing.basis}" → "${template.basis}"`);
  }
  if ((existing.guidance ?? undefined) !== (template.guidance ?? undefined)) {
    parts.push('guidance 不同');
  }
  if ((existing.priority ?? undefined) !== (template.priority ?? undefined)) {
    parts.push('priority 不同');
  }
  if ((existing.description ?? undefined) !== (template.description ?? undefined)) {
    parts.push('description 不同');
  }
  return parts.length > 0 ? parts.join('；') : '规则内容不一致';
}

/**
 * 找出模板里「覆盖保护域」的规则（R4 / AC-06）。
 *
 * 保护域硬编码、不可被任何策略规则覆盖（C5）。一条 allow/ask 规则若把
 * match.path 指向保护域（如 `policy/**`），它看起来放行了、实际永远不会
 * 生效（引擎先判保护域）—— 会误导人。模板不许携带这类规则。
 *
 * deny 规则**不**算覆盖：它加固保护，不削弱。
 */
export function findProtectedOverrideRules(pack: PolicyPackTemplate): TemplateRule[] {
  return pack.rules.filter((rule) => {
    if (rule.action === 'deny') return false;
    if (!rule.match.path) return false;
    return isProtectedPath(rule.match.path);
  });
}

/**
 * 把合并结果序列化成一份提案 YAML（R3）。
 *
 * 复用 policy 唯一的 YAML 序列化器（yaml-writer.ts）出 `rules:` 段，
 * 再追加 `gate:` 段（流程包的门禁命令）。产出的文档**不是**合法策略文件
 * 也不是合法配置文件 —— 它是给人审阅的合并提案：人把它拆进
 * `policy/policy.yaml` 与 `.zelto/config.yaml`，然后重新锚定。
 */
export function serializePackProposal(pack: PolicyPackTemplate, mergedRules: PolicyRule[]): string {
  const header = [
    `# 流程包提案：${pack.name} — ${pack.description}`,
    '#',
    '# 合并由人来做，zelto 不替你改（C5）：',
    '#   1. 把下面 rules: 段合进 policy/policy.yaml；',
    '#   2. 把 gate: 段合进 .zelto/config.yaml 的 gate: 段；',
    '#   3. 跑 zelto policy lock --update 重新锚定 —— 未重新锚定时门禁拒绝开跑。',
  ].join('\n');

  const rulesYaml = serializeRulesToYaml(mergedRules as RuleData[], header);
  return rulesYaml + serializeGateCommands(pack.gateCommands);
}

/** 序列化门禁命令段（gate: commands:）。 */
function serializeGateCommands(commands: TemplateGateCommand[]): string {
  const lines: string[] = ['gate:', '  commands:'];
  for (const cmd of commands) {
    lines.push(`    - name: ${cmd.name}`);
    lines.push(`      run: "${cmd.run}"`);
    if (cmd.timeoutSec !== undefined) {
      lines.push(`      timeoutSec: ${cmd.timeoutSec}`);
    }
    if (cmd.phase !== undefined) {
      lines.push(`      phase: ${cmd.phase}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}
