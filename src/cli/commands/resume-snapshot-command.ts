// `zelto resume-snapshot <id>` 的命令处理器
//
// 这是**独立命令**，不是 `zelto resume` 的旗标；两者判据不同。
// 从 `info-help.ts` 拆出来（它已经顶在文件棘轮基线上，不能继续长）。
// 只做三件事：读现场给人看 → 判定是否安全 → 安全才起 agent 续跑。
// 判定与执行都调 `resume-from-snapshot.ts`，这里不另写一套。

import { join } from 'node:path';
import { formatHaltScene, readHaltScene } from '../../core/halt/index.js';
import { planHaltResume, resumeFromHaltSnapshot } from './resume-from-snapshot.js';
import { events, existingWorktreePath, register, store, ZELTO_DIR } from './shared.js';

register('resume-snapshot', async (args) => {
  const id = args.find((a) => !a.startsWith('--'));
  if (!id) {
    console.error('Usage: zelto resume-snapshot <slice-id>');
    return 1;
  }
  return resumeSnapshotCommand(id, process.cwd());
});

export async function resumeSnapshotCommand(sliceId: string, projectRoot: string): Promise<number> {
  try {
    await store.read(sliceId);
  } catch {
    console.error(`Slice "${sliceId}" not found.`);
    return 1;
  }

  const zeltoDir = join(projectRoot, ZELTO_DIR);
  const scene = await readHaltScene(zeltoDir, sliceId);
  if (scene) {
    console.log('拉闸现场：');
    for (const line of formatHaltScene(scene)) console.log(`  ${line}`);
    console.log('');
  } else {
    console.log('没有可用的拉闸快照 —— 只给判定理由，不代你重跑。');
  }

  const plan = await planHaltResume({ sliceId, projectRoot, zeltoDir }).catch((err) => {
    console.error(`续跑规划失败：${err instanceof Error ? err.message : String(err)}`);
    return null;
  });
  if (!plan) return 1;

  console.log(plan.summary);
  if (plan.judgment.decision !== 'resume-from-snapshot') {
    for (const reason of plan.judgment.reasons) console.log(`  · ${reason}`);
    console.log('  全量重跑请用 zelto run <id>（人决定，zelto 不自动替你重跑）。');
    return 1;
  }

  const result = await resumeFromHaltSnapshot(
    {
      sliceId,
      projectRoot,
      zeltoDir,
      store,
      events,
      existingWorktreePath,
    },
    { plan },
  );

  console.log(result.message);
  if (result.action !== 'continued') return 1;
  return 0;
}
