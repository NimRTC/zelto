// Policy engine — rule matching and decision making
// Pure function, zero dependencies, deterministic

import { createHash } from 'node:crypto';
import { normalize } from 'node:path';
import { isZeltoManagedSpecPath } from '../project/managed-paths.js';
import type { Decision, PolicyConfig, PolicyDecision, PolicyRule } from './types.js';

/**
 * 保护域（C5 / C8）：硬编码，**不可被任何策略规则覆盖**。
 *
 * 这是保护域的唯一真源 —— 报告层、hook 判定层都从这里取，
 * 不允许各自抄一份（抄一份就多一处漂移点，而漂移的后果是
 * 「本该拦住的文件被放行」）。
 *
 * 变更保护域等于变更不变量，必须走 ADR。
 */
export const PROTECTED_PATTERNS: readonly string[] = [
  'policy/**',
  '.zelto/**',
  'AGENTS.md',
  '.cursor/rules/**',
  '.gitignore',
  'zelto-hook',
  'zelto-hook.exe',
  '.github/workflows/**',
  'scripts/**',
  'package.json',
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
];

/**
 * glob 模式 → 正则源码（不含 flag）。
 *
 * **大小写敏感**（ADR-155 决策 1）。
 *
 * 为什么共享原语必须敏感：写集匹配与 policy 规则匹配都走这里，
 * 而这两个方向都是**放行**方向 —— 大小写不敏感意味着
 * 「写集 `src/**` 放行 `SRC/x.ts`」、「policy 的 deny 规则被大小写变体绕过」。
 * 那等于 C9（写集运行时强制）失效。
 *
 * 需要不敏感语义的只有保护域 —— 那是**收紧**方向，
 * 误伤代价是多报一次 deny，不违反 C5。见 {@link matchPathCaseInsensitive}。
 */
function globToRegExpSource(pattern: string): string {
  return pattern
    .replace(/\*\*\//g, '<<<DS>>>/') // **/ → sentinel (keeps trailing / for later)
    .replace(/\*\*/g, '<<<DSB>>>') // bare ** → different sentinel
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&') // escape all regex metacharacters
    .replace(/\*/g, '[^/]*')
    .replace(/<<<DS>>>\//g, '(.+/|)') // **/ → zero-or-more dirs (with optional /)
    .replace(/<<<DSB>>>/g, '.*'); // bare ** → any path
}

/**
 * glob 模式匹配 —— **大小写敏感**（ADR-155 决策 1）。
 *
 * 全代码库唯一的 glob 判定基准：写集匹配、policy 规则匹配都走它。
 * 语义与 POSIX 一致：模式写什么就是什么。
 */
export function matchPath(pattern: string, path: string): boolean {
  return new RegExp(`^${globToRegExpSource(pattern)}$`).test(path);
}

/**
 * glob 模式匹配 —— **大小写不敏感**。
 *
 * **只给保护域用**（ADR-154 §5 决策 2 / ADR-155 决策 1）。
 *
 * 为什么保护域可以放宽而写集不行：两者方向相反。
 *   - 保护域是**收紧**方向：不敏感 ⇒ `PACKAGE.JSON` 也被拦住（Windows 上
 *     不敏感是必需的），代价只是「多报一次 deny」。
 *   - 写集是**放行**方向：不敏感 ⇒ 越界路径被当作在写集内 ⇒ C9 失效。
 *
 * 与 {@link matchPath} 分开，是为了让「谁在用哪个口径」一眼可见。
 */
export function matchPathCaseInsensitive(pattern: string, path: string): boolean {
  return new RegExp(`^${globToRegExpSource(pattern)}$`, 'i').test(path);
}

export function isProtectedPath(path: string): boolean {
  return PROTECTED_PATTERNS.some((p) => matchPathCaseInsensitive(p, path));
}

export function hashPolicy(content: string): string {
  return `sha256:${createHash('sha256').update(content).digest('hex')}`;
}

/**
 * 保护域对「谁」的约束不同（D-24）。
 *
 * C5 说「保护域硬编码、不可被任何策略规则覆盖」—— 保护域防的是 **agent**。
 * 但**人必须能改策略**：C5 的配套流程是「人改 `policy/policy.yaml` →
 * `zelto policy lock --update` 重新锚定」，拦掉人的提交会让这条流程走不通。
 *
 * 判据由**调用方**给出（git hook 脚本看提交那一刻的环境变量，
 * 判出 `git-agent` / `git-human`）。本函数只做一件事：
 * 把「这是不是 agent 发起的」翻译成「保护域拦不拦」。
 *
 * **未知一律从严**（fail closed）：判成「人」等于给保护域开后门。
 */
export function isAgentContext(harness?: string): boolean {
  return harness !== 'git-human' && harness !== 'human';
}

/**
 * 判定一次策略决定。
 *
 * @param agentContext 这次请求是不是**agent 发起的**。
 *   默认 `true`（按 agent 口径判定，最严）——
 *   诊断类命令（`zelto policy check` / `zelto hook <path>`）问的是
 *   「这个路径受不受保护」，答案是「受保护」才有意义；
 *   只有真正执行拦截的 git hook 才按实际发起方区分。
 */
export function evaluatePolicy(
  config: PolicyConfig,
  path: string,
  operation: string,
  policyVersion: string,
  agentContext: boolean = true,
): PolicyDecision {
  // 1. Check protected domain first (0a/0b) — highest priority, hardcoded
  if (isProtectedPath(path) && operation === 'write') {
    // agent → 一律 deny（C5 的本意：agent 不许解除对自己的约束）
    // 人 → 放行，但 guidance 说清改完策略要重新锚定
    if (!agentContext) {
      return {
        decision: 'allow',
        ruleId: 'protected:human',
        basis: 'AGENTS.md#禁区',
        guidance:
          `Path "${path}" is in the protected domain. ` +
          `Humans may change it directly; if you changed policy/policy.yaml, ` +
          `re-anchor it with \`zelto policy lock --update\`. ` +
          `Agent-originated changes are always denied.`,
        policyVersion,
      };
    }
    return {
      decision: 'deny',
      ruleId: 'protected:0b',
      basis: 'AGENTS.md#禁区',
      guidance: `Path "${path}" is in the protected domain and cannot be modified by an agent.`,
      policyVersion,
    };
  }

  // 2. Check for path escape (outside project root)
  const normalized = normalize(path);
  if (normalized.startsWith('..') || path.startsWith('/') || path.includes(':\\')) {
    return {
      decision: 'deny',
      ruleId: 'protected:0a',
      basis: 'AGENTS.md#禁区',
      guidance: `Path "${path}" escapes the project root.`,
      policyVersion,
    };
  }

  // 3. Sort rules by priority (highest first), then evaluate
  const sorted = [...config.rules].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));

  let finalDecision: Decision | null = null;
  let matchedRule: PolicyRule | null = null;

  for (const rule of sorted) {
    // Check if rule matches
    if (rule.match.path && !matchPath(rule.match.path, path)) continue;
    if (rule.match.operation && rule.match.operation !== operation) continue;

    // Found a match — deny overrides
    if (rule.action === 'deny') {
      return {
        decision: 'deny',
        ruleId: rule.id,
        basis: rule.basis,
        guidance: rule.guidance ?? null,
        policyVersion,
      };
    }

    // allow/ask — take the first match (priority order)
    if (finalDecision === null) {
      finalDecision = rule.action;
      matchedRule = rule;
    }
  }

  if (finalDecision && matchedRule) {
    return {
      decision: finalDecision,
      ruleId: matchedRule.id,
      basis: matchedRule.basis,
      guidance: matchedRule.guidance ?? null,
      policyVersion,
    };
  }

  // 4. Default: deny with guidance
  //
  // 例外：zelto 托管的规格文件（ADR-054）。
  //
  // `specs/slices/*.md` 是**zelto 自己写的**：人批准规格时写入，隔离运行时
  // 复制进 worktree，合并时提交回主干。所以它在提交 diff 里出现是正常的，
  // 报「不在策略允许范围内」是假警报 —— 提交这个文件的人就是 zelto 自己。
  //
  // 为什么放在**兜底**这一档、而不是判定之前就放行：策略里显式写的
  // deny 规则必须仍然拦得住 —— 「豁免托管文件」不能变成
  // 「谁都能改策略把保护解除」。人想真拦它，写一条 deny 规则即可。
  //
  // 这里放行的只是**提交时刻的策略判定**。更细的边界没有放松：
  //   - agent 能不能写它，由写集预约管（预留在 `.zelto/locks/<id>.json`）；
  //   - worktree 里的规格副本被改动，由托管文件哈希审计报篡改。
  if (operation === 'write' && isZeltoManagedSpecPath(path)) {
    return {
      decision: 'allow',
      ruleId: 'zelto:managed-spec',
      basis: 'zelto:managed-spec',
      guidance: null,
      policyVersion,
    };
  }

  return {
    decision: 'deny',
    ruleId: 'default',
    basis: 'policy.yaml#default',
    guidance: `No matching rule for "${operation}" on "${path}". Add a rule to policy.yaml if this should be allowed.`,
    policyVersion,
  };
}

export function checkAnchor(
  currentHash: string,
  anchorHash: string | null,
): { valid: boolean; mismatch: boolean } {
  if (!anchorHash) {
    return { valid: false, mismatch: true };
  }
  return { valid: currentHash === anchorHash, mismatch: currentHash !== anchorHash };
}
