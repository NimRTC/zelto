// Doctor 预检核心（v2-doctor-core）—— 纯判定，事实由调用方注入。
//
// 这里的每一条判定都只吃**已经读好的事实**（版本号字符串、可用性布尔、
// 已脱敏的 key 状态、枚举结论），不读盘、不 spawn、不调模型、不触网。
// 采集事实是 CLI / adapters 层的事（C2：core 不得 import adapters）。
//
// 与 `doctor.ts` 的关系：
//   - 复用同一套 `CheckLevel` / `DoctorCheck` 形状与「汇总取最差」的纪律；
//   - 既有仓库健康检查（build-lock / deps / worktree / events）语义不变；
//   - 本文件只**追加**安装/运行预检的判定，并给出建议退出码
//     （error → 1，warn/ok → 0，与既有 doctor 一致）。
//
// 失败语义（ADR-156 同一纪律）：判不出来 ≠ 判为健康。
// 版本号解析不了时报 warn 并说清「判不了」，不静默当成 ok。

import type { CheckLevel, DoctorCheck } from './doctor.js';

/** package.json engines.node 的下限（`>=22.0.0`）。 */
export const NODE_ENGINES_MINIMUM_MAJOR = 22;

/** git worktree 相关能力建议的最低版本。 */
export const GIT_RECOMMENDED_MINIMUM = '2.38';

/** 四种 executor（与 adapters 层的 ExecutorKind 同集合；core 不 import 它）。 */
export type ExecutorKind = 'acp' | 'claude-agent' | 'claude-agent-sdk' | 'cursor-agent';

/** 固定顺序 —— 保证同样的输入永远得到同样的报告顺序（确定性）。 */
export const EXECUTOR_KINDS: readonly ExecutorKind[] = [
  'claude-agent',
  'claude-agent-sdk',
  'cursor-agent',
  'acp',
];

/**
 * 各 executor 缺省的可执行命令（纯数据，仅用于诊断/修复文本）。
 *
 * 与 `adapters/agent-command.ts` 的 EXECUTOR_DEFAULT_COMMANDS 是同一口径，
 * 但 core 不能 import adapters（C2），所以这里只抄一份**提示文本**；
 * 真正的探测命令由 CLI 层注入（`ExecutorFact.command` 可覆盖）。
 */
const EXECUTOR_COMMAND_HINTS: Readonly<Record<ExecutorKind, string>> = {
  'claude-agent': 'claude',
  'claude-agent-sdk': 'claude',
  'cursor-agent': 'cursor-agent',
  acp: 'cursor-agent acp',
};

/** Cursor hook 的 failClosed 结论（来自 hook preflight 的只读事实）。 */
export type CursorFailClosedFact = 'enforced' | 'not-enforced' | 'not-installed';

/** LLM key 事实：只允许脱敏后的展示串进入 core。 */
export interface LlmKeyFact {
  /** 是否已有可用 key */
  ready: boolean;
  /** 已脱敏的展示串（例如 `***abcd`）；未就绪时为 null。绝不传原始 key。 */
  masked: string | null;
}

/** 单个 executor 的可用性事实。 */
export interface ExecutorFact {
  /** CLI 在不在、能不能跑 */
  available: boolean;
  /** 实际探测的命令串；缺省用 EXECUTOR_COMMAND_HINTS */
  command?: string;
}

/** 预检的全部输入事实（由 CLI 层采集后注入）。 */
export interface PreflightFacts {
  /** `node --version` 原文，例如 `v22.0.0` */
  nodeVersion: string;
  /** `git --version` 解析出的版本号，例如 `2.49.0`；git 缺失时为 null */
  gitVersion: string | null;
  /** 四种 executor 的可用性；缺项按「不可用」判 */
  executors: Partial<Record<ExecutorKind, ExecutorFact>>;
  /** Cursor hook 是否显式 failClosed */
  cursorFailClosed: CursorFailClosedFact;
  /** LLM key 的脱敏状态 */
  llmKey: LlmKeyFact;
  /** `.zelto/` 目录是否可读 */
  zeltoReadable: boolean;
  /** 驾驶舱 web 是否绑定在非回环地址（token 可能被远端访问） */
  webExposed: boolean;
}

/**
 * 预检检查项 —— 在 `DoctorCheck` 上追加一个可执行的修复建议。
 *
 * 多出来的字段不影响既有消费者：`DoctorCheck` 的字段一个不少、语义不变。
 */
export interface PreflightCheck extends DoctorCheck {
  /** 修复命令/说明；无需修复时为 null */
  fix: string | null;
}

/** 预检报告 —— 与 `DoctorReport` 结构兼容，外加建议退出码。 */
export interface PreflightReport {
  /** 汇总级别：任一 error → error；否则任一 warn → warn；否则 ok */
  level: CheckLevel;
  checks: PreflightCheck[];
  /** 建议退出码：error → 1，warn/ok → 0 */
  suggestedExitCode: 0 | 1;
}

const LEVEL_ORDER: Record<CheckLevel, number> = { ok: 0, warn: 1, error: 2 };

function worst(a: CheckLevel, b: CheckLevel): CheckLevel {
  return LEVEL_ORDER[b] > LEVEL_ORDER[a] ? b : a;
}

/** 退出码口径（与既有 doctor 一致）：只有 error 才是 1。 */
export function suggestedExitCode(level: CheckLevel): 0 | 1 {
  return level === 'error' ? 1 : 0;
}

// ── Node ───────────────────────────────────────────────────────────────────

function parseNodeMajor(version: string): number | null {
  const match = /^v?(\d+)/.exec(version.trim());
  return match ? Number(match[1]) : null;
}

/** Node 版本：低于 engines 下限是 error；解析不了是 warn（判不了 ≠ 健康）。 */
export function judgeNodeVersion(nodeVersion: string): PreflightCheck {
  const major = parseNodeMajor(nodeVersion);
  if (major === null) {
    return {
      id: 'node',
      title: 'Node 版本',
      level: 'warn',
      details: [`Node：${nodeVersion}`, '  版本号解析不了，无法确认是否满足 engines（不当作健康）'],
      fix: `修复：确认 \`node --version\` 可运行，并安装 Node >= ${NODE_ENGINES_MINIMUM_MAJOR}`,
    };
  }
  if (major < NODE_ENGINES_MINIMUM_MAJOR) {
    return {
      id: 'node',
      title: 'Node 版本',
      level: 'error',
      details: [
        `Node：${nodeVersion}（低于 package.json engines 下限 >= ${NODE_ENGINES_MINIMUM_MAJOR}）`,
      ],
      fix: `修复：升级 Node 到 >= ${NODE_ENGINES_MINIMUM_MAJOR}（nvm install 22，或从 https://nodejs.org/ 安装）`,
    };
  }
  return {
    id: 'node',
    title: 'Node 版本',
    level: 'ok',
    details: [`Node：${nodeVersion}（满足 engines >= ${NODE_ENGINES_MINIMUM_MAJOR}）`],
    fix: null,
  };
}

// ── git ───────────────────────────────────────────────────────────────────

function parseGitVersion(version: string): [number, number, number] | null {
  const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(version);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
}

/**
 * git 版本：缺失或 <2.38 都是**降级**（warn），不是 error。
 *
 * 无 git / 旧 git 时 zelto 仍能以「当前目录运行」的降级形态工作
 * （无 worktree 隔离），所以不该拒绝启动，但必须让人看见。
 */
export function judgeGitVersion(gitVersion: string | null): PreflightCheck {
  if (gitVersion === null || gitVersion.trim() === '') {
    return {
      id: 'git',
      title: 'git 版本',
      level: 'warn',
      details: [
        'git：缺失（不在 PATH 上）',
        '  降级：无 worktree 隔离，只能以当前目录运行（current-dir 形态）',
      ],
      fix: '修复：安装 git（https://git-scm.com/）并确保在 PATH 上；无 git 时以 current-dir 降级形态运行',
    };
  }
  const parsed = parseGitVersion(gitVersion);
  if (parsed === null) {
    return {
      id: 'git',
      title: 'git 版本',
      level: 'warn',
      details: [`git：${gitVersion}（版本号解析不了 → 按降级处理）`],
      fix: `修复：确认 \`git --version\` 输出正常，并升级 git 到 >= ${GIT_RECOMMENDED_MINIMUM}`,
    };
  }
  const [major, minor] = parsed;
  if (major < 2 || (major === 2 && minor < 38)) {
    return {
      id: 'git',
      title: 'git 版本',
      level: 'warn',
      details: [
        `git：${gitVersion}（降级：低于 ${GIT_RECOMMENDED_MINIMUM}，worktree 相关能力可能不可用）`,
        '  降级：只能以当前目录运行（current-dir 形态），无 worktree 隔离',
      ],
      fix: `修复：升级 git 到 >= ${GIT_RECOMMENDED_MINIMUM}（https://git-scm.com/）`,
    };
  }
  return {
    id: 'git',
    title: 'git 版本',
    level: 'ok',
    details: [`git：${gitVersion}`],
    fix: null,
  };
}

// ── executor ──────────────────────────────────────────────────────────────

/**
 * 单个 executor 的可用性。
 *
 * 缺失项是 warn：没有某个 executor 只意味着那一族 agent 用不了，
 * 不是安装本身坏了。修复文本给出可执行的命令形态（含命令名）。
 */
export function judgeExecutor(kind: ExecutorKind, fact?: ExecutorFact): PreflightCheck {
  const command = fact?.command ?? EXECUTOR_COMMAND_HINTS[kind];
  if (fact?.available === true) {
    return {
      id: `executor:${kind}`,
      title: `executor ${kind}`,
      level: 'ok',
      details: [`executor ${kind}：可用（${command}）`],
      fix: null,
    };
  }
  return {
    id: `executor:${kind}`,
    title: `executor ${kind}`,
    level: 'warn',
    details: [`executor ${kind}：不可用（${command} 找不到或跑不起来）`],
    fix: `修复：安装 ${command} 并确保在 PATH 上（\`${command} --version\` 应退出 0），或改 .zelto/config.yaml 的 agent.command`,
  };
}

// ── hook failClosed ───────────────────────────────────────────────────────

/**
 * Cursor hook 的 failClosed：
 *   enforced      → ok
 *   not-enforced  → error（装上了却不 fail closed = 看不见的失效，强度低于 C9）
 *   not-installed → warn（还没装，不是配置错误）
 */
export function judgeCursorFailClosed(state: CursorFailClosedFact): PreflightCheck {
  if (state === 'enforced') {
    return {
      id: 'hook',
      title: 'hook 安装与 failClosed',
      level: 'ok',
      details: ['Cursor hook：已安装且显式 failClosed（hook 出错也阻断）'],
      fix: null,
    };
  }
  if (state === 'not-enforced') {
    return {
      id: 'hook',
      title: 'hook 安装与 failClosed',
      level: 'error',
      details: [
        'Cursor hook：已安装但未强制 failClosed（hook 出错会放行，违反 C9 的 fail closed）',
      ],
      fix: '修复：在 .cursor/hooks.json 的 zelto 条目上设置 failClosed: true（重跑 `zelto hook --install --cursor-only` 会写入）',
    };
  }
  return {
    id: 'hook',
    title: 'hook 安装与 failClosed',
    level: 'warn',
    details: ['Cursor hook：未安装（写集守卫尚未生效）'],
    fix: '修复：运行 `zelto hook --install --cursor-only` 安装 Cursor hook',
  };
}

// ── LLM key ──────────────────────────────────────────────────────────────

/**
 * LLM key：只呈现脱敏状态。
 *
 * `masked` 原样透出，绝不重新拼装或回显完整 key；未就绪时 warn
 * （LLM 通路不可用不阻断开发，只影响 clarify/spec/stall）。
 */
export function judgeLlmKey(fact: LlmKeyFact): PreflightCheck {
  if (fact.ready) {
    const masked = fact.masked ?? '***';
    return {
      id: 'llm-key',
      title: 'LLM key',
      level: 'ok',
      details: [`LLM key：已就绪（${masked}）`],
      fix: null,
    };
  }
  return {
    id: 'llm-key',
    title: 'LLM key',
    level: 'warn',
    details: ['LLM key：未就绪（未配置）'],
    fix: '修复：设置 ZELTO_LLM_API_KEY（或 DEEPSEEK_API_KEY），或在 .zelto/config.yaml 的 llm.apiKey 里配置',
  };
}

// ── .zelto 可读性 ─────────────────────────────────────────────────────────

/** `.zelto/` 不可读是 error：没有状态目录 zelto 无法工作。 */
export function judgeZeltoReadable(readable: boolean): PreflightCheck {
  if (readable) {
    return {
      id: 'zelto-state',
      title: '.zelto 可读性',
      level: 'ok',
      details: ['.zelto/：可读'],
      fix: null,
    };
  }
  return {
    id: 'zelto-state',
    title: '.zelto 可读性',
    level: 'error',
    details: ['.zelto/：不可读或已损坏'],
    fix: '修复：检查 .zelto/ 的权限与内容；缺状态时运行 `zelto init` 重建最小状态，损坏时从备份恢复（zelto state --backup）',
  };
}

// ── 驾驶舱 web 暴露 ──────────────────────────────────────────────────────

/** 非回环暴露是 warn：token 可能被远端访问。 */
export function judgeWebExposure(exposed: boolean): PreflightCheck {
  if (!exposed) {
    return {
      id: 'web-token',
      title: '驾驶舱 token 风险',
      level: 'ok',
      details: ['驾驶舱 web：只绑定回环地址（127.0.0.1）'],
      fix: null,
    };
  }
  return {
    id: 'web-token',
    title: '驾驶舱 token 风险',
    level: 'warn',
    details: ['驾驶舱 web：绑定在非回环地址，token 可能被远端访问'],
    fix: '修复：改绑回环地址（`zelto web --host 127.0.0.1`），或确认 token 强度并限制网络访问',
  };
}

// ── 汇总 ─────────────────────────────────────────────────────────────────

/**
 * 跑全部预检判定。纯函数：同输入同输出，不读盘、不调模型、不触网（C3）。
 */
export function runPreflight(facts: PreflightFacts): PreflightReport {
  const checks: PreflightCheck[] = [
    judgeNodeVersion(facts.nodeVersion),
    judgeGitVersion(facts.gitVersion),
    ...EXECUTOR_KINDS.map((kind) => judgeExecutor(kind, facts.executors[kind])),
    judgeCursorFailClosed(facts.cursorFailClosed),
    judgeLlmKey(facts.llmKey),
    judgeZeltoReadable(facts.zeltoReadable),
    judgeWebExposure(facts.webExposed),
  ];
  let level: CheckLevel = 'ok';
  for (const check of checks) level = worst(level, check.level);
  return { level, checks, suggestedExitCode: suggestedExitCode(level) };
}
