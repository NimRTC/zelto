// `zelto run` 侧的改绑胶水（ADR-189）
//
// ## 为什么单独一个文件
//
// `core-slice.ts` 是仓库里的存量巨文件，被「文件大小棘轮」钉住只许变小
// （`tests/file-size-guard.test.ts`）。改绑那二十来行胶水若有四处散在 `run` 里，
// 既撑破棘轮，也让「换后端」这件事更难一眼看全。
//
// ## 两段胶水
//
// 1. `resolveRunAdapterForSlice` —— 起跑前：`--adapter` 显式给了就听它；
//    没给时若有「待消费的改绑」，用那一个。**结果必须回写同一个 `adapterType`
//    变量**（`run` 里有四处按它取后端：命令、harness、写集守卫、适配器工厂），
//    所以这里只返回最终值，由调用方覆盖自己的变量，不留第二份「有效后端」。
// 2. `consumeRebindForRun` —— 起跑后：适配器造好、runId 已定，才销账。
//    销账时刻不能提前：worktree、写集预约、命令探测都可能先失败，
//    早销账会烧掉人手里唯一的那次改绑，下一轮静默回到旧后端。

import { join } from 'node:path';
import { resolveRepoRoot } from '../../core/project/repo-root.js';
import {
  REBIND_DIR,
  type RebindRecord,
  RebindStore,
  resolveRunAdapter,
} from '../../core/rebind/index.js';
import { events } from './shared.js';

export interface RunRebind {
  /** 这一轮真正该用的后端（显式 flag 优先，其次待消费的改绑，否则 undefined → 配置默认）。 */
  adapter: string | undefined;
  /** 待消费的改绑记录（没有则 null）；销账要用它。 */
  pending: RebindRecord | null;
  /** 要打给人看的一句话（用了改绑、或没传 --adapter 却有多条记录时）。 */
  notice: string | null;
}

function store(): RebindStore {
  return new RebindStore(join(resolveRepoRoot(), REBIND_DIR));
}

export function resolveRunAdapterForSlice(
  explicitAdapter: string | undefined,
  sliceId: string,
): RunRebind {
  const pending = explicitAdapter ? null : store().get(sliceId);
  const resolved = resolveRunAdapter(explicitAdapter, pending);
  return { adapter: resolved.adapter, pending, notice: resolved.notice ?? null };
}

/** 销账：把这条改绑标成已消费（绑 runId），并写 `rebind.consumed` 事件。 */
export async function consumeRebindForRun(
  pending: RebindRecord,
  sliceId: string,
  runId: string,
): Promise<void> {
  const consumed: RebindRecord = {
    ...pending,
    consumedAt: new Date().toISOString(),
    consumedByRun: runId,
  };
  store().put(consumed);
  await events.append(sliceId, 'rebind.consumed', 'cli', {
    sliceId,
    from: consumed.from,
    to: consumed.to,
    reason: consumed.reason,
    runId,
  });
}
