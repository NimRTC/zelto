// `zelto handoff` —— 生成跨窗口 / 跨模型的交接单（ADR-190）
//
// ## 这条命令解决什么
//
// 换窗口或换模型接手同一片时，真正会重踩的坑是「上一轮踩过的那些」：
// 为什么停下、哪些路径不能碰、验收怎么算过。这些事实 zelto 都有
// （切片状态、停机分类、写集、事件流），但散在四处，人只能凭记忆复述。
//
// 这份交接单把它们按接手者的阅读顺序拼成一页纸，**一个字都不编**：
// 没有的事实写「未记录」，不补默认值。
//
// ## 与 `zelto debrief` 的区别
//
// `debrief` 是**事后**复盘（这片交付里有几个卡点），产出的草稿要人显式采纳；
// `handoff` 是**事中**交接（这片现在什么状况、谁来接手），产出即用。
// 两者的共同点：都不调模型、都只是草稿，判定权在人。
//
// ## 不做的事
//
// - 不改切片状态、不改写集、不起 agent（只读 + 写一份 md）；
// - 不判断「该不该换后端」—— 那是 `zelto rebind` 与人做的决定。

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { summarizeEvent } from '../../core/audit/trail.js';
import { buildHandoff, type HandoffEvent, type HandoffStall } from '../../core/handoff/index.js';
import { PROTECTED_PATTERNS } from '../../core/policy/engine.js';
import { resolveRepoRoot } from '../../core/project/repo-root.js';
import { REBIND_DIR, RebindStore } from '../../core/rebind/index.js';
import { events, optionValue, optionValueStrict, register, store } from './shared.js';

const USAGE =
  'Usage: zelto handoff <slice-id> [--to <adapter>] [--events <n>] [--out <file>] [--print] [--json]';

/** 时间戳 → 文件名安全形态（Windows 上冒号不能进文件名）。 */
function stamp(iso: string): string {
  return iso.replace(/[:.]/g, '-');
}

export async function handoffCommand(args: string[]): Promise<number> {
  const sliceId = args.find((a) => !a.startsWith('--') && !a.startsWith('-') && a !== undefined);
  if (!sliceId) {
    console.error(USAGE);
    return 1;
  }
  const to = optionValueStrict(args, '--to') ?? null;
  const nRaw = optionValue(args, '--events', '10');
  const eventCount = Number(nRaw);
  if (!Number.isFinite(eventCount) || eventCount < 0) {
    console.error('--events 必须是非负整数');
    return 1;
  }

  let slice: Awaited<ReturnType<typeof store.read>>;
  try {
    slice = await store.read(sliceId);
  } catch {
    console.error(`找不到切片 ${sliceId}（先 zelto slices 看有哪些）。`);
    return 1;
  }

  const all = await events.read(sliceId);
  const tail = eventCount === 0 ? [] : all.slice(-eventCount);
  const recent: HandoffEvent[] = tail.map((e) => ({
    ts: e.ts,
    type: e.type,
    summary: summarizeEvent(e),
  }));

  // 停机细节取自事件流：`stall.classified` 才有 class / resetAt，
  // `run.stalled` 才有 attempts —— 只看切片里的 `stall.class` 是不够的。
  let stall: HandoffStall | null = null;
  if (slice.stall.class) {
    const classified = [...all].reverse().find((e) => e.type === 'stall.classified');
    const stalledRun = [...all].reverse().find((e) => e.type === 'run.stalled');
    const resetAt =
      typeof classified?.payload?.resetAt === 'string'
        ? (classified.payload.resetAt as string)
        : null;
    const attempts =
      typeof stalledRun?.payload?.attempts === 'number'
        ? (stalledRun.payload.attempts as number)
        : undefined;
    stall = {
      class: slice.stall.class,
      reason:
        typeof stalledRun?.payload?.summary === 'string'
          ? (stalledRun.payload.summary as string)
          : null,
      attempts,
      resetAt,
    };
  }

  const pending = new RebindStore(join(resolveRepoRoot(), REBIND_DIR)).get(sliceId);
  const rebind =
    pending && pending.consumedAt === null
      ? { to: pending.to, reason: pending.reason, why: pending.why }
      : null;

  const generatedAt = new Date().toISOString();
  const doc = buildHandoff({
    sliceId,
    title: slice.title,
    state: slice.state,
    writes: slice.writes,
    acceptanceDir:
      slice.acceptance?.dir && slice.acceptance.dir.length > 0 ? slice.acceptance.dir : null,
    acceptanceOracle: slice.acceptance?.oracleSrc ?? null,
    protectedPaths: [...PROTECTED_PATTERNS],
    stall,
    recentEvents: recent,
    rebind,
    to,
    generatedAt,
  });

  const outPath = optionValueStrict(args, '--out');
  const target = outPath
    ? resolve(process.cwd(), outPath)
    : join(resolveRepoRoot(), '.zelto', 'handoff', `${sliceId}-${stamp(generatedAt)}.md`);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, doc.markdown, 'utf-8');

  await events.append(sliceId, 'handoff.generated', 'cli', {
    sliceId,
    to,
    path: target,
    lines: doc.lines,
  });

  if (args.includes('--json')) {
    console.log(
      JSON.stringify({ sliceId, path: target, lines: doc.lines, markdown: doc.markdown }, null, 2),
    );
    return 0;
  }

  console.log(`✅ 交接单已生成：${target}`);
  console.log(
    `   交接给：${to ?? '未指定后端（给同一条线的下一个窗口）'} · ${doc.lines} 行 · 事件 ${recent.length} 条`,
  );
  console.log('   把它贴进下一个窗口，或直接让新窗口读这个文件。');
  if (args.includes('--print')) {
    console.log('');
    console.log(doc.markdown);
  }
  return 0;
}

register('handoff', handoffCommand);
