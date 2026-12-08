#!/usr/bin/env node
// ADR-159 一次性迁移：把已 freeze 切片的 `boundaryHash` 从 ADR-153 口径
// （writes + gateCommands + 验收目录内容）**改回** ADR-092 口径
// （writes + gateCommands），并把验收目录内容摘要**单独**物化到
// `spec.acceptanceDigest`。
//
// ── 为什么需要迁移（ADR-159 §1.2）─────────────────────────────────────────
//
// 摘要在**两个时刻**用**两个不同的目录状态**计算：
//
//   冻结时（freeze，在 run 之前）：验收目录**还不存在或为空**
//     —— 验收套件是 agent 在 run 阶段的隔离工作树里写的；
//   校验时（gate / drift / report）：验收目录**存在且有内容**
//     —— 合并进主库之后才出现在这里。
//
// 同一路径、两个时刻、内容不同 → 摘要必然不同 → **每一片都报漂移**。
// 假漂移淹没真漂移，恰好让 ADR-153 想挡的那件事更难被发现。
//
// ── ADR-159 决策 4：迁移必须先分辨「错位」与「篡改」 ──────────────────────
//
// 这是本脚本**唯一**的门槛，也是最危险的地方：迁移脚本是唯一能重置
// 冻结基线的地方 —— 它一旦自己抄一份算法，抄错的方向恰恰是
// 「误判成生命周期错位」→ 放行篡改。
//
// 所以判据只用**仓库里的具名算法**，脚本自己**不抄一份**：
//
//   存的旧摘要 == 「**空**验收列表」按 ADR-153 算法算出的摘要
//     → 冻结时目录就是空的 → **确实**是生命周期错位 → 允许迁移；
//
//   存的旧摘要 != 「空」摘要
//     → 冻结时目录**有内容** → 验收内容**确实被人改过** → **拒绝**迁移，
//       列入「需人重锚（reanchor）」清单。
//
// 实测（NimRTC，12 片带 boundaryHash 的切片）：10 片走第一条（可迁移），
// 2 片走第二条（需人确认）。
//
// 旧算法在 `src/core/lifecycle/freeze.ts` 里具名保留：
//   - `computeBoundaryHashV1` —— ADR-092 原始口径（迁移后的目标口径）
//   - `computeBoundaryHashV2` —— ADR-153 口径（迁移前存的口径）
//
// 用法：node scripts/migrate-adr159-boundary.mjs [--dry-run] [--root <dir>]
//
// C1: 只改文件（切片 JSON + append-only 事件），不写数据库、不留内存状态。
// C3: 判定确定性 —— 只读文件 + 纯计算，不调模型、不触网。

import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = (() => {
  const i = process.argv.indexOf('--root');
  return i >= 0 ? process.argv[i + 1] : join(dirname(fileURLToPath(import.meta.url)), '..');
})();
const distUrl = (rel) => pathToFileURL(join(root, 'dist', ...rel.split('/'))).href;
const dryRun = process.argv.includes('--dry-run');

const { computeAcceptanceDigest, computeBoundaryHashV1, computeBoundaryHashV2 } = await import(
  distUrl('core/lifecycle/freeze.js')
);
const { EventStream } = await import(distUrl('core/events/stream.js'));

const slicesDir = join(root, '.zelto', 'slices');
const events = new EventStream(join(root, '.zelto', 'events'));

let migrated = 0;
let unchanged = 0;
let skipped = 0;
/** 验收内容**确实**被人改过的切片 —— 拒绝自动迁移，需人重锚或重签。 */
const refused = [];
/**
 * 验收内容被改过、但改动**有 git 提交佐证**的切片 —— 放行（豁免）。
 *
 * 与 `refused` 互斥：这些片的验收内容改动来自被评审过的提交
 * （后续 ADR / 重构），不是篡改。
 */
const exempted = [];

/**
 * 本次迁移的**实际时刻**（ISO 8601）—— 全脚本只取一次。
 *
 * ── 为什么不能用 `frozenAt`（2026-12-08 修）────────────────────────────
 *
 * 迁移脚本此前把 `acceptanceDigestAt` 回填成 `slice.spec.frozenAt` ——
 * 也就是**冻结那一刻**。
 *
 * 但摘要是在**迁移那一刻**算出来的（`computeAcceptanceDigest(slice, root)`
 * 读的是**今天**的验收目录内容）。写 `frozenAt` 是在说谎：
 *
 *   字段的语义是「这份摘要是什么时候被物化的」（`core/slice/store.ts`：
 *   「重锚会改写摘要 —— 事后要能回答『这份验收摘要是什么时候、
 *   由谁、在什么依据下锚定的』」）。
 *
 * 写 `frozenAt` 回答的是「冻结是什么时候」—— 那是**另一个问题**。
 *
 * 后果：审计翻到这一片，看到「摘要在冻结时刻锚定」，
 * 而真相是「摘要在迁移时刻锚定，而迁移是**自动**跑的、
 * 没有人的确认」。**那正是 ADR-159 决策 4 要挡的事**
 * （迁移脚本绝不能变成「一个可以重置冻结基线的开关」）——
 * 而假时刻把它**伪装**成了「冻结时就锚好了」。
 *
 * 所以这里取**真时刻**：迁移跑的那一刻。
 * 事件里也带上它（`acceptanceDigestAt`），追溯链上查得到。
 */
const migrationAt = new Date().toISOString();

/**
 * 「空验收列表」按 ADR-153 口径算出的摘要。
 *
 * 这是迁移判据的**另一端**：冻结时目录为空 → 存的就是这个摘要。
 *
 * 注意它**不是**「目录不存在」—— ADR-153 决策 3 规定
 * 「不存在 / 未设置 / 空目录」三者视为同一。所以把 `acceptance.dir`
 * 指向一个必然不存在的路径即可得到「空列表」。
 */
const emptyAcceptanceHash = (slice) => computeBoundaryHashV2(slice, join(root, '__no_such_dir__'));

/**
 * 验收目录的内容改动**是否有 git 提交佐证**。
 *
 * ## 为什么要有这条豁免
 *
 * 「验收内容被人改过」有两种，性质**完全不同**：
 *
 * - **(a) 篡改** —— 有人把验收断言放宽，好让某片通过。
 *   这是 ADR-153 §1 要挡的那件事，**永远不能**自动迁移。
 * - **(b) 合法工程改动** —— 后续 ADR / 重构改了验收套件
 *   （ADR-144 把 9 份排除表收敛成一份登记表、ADR-156 收口、ADR-154 扩保护域……）。
 *   改动是**被评审过的提交**，不是偷偷摸摸的手改。
 *
 * 原来的守卫分不开这两者 —— 它只看「内容变没变」，于是 (b) 类的片
 * 永远拒绝迁移，而它们的漂移**用户根本看不到**
 * （`zelto check` 对 completed 片报 `passed:true`；gate 只在 frozen 片上跑）。
 *
 * ## 判据：两个条件都要满足
 *
 * 放行的条件是**可审计**，不是「无条件放行」：
 *
 * 1. **工作区里验收目录没有未提交改动** ——
 *    有未提交改动 = 今天的验收内容**不在任何提交里**，
 *    那锚定的是一份没人评审过的内容，正是篡改的形状。
 * 2. **冻结之后有提交动过它** —— 改动有出处，可查可评审；
 *    且每个这样的提交都**真的改了**验收目录下的文件
 *    （不是「恰好在时间窗内的某个提交」）。
 *
 * 两个条件缺一不可：只有 1 没有 2 = 从没被提交动过（可疑）；
 * 只有 2 没有 1 = 提交之后又手改了（更可疑）。
 *
 * ## 为什么这样仍然不是「重置冻结基线的开关」
 *
 * - 篡改**没有 commit 出处**（改了不提交 = 手上内容与仓库不一致，
 *   要么在别处、要么在 stash 里 —— 都不构成「有评审过的改动」）；
 * - 放行的是**摘要重锚**，不是「把冻结基线清空重写」——
 *   写集与门禁命令仍在 `boundaryHash` 的覆盖范围内，重锚不碰它们；
 * - 每片都写 `boundary.rehashed` 事件，带 before/after 与佐证提交；
 * - 判据只用**仓库里的具名算法** + git 事实，脚本自己**不抄一份**
 *   ——抄错的方向恰恰是「误判成有出处」→ 放行篡改。
 *
 * @param {string} acceptanceDir 验收目录（仓库相对路径）
 * @param {string} frozenAt 冻结时刻（ISO）
 * @returns {{ ok: boolean, reason: string, commits: string[] }}
 */
function acceptanceChangeIsCommitted(acceptanceDir, frozenAt) {
  if (!acceptanceDir) {
    return { ok: false, reason: '没有验收目录', commits: [] };
  }
  if (!frozenAt) {
    return { ok: false, reason: '没有冻结时刻 —— 无法界定「冻结之后」', commits: [] };
  }

  // ── 条件 1：工作区里验收目录没有未提交改动 ──────────────────────────
  //
  // 有未提交改动 = 今天的验收内容不在任何提交里 = 没人评审过。
  // 这一条把「改了没提交」这种篡改形状**直接挡住**。
  let dirty;
  try {
    dirty = execFileSync('git', ['status', '--porcelain', '--', acceptanceDir], {
      cwd: root,
      encoding: 'utf8',
    })
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
  } catch {
    return { ok: false, reason: 'git 查不到验收目录的状态（不是仓库？）', commits: [] };
  }
  if (dirty.length > 0) {
    return {
      ok: false,
      reason: `验收目录有未提交改动（${dirty.length} 处）—— 今天的验收内容不在任何提交里`,
      commits: [],
    };
  }

  // ── 条件 2：冻结**之后**有提交动过验收目录 ──────────────────────────
  //
  // 用 `git log` 拿提交与它的时间戳，再**逐个比较**——
  // 不能只用 `--since`：那个提交自己的时间戳恰好等于冻结时刻时，
  // `--since` 会把「冻结之前就有的那次提交」也算进来。
  let raw;
  try {
    raw = execFileSync('git', ['log', '--format=%H%x00%cI', '--', acceptanceDir], {
      cwd: root,
      encoding: 'utf8',
    });
  } catch {
    return { ok: false, reason: 'git 查不到验收目录的提交历史', commits: [] };
  }

  const frozenMs = Date.parse(frozenAt);
  if (Number.isNaN(frozenMs)) {
    return { ok: false, reason: `冻结时刻读不出来：${frozenAt}`, commits: [] };
  }

  const commits = [];
  for (const line of raw
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)) {
    const [hash, when] = line.split('\u0000');
    if (!hash || !when) continue;
    const ms = Date.parse(when);
    if (Number.isNaN(ms)) continue;
    // **严格晚于**冻结时刻 —— 冻结那一刻或之前的提交不算「冻结之后的改动」。
    if (ms > frozenMs) commits.push(hash);
  }

  if (commits.length === 0) {
    return {
      ok: false,
      reason: '冻结之后的验收目录没有提交动过 —— 改动无出处',
      commits: [],
    };
  }

  // 每个提交都要**真的改了**验收目录下的文件 ——
  // `git log -- <dir>` 已按路径过滤，但删掉的文件也算动过，
  // 所以再逐个确认该提交确实动了这个目录里的东西。
  for (const commit of commits) {
    let files;
    try {
      files = execFileSync(
        'git',
        ['show', '--name-only', '--pretty=format:', commit, '--', acceptanceDir],
        { cwd: root, encoding: 'utf8' },
      );
    } catch {
      return { ok: false, reason: `提交 ${commit.slice(0, 12)} 读不出来`, commits };
    }
    if (
      !files
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean).length
    ) {
      return { ok: false, reason: `提交 ${commit.slice(0, 12)} 实际没改验收目录`, commits };
    }
  }

  return {
    ok: true,
    reason: `验收目录的改动有 ${commits.length} 个提交佐证`,
    commits,
  };
}

for (const file of readdirSync(slicesDir)) {
  if (!file.endsWith('.json')) continue;
  const path = join(slicesDir, file);
  let slice;
  try {
    slice = JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    skipped += 1;
    continue;
  }
  if (!slice.spec?.boundaryHash) {
    skipped += 1;
    continue;
  }

  const previous = slice.spec.boundaryHash;

  // ── 幂等：已经是 ADR-092 口径 → 跳过 ─────────────────────────────────
  //
  // 判据用 V1 重算（ADR-092 口径）。相等说明迁移过了。
  const target = computeBoundaryHashV1(slice);
  if (target === previous) {
    // 可能只迁了一半（boundaryHash 迁了、acceptanceDigest 没物化）——
    // 那就把摘要补上，不重复写事件。
    if (slice.spec.acceptanceDigest === undefined || slice.spec.acceptanceDigest === null) {
      const digest = computeAcceptanceDigest(slice, root);
      slice.spec.acceptanceDigest = digest;
      // 迁移时刻（**不是** frozenAt —— 见 `migrationAt` 的说明）
      slice.spec.acceptanceDigestAt = migrationAt;
      if (!dryRun) {
        const { atomicWriteJson } = await import(distUrl('core/io/atomic-write.js'));
        await atomicWriteJson(path, slice);
      }
      migrated += 1;
    } else {
      unchanged += 1;
    }
    continue;
  }

  // ── 守卫：存的摘要必须等于「空验收列表」的摘要 ─────────────────────────
  //
  // 这是本脚本唯一能放行的门。相等 → 冻结时目录就是空的 →
  // **确实**是生命周期错位，验收内容一个字都没被人动过。
  //
  // 不相等 → 冻结时目录**有内容**，而今天的内容与之不同 →
  // 验收内容**被人改过** → 默认拒绝自动迁移。
  //
  // ── 唯一豁免：改动有 git 提交佐证（ADR-159 决策 10）─────────────────
  //
  // 「内容被改过」有两种，性质完全不同：
  //   - **篡改**（有人放宽断言好让某片通过）→ 永远拒绝自动迁移；
  //   - **合法工程改动**（后续 ADR / 重构改了验收套件，且改动进了
  //     被评审过的提交）→ 放行，并在事件里记下佐证提交。
  //
  // 两者用 git 事实分开：篡改没有 commit 出处。
  if (emptyAcceptanceHash(slice) !== previous) {
    const evidence = acceptanceChangeIsCommitted(
      slice.acceptance?.dir ?? '',
      slice.spec.frozenAt ?? '',
    );
    if (!evidence.ok) {
      refused.push({ file, previous, current: target, why: evidence.reason });
      continue;
    }
    // 有出处 → 放行，但**记下佐证提交**（事后能回答「凭什么认为是对的」）。
    exempted.push({ file, commits: evidence.commits });
  }

  // ── 迁移：boundaryHash 回 ADR-092 口径 + 单独物化验收摘要 ────────────
  slice.spec.boundaryHash = target;
  const digest = computeAcceptanceDigest(slice, root);
  slice.spec.acceptanceDigest = digest;
  // 迁移时刻 —— 摘要是在**这一刻**算出来的（见 `migrationAt` 的说明）
  slice.spec.acceptanceDigestAt = migrationAt;

  // 佐证提交（豁免路径才有）—— 事后能回答「凭什么认为这个验收套件是对的」。
  const evidenceCommits = exempted.find((e) => e.file === file)?.commits ?? [];

  if (!dryRun) {
    const { atomicWriteJson } = await import(distUrl('core/io/atomic-write.js'));
    await atomicWriteJson(path, slice);
    await events.append(slice.id, 'boundary.rehashed', 'migration', {
      sliceId: slice.id,
      previous,
      current: target,
      acceptanceDigest: digest,
      // 摘要的**实际物化时刻** —— 迁移时刻（**不是** frozenAt）。
      //
      // 此前事件里**没有**这个字段，而状态文件里写的是 frozenAt ——
      // 追溯链上查到的时刻与真相不一致。
      acceptanceDigestAt: migrationAt,
      adr: 'ADR-159',
      // 有佐证 = 这片的验收内容被合法工程提交改过；
      // 没有 = 冻结时目录就是空的（结构性错位）。
      ...(evidenceCommits.length > 0
        ? { exemption: 'acceptance-change-committed', evidenceCommits }
        : {}),
    });
  }
  migrated += 1;
}

console.log(`[zelto] ADR-159 迁移${dryRun ? '（dry-run）' : ''}：`);
console.log(`  已迁移：${migrated}`);
console.log(`  未变（已迁移过）：${unchanged}`);
console.log(`  跳过（无 boundaryHash / 读不出来）：${skipped}`);
if (exempted.length > 0) {
  console.log(`  其中「验收改动有提交佐证」的豁免：${exempted.length}`);
  for (const e of exempted) {
    console.log(`    - ${e.file}：${e.commits.length} 个提交佐证`);
  }
}
console.log(`  拒绝迁移（验收内容被改过且无提交佐证）：${refused.length}`);
for (const r of refused) {
  console.log(`    - ${r.file}：${r.previous.slice(0, 12)}… → ${r.current.slice(0, 12)}…`);
  if (r.why) console.log(`        理由：${r.why}`);
}
if (refused.length > 0) {
  console.log('');
  console.log('  拒绝迁移的切片需要**人**决定（ADR-159 开放问题 4）：');
  console.log('    - 验收改动是合法的 → 走 `zelto reanchor <id>`（重锚验收摘要）');
  console.log('    - 验收改动不该有   → 走 `zelto sign --revise <id>`（退回重跑）');

  // ── 退出码：拒绝片存在时**必须**非 0 ────────────────────────────────
  //
  // 此前本脚本无论拒绝多少片都 exit 0 ——
  // 于是「迁移跑过了」与「迁移**全跑过了**」在 CI 里长得一模一样。
  //
  // 那不是小事：拒绝片的验收摘要**仍然是旧的**（没迁），
  // 边界摘要也还是 ADR-153 口径 —— 但退出码说「成功」。
  // CI 绿灯 = 人以为存量处置完了。
  //
  // 迁移脚本本来就不该自己决定「拒绝片怎么办」（ADR-159 决策 4：
  // 迁移脚本绝不能变成「一个可以重置冻结基线的开关」——
  // 让人逐片决定是 reanchor 还是 sign --revise）。
  // **正因为它不决定，就必须把「没决定」说出来**，
  // 而唯一的通道就是退出码。
  console.error('');
  console.error(
    `[zelto] ADR-159 迁移**未完成**：${refused.length} 片被拒绝（验收内容被改过且无提交佐证）。`,
  );
  console.error('[zelto] 这些片的验收摘要与边界摘要仍是旧口径 —— 需要人逐片决定（见上方出路）。');
  process.exitCode = 1;
}
