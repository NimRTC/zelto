// 批次任务的查询与续跑（ADR-174 §3.1 / §3.2）
//
// 两个命令：
//   zelto batches [batch-id]  —— 列出批次、或看一个批次的详情（只读）
//   zelto resume --batch <id>  —— 中断之后从记录续跑（**人的显式动作**）
//
// 续跑不是自动的（与 ADR-018「签字不自动合并」同一条纪律）：
// 记录只回答「跑到哪了」，要不要续、什么时候续，由人决定。
//
// 与单片 `zelto resume <slice-id>` 同名但作用对象不同（批次 vs 切片）：
// 用 `--batch` 区分，不带它时仍是原来的单片语义。
//
// C1: 状态只在文件里（批次记录 + 切片文件）
// C4: 续跑写事件

import { isProcessAlive } from '../../core/sched/index.js';
import {
  type BatchRecord,
  type BatchSliceStatus,
  listBatchRecords,
  loadBatchRecord,
  makeBatchId,
  patchBatchRecord,
  saveBatchRecord,
} from './batch-record.js';
import { isResumable, slicesToResume, summarizeBatch } from './batch-supervisor.js';
import { buildExecutionPlan, printExecutionPlan } from './execution-plan.js';
import { executeSlicesByPhase } from './parallel-executor.js';
import { events, register } from './shared.js';

/** `zelto batches` 的渲染（只读）。 */
function renderBatchDetail(record: BatchRecord): void {
  console.log(`批次 ${record.batchId}`);
  console.log(`  来源：    ${record.source}${record.version ? `（版本 ${record.version}）` : ''}`);
  console.log(`  状态：    ${record.status}${record.reason ? `（${record.reason}）` : ''}`);
  console.log(`  起跑：    ${record.startedAt}   更新：${record.updatedAt}`);
  if (record.endedAt) console.log(`  结束：    ${record.endedAt}`);
  if (record.supervisorPid !== undefined) {
    const alive = isProcessAlive(record.supervisorPid);
    console.log(`  主管：    pid ${record.supervisorPid}（${alive ? '活着' : '已退出'}）`);
  }
  if (record.supervisorLog) console.log(`  日志：    ${record.supervisorLog}`);
  console.log('  阶段：');
  for (const p of record.phases) {
    const icon =
      p.status === 'done'
        ? '✅'
        : p.status === 'failed'
          ? '❌'
          : p.status === 'running'
            ? '🔄'
            : p.status === 'skipped'
              ? '⏭️'
              : '⏳';
    console.log(`    ${icon} 阶段 ${p.index + 1}: ${p.slices.join(', ')}  [${p.status}]`);
  }
  console.log('  切片：');
  for (const [id, status] of Object.entries(record.slices)) {
    const icon =
      status === 'completed'
        ? '✅'
        : status === 'running'
          ? '🔄'
          : status === 'pending'
            ? '⏳'
            : status === 'skipped'
              ? '⏭️'
              : '❌';
    console.log(`    ${icon} ${id.padEnd(24)} ${status}`);
  }
  if (isResumable(record)) {
    const todo = slicesToResume(record);
    if (todo.length > 0) {
      console.log('');
      console.log(`  可续跑（${todo.length} 片）：zelto resume --batch ${record.batchId}`);
    }
  }
}

register('batches', async (args) => {
  const [target] = args.filter((a) => !a.startsWith('--'));
  if (target) {
    const record = loadBatchRecord(target);
    if (!record) {
      console.error(`批次记录不存在：${target}`);
      return 1;
    }
    renderBatchDetail(record);
    return 0;
  }

  const records = listBatchRecords();
  if (records.length === 0) {
    console.log('还没有批次记录（并行批次起跑时会自动写）。');
    return 0;
  }
  console.log(`批次记录（${records.length}）：`);
  for (const r of records) {
    console.log(`  ${summarizeBatch(r)}${isResumable(r) ? '  ↻ 可续跑' : ''}`);
  }
  return 0;
});

/**
 * 续跑的入口（供 `resume --batch` 调用）。
 *
 * 语义（ADR-174 §3.2）：
 *   1. 读记录 → 算出「没完成」的切片；
 *   2. 主管还活着 → **拒绝**（两批同时跑同一批切片会互相抢写集）；
 *   3. 否则新建一份续跑记录（原记录不改），前台或 detach 跑剩下的。
 *
 * 「完成」的判据是**记录里的 completed**（= agent 退出且收尾跑完、门禁已跑）。
 * 已签字不再是执行器的判据（签字在批次之后），所以不用它。
 */
export async function resumeBatch(batchId: string, args: string[]): Promise<number> {
  const record = loadBatchRecord(batchId);
  if (!record) {
    console.error(`批次记录不存在：${batchId}`);
    return 1;
  }
  if (record.supervisorPid !== undefined && isProcessAlive(record.supervisorPid)) {
    console.error(`批次 ${batchId} 的主管还在跑（pid ${record.supervisorPid}）—— 不能同时续跑。`);
    console.error('   先等它结束，或 zelto halt 拉闸后再续。');
    return 1;
  }
  const todo = slicesToResume(record);
  if (todo.length === 0) {
    console.log(`批次 ${batchId} 没有要续跑的切片（全部已完成）。`);
    return 0;
  }

  const plan = await buildExecutionPlan(todo, args);
  if (plan.cycle) {
    console.error(`❌ 依赖成环：${plan.cycle.join(' → ')}`);
    return 1;
  }

  const startedAt = new Date().toISOString();
  const newId = makeBatchId(`${record.eventKey}-resume`, startedAt);
  const allIds = plan.phases.flat();
  const slices: Record<string, BatchSliceStatus> = {};
  for (const id of allIds) slices[id] = 'pending';
  // 已完成的片不再进计划，但留进记录，便于对照「这批一共包含哪些片」。
  for (const [id, status] of Object.entries(record.slices)) {
    if (!(id in slices) && status === 'completed') slices[id] = 'completed';
  }

  const resumed: BatchRecord = {
    batchId: newId,
    eventKey: record.eventKey,
    source: record.source,
    ...(record.version ? { version: record.version } : {}),
    phases: plan.phases.map((s, index) => ({ index, slices: s, status: 'pending' })),
    slices,
    params: { ...record.params, ids: todo },
    status: 'running',
    startedAt,
    updatedAt: startedAt,
    reason: `续跑自 ${batchId}`,
  };
  saveBatchRecord(resumed);

  await events.append(record.eventKey, 'batch.resumed', 'human', {
    batchId: newId,
    resumedFrom: batchId,
    slices: todo,
  });

  printExecutionPlan(plan);

  // ADR-174 §2.4：把依赖图交给执行器 —— 阶段失败时只跳过失败片的下游闭包，
  // 独立分支继续跑。没有依赖数据时执行器走既有保守路径（整批停），
  // 这里把「保守」显式说出来，不让人误以为「没有下游」。
  if (plan.deps.size === 0) {
    console.log('⚠️  没有依赖数据 —— 阶段失败时将按保守路径整批停下（不推测下游闭包）');
  }

  const result = await executeSlicesByPhase({
    ids: todo,
    phases: plan.phases,
    deps: plan.deps,
    ...(record.params.agentName ? { agentName: record.params.agentName } : {}),
    ...(record.params.adapterType ? { adapterType: record.params.adapterType } : {}),
    title:
      record.source === 'version-start'
        ? `版本 ${record.version ?? ''}（续跑）`
        : 'zelto run --parallel（续跑）',
    eventKey: record.eventKey,
    affinity: plan.affinity,
    affinityPrevious: plan.affinityPrevious,
    batchId: newId,
  });

  patchBatchRecord(newId, {
    status: result.aborted ? 'aborted' : result.ok ? 'completed' : 'failed',
    ...(result.aborted && result.abortReason ? { reason: result.abortReason } : {}),
    endedAt: new Date().toISOString(),
  });

  console.log('');
  console.log(`续跑结束：${result.completed} 通过，${result.stalled} 停机，${result.asked} 待回答`);
  if (result.skipped.length > 0) {
    // 只跳过下游闭包 —— 把跳过的片列出来，与失败片分开呈现。
    console.log(`⏸️  因上游失败而跳过的下游闭包：${result.skipped.join(', ')}`);
  }
  return result.ok ? 0 : 1;
}
