// 停机分类 → 「下一步做什么」的一句话建议
//
// 病灶（优化方案 #5「更好的错误报告」）：
// `zelto stall <id>` 已经给出分类（10 类）、重试次数、存活状态，
// 但人看完还得自己决定下一步。分类与实际该做的动作是一一对应的，
// 让每个看的人重新推一遍，就是同一个判断重复做 N 次。
//
// C3：纯映射，不读文件、不调模型、不触网。
// C6：core/ 内，不依赖 adapters/。

import type { StallClass } from './types.js';

/**
 * 这个停机分类的下一步建议。
 *
 * 只给**可执行的**动作（命令或明确的判断），不给「请检查一下」这种空话。
 * 未知分类返回 null —— 不编造建议。
 */
export function stallNextStep(cls: StallClass | null): string | null {
  switch (cls) {
    case 'permission_prompt':
      return '策略在等确认：看 policy 判定原因（zelto policy why <tool>），确认后重跑。';
    case 'environment_failure':
      return '先修环境再重跑：zelto doctor 看依赖/构建锁，然后 zelto run <id>。';
    case 'context_exhaustion':
      return '上下文耗尽：拆小这一片或让规格更聚焦（zelto clarify <id>），再 zelto resume。';
    case 'cognitive_stuck':
      return '反复卡在同一处：改规格或给 agent 更明确的约束，再 zelto resume。';
    case 'plan_gate':
      return 'agent 在等计划批准：审阅计划（zelto plan ...），确认后 zelto resume。';
    case 'budget_exhausted':
      return '预算耗尽：调高预算或缩小范围，再 zelto resume。';
    case 'gate_retry':
      return '门禁重试已用尽：按下面的失败证据修，再 zelto run <id>（重试预算可用 --reset-retry）。';
    case 'agent_question':
      return 'agent 在提问：回答它（zelto question ...），然后 zelto resume。';
    case 'human_halt':
      return '人工拉闸：处理完现场后 zelto resume（或用 zelto halt --rollback 回退）。';
    case 'usage_limit':
      return '服务端配额耗尽：等额度恢复或换凭据，再 zelto resume。';
    default:
      return null;
  }
}
