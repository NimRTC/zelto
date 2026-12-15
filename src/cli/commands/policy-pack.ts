// `zelto policy-pack` —— 流程包（spec: policy-pack-templates）
//
// 内置三包（R1）：tdd（先写验收测试再实现）/ security（密钥与依赖安全）/
// release（发版门禁）。包 = 策略规则 + 门禁命令，**不含任意 shell 钩子**（R4）。
//
// 子命令：
//   - `zelto policy-pack list`            —— 列出内置包（AC-01）
//   - `zelto policy-pack show <name>`     —— 预览该包会新增/修改的规则与门禁
//     命令，**不落盘**（AC-02）
//   - `zelto policy-pack apply <name>`    —— 把合并结果打印到 stdout（YAML），
//     带 `--output <path>` 才写文件，且拒绝写入保护域（AC-03 / C5）；
//     与现有规则冲突时列出冲突并退出非零、不输出提案（AC-04）；
//     **不直接改 policy/policy.yaml**，审阅后由人合并并重新锚定（AC-05）
//
// 命令在 index.ts 之外注册（同 mcp.ts / notify.ts 先例）：index.ts 不在本片
// 写集内，改不动命令导入清单；catalog.ts 在本片写集内，且被 info-help /
// completion 加载 —— 用副作用 import 把 policy-pack 登记进 commands 表。

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { loadPolicy } from '../../core/policy/data-access.js';
import { isProtectedPath } from '../../core/policy/engine.js';
import {
  findProtectedOverrideRules,
  mergePack,
  serializePackProposal,
} from '../../core/policy/template-apply.js';
import { findPack, listPackNames, listPacks } from '../../core/policy/templates/index.js';
import type { TemplateRule } from '../../core/policy/templates/types.js';
import type { PolicyRule } from '../../core/policy/types.js';
import { optionValueStrict, register } from './shared.js';

function printUsage(): void {
  console.error('Usage: zelto policy-pack <list|show|apply>');
  console.error('');
  console.error('  list                  List available policy packs');
  console.error('  show <name>           Preview what a pack would add/modify (no writes)');
  console.error('  apply <name> [--output <path>]');
  console.error('                        Print the merged policy proposal (YAML);');
  console.error('                        --output writes it to a file (protected paths refused)');
}

/** 第一个非旗标参数 —— 子命令的名字。 */
function positional(args: string[]): string | undefined {
  return args.find((a) => !a.startsWith('--'));
}

/** --output 的路径落进保护域（C5）？按相对当前目录的仓库内路径判定。 */
function isProtectedOutputPath(outputPath: string): boolean {
  const rel = relative(process.cwd(), resolve(outputPath)).replace(/\\/g, '/');
  return isProtectedPath(rel);
}

function formatRuleBrief(rule: TemplateRule): string {
  const match = [
    rule.match.path ? `path "${rule.match.path}"` : null,
    rule.match.operation ? `operation "${rule.match.operation}"` : null,
    rule.match.harness ? `harness "${rule.match.harness}"` : null,
  ]
    .filter((s): s is string => s !== null)
    .join(', ');
  return `  + ${rule.id}  ${rule.action} on ${match}  (basis: ${rule.basis})`;
}

function cmdList(): number {
  const packs = listPacks();
  if (packs.length === 0) {
    console.log('No policy packs available.');
    return 0;
  }
  console.log('可用流程包：');
  for (const pack of packs) {
    console.log(`  ${pack.name.padEnd(9)} ${pack.description}`);
  }
  return 0;
}

function cmdShow(name: string): number {
  const pack = findPack(name);
  if (!pack) {
    console.error(`Unknown policy pack: "${name}"`);
    console.error(`可用：${listPackNames().join(', ')}`);
    return 1;
  }

  const existing = (loadPolicy()?.rules ?? []) as PolicyRule[];
  const merge = mergePack(pack, existing);

  console.log(`流程包：${pack.name} — ${pack.description}`);
  console.log('');
  console.log(`新增规则（${merge.addedRules.length}）：`);
  for (const rule of merge.addedRules) {
    console.log(formatRuleBrief(rule));
  }
  if (merge.conflicts.length > 0) {
    console.log(`会与现有规则冲突（${merge.conflicts.length}，apply 将拒绝）：`);
    for (const c of merge.conflicts) {
      console.log(`  ✗ ${c.ruleId}：${c.reason}`);
    }
  } else if (merge.alreadyPresent.length > 0) {
    console.log(`已在策略中（${merge.alreadyPresent.length}，内容一致，无需变更）：`);
    for (const rule of merge.alreadyPresent) {
      console.log(`  · ${rule.id}`);
    }
  }
  console.log(`门禁命令（${pack.gateCommands.length}）：`);
  for (const cmd of pack.gateCommands) {
    const phase = cmd.phase ? ` (phase: ${cmd.phase})` : '';
    console.log(`  - ${cmd.name}: ${cmd.run}${phase}`);
  }
  return 0;
}

function cmdApply(name: string, output: string | undefined): number {
  const pack = findPack(name);
  if (!pack) {
    console.error(`Unknown policy pack: "${name}"`);
    console.error(`可用：${listPackNames().join(', ')}`);
    return 1;
  }

  // R4 / AC-06：模板自检 —— 含覆盖保护域规则的包拒绝应用。
  const violations = findProtectedOverrideRules(pack);
  if (violations.length > 0) {
    console.error(`流程包 "${pack.name}" 包含覆盖保护域的规则（C5），拒绝应用：`);
    for (const v of violations) {
      console.error(`  ✗ ${v.id}  match: ${v.match.path}  action: ${v.action}`);
    }
    return 1;
  }

  // AC-03 / C5：--output 指向保护域 → 拒绝写入。
  if (output !== undefined && isProtectedOutputPath(output)) {
    console.error(`拒绝写入保护域：${output}`);
    console.error('保护域（C5）：policy/**, .zelto/**, AGENTS.md, .cursor/rules/** 等');
    return 1;
  }

  const existing = (loadPolicy()?.rules ?? []) as PolicyRule[];
  const merge = mergePack(pack, existing);

  // AC-04：冲突 → 列出冲突并拒绝生成提案（退出非零、stdout 无提案）。
  if (merge.conflicts.length > 0) {
    console.error(`流程包 "${pack.name}" 与现有策略冲突，拒绝生成提案：`);
    for (const c of merge.conflicts) {
      console.error(`  ✗ ${c.ruleId}：${c.reason}`);
      console.error(
        `    现有：action=${c.existing.action} match=${JSON.stringify(c.existing.match)} ` +
          `basis="${c.existing.basis}"`,
      );
      console.error(
        `    模板：action=${c.template.action} match=${JSON.stringify(c.template.match)} ` +
          `basis="${c.template.basis}"`,
      );
    }
    return 1;
  }

  const proposal = serializePackProposal(pack, merge.mergedRules);

  // AC-03：apply 在 stdout 输出合并结果；带 --output 时**额外**写文件。
  if (output !== undefined) {
    mkdirSync(dirname(resolve(output)), { recursive: true });
    writeFileSync(resolve(output), proposal, 'utf-8');
    console.error(`提案已写入：${output}`);
  }

  process.stdout.write(proposal);
  process.stdout.write('\n');
  // AC-05：提示人合并并重新锚定 —— 未重新锚定时门禁拒绝开跑。
  process.stdout.write(
    '审阅后请自行合并进策略（policy/policy.yaml 与 .zelto/config.yaml），\n' +
      '然后重新锚定：zelto policy lock --update —— 未重新锚定时门禁拒绝开跑。\n',
  );
  return 0;
}

register('policy-pack', async (args) => {
  const [sub] = args;

  if (!sub || sub === '--help' || sub === '-h') {
    printUsage();
    return sub === '--help' || sub === '-h' ? 0 : 1;
  }

  if (sub === 'list') return cmdList();
  if (sub === 'show') {
    const name = positional(args.slice(1));
    if (!name) {
      console.error('Usage: zelto policy-pack show <name>');
      return 1;
    }
    return cmdShow(name);
  }
  if (sub === 'apply') {
    const name = positional(args.slice(1));
    if (!name) {
      console.error('Usage: zelto policy-pack apply <name> [--output <path>]');
      return 1;
    }
    return cmdApply(name, optionValueStrict(args, '--output'));
  }

  console.error(`Unknown policy-pack subcommand: "${sub}"`);
  printUsage();
  return 1;
});
