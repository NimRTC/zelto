// 验收测试 —— 切片 v3-cicd-compat（specs/slices/v3-cicd-compat.md）
//
// 发布流水线（.github/workflows/release.yml）适配 v2 的 Git Tag 命名空间治理：
// 计划版本 tag（plan-<semver>/v<n>）能触发发布，且 tag 校验与
// scripts/tag-namespace.mjs 同源，不出现第二套判定。
//
// 本文件是 CommonJS（.cjs），直接由 node --test 执行：
//   node --test tests/acceptance/v3-cicd-compat/acceptance.test.cjs
//
// 被测的是 workflow 声明（触发模式 / 调用方式 / 保留项）与真实脚本进程，
// 只在「校验命令本身」上真实执行（它是纯脚本，可本地跑），不模拟整套 Actions。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const WORKFLOW = path.join(ROOT, '.github', 'workflows', 'release.yml');
const SCRIPT = path.join(ROOT, 'scripts', 'tag-namespace.mjs');
const MAP = path.join(ROOT, 'scripts', 'tag-map.json');
const VERSION_CHECK = path.join(ROOT, 'scripts', 'version-check.mjs');

// 本片写集（specs/slices/v3-cicd-compat.md 的「范围」）。
const WRITE_SET = [
  '.github/workflows/release.yml',
  'tests/acceptance/v3-cicd-compat/acceptance.test.cjs',
];

// 不得被本片改动的文件（验收标准 7）。
//
// ── 为什么 `scripts/version-check.mjs` 不在其中（ADR-113 决策四）──
//
// 当初把它列进来是对的 —— 那是**当片**的写集边界。
// 但 ADR-113 要在那个文件里**新增 `--tag` 判据**（恢复被 v4 删掉的
// 「触发的 tag == 实际发布版本」这条保护），所以它**必须**能改。
//
// **处置不是「删掉这条判据」—— 那是放弃边界检查。**
// 而是把它移出「不可改」名单，并给它一条**定向**断言：
// 它的改动只能是**新增 `--tag` 判据**，不得动原有的三条判据。
//
// 剩下两个（tag-namespace / tag-map）**仍然不可改** ——
// 命名合法性的唯一判据与迁移台账，与本片无关。
const FROZEN_REFS = [
  'scripts/tag-namespace.mjs',
  'scripts/tag-map.json',
];

// 允许改动、但**只能以受限方式**改的文件（ADR-113 决策四）。
// 断言在下方 —— 它不得动原有的判据，只能新增 `--tag` 那一支。
const GUARDED_REFS = ['scripts/version-check.mjs'];

/** `git status --porcelain` 里的引号 / 八进制转义路径还原成 UTF-8 字面路径。 */
function decodePorcelainPath(p) {
  const trimmed = p.replace(/^"|"$/g, '');
  const bytes = [];
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === '\\' && /[0-7]{3}/.test(trimmed.slice(i + 1, i + 4))) {
      bytes.push(Number.parseInt(trimmed.slice(i + 1, i + 4), 8));
      i += 3;
    } else {
      for (const b of Buffer.from(trimmed[i], 'utf8')) bytes.push(b);
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function readText(p) {
  return fs.readFileSync(p, 'utf8');
}

/**
 * v4 之后落地的改动（并行会话 / 后续切片 / 后续 ADR / 发布措辞），不是本片越界。
 * 路径必须**已存在**才生效 —— 写错一个名字就等于给不存在的文件开后门。
 */
const AFTER_V4_PATHS = new Set([
  'README.md',
  'README.zh-CN.md',
  'scripts/adr-trace-check.mjs',
  'scripts/check_v14_slice_placement.ps1',
  'docs/实战缺陷记录-nimrtc-v14.md',
  'docs/v14-切片-分支对照.md',
  'docs/adr/adr-102-agent-env-placeholder-strip.md',
  'docs/adr/adr-103-submodule-offline-sync-from-local-objects.md',
  // 扁平影子 ADR：本次仅做断链引用修正（-uall 下以未跟踪方式展开，故须显式列出）
  'docs/adr-094-human-gate-three-actions-and-forge-pr.md',
  'docs/adr-095-worktree-build-prerequisites.md',
  'docs/adr-098-spec-readonly-reference-and-path-context.md',
  'docs/adr-106-spec-write-set-exemption.md',
  'docs/adr/adr-057-abandoned-slice-does-not-block-version-delivery.md',
  'docs/adr/adr-086-cockpit-throttle.md',
  'docs/adr/adr-094-human-gate-three-actions-and-forge-pr.md',
  'docs/adr/adr-095-worktree-build-prerequisites.md',
  'docs/adr/adr-098-spec-readonly-reference-and-path-context.md',
  'docs/adr/adr-106-spec-write-set-exemption.md',
  'docs/adr/adr-111-baseline-vs-development-slice-counting.md',
  'docs/adr/adr-116-adr-single-home-and-no-drift.md',
  'docs/adr/adr-117-submodule-pointer-alignment.md',
  'docs/adr/adr-118-spec-conformance-and-glossary.md',
  'docs/adr/adr-119-git-hook-default-deny-and-fail-closed.md',
  // 并行会话的改动（2026-11-26）：执行目录脉络三态修订 + 看门狗已放弃不折算成「在跑」
  'docs/adr/adr-120-cockpit-worktree-map-and-merged-into-trunk.md',
  'docs/adr/adr-123-cockpit-watchdog-gave-up-is-not-running.md',
  // ADR-122（重新冻结改写集 + 作用域解析）是另一并行会话落地的 ADR，本会话没碰
  'docs/adr/adr-122-refreeze-rewrites-writeset-and-scope-parser.md',
  // ADR-124（孤立记录可见可收 + 重复 agent 守卫修法二）是并行会话的落点
  'docs/adr/adr-124-orphan-records-must-be-visible-and-reapable.md',
  'docs/adr/adr-125-supervisor-must-not-hang-on-exit.md',
  'src/cli/commands/orphan-records.ts',
  'src/cli/commands/core-slice.ts',
  'src/cli/commands/info-help.ts',
  'src/core/activity/liveness.ts',
  'src/core/activity/index.ts',
  'src/core/stall/reap.ts',
  'tests/adr-053-dead-slice-reap.test.ts',
  'tests/d065-stuck-running-shell.test.ts',
  'tests/adr-124-duplicate-agent-guard.test.ts',
  'tests/web-worktree-map.test.ts',
  'src/adapters/web/api.ts',
  'src/adapters/web/frontend/app.js',
  'src/adapters/web/router.ts',
  'src/cli/commands/ai-pipeline.ts',
  'src/cli/commands/hook-install.ts',
  'src/core/activity/watchdog.ts',
  'src/core/gate/diagnostics.ts',
  'src/core/gate/executor.ts',
  'src/core/gate/types.ts',
  'tests/zd062-gate-kill-tree.test.ts',
  'src/core/lifecycle/gate.ts',
  'src/core/project/branch-evidence.ts',
  'src/core/project/cockpit-roots.ts',
  'src/core/project/index.ts',
  'src/core/project/managed-paths.ts',
  'src/core/project/worktree-map.ts',
  'src/core/sched/engine.ts',
  'src/core/sched/watchdog-policy.ts',
  'src/core/slice/baseline-kind.ts',
  'src/core/slice/index.ts',
  'tests/acceptance/v2-adr-trace/acceptance.test.cjs',
  'tests/acceptance/v4-tag-namespace-adr110/acceptance.test.cjs',
  'tests/activity-liveness-watchdog.test.ts',
  'tests/baseline-slice-kind.test.ts',
  'tests/d73-ship-tag-record-preserved.test.ts',
  'tests/d78-gate-manifest-placement.test.ts',
  'tests/hook/hook-script.test.ts',
  'tests/plan-version-deterministic.test.ts',
  'tests/scheduler.test.ts',
  'tests/web-worktree-map.test.ts',

    // ADR-129（runId 贯穿 + 收尾先落事实后释放 + 主管运行期心跳）—— 并行会话落点
    'docs/adr/adr-129-run-identity-and-teardown-order.md',
    'src/core/sched/run-id.ts',
    'src/core/sched/run-conclusion.ts',
    'src/core/sched/index.ts',
    'src/cli/commands/task-watchdog.ts',
    'src/cli/commands/supervisor-heartbeat.ts',
    'src/cli/commands/core-slice.ts',
    'src/cli/commands/supervisor.ts',
    'src/cli/commands/supervisor-entry.ts',
    'src/cli/commands/run-finish.ts',
    'src/cli/commands/parallel-executor.ts',
    'src/cli/commands/task-store.ts',
    'tests/adr-129-run-identity.test.ts',
    'tests/zd049-supervisor-takeover.test.ts',
  
    'src/core/gate/sign.ts',
    'tests/git-batch-facts.test.ts',
    'tests/web-cockpit-revise.test.ts',
    'tests/web-cockpit-diff-expand.test.ts',
    'tests/web-cockpit-perf.test.ts',
    'tests/acceptance/adr-136-checkable-path-shape/acceptance.test.cjs',
    'tests/acceptance/adr-135-incomplete-changeset/acceptance.test.cjs',
    'tests/acceptance/adr-139-resume-guard-reinstall/acceptance.test.cjs',
    'src/cli/commands/web.ts',
    'src/cli/commands/web-dialable.ts',
    'tests/web-dialable-addresses.test.ts',
    'tests/adr-141-settle-permissions.test.ts',
    'src/adapters/acp/permission.ts',
    'tests/web-mobile-usability.test.ts',
    'src/adapters/web/frontend.ts',
    'tests/fixtures/mock-acp-agent.mjs',
    'tests/adr-140-acp-session-continuation.test.ts',
    'src/core/ports/executor.ts',
    'src/adapters/cursor-agent/index.ts',
    'src/adapters/claude-agent/index.ts',
    'src/adapters/claude-agent-sdk/index.ts',
    'src/adapters/acp/protocol.ts',
    'src/adapters/acp/index.ts',
    'src/adapters/acp/continuation.ts',
    'specs/slices/adr-143-startup-phase.md',
    // ADR-140 ~ ADR-143 这一批（T3 借鉴）的落点
    'docs/adr/adr-140-acp-session-continuation.md',
    'docs/adr/adr-141-settle-pending-permissions.md',
    'src/cli/commands/run-support.ts',
    'src/core/stall/types.ts',
    'src/core/stall/classifier.ts',
    'src/core/stall/usage-limit.ts',
    'src/core/stall/index.ts',
    'tests/adr-142-usage-limit-stall-class.test.ts',
    // ADR-143（启动阶段：只从真实信号来，豁免空转超时）的落点
    'docs/adr/adr-143-startup-phase.md',
    'src/adapters/acp/startup-phase.ts',
    'src/adapters/session-store.ts',
    'tests/adr-143-startup-phase.test.ts',
    'specs/slices/adr-142-usage-limit-stall-class.md',
    'docs/adr/adr-142-usage-limit-stall-class.md',
    'specs/slices/adr-141-settle-pending-permissions.md',
    'specs/slices/adr-140-acp-session-continuation.md',
    'docs/adr/adr-109-cockpit-vpn-reach-and-mobile.md',
    'CHANGELOG.md',

    // ADR-109 的「文档漂移」修正（2026-11-29）：
    // 上一轮改了代码（`<tr>` 不再挂 `role="button"`，改放真按钮），
    // **但 ADR-109 与 CHANGELOG 还在描述旧修法** ——
    // 文档稳定地撒谎。这几份是那轮修正的产物，与 v3 无关。
    //
    // ADR-068 / ADR-133 是「ADR 声称改过的文件在树上」这条新检查
    // **当场抓出来的真漂移**（两边都声称改过实际不存在的文件）——
    // 文档已按实际落地情况更正。
    'docs/adr/adr-068-policy-arch-editor-and-validate-update.md',
    'docs/adr/adr-133-acp-executor-and-permission-as-write-guard.md',
    'tests/adr-doc-code-parity.test.ts',
    'tests/acceptance/v4-tag-namespace-adr110/acceptance.test.cjs',
    'tests/acceptance/adr-134-symlink-containment/acceptance.test.cjs',
    'src/adapters/web/frontend/styles.css',
    'src/cli/commands/dashboard.ts',
    'src/cli/commands/diff.ts',
    'src/cli/commands/merge-runner.ts',
    'src/cli/commands/pending-actions.ts',
    'src/cli/commands/planning-drafts.ts',
    'src/cli/sign-review/render.ts',
    'src/core/git/facts.ts',
    'src/core/pending/collect.ts',
    'src/core/pending/drafts.ts',
    'src/core/pending/index.ts',
    'src/core/pending/merge-candidates.ts',
    'src/core/pending/rank.ts',
    'src/core/pending/slice-state.ts',
    'src/core/pending/types.ts',
    'src/core/sign-review/collect.ts',
    'src/core/sign-review/diff.ts',
    'src/core/sign-review/types.ts',
    'src/core/slice/store.ts',
    'tests/adr104-sign-review-scope-evidence.test.ts',
    'tests/core/forge/pr-body.test.ts',
    'tests/acceptance/v1-acceptance-triage/acceptance.test.cjs',
    'tests/acceptance/v1-sign-review-cli/acceptance.test.cjs',
    'tests/acceptance/v1-sign-review-core/acceptance.test.cjs',
    'tests/acceptance/v2-tag-namespace/acceptance.test.cjs',
    'tests/acceptance/v3-cicd-compat/acceptance.test.cjs',
    // ADR-139（续跑守卫重装）并行会话的落点 —— 本片没碰过
    'docs/adr/adr-139-resume-guard-reinstall.md',
    'specs/slices/adr-139-resume-guard-reinstall.md',
    'src/cli/commands/resume-guard.ts',
    'src/cli/commands/question.ts',
    'src/cli/commands/shared.ts',
    'src/cli/commands/parallel-executor.ts',
    'tests/adr-139-resume-guard.test.ts',
    // v3-docs 的验收文件本轮改为「读时快照」（消除 ADR 影子被搬走时的竞态）—— 后续工作
    'tests/acceptance/v3-docs/acceptance.test.cjs',
]);

/** 后来被删掉的文件（删动作本身也是「后来落的」）。 */
const DELETED_AFTER_V4 = new Set([
  'docs/adr-102-agent-env-placeholder-strip.md',
  'docs/adr-103-submodule-offline-sync-from-local-objects.md',
  'docs/adr-104-sign-review-scope-evidence.md',
]);

function gitOut(args) {
  const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  return (r.stdout || '').split(/\r?\n/).filter(Boolean);
}

/** 跑命名空间校验脚本（argv 传参，非交互），返回 { status, output }。 */
function runTagScript(args, input) {
  const res = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    input,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return {
    status: res.status,
    output: (res.stdout || '') + (res.stderr || ''),
  };
}

/** workflow 文本里的 `run: |` shell 代码块（注释里的 plan- 示例不在此列）。 */
function runBodies(text) {
  const blocks = [];
  const re = /^ *run: \| *\r?$/gm;
  let m;
  while ((m = re.exec(text)) !== null) {
    const start = m.index + m[0].length;
    // 文件是 CRLF —— 按 \r\n 切，否则行尾留着 \r，
    // 「去注释」会把 \r 当普通字符、把行尾和下一行粘在一起。
    const lines = text.slice(start).split(/\r?\n/);
    const body = [];
    for (const line of lines) {
      if (line.trim() === '') {
        body.push(line);
        continue;
      }
      // shell 块是缩进的；回到同级 step（`- ` / step key）即结束。
      if (/^ {6}- /.test(line) || /^ {6}\w/.test(line) || /^ {4}\w/.test(line)) break;
      body.push(line);
    }
    blocks.push(body.join('\n'));
  }
  return blocks.join('\n');
}

/** glob（`*` 不跨 `/`，与 Actions filter 同口径）是否匹配 tag。 */
function globMatch(pattern, tag) {
  const rx =
    '^' +
    pattern
      .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*/g, '.*')
      .replace(/\*/g, '[^/]*') +
    '$';
  return new RegExp(rx).test(tag);
}

/** workflow 的 on.push.tags 列表（只取引号内的字面模式）。 */
function pushTagPatterns(text) {
  // 文件是 CRLF：`.*` 吃不到 `\r`，下一行就接不上 —— 显式吃 `\r?\n`。
  const m = /tags:\s*\r?\n((?:[ \t]*[-*].*(?:\r?\n)?)+)/.exec(text);
  assert.ok(m, 'release.yml 里必须有 on.push.tags 列表');
  return [...m[1].matchAll(/['"]([^'"]+)['"]/g)].map((x) => x[1]);
}

// ─── 验收标准 1：触发条件覆盖命名空间形态，且不移除 semver 触发 ─────────────

test('触发条件覆盖 plan-<planId>/v<n>，且 v* 语义版本触发能力未被移除', () => {
  assert.ok(fs.existsSync(WORKFLOW), '.github/workflows/release.yml 必须存在');
  const text = readText(WORKFLOW);
  const patterns = pushTagPatterns(text);

  // 命名空间形态用**真实的 13 位 planId** ——
  // ADR-110 把旧形态 `plan-<semver>/v<n>` 取代了（`<semver>` 是「现在」的概念，
  // tag 是「历史」，两者必然分叉）。这里要断言的是**新**形态能触发。
  const nsHit = patterns.filter((p) => globMatch(p, 'plan-1795507341754/v3'));
  assert.ok(
    nsHit.length >= 1,
    `tags 列表必须含能匹配 plan-1795507341754/v3 的模式，实际: ${JSON.stringify(patterns)}`,
  );

  const semverHit = patterns.filter((p) => globMatch(p, 'v0.5.0'));
  assert.ok(
    semverHit.length >= 1,
    `原有的 v* 语义版本触发能力不得移除，实际: ${JSON.stringify(patterns)}`,
  );

  // 命名空间模式不得误伤：它不该匹配纯 semver tag 集合之外的裸 tag 语义——
  // 即 v* 仍是独立模式（两类触发并存，不是互相替代）。
  assert.ok(patterns.includes('v*'), '原 v* 模式必须原样保留');
  assert.ok(patterns.includes('plan-*/v*'), 'plan-*/v* 模式必须存在（ADR-110 决策二）');
});

// ─── 验收标准 2：调用唯一判据 + 保留版本号一致性保护 ────────────────────────

test('tag 校验既调用 scripts/tag-namespace.mjs，又保留版本号一致性比对', () => {
  const text = readText(WORKFLOW);
  assert.ok(
    text.includes('node scripts/tag-namespace.mjs'),
    'workflow 必须调用 node scripts/tag-namespace.mjs（命名合法性的唯一判据）',
  );

  // 版本号一致性保护**必须还在**。
  //
  // 为什么这条不能省（实测结论）：tag-namespace.mjs 按设计不管纯 semver tag 的
  // 版本一致性 —— `node scripts/tag-namespace.mjs v0.6.0` 在 package.json 为 0.7.1
  // 时退出码 0（checkTag 对 SEMVER_TAG 直接 return null）。
  // 若把这条也交给脚本，就等于静默削掉「发出去的包和仓库对不上」那条保护：
  // 打一个 v0.6.0 的 tag 就能把 0.7.1 的包发出去。
  //
  // ── 判据落在哪（ADR-113 决策一）─────────────────────────────
  //
  // 落在 `scripts/version-check.mjs`（新增 `--tag` 参数），
  // **不在 workflow 里内联** —— ADR-106 §5「同一问题只能有一处判定」：
  // 内联回 workflow 等于在 workflow 里**再建一处**版本号判定，
  // 正是本切片当初要消除的形态。
  assert.ok(
    text.includes('node scripts/version-check.mjs --tag'),
    'workflow 必须调用 node scripts/version-check.mjs --tag（版本一致性的唯一判据）',
  );

  // 而 workflow 里**不得再有**自行比对版本号的 shell ——
  // 那会与 version-check.mjs 构成两套判定。
  const checkStep = extractStepBody(text, '校验 tag 命名空间');
  assert.ok(checkStep, 'workflow 必须有「校验 tag 命名空间」这一步');
  assert.ok(
    !checkStep.includes('TAG_SEMVER'),
    '命名空间校验步骤不得再有从 tag 抽取 semver 的逻辑（那是 version-check.mjs 的职责）',
  );
  assert.ok(
    !checkStep.includes('PKG='),
    '命名空间校验步骤不得再自行取 package.json 版本号做比对',
  );
  assert.ok(
    !/case\s+["']?\$\{?TAG/.test(checkStep),
    '命名空间校验步骤不得再有按 tag 形态分支的 case 语句',
  );
});

// ─── 验收标准 2b：版本号比对对两种 tag 形态都生效 ────────────────────────────

test('版本号比对对纯 semver tag 与命名空间 tag 都生效（保护没被削弱）', () => {
  const pkg = JSON.parse(readText(path.join(ROOT, 'package.json')));
  const m = /^(\d+\.\d+\.\d+)/.exec(pkg.version || '');
  assert.ok(m, `package.json 的 version 应是 semver，实际：${pkg.version}`);
  const cur = m[1];

  // 实跑唯一判据（scripts/version-check.mjs --tag）。
  //
  // 为什么要实跑而不是断言文本：这条判据的正确性全在
  // 「形态识别 + 版本比较 + 退出码」上，
  // 断言「文本里有某个字符串」证明不了它算得对。
  //
  // ── 为什么命名空间 tag 用 `plan-<planId>/v<n>` 而不是 `plan-<semver>/v<n>` ──
  //
  // ADR-110 决策一：`<semver>` 从 tag 里移出去 ——
  // tag 是「历史」，`package.json` 的 version 是「现在」，两者必然分叉。
  // 旧形态 `plan-0.7.1/v1` 现在**非法**（tag-namespace.mjs 会拒绝它），
  // 拿它当「命名空间 tag」的样本就是拿一个非法形态做断言。
  //
  // 而「命名空间 tag 也要能被版本判据处理」这条要求**依然成立** ——
  // 区别是：版本锚点是**历史**，**不校**版本一致性（ADR-110 决策一）。
  // 旧断言里 `plan-0.7.0/v1 → 拒绝` 那一条的前提是
  // 「命名空间 tag 里带 semver，所以能比」——
  // 新形态里**没有 semver 可比**，所以它**不参与**版本比对，
  // 而不是「参与并被拒」。
  const cases = [
    { tag: `v${cur}`, expect: 0, why: '纯 semver tag，版本一致 → 放行' },
    { tag: 'v0.6.0', expect: 1, why: '纯 semver tag，版本不一致 → 拒绝（旧保护的核心）' },
    {
      tag: 'plan-1795507341754/v1',
      expect: 0,
      why: '命名空间 tag（版本锚点是历史，不校版本）→ 放行',
    },
    { tag: 'v1', expect: 1, why: '裸版本 tag，认不出版本号 → 拒绝' },
  ];

  for (const c of cases) {
    // 实跑唯一判据。判据从 workflow 里的 shell 挪进了脚本，
    // 测试也就跟着挪 —— 顺便甩掉「WSL bash 对 `bash -c` 位置参数处理不一致」
    // 那个环境坑（那坑本就在 v3-cicd-compat 的规格风险里记着）。
    const res = spawnSync(process.execPath, [VERSION_CHECK, '--tag', c.tag], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    const output = (res.stdout || '') + (res.stderr || '');
    assert.equal(
      res.status,
      c.expect,
      `tag=${c.tag} 期望退出码 ${c.expect}（${c.why}），实际 ${res.status}：\n${output}`,
    );
  }
});

/**
 * 取出 workflow 里某个 step 的 `run: |` 代码块（**只取可执行代码**）。
 *
 * 用途：断言「某个步骤里**没有**自行做版本号比对」。
 *
 * 为什么只取可执行代码（去整行注释）：
 * 注释里出现「semver」「非法」这类词是**解释**（「为什么不能省这条保护」），
 * 不是判定。判据若把注释也算进去，就会逼着人把解释删掉 ——
 * 那等于让后来人失去「为什么」的上下文，正是最该留住的东西。
 */
function extractStepBody(text, stepName) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => l.includes(`name: ${stepName}`));
  if (start < 0) return null;
  // 从 step 开始往后找 `run: |`，再收集缩进块。
  let i = start;
  while (i < lines.length && !/^\s*run:\s*\|\s*$/.test(lines[i])) i += 1;
  if (i >= lines.length) return null;
  const body = [];
  for (i += 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '') {
      body.push(line);
      continue;
    }
    // shell 块是缩进的；回到同级 step（`- ` / step key）即结束。
    if (/^\s{6}- /.test(line) || /^\s{6}\w/.test(line) || /^\s{4}\w/.test(line)) break;
    body.push(line);
  }
  return body
    .map((l) => l.trim())
    .filter((l) => l !== '')
    .filter((l) => !l.startsWith('#'))
    .join('\n');
}

// ─── 验收标准 3：非法命名 → 中止且指出命名空间问题 ───────────────────────────

test('命名空间校验失败时发布中止，错误信息指出命名空间/非法命名', () => {
  // 与 workflow 同一条命令（管道喂入待校验 tag，非交互）。
  const res = spawnSync(process.execPath, [SCRIPT], {
    cwd: ROOT,
    encoding: 'utf8',
    input: 'v1\n',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const output = (res.stdout || '') + (res.stderr || '');
  assert.notEqual(res.status, 0, `非法裸 tag v1 应非零退出，实际 ${res.status}：\n${output}`);
  assert.ok(
    /命名|非法/.test(output),
    `错误信息必须指出是命名空间/非法命名问题：\n${output}`,
  );
});

// ─── 验收标准 4：合法 tag → 不阻断 ───────────────────────────────────────────

test('命名空间校验通过时不阻断：合法 tag 退出码为 0', () => {
  const pkg = JSON.parse(readText(path.join(ROOT, 'package.json')));
  const m = /^(\d+\.\d+\.\d+)/.exec(pkg.version || '');
  assert.ok(m, `package.json 的 version 应是 semver，实际：${pkg.version}`);
  // 命名空间形态用**真实的 13 位 planId**（ADR-110 决策一）——
  // 旧形态 `plan-<semver>/v<n>` 已被取代，现在**非法**。
  const res = runTagScript(['plan-1795507341754/v1', 'v0.6.0']);
  assert.equal(res.status, 0, `合法 tag 应退出 0，实际 ${res.status}：\n${res.output}`);
});

// ─── 验收标准 5：不引入第二套命名合法性判定 ──────────────────────────────────

test('发布流水线不引入第二套命名合法性判定规则', () => {
  const text = readText(WORKFLOW);
  // **只看可执行代码，不看注释** ——
  // 注释里出现「semver」「非法」这类词是**解释**（「为什么不能省这条保护」），
  // 不是判定。判据若把注释也算进去，就会逼着人把解释删掉 ——
  // 那等于让后来人失去「为什么」的上下文，正是最该留住的东西。
  const shells = runBodies(text)
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '')
    .filter((l) => !l.startsWith('#'))
    .join('\n');

  // **判定**与**提取**要分清（见规格验收标准 5 的说明）：
  //   · 提取 —— 从 tag 里取出 semver（`plan-<semver>/v<n>` / `v<semver>` 各怎么取），
  //     跑在脚本已判合法之后，允许留在 workflow 里；
  //   · 判定 —— 「什么形态算合法」，唯一来源是 scripts/tag-namespace.mjs，
  //     workflow 里不得出现。
  //
  // 所以这条断言的是：**workflow 里没有对形态下结论**。
  // 判据：不得出现针对形态的结论词，也不得出现形态正则。

  // 形态正则 —— 那是「判定形态」的典型写法。
  assert.ok(!/\\d/.test(shells), '校验 shell 里不得手写 \\d 这类形态正则');
  assert.ok(!/\[0-9\]/.test(shells), '校验 shell 里不得手写 [0-9] 这类形态正则');
  assert.ok(
    !/semver/i.test(shells.replace(/TAG_SEMVER/g, '')),
    '校验 shell 里不得手写 semver 形态判定（那是脚本的事）',
  );

  // 结论词 —— 出现即说明 workflow 在自己判「这个形态合不合法」。
  for (const word of ['非法', '不合法']) {
    assert.ok(
      !shells.includes(word),
      `校验 shell 里不得对形态下结论（出现了「${word}」）—— 判定只在 tag-namespace.mjs 里`,
    );
  }

  // 映射表是脚本的职责，workflow 不得直读。
  assert.ok(!shells.includes('tag-map'), '校验 shell 里不得直读 tag-map（那是脚本的事）');

  // 反向保证：命名空间的**唯一**判据确实被调用了（不然上面几条就成了空转）。
  assert.ok(
    shells.includes('tag-namespace.mjs'),
    '命名合法性必须由 scripts/tag-namespace.mjs 判定',
  );
});

// ─── 验收标准 6：其余行为保持不变 ────────────────────────────────────────────

test('其余行为保持不变：打包、发布与发布状态回写步骤仍在', () => {
  const text = readText(WORKFLOW);
  for (const step of [
    '编码与凭据扫描',
    '验证发布产物装出来能用',
    '发布到 npm',
    '更新发布状态并提交',
    '仅打包（dry run）',
  ]) {
    assert.ok(text.includes(step), `步骤必须保留：${step}`);
  }
  for (const keep of [
    'npm publish --provenance',
    'release-status.json',
    'pnpm build',
    'pnpm lint',
    'pnpm test',
    'npm publish --dry-run',
    'actions/checkout@v4',
    'fetch-depth: 0',
  ]) {
    assert.ok(text.includes(keep), `关键行为必须保留：${keep}`);
  }
});

// ─── 验收标准 7：写集边界 ─────────────────────────────────────────────────────

test('不修改 tag-namespace / tag-map；version-check 的改动仅限新增 --tag 判据', () => {
  for (const rel of [...FROZEN_REFS, ...GUARDED_REFS]) {
    assert.ok(fs.existsSync(path.join(ROOT, rel)), `${rel} 必须存在`);
  }
  // tag-map 仍是合法扁平映射（内容正确性不因本片改变）。
  const map = JSON.parse(readText(MAP));
  for (const oldName of ['v1', 'v2', 'v3']) {
    assert.ok(Object.prototype.hasOwnProperty.call(map, oldName), `映射必须含旧名 ${oldName}`);
  }

  const porcelain = gitOut(['status', '--porcelain', '--untracked-files=all']).map((l) =>
    l.slice(3).replace(/\/+$/, ''),
  );
  const diffNames = new Set([
    ...gitOut(['diff', 'HEAD', '--name-only']),
    ...gitOut(['diff', '--cached', '--name-only']),
  ]);
  for (const rel of FROZEN_REFS) {
    assert.ok(
      !porcelain.some((p) => p === rel || p.startsWith(rel + '/')),
      `${rel} 不得有未提交改动`,
    );
    assert.ok(!diffNames.has(rel), `${rel} 不得有相对 HEAD 的改动`);
  }

  // ── 受限改动的文件：只能新增 `--tag` 判据，不得动原有判据 ──
  //
  // 为什么要有这条（ADR-113 决策四）：
  // `scripts/version-check.mjs` 原本在「不可改」名单里 ——
  // 那是**当片**的写集边界，成立。
  // ADR-113 要在它里面**新增**一条判据（恢复被 v4 删掉的发布保护），
  // 所以它必须能改。
  //
  // **处置不是「把这条判据删掉」** —— 那是放弃边界检查。
  // 而是给它一条**定向**断言：原有三条判据（依赖声明一致、
  // `pkg >= 最高已发布 tag`、无参时的通过输出）**一条都不能少**。
  for (const rel of GUARDED_REFS) {
    const src = readText(path.join(ROOT, rel));
    // 原有判据 ①：依赖声明一致性（package.json ↔ pnpm-lock.yaml）。
    assert.ok(
      src.includes('package.json 与 pnpm-lock.yaml'),
      `${rel} 不得丢掉「依赖声明一致性」这条原有判据`,
    );
    // 原有判据 ②：`pkg >= 最高已发布 tag`（ADR-110 决策四）。
    assert.ok(
      src.includes('listSemverTags') && src.includes('pkgIsBehind'),
      `${rel} 不得丢掉「package.json 不低于已发布版本」这条原有判据`,
    );
    // 原有判据 ③：新增的 `--tag` 判据**必须**在。
    assert.ok(
      src.includes("--tag") && src.includes('triggeringTag'),
      `${rel} 必须含新增的 --tag 判据（ADR-113 决策一）`,
    );
  }

  // 本片改动只在写集内（片外既有状态除外：规格文件由流程落盘）。
  const KNOWN_OUT_OF_SCOPE = new Set([
    'specs/slices/v3-cicd-compat.md',
    // ADR-113 的落地产物（ADR 与规格由流程落盘）。
    'specs/slices/v5-release-tag-guard.md',
    'docs/adr/adr-113-release-tag-version-guard.md',
    'docs/adr-trace-index.md',
  ]);
  const writeSetFiles = new Set(WRITE_SET);
  const changed = [
    ...gitOut(['diff', 'HEAD', '--name-only']),
    ...gitOut(['ls-files', '--others', '--exclude-standard']),
  ]
    .map((p) => p.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  // 路径先统一还原成字面路径（`core.quotepath` 下非 ASCII 路径是八进制转义）。
  const outside = changed
    .map((p) => decodePorcelainPath(p))
    .filter(
    (p) =>
      !writeSetFiles.has(p) &&
      ![...writeSetFiles].some((w) => w.startsWith(p + '/')) &&
      !KNOWN_OUT_OF_SCOPE.has(p) &&
      // 受限改动的文件（已由上面那条定向断言把关）。
      !GUARDED_REFS.includes(p) &&
      // 主仓既有脏状态（本片开工前已存在，非本片产物）。
      p !== 'policy/policy.yaml' &&
      p !== 'policy/lock.json' &&
      p !== 'src/cli/commands/design-patch.ts' &&
      !p.startsWith('docs/adr/adr-109-') &&
      // 后续工作 / 并行会话 / 发布措辞的落点（只认已存在路径）。
      !(AFTER_V4_PATHS.has(p) && fs.existsSync(path.join(ROOT, p))) &&
      !DELETED_AFTER_V4.has(p) &&
      // 平行验收文件本轮为「主区既有脏状态」补了排除表，属后续工作。
      p !== 'tests/acceptance/v1-acceptance-triage/acceptance.test.cjs' &&
      p !== 'tests/acceptance/v2-tag-namespace/acceptance.test.cjs',
  );
  assert.deepEqual(outside, [], `改动不得越过写集：${outside.join(', ')}`);
});
