// 归属判据的消费端 —— 「本片不越界」的唯一实现（ADR-160）
//
// ── 这是什么 ──────────────────────────────────────────────────────────
//
//   「改动不得越过写集」这条验收标准问的是：
//
//       当前工作树里的改动，是**本片**造成的吗？
//
//   但工作树是**共享**的。别的会话正在改的文件全都出现在同一个
//   `git status` 里 —— 于是旧判据把「别人的活」算成「本片越界」。
//
//   实测（2026-12-04）：8 份验收套件同时红，而越界清单在两次跑之间
//   **换成了另外两个文件**（另一个会话在这期间又写了两个新文件）。
//   **红灯不可信比没有红灯更坏** —— 真问题会被放过。
//
//   修法（ADR-160）：判据从「位置」换成「**归属**」——
//   先确定「哪些改动是本片的」，再判写集。
//
// ── 三档判据强度 ──────────────────────────────────────────────────────
//
//   `exact`   —— 有运行时基线（D-29）→ 别的会话的改动**不进判据**。
//   `weak`    —— 无基线（历史切片）→ 退回「写集 + 豁免表」（= 现状）。
//   `unknown` —— 连兜底都没有 → **不判越界，但必须说出来**。
//
//   为什么要有 `weak` 这一档：它让「这条判据很弱」显形，
//   而不是伪装成「精确」或「判不了」。
//   ADR-157 的纪律：「判不了 ≠ 判为安全」——
//   同样地，**「判据弱」≠「判据准」**。
//
// ── 怎么用 ────────────────────────────────────────────────────────────
//
//   const { assertNoWriteSetViolation } = require('../write-set-guard.cjs');
//
//   assertNoWriteSetViolation({
//     suite: 'v3-cicd-compat',
//     sliceId: 'v3-cicd-compat',
//     writeSet: ['.github/workflows/release.yml'],
//   });
//
// ── 为什么是 `.cjs` ───────────────────────────────────────────────────
//
//   验收测试是 CommonJS（`.cjs`），直接由 `node --test` 执行 ——
//   **不走 `dist-test/`**。让它们 import 编译产物，就多了一条
//   「改了 `src/` 但没重建」的失败路径 —— 那正是 AGENTS.md 反复警告的坑。
//
//   所以这里读的是 **`dist/`**（真构建产物，已构建），
//   不是 `dist-test/`。`dist/` 由 `npm run build` 产出，
//   验收测试本来就依赖它（它们断言 `dist/hook/pretool.js` 存在）。

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { exemptFor } = require('./landed-registry.cjs');

const ROOT = path.resolve(__dirname, '..', '..');

/** 归属判据的实现（`src/core/audit/attribution.ts` 的编译产物）。 */
let attributionModule = null;
let attributionError = null;

/**
 * 载入归属判据。
 *
 * 为什么**不**硬失败：验收测试不该因为「没构建」就整个套件崩掉 ——
 * 那会让「判据不可用」与「越界了」变成同一种红灯。
 * 载入失败 → 判据强度降级成 `unknown` → 用例里说清楚。
 */
function loadAttribution() {
  if (attributionModule || attributionError) {
    return attributionModule;
  }
  const candidates = [
    path.join(ROOT, 'dist', 'core', 'audit', 'attribution.js'),
    path.join(ROOT, 'dist-test', 'src', 'core', 'audit', 'attribution.js'),
  ];
  for (const c of candidates) {
    if (!fs.existsSync(c)) continue;
    try {
      attributionModule = require(c);
      return attributionModule;
    } catch (err) {
      attributionError = err instanceof Error ? err.message : String(err);
    }
  }
  attributionError = `找不到归属判据实现（试过：${candidates.join(', ')}）—— 请先 npm run build`;
  return null;
}

/**
 * 弱判据下的兜底：判「这条路径是不是「不是本片的」」。
 *
 * **必须复用 `landed-registry.cjs` 的 `isExempt`** ——
 * 那里的三种模式（`always` / `exists` / 前缀）各有各的语义，
 * 自己抄一份就会丢掉「`exists` 模式要查文件系统」这条防线
 * （ADR-144 决策二：白名单写错名字要当场报错，而不是悄悄放行）。
 *
 * @param {string} suite 套件名
 * @param {string} root 仓库根
 * @returns {(p: string) => boolean}
 */
function exemptPredicate(suite, root) {
  const exempt = exemptFor(suite, root);
  return (p) => exempt.isExempt(p);
}

/**
 * 判定本片是否越界，并把结论变成一条断言。
 *
 * @param {object} options
 * @param {string} options.suite 验收套件名（查登记表用）
 * @param {string} options.sliceId 切片 id（查事件流基线用）
 * @param {string[]} options.writeSet 本片写集
 * @param {string[]} [options.extraAllowed] 写集之外**仍然允许**的路径
 *   （如「受限改动」的文件 —— 它们的边界由**定向断言**把关，
 *   不由写集判据把关）
 * @param {(p: string) => boolean} [options.exempt] 豁免判定函数。
 *   不传时由本模块按 `suite` 查登记表（`exemptFor`）。
 *
 *   **为什么允许调用方传**：ADR-144 的登记表测试要求
 *   「有豁免的套件必须读登记表」—— 那条纪律的作用是
 *   「豁免的单一真源在登记表，不在每个套件自己抄一份」。
 *   调用方显式传 `exemptFor(suite, ROOT).isExempt` 就满足了这条纪律
 *   （套件确实读了登记表），同时豁免语义仍只存在于登记表一处。
 * @param {string} [options.root] 仓库根（默认主仓根）
 * @returns {import('node:assert/strict').Assert} 断言对象
 */
function assertNoWriteSetViolation(options) {
  const assert = require('node:assert/strict');
  const { suite, sliceId, writeSet, root = ROOT } = options;
  const extraAllowed = new Set((options.extraAllowed ?? []).map((p) => p.replace(/\\/g, '/')));

  const attribution = loadAttribution();

  // ── 判据不可用 → 强度 unknown，说出来，不判越界 ──────────────────
  if (!attribution) {
    assert.fail(
      `归属判据不可用：${attributionError}\n` +
        '这**不等于**「本片没有越界」—— 判据跑不起来时不能静默放过。',
    );
    return assert;
  }

  // 豁免判定：调用方显式给的优先（它自己读了登记表），
  // 否则本模块按 suite 查登记表。
  const isExempt = options.exempt ?? exemptPredicate(suite, root);

  // 事件流目录（D-29 基线的来源）
  const eventsDir = path.join(root, '.zelto', 'events');

  // 产物目录（基线快照的第二副本 —— ADR-160 §7 开放问题 5）。
  // 事件流可能被清理 —— 清理后基线从产物目录兜底找回，
  // 归属判据不至于静默从「精确档」掉到「弱档」。
  const artifactsDir = path.join(root, '.zelto', 'artifacts');

  const result = attribution.attributeSlice({
    sliceId,
    writes: writeSet,
    repoRoot: root,
    eventsDir,
    artifactsDir,
    // 弱判据档的兜底交给 `isExempt` 判定函数（登记表的完整语义
    // 包含前缀豁免与 `exists` 模式，归属判据的路径列表装不下）。
    exemptPredicate: isExempt,
  });

  // 「受限改动」的文件写集之外但允许 —— 它们的边界由定向断言把关。
  const isAllowed = (p) => extraAllowed.has(p.replace(/\\/g, '/'));
  const violations = result.violations.filter((p) => !isAllowed(p) && !isExempt(p));

  // ── 精确判据：别的会话的改动已由基线排除 ──────────────────────────
  if (result.strength === 'exact') {
    assert.deepEqual(violations, [], `写集之外存在改动：${violations.join(', ')}`);
    // 精确档**也要**把盲区说出来（ADR-160 §2.5.0 前提二）：
    // 「基线不检测 HEAD 漂移」—— 不说 = 让「精确」听起来比实际更可靠。
    assert.ok(
      typeof result.reason === 'string' && result.reason.length > 0,
      '精确判据必须带说明（HEAD 漂移盲区）——「精确」不能听起来比实际更可靠',
    );
    return assert;
  }

  // ── 弱判据：退回现状（写集 + 豁免表）──────────────────────────────
  if (result.strength === 'weak') {
    assert.deepEqual(
      violations,
      [],
      `写集之外存在改动：${violations.join(', ')}\n` + `（判据强度：weak —— ${result.reason}）`,
    );
    return assert;
  }

  // ── 判不了：必须说出来，但**不**判越界 ────────────────────────────
  assert.fail(
    `归属判据判不了越界：${result.reason}\n` +
      '这**不等于**「本片没有越界」—— 判不到时不能静默放过（ADR-160 §2.5.1）。',
  );
  return assert;
}

module.exports = {
  assertNoWriteSetViolation,
  exemptPredicate,
  loadAttribution,
  ROOT,
};
