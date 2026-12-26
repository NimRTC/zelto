// Adapters barrel export
//
// 这里同时是**探测能力的统一入口**（doctor preflight 用）：
// 各个子模块各自探测自己那一层（executor / mcp / notify / llm key），
// 这里把它们聚合成一份结果，让 doctor 只依赖一个入口。

import { type ExecutorKind, type ExecutorProbeResult, probeExecutors } from './agent-command.js';
import { type LlmKeyProbe, probeLlmKey } from './llm/index.js';
import { type McpProbe, probeMcp } from './mcp/index.js';
import { type NotifyProbe, probeNotify } from './notify/index.js';

// ─── 探测能力（全部只读）────────────────────────────────────────────
//
// 四条纪律，任何探测都不得违反：
//   1. 只读：不写配置、不写 .zelto 状态、不改环境；
//   2. 不建会话：executor 探测只跑 `--version`，stdin 是 ignore；
//   3. 只读配置：mcp / notify 探测只读文件、不发网络请求；
//   4. 机密只出掩码：llm key 的原始值不离开探测函数。
export {
  type CommandAvailability,
  EXECUTOR_DEFAULT_COMMANDS,
  EXECUTOR_KINDS,
  type ExecutorKind,
  type ExecutorProbeResult,
  type ProbeOptions,
  probeCommand,
  probeExecutor,
  probeExecutors,
} from './agent-command.js';
export { ClaudeAgentAdapter } from './claude-agent/index.js';
export { ClaudeAgentSdkAdapter } from './claude-agent-sdk/index.js';
export { CursorAgentAdapter } from './cursor-agent/index.js';
export { type LlmKeyProbe, maskSecret, probeLlmKey, redactSecrets } from './llm/index.js';
export { type McpProbe, type ProbeLevel, probeMcp } from './mcp/index.js';
export {
  maskWebhookUrl,
  type NotifyChannelProbe,
  type NotifyProbe,
  probeNotify,
} from './notify/index.js';

/** 一次 preflight 探测的全部结果（doctor 直接消费）。 */
export interface PreflightProbes {
  /** 四种 executor 的可用性（固定顺序） */
  executors: ExecutorProbeResult[];
  /** MCP 层事实 */
  mcp: McpProbe;
  /** notify 层事实 */
  notify: NotifyProbe;
  /** LLM key 存在性（只含掩码） */
  llmKey: LlmKeyProbe;
}

/** preflight 探测的选项。 */
export interface PreflightProbeOptions {
  /** 项目根（读配置、查文件用） */
  root: string;
  /** 环境变量（解析 key / ${ENV} 引用用）；缺省 process.env */
  env?: NodeJS.ProcessEnv;
  /** executor 命令覆盖（缺省用各 executor 的默认命令） */
  commands?: Partial<Record<ExecutorKind, string>>;
  /** 只跑快速探测（不真跑 `--version`，只查存在 / 可执行） */
  quick?: boolean;
  /** `--version` 探测的超时（毫秒） */
  timeoutMs?: number;
}

/**
 * 跑一次完整的 preflight 探测。
 *
 * 全部只读、不会启动 agent 会话；executor 探测并发跑，结果顺序固定。
 */
export async function probePreflight(options: PreflightProbeOptions): Promise<PreflightProbes> {
  const env = options.env ?? process.env;
  const executors = await probeExecutors(options.commands, {
    smoke: options.quick ? false : undefined,
    timeoutMs: options.timeoutMs,
  });
  const mcp = probeMcp(options.root);
  const notify = probeNotify(options.root, env);
  // 配置里的 llm.apiKey 由调用方从已加载的配置传入；这里只读环境变量之外的兜底。
  const llmKey = probeLlmKey(undefined, env);
  return { executors, mcp, notify, llmKey };
}

/** 探测结果是否全部可用（给 doctor 定 exit code 用）。 */
export function probesAllAvailable(probes: PreflightProbes): boolean {
  return (
    probes.executors.every((e) => e.reason === null) &&
    probes.mcp.level !== 'error' &&
    probes.notify.level !== 'warn'
  );
}
