// `zelto rebind` —— 换一个后端接着跑同一片（ADR-189）
//
// ## 这条命令解决什么
//
// 撞上服务端配额墙（`usage_limit`）时，zelto 的结论是「不可自动恢复」（ADR-142 决策六）：
// 同一面墙重试没用，重试只会再撞一次、再烧一次 token。这条结论是对的，
// 但它把处置方式留给了人 —— 而人的实际做法（多窗口并行时）是：
// **把这一片换到另一个后端继续**，写集、基线、验收判据一个都不改。
//
// 这件事以前只能靠人在下一个窗口里凭记忆复述一遍上下文。现在它是一条记录：
// 谁、什么时候、因为什么、换到哪 —— 下一轮 `zelto run` 用一次就作废。
//
// ## 为什么不自动
//
// 「换到哪」是人的决定：可能另一条线也在跑同一批文件，也可能那个后端的额度同样见底。
// 机器能确定的是「配额墙不会自己消失」，不能确定的是「换谁合适」。
// 所以这里**只记录与校验**，不自动建、不自动切。
//
// ## 三个动作
//
// ```
// zelto rebind <slice-id> --to <adapter> [--reason usage_limit|cognitive_stuck|manual] [--why "..."]
// zelto rebind list
// zelto rebind clear <slice-id>
// ```

import { resolve } from 'node:path';
import { EXECUTOR_KINDS } from '../../adapters/agent-command.js';
import {
  describeRebind,
  REBIND_DIR,
  type RebindRecord,
  RebindStore,
  resolveRunAdapter,
  validateRebindRequest,
} from '../../core/rebind/index.js';
import { events, optionValue, optionValueStrict, register } from './shared.js';

const USAGE =
  'Usage: zelto rebind <slice-id> --to <adapter> [--reason usage_limit|cognitive_stuck|manual] ' +
  '[--from <adapter>] [--why "..."] | zelto rebind list | zelto rebind clear <slice-id>';

function store(): RebindStore {
  return new RebindStore(resolve(process.cwd(), REBIND_DIR));
}

export async function rebindCommand(args: string[]): Promise<number> {
  const [first, ...rest] = args;
  const scoped = store();

  if (first === 'list') {
    const all = scoped.list();
    if (all.length === 0) {
      console.log('没有改绑记录。');
      return 0;
    }
    for (const record of all) console.log(`  ${describeRebind(record)}`);
    return 0;
  }

  if (first === 'clear') {
    const sliceId = rest[0];
    if (!sliceId) {
      console.error(USAGE);
      return 1;
    }
    const removed = scoped.clear(sliceId);
    console.log(removed ? `✅ 已清掉 ${sliceId} 的待消费改绑。` : `${sliceId} 没有改绑记录。`);
    return removed ? 0 : 1;
  }

  if (first === 'show') {
    const sliceId = rest[0];
    if (!sliceId) {
      console.error(USAGE);
      return 1;
    }
    const record = scoped.get(sliceId);
    console.log(record ? `  ${describeRebind(record)}` : `${sliceId} 没有改绑记录。`);
    return record ? 0 : 1;
  }

  if (!first || first.startsWith('--')) {
    console.error(USAGE);
    return 1;
  }

  const sliceId = first;
  const to = optionValueStrict(args, '--to');
  if (!to) {
    console.error(USAGE);
    return 1;
  }
  const reason = optionValue(args, '--reason', 'manual');
  const from = optionValueStrict(args, '--from') ?? null;
  const why = optionValueStrict(args, '--why');
  const existing = scoped.get(sliceId);

  const problems = validateRebindRequest({
    sliceId,
    to,
    reason,
    from,
    why,
    knownAdapters: EXECUTOR_KINDS,
    existing,
  });
  if (problems.length > 0) {
    for (const p of problems) console.error(`  ❌ ${p}`);
    return 1;
  }

  const record: RebindRecord = {
    version: 1,
    sliceId,
    from,
    to,
    reason: reason as RebindRecord['reason'],
    why,
    createdAt: new Date().toISOString(),
    createdBy: optionValue(args, '--by', 'cli'),
    consumedAt: null,
    consumedByRun: null,
  };
  scoped.put(record);
  await events.append(sliceId, 'rebind.created', record.createdBy, {
    sliceId,
    from: record.from,
    to: record.to,
    reason: record.reason,
    why: record.why ?? null,
  });

  const preview = resolveRunAdapter(undefined, record);
  console.log(`✅ 已登记改绑：${sliceId} → ${to}（${reason}）`);
  console.log(`   下一轮 zelto run ${sliceId} 会用它，用一次即作废。`);
  if (preview.notice) console.log(`   ${preview.notice}`);
  console.log('   注意：写集、基线、验收判据不变；这不是「重试同一个后端」（ADR-142）。');
  return 0;
}

register('rebind', rebindCommand);
