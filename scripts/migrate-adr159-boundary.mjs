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
 * 「空验收列表」按 ADR-153 口径算出的摘要。
 *
 * 这是迁移判据的**另一端**：冻结时目录为空 → 存的就是这个摘要。
 *
 * 注意它**不是**「目录不存在」—— ADR-153 决策 3 规定
 * 「不存在 / 未设置 / 空目录」三者视为同一。所以把 `acceptance.dir`
 * 指向一个必然不存在的路径即可得到「空列表」。
 */
const emptyAcceptanceHash = (slice) => computeBoundaryHashV2(slice, join(root, '__no_such_dir__'));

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
      slice.spec.acceptanceDigestAt = slice.spec.frozenAt ?? null;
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
  // 验收内容**被人改过** → 拒绝自动迁移。
  if (emptyAcceptanceHash(slice) !== previous) {
    refused.push({ file, previous, current: target });
    continue;
  }

  // ── 迁移：boundaryHash 回 ADR-092 口径 + 单独物化验收摘要 ────────────
  slice.spec.boundaryHash = target;
  const digest = computeAcceptanceDigest(slice, root);
  slice.spec.acceptanceDigest = digest;
  slice.spec.acceptanceDigestAt = slice.spec.frozenAt ?? null;

  if (!dryRun) {
    const { atomicWriteJson } = await import(distUrl('core/io/atomic-write.js'));
    await atomicWriteJson(path, slice);
    await events.append(slice.id, 'boundary.rehashed', 'migration', {
      sliceId: slice.id,
      previous,
      current: target,
      acceptanceDigest: digest,
      adr: 'ADR-159',
    });
  }
  migrated += 1;
}

console.log(`[zelto] ADR-159 迁移${dryRun ? '（dry-run）' : ''}：`);
console.log(`  已迁移：${migrated}`);
console.log(`  未变（已迁移过）：${unchanged}`);
console.log(`  跳过（无 boundaryHash / 读不出来）：${skipped}`);
console.log(`  拒绝迁移（验收内容被人改过）：${refused.length}`);
for (const r of refused) {
  console.log(`    - ${r.file}：${r.previous.slice(0, 12)}… → ${r.current.slice(0, 12)}…`);
}
if (refused.length > 0) {
  console.log('');
  console.log('  拒绝迁移的切片需要**人**决定（ADR-159 开放问题 4）：');
  console.log('    - 验收改动是合法的 → 走 `zelto reanchor <id>`（重锚验收摘要）');
  console.log('    - 验收改动不该有   → 走 `zelto sign --revise <id>`（退回重跑）');
}
