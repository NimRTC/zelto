#!/usr/bin/env node
// ADR-153 一次性迁移：把所有已 freeze 切片的 boundaryHash
// 按新算法（writes + gateCommands + 验收目录内容）重算，并写一条
// `boundary.rehashed` 事件（C4：迁移本身也是动作，必须可审计）。
//
// 为什么不用双算法并存：C3 判定分叉的温床。一次性迁移 + 事件留痕
// 更符合 C1/C4。迁移是幂等的：重复跑不会重复写事件（摘要一致时跳过）。
//
// ── ADR-155 决策 4：迁移必须先证明「内容没被动过」 ──────────────────────
//
// 病灶（本脚本原版）：对每个已冻结切片**无条件**重算并写回 `boundaryHash`，
// 且不区分「算法升级」与「验收内容被人改过」。
//
// 于是这个脚本成了**一个可以重置冻结基线的开关**：
//
//   1. 先改宽 `acceptance.dir` 下的测试（放宽断言 / 删用例）；
//   2. 再跑一次本脚本 → `boundaryHash` 被重新锚定到**篡改后**的内容；
//   3. gate 的 `frozen_baseline_drift` 就被洗掉了。
//
// 修法：迁移前先用**旧算法**（`computeBoundaryHashV1`，只覆盖
// `writes` + `gateCommands`）重算，与切片里存的 `boundaryHash` 比对：
//
//   - **一致** → 确实是算法升级（内容没动过）→ 允许重算；
//   - **不一致** → 内容**已经**被改过 → **拒绝**迁移，
//     列入「需重新 freeze」清单。
//
// 旧算法在 `src/core/lifecycle/freeze.ts` 里具名保留（`computeBoundaryHashV1`），
// 脚本只调用、不自己抄一份 —— 抄错的方向恰恰是「误判成算法升级」→ 放行篡改。
//
// 用法：node scripts/migrate-adr153-boundary.mjs [--dry-run] [--root <dir>]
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

const { computeBoundaryHashV1, computeBoundaryHashV2 } = await import(
  distUrl('core/lifecycle/freeze.js')
);
const { EventStream } = await import(distUrl('core/events/stream.js'));

const slicesDir = join(root, '.zelto', 'slices');
const events = new EventStream(join(root, '.zelto', 'events'));

let migrated = 0;
let unchanged = 0;
let skipped = 0;
/** 内容已被改动、拒绝迁移的切片（需重新 freeze）。 */
const refused = [];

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

  // ── 守卫：旧算法必须能重现存的哈希，否则拒绝迁移 ──────────────────
  //
  // 两种「不该迁移」的情况，同一个判据就能同时挡住：
  //
  //   (a) 切片还是**旧算法**冻结的，但内容（写集 / 门禁命令 / 验收测试）
  //       在冻结后被改过 → 旧算法重算 != 存的哈希 → 拒绝；
  //   (b) 切片**已经迁移过**（存的是新算法哈希），但内容在迁移**之后**
  //       又被改过 → 旧算法重算当然 != 新算法哈希 → 拒绝。
  //
  // 只有一种情况允许迁移：旧算法重算**正好等于**存的哈希
  // —— 即「只有算法变了，内容一个字没动」。
  // ADR-159：算法搬了家 —— 「新算法」（含验收内容）现在叫
  // `computeBoundaryHashV2`。本脚本要的正是**那个**口径，
  // 所以这里显式用 V2，而不是 `computeBoundaryHash`
  //（ADR-159 之后它是 ADR-092 口径，不再含验收内容）。
  const next = computeBoundaryHashV2(slice, root);
  if (next === previous) {
    unchanged += 1;
    continue;
  }

  const oldAlgoHash = computeBoundaryHashV1(slice);
  if (oldAlgoHash !== previous) {
    refused.push({ file, previous, current: next });
    continue;
  }

  slice.spec.boundaryHash = next;
  if (!dryRun) {
    const { atomicWriteJson } = await import(distUrl('core/io/atomic-write.js'));
    await atomicWriteJson(path, slice);
    await events.append(slice.id, 'boundary.rehashed', 'migration', {
      sliceId: slice.id,
      reason: 'ADR-153 one-time migration: boundaryHash now includes acceptance.dir contents',
      previousHash: previous,
      boundaryHash: next,
    });
  }
  migrated += 1;
  console.log(`${dryRun ? '[dry-run] ' : ''}${file}: ${previous} → ${next}`);
}

console.log(
  `\nADR-153 migration: ${migrated} rehashed, ${unchanged} already current, ${skipped} skipped${dryRun ? ' (dry-run, no writes)' : ''}`,
);

if (refused.length > 0) {
  console.error(`\n❌ ${refused.length} 个切片**内容与冻结时不一致**，已拒绝迁移：`);
  for (const r of refused) {
    console.error(
      `   ${r.file}: frozen=${r.previous.slice(0, 20)}… current=${r.current.slice(0, 20)}…`,
    );
  }
  console.error(
    '\n这些切片的内容（写集 / 门禁命令 / 验收测试）在冻结后被改动过。\n' +
      '迁移只做「算法升级」，不会替你确认被改的内容是否可接受 ——\n' +
      '请人工复核后**重新 freeze**（ADR-155 决策 4）。',
  );
  process.exitCode = 1;
}
