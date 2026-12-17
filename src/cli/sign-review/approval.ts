// 签字批准前的闸门装配（D-48）—— CLI 的 `--approve` 与 `--review` 共用这一份
//
// ── 为什么必须只有一份 ────────────────────────────────────────────────
//
// D-48 的病灶不是「没有闸门」，是**闸门装了却有一条路绕过它**：
// `zelto sign <id> --review` 能看见四项确认，`--approve` 却直接签字。
// 修的时候如果只给 `--approve` 装上，`--review` 末尾那个「确认签字？[y/N]」
// 就仍然是同一个后门 —— 人在页面上看见 ✗，敲个 y 照样签成。
//
// 所以：**判定只有一处**（本文件），两条入口都调它。
// 各写一份的话，下一次改判据必然只改到其中一处（ADR-106 §5 的老教训）。
//
// ── 「产物真落地」为什么默认豁免 ──────────────────────────────────────
//
// 产物要在**合并之后**才出现在主干里（ADR-059），而签字发生在合并之前 ——
// 这一项在签字阶段必然是 `not-in-trunk`。把它算作阻塞项，等于让任何一片
// 都签不了字（Web 驾驶舱的「确认签字」按钮永久灰色就是这么来的）。
// 它属于**合并**阶段的确认，不是签字阶段的。
//
// C3：判定本身是纯计算（`core/sign-review/`）；这里只做装配与 IO。

import {
  evaluateSignApprovalGate,
  SIGN_APPROVAL_DEFAULT_EXEMPT,
  type SignApprovalGate,
} from '../../core/sign-review/approval-gate.js';
import { evaluateSignChecks } from '../../core/sign-review/evaluate.js';
import { collectSignReviewFacts } from './collect-facts.js';

/**
 * 收集事实并跑签字闸门。
 *
 * 与 `sign --review` 的渲染走**同一套**事实收集与判定 ——
 * 不另写一份判据，否则两处会漂移（ADR-070 的核心诉求：判定只有一处）。
 */
export async function evaluateSignApproval(sliceId: string): Promise<SignApprovalGate> {
  const facts = await collectSignReviewFacts(sliceId);
  const checks = evaluateSignChecks(facts);
  return evaluateSignApprovalGate(checks, { excludeLabels: SIGN_APPROVAL_DEFAULT_EXEMPT });
}
