// zelto promote-slice —— 「仅在盘上」完成片进版本分支（spec v3-promotion-strategy）
//
// 目的：完成片的写集在磁盘上、`.zelto/` 被 gitignore 时，仍能以可审计的
// 方式进入版本分支。策略核心在 `src/core/promotion/promote.js` ——
// 这里只是 CLI 外壳：解析参数、拼 `PromoteContext`、渲染 outcome。
//
// ## 为什么事件写 `promote.executed`（不在 EVENT_TYPES 里）
//
// promote 是**动作**，不是**状态迁移**（切片保持 completed，与签字/合并
// 同一条纪律 —— 签字不自动合并，promote 也不动状态）。事件类型不在
// 契约 enum 里，所以核心直接走 `appendChainedEvent`（type: string，
// ADR-149 的共享上链原语），不走 `EventStream.append` 的类型化入口。
//
// C1: 状态只在文件里（事件 + git）
// C3: 判定在 core/promotion/ —— CLI 不另立判据

import { join } from 'node:path';
import { promoteSlice } from '../../core/promotion/promote.js';
import { EVENTS_DIR, events, register, store } from './shared.js';

register('promote-slice', async (args: string[]): Promise<number> => {
  const [id] = args;
  if (!id || id.startsWith('--')) {
    console.error('Usage: zelto promote-slice <slice-id> [--target <branch>] [--json]');
    console.error('');
    console.error('把一片「已完成」切片的盘上写集，以可审计的方式提交进版本分支。');
    console.error('要求：切片 state 为 completed，写集文件在磁盘上（worktree 或仓库根），');
    console.error('     目标版本分支存在（或用 --target 显式指定）。');
    return 1;
  }

  const targetIdx = args.indexOf('--target');
  const explicitTarget = targetIdx >= 0 ? (args[targetIdx + 1] ?? '') : '';
  const isJson = args.includes('--json');

  const repoRoot = process.cwd();
  const outcome = await promoteSlice(
    {
      repoRoot,
      store,
      events,
      eventsDir: join(repoRoot, EVENTS_DIR),
      actor: 'cli',
      via: 'cli',
    },
    id,
    { target: explicitTarget || undefined },
  );

  if (isJson) {
    console.log(
      JSON.stringify(
        {
          ok: outcome.ok,
          reason: outcome.reason,
          details: outcome.details,
          advisories: outcome.advisories,
          ...(outcome.facts ?? {}),
        },
        null,
        2,
      ),
    );
    return outcome.ok ? 0 : 1;
  }

  if (!outcome.ok) {
    console.error(`❌ ${outcome.reason}`);
    for (const d of outcome.details) console.error(`   - ${d}`);
    for (const a of outcome.advisories) console.error(`   ℹ️  ${a}`);
    return 1;
  }

  console.log(`✅ ${outcome.reason}`);
  const facts = outcome.facts as
    | { eventRef?: string; evidenceHash?: string; commit?: string; artifacts?: string[] }
    | undefined;
  if (facts?.eventRef) console.log(`   事件引用：${facts.eventRef}`);
  if (facts?.evidenceHash) console.log(`   证据哈希：${facts.evidenceHash}`);
  if (facts?.commit) console.log(`   提交：${facts.commit}`);
  if (facts?.artifacts?.length) {
    console.log(`   已推广的文件（${facts.artifacts.length} 个）：`);
    for (const p of facts.artifacts) console.log(`     - ${p}`);
  }
  for (const a of outcome.advisories) console.log(`   ℹ️  ${a}`);
  return 0;
});
