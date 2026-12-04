// 被保护域**遮蔽**的策略规则（ZD-069 修法 D）
//
// 病灶（NimRTC R7，2026-12-03）：
//
//   NimRTC 的 `policy/policy.yaml` 里**明确允许**写 `scripts/**`：
//
//     - id: allow-write-6
//       match:
//         path: "scripts/**"
//         operation: "write"
//       action: allow
//       reason: "Source directory — agents may write"
//
//   这条规则**永远不会生效** —— 内核的保护域（C5 / C8）优先级更高，
//   `scripts/**` 在 `PROTECTED_PATTERNS` 里。
//
//   但**没有任何地方告诉项目**「你这条规则是死的」。
//   项目作者看到 `allow-write-6` 会合理地以为 `scripts/` 可写 ——
//   于是 agent 第一次写文件就被拒，只能把问题抛回来问人。
//
// ── 为什么这比「没有这条规则」更糟 ─────────────────────────────────
//
//   没有规则 → 人看到「`scripts/` 不在允许范围」→ 知道要换地方。
//   有条**永不生效**的 allow 规则 → 人看到「明确允许」→ **信了它**。
//
//   静默失效的规则比缺失的规则更危险，因为它**看起来是对的**。
//
// ── 修法 ─────────────────────────────────────────────────────────────
//
//   把「静默失效」变成「明确告知」：
//   报告层（`zelto check` / `zelto why`）指出哪些 allow 规则被保护域覆盖、
//   永不生效。
//
//   **这不改变行为**（保护域的优先级本来就是这样），
//   只是让「失效」变成「可见」。
//
// C2: core/ 零第三方依赖；C3: 纯计算，不调模型、不触网。

import { matchPathCaseInsensitive, PROTECTED_PATTERNS } from '../policy/engine.js';
import type { PolicyConfig } from '../policy/types.js';

/** 一条被保护域遮蔽的规则。 */
export interface ShadowedRule {
  /** 规则 id */
  ruleId: string;
  /** 规则要匹配的路径 */
  path: string;
  /** 规则的动作（通常是被遮蔽的 `allow`） */
  action: string;
  /** 遮蔽它的保护域条目 */
  protectedPattern: string;
  /** 给人的话 */
  reason: string;
}

/**
 * 找出**被保护域遮蔽**的策略规则。
 *
 * 判据（三条都要满足）：
 *   1. 规则的动作是 `allow`（deny 规则被遮蔽没有意义 —— 保护域比 deny 更严，
 *      而且 deny 规则本来就是「更严」的方向，遮蔽它不改变任何结论）；
 *   2. 规则要匹配的路径**落在**某个保护域条目里；
 *   3. 规则**没有** `humanOnly` 之类的豁免（豁免了就不算遮蔽）。
 *
 * 为什么用**大小写不敏感**的匹配：与保护域判定本身同口径
 * （`matchPathCaseInsensitive`）—— 两处口径不一样的话，
 * 「保护域认得出、这里认不出」就又是一次漂移。
 *
 * @param policy 项目策略（`loadPolicyConfig()` 的结果）
 */
export function findShadowedRules(policy: PolicyConfig): ShadowedRule[] {
  const shadowed: ShadowedRule[] = [];

  for (const rule of policy.rules ?? []) {
    // 只关心 allow：deny 被遮蔽不改变结论（保护域比 deny 更硬）。
    if (rule.action !== 'allow') continue;

    const rulePath = rule.match?.path;
    if (!rulePath) continue;

    // 只对**人**生效的规则不算被遮蔽。
    //
    // 保护域拦的是 **agent**（C5：保护域防的是 agent，人必须能改策略），
    // 所以一条 `harness: human` 的 allow 规则与保护域**不冲突** ——
    // 它本来就不指望 agent 能用。
    const harness = rule.match?.harness;
    if (harness && harness !== 'agent') continue;

    for (const pattern of PROTECTED_PATTERNS) {
      if (!matchPathCaseInsensitive(pattern, rulePath)) continue;

      shadowed.push({
        ruleId: rule.id ?? '(无 id)',
        path: rulePath,
        action: rule.action,
        protectedPattern: pattern,
        reason:
          `规则 "${rule.id ?? '(无 id)'}" 允许写 "${rulePath}"，` +
          `但 "${rulePath}" 落在内核保护域 "${pattern}" 里 —— ` +
          `这条规则**永远不会生效**（保护域优先级更高，不可被任何策略规则覆盖）。`,
      });
      break; // 一条规则只报一次（第一个命中的保护域）
    }
  }

  return shadowed;
}

/**
 * 把「被遮蔽的规则」渲染成人能看的话。
 *
 * 措辞要点：说清「这条规则是**死的**」，而不是「这个路径被保护」。
 * 人看到「路径被保护」只会去换路径；看到「你的规则是死的」才会去改规则
 * （或者知道为什么改了没用）。
 */
export function renderShadowedRules(shadowed: ShadowedRule[]): string[] {
  if (shadowed.length === 0) return [];

  const lines: string[] = [`  ⚠️  ${shadowed.length} 条策略规则被内核保护域遮蔽（永不生效）：`];
  for (const s of shadowed.slice(0, 10)) {
    lines.push(`     · ${s.reason}`);
  }
  if (shadowed.length > 10) {
    lines.push(`     … 还有 ${shadowed.length - 10} 条`);
  }
  lines.push(
    '     → 保护域是硬约束（C5 / C8），不可被任何策略规则覆盖。',
    '     → 要让 agent 写这些路径，请改写集路径（选一个不在保护域里的目录）。',
  );
  return lines;
}
