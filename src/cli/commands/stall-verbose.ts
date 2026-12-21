// `zelto stall <id> --verbose` 的关键路径输出
//
// 从 info-help.ts 拆出来：那个文件已经顶在大小棘轮基线上。
// 默认 `zelto stall <id>` 的行为**不变**；只有显式 --verbose 才走这里，
// 打印「写集冲突 / 门禁失败 / 验收卡住 / agent 失败」四类关键路径，
// 证据全部来自已有的事件流与切片状态（C4），不另造来源。

import type { SliceData } from '../../core/slice/store.js';
import { diagnoseCriticalPath, formatCriticalPath } from '../../core/stall/index.js';
import { events, store } from './shared.js';

export async function stallVerbose(sliceId: string): Promise<number> {
  let slice: SliceData;
  try {
    slice = await store.read(sliceId);
  } catch {
    console.error(`Slice "${sliceId}" not found.`);
    return 1;
  }

  const history = await events.read(sliceId).catch(() => []);
  const paths = diagnoseCriticalPath(slice, history);

  console.log('');
  console.log('Key paths（verbose，按可操作性排序）：');
  if (paths.length === 0) {
    console.log('  事件流里没有失败证据（门禁可能还没跑过，也没有越界记录）。');
    return 0;
  }
  for (const p of paths) {
    for (const line of formatCriticalPath(p)) console.log(line);
  }
  return 0;
}
