// 契约演进的影响范围与升级指南（#10 / ADR-054）
//
// 这份模块只回答 `diffSchemas` 之后的两个问题：
//   1. 这次变化波及哪些字段、影响哪些方向（写入方 / 读取方 / 双方）？
//   2. 人签字接受之前，据此该做什么？
//
// C3：纯函数 —— 输入是变化集合与契约名，输出是结构化数据；
// 不读文件、不触网、不调模型。措辞全部由变化类别机械推导，
// 不对 schema 内容做任何"猜测性"解释（那就不是确定性判定了）。

import type { BreakingDirection, SchemaChange } from './evolution.js';

/** 影响范围里的一侧 */
export interface ImpactSide {
  direction: BreakingDirection;
  /** 受影响的路径（去重、排序） */
  paths: string[];
  /** 变化类别（去重、排序） */
  kinds: string[];
  /** 该类变化的条数 */
  count: number;
}

/** 一份契约的影响范围 */
export interface ContractImpact {
  name: string;
  /** 破坏性变化的条数 */
  breaking: number;
  /** 非破坏性变化的条数 */
  compatible: number;
  /** 按方向归拢的破坏性影响（只有实际有变化的方向才出现） */
  sides: ImpactSide[];
  /** 涉及的最外层字段路径（如 `$.properties.state`），去重排序 */
  affectedFields: string[];
  /** 一句话影响摘要（不编造具体消费者） */
  summary: string;
}

/** 升级指南里的一条动作 */
export interface UpgradeStep {
  /** 对应的变化类别 */
  kind: string;
  /** 变化路径 */
  path: string;
  /** 该做什么（机械推导的模板句） */
  action: string;
}

/** 升级指南 */
export interface UpgradeGuide {
  /** 受影响契约名 */
  name: string;
  steps: UpgradeStep[];
  /** 签字提示（没有破坏性变化时为 null） */
  signoff: string | null;
}

/**
 * 取变化路径的最外层字段：
 *   `$.properties.state.enum` → `$.properties.state`
 *   `$.required.state`        → `$.properties.state`
 *   `$.additionalProperties`  → `$`（契约整体）
 */
function fieldOf(path: string): string {
  const parts = path.split('.');
  if (parts[0] !== '$') return path;
  if (parts[1] === 'properties' && parts.length >= 3) return `$.properties.${parts[2]}`;
  if (parts[1] === 'required' && parts.length >= 3) return `$.properties.${parts[2]}`;
  if (parts[1] === 'items') return `${parts.slice(0, 2).join('.')}`;
  return '$';
}

const uniqueSorted = (xs: string[]): string[] => [...new Set(xs)].sort();

/** 算出一份契约变化的影响范围 */
export function describeImpact(name: string, changes: SchemaChange[]): ContractImpact {
  const breaking = changes.filter((c) => c.breaking);
  const directions = uniqueSorted(
    breaking.map((c) => c.direction).filter((d): d is BreakingDirection => d !== null),
  ) as BreakingDirection[];
  const sides = directions.map((direction) => {
    const hits = breaking.filter((c) => c.direction === direction);
    return {
      direction,
      paths: uniqueSorted(hits.map((c) => c.path)),
      kinds: uniqueSorted(hits.map((c) => c.kind)),
      count: hits.length,
    };
  });
  const affectedFields = uniqueSorted(changes.map((c) => fieldOf(c.path)));
  const summary =
    breaking.length === 0
      ? changes.length === 0
        ? '无变化。'
        : `${changes.length} 处兼容性变化，无破坏。`
      : `${breaking.length} 处破坏性变化，影响 ${directions
          .map((d) => (d === 'writer' ? '写入方' : '读取方'))
          .join(' / ')}；涉及 ${affectedFields.length} 个字段路径。`;
  return {
    name,
    breaking: breaking.length,
    compatible: changes.length - breaking.length,
    sides,
    affectedFields,
    summary,
  };
}

/** 每种变化类别对应的固定动作模板 —— 不认识的种类如实说"人工评估" */
const ACTIONS: Record<string, string> = {
  required_added: '旧数据补齐该必填字段，或让字段继续可选。',
  required_removed: '读取方停止依赖该字段必填，并确认能处理缺失。',
  type_narrowed: '检查旧数据里是否存在新 type 之外的值，升级前迁移。',
  type_widened: '通知读取方支持新增的类型分支。',
  type_changed: '人工评估新旧类型映射，不能自动放行。',
  enum_value_removed: '把旧数据里已废弃的取值迁移到仍保留的取值。',
  enum_value_added: '通知读取方接受新取值，确认下游 switch/校验不漏分支。',
  enum_added: '检查旧数据是否都落在新 enum 内。',
  enum_removed: '通知读取方新数据取值不再受 enum 约束。',
  additional_properties_closed: '清理旧数据里的额外字段，或保持契约开放。',
  additional_properties_opened: '通知读取方忽略未知的额外字段。',
  property_removed: '人工评估删除字段的影响范围。',
  property_added: '通知读取方接受新增的可选字段。',
  min_length_raised: '把过短的旧值补长到新的最小长度。',
  max_length_lowered: '把过长的旧值截短或改写。',
  minimum_raised: '把低于新下界的旧值抬到新下界。',
  maximum_lowered: '把高于新上界的旧值压到新上界。',
  pattern_added: '检查旧值是否都满足新 pattern。',
  pattern_changed: '人工评估新旧 pattern 的迁移规则。',
  items_added: '检查数组元素是否都满足新的 items 约束。',
};

/** 生成升级指南：只在有变化时给步骤；不编造具体文件名与通知人 */
export function buildUpgradeGuide(name: string, changes: SchemaChange[]): UpgradeGuide {
  const steps = changes
    .filter((c) => c.breaking)
    .map((c) => ({
      kind: c.kind,
      path: c.path,
      action: ACTIONS[c.kind] ?? `人工评估变化：${c.message}`,
    }));
  return {
    name,
    steps,
    signoff:
      steps.length === 0
        ? null
        : `${name} 有 ${steps.length} 处破坏性变化 —— 按上面步骤逐条处理后，由人显式运行 zelto contract baseline 签字接受。`,
  };
}

/** 把影响范围渲染成给人看的多行文本 */
export function renderImpact(impact: ContractImpact): string {
  const lines: string[] = [`  ${impact.summary}`];
  for (const side of impact.sides) {
    const dir = side.direction === 'writer' ? '写入方' : '读取方';
    lines.push(`  ${dir}：${side.count} 处 —— ${side.paths.join(', ')}`);
  }
  return lines.join('\n');
}

/** 把升级指南渲染成给人看的多行文本 */
export function renderUpgradeGuide(guide: UpgradeGuide): string {
  if (guide.steps.length === 0) return '  （无需升级动作）';
  return guide.steps.map((s) => `  → ${s.path}  ${s.action}`).join('\n');
}
