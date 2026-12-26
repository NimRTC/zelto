// 起跑前确定「用哪个后端、跑哪条命令」（ADR-189 的接入点之一）
//
// ## 为什么单独一个文件
//
// 这段本来长在 `core-slice.ts` 的 `run` 里，四种来源混在一处：命令行 flag、
// 配置默认、ADR-189 的待消费改绑、以及「打错字的 adapter 名要当场报错」。
// `core-slice.ts` 被文件大小棘轮钉住只许变小（`tests/file-size-guard.test.ts`），
// 而这块逻辑本身是自洽的「起跑前解析后端」，抽出来两边都受益。
//
// ## 三条不变式（改这里之前先看）
//
// 1. **只回一个后端**：`adapterType` 就是这一轮真正用的。`run` 里有四处按它取
//    后端（命令、harness、写集守卫、适配器工厂），留第二份「有效后端」迟早有
//    一处忘了改 —— 表面上换了后端，实际还按旧后端装钩子，判定静默失效。
// 2. **`--adapter` 永远赢**：人手写的 flag 压过待消费的改绑（ADR-189）。
// 3. **打错字的 adapter 名当场报错**，不静默落回 `claude-agent`（ADR-133 教训）。
//
// ## 与 ADR-133 的关系
//
// ACP 走**独立**的命令来源（`agent.acp.command`）。拿 `cfg.agent.command`
// （默认 `npx claude-code`）去对比，ACP 场景会得出「你用的是命令行传的 --agent」
// 这种误导性提示 —— 而实际上用户什么都没传。

import type { RebindRecord } from '../../core/rebind/index.js';
import { resolveRunAdapterForSlice } from './rebind-wire.js';
import {
  optionValue,
  optionValueStrict,
  resolveAcpCommand,
  resolveAgentCommand,
  validateAdapterName,
} from './shared.js';

/** 只取这段逻辑真要用的配置字段（结构化类型，避免把整份 config 拖进来）。 */
export interface AgentCfg {
  agent: { adapter?: string; command: string; acp?: { command?: string } };
}

export interface RunAdapterSetup {
  /** 这一轮真正用的后端（未指定则为 undefined → 由配置默认决定）。 */
  adapterType: string | undefined;
  /** agent 名（`--agent` 优先，否则按后端给默认命令）。 */
  agentName: string;
  /** 探测「这条命令在不在」时用的命令。 */
  agentCmd: string;
  /** adapter 名打错时的错误文本；非 null 就该当场报错退出。 */
  adapterError: string | null;
  /** 用了待消费的改绑时，打给人看的一句话。 */
  rebindNotice: string | null;
  /** 待消费的改绑（起跑后、适配器造好再销账）。 */
  pendingRebind: RebindRecord | null;
}

export function setupRunAdapter(args: string[], sliceId: string, cfg: AgentCfg): RunAdapterSetup {
  const rebind = resolveRunAdapterForSlice(optionValueStrict(args, '--adapter'), sliceId);
  const adapterType = rebind.adapter;
  const effective = adapterType ?? cfg.agent.adapter;
  return {
    adapterType,
    // **adapter 决定默认命令**：Cursor 侧默认是 `cursor-agent`，不是配置里那个
    // `npx claude-code` —— 复用它会起一个 claude 进程，表面上「跑的是 Cursor」，
    // 实际跑的是 Claude。
    agentName: optionValue(args, '--agent', resolveAgentCommand(effective, undefined, cfg)),
    agentCmd: effective === 'acp' ? resolveAcpCommand(cfg) : cfg.agent.command,
    adapterError: validateAdapterName(adapterType),
    rebindNotice: rebind.notice ?? null,
    pendingRebind: rebind.pending,
  };
}
