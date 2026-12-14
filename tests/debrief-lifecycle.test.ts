// 复盘的生命周期编排 —— 生成 / 采纳 / 拒绝（ADR-175 D5 / D6 / D7）
//
// 这一条验的是**盘上的后果**，不是函数返回值：
//   - 采纳只写三类位置（计划 note / 规格片段 / 待办提示），**别的地方一个字都没动**
//   - 白名单是**运行时**的：手改草稿伪造 `target: 'policy'` 必须被拒绝
//   - 拒绝理由必填，且理由进事件流（下次同一个形状出现时人能看到上次的判断）
//   - 三种动作各写一条 append-only 事件（C4）
//
// 为什么用真实目录而不是 mock：这些结论全部是「文件里有什么」，
// mock 掉的正是要验的东西。

import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, describe, it } from 'node:test';

import {
  DebriefStore,
  HINTS_FILE,
  renderMarkdown,
  SNIPPETS_DIR,
} from '../src/core/debrief/index.js';
import type { DebriefReport } from '../src/core/debrief/types.js';
import { EventStream } from '../src/core/events/stream.js';
import { acceptInsights, generateDebrief, rejectInsights } from '../src/core/lifecycle/debrief.js';
import type { LifecycleContext } from '../src/core/lifecycle/types.js';
import { SliceStore } from '../src/core/slice/store.js';

// ─── 夹具 ─────────────────────────────────────────────────────────────

let ROOT: string;
let ctx: LifecycleContext;

/** 造一份最小但合法的切片状态文件。 */
function writeSlice(id: string, extra: Record<string, unknown> = {}): void {
  writeFileSync(
    join(ROOT, '.zelto', 'slices', `${id}.json`),
    JSON.stringify({
      id,
      title: `测试切片 ${id}`,
      state: 'frozen',
      type: 'feature',
      writes: ['src/**'],
      trace: { requirements: [], contracts: [], tests: [] },
      stall: { class: null, autoResolved: 0, gateRetries: 0 },
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      runs: [],
      ...extra,
    }),
    'utf-8',
  );
}

/** 造一份版本计划，把切片 id 放进 v1。 */
function writePlan(planId: string, sliceIds: string[]): void {
  mkdirSync(join(ROOT, '.zelto', 'versions'), { recursive: true });
  writeFileSync(
    join(ROOT, '.zelto', 'versions', `${planId}.json`),
    JSON.stringify({
      id: planId,
      title: '测试计划',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      versions: [
        {
          version: 'v1',
          status: 'planned',
          slices: sliceIds.map((id) => ({ id })),
        },
      ],
    }),
    'utf-8',
  );
}

/** 追加一批事件到某片的事件流。 */
async function appendEvents(
  sliceId: string,
  list: Array<{ type: string; payload: Record<string, unknown>; ts?: string }>,
): Promise<void> {
  const stream = new EventStream(join(ROOT, '.zelto', 'events'));
  for (const e of list) {
    await stream.append(
      sliceId,
      e.type as Parameters<EventStream['append']>[1],
      'zelto',
      e.payload,
      null,
    );
  }
}

/**
 * 造一份覆盖**三类落点**的事实：
 *   - `gate-slow` → pending-hint
 *   - `repeat-question` → spec-fragment
 *   - `churn-writeset` / `scope-creep` → plan-note
 *
 * 三类都要有 —— 采纳那一组测试要分别验三种写入。
 */
async function seedFacts(sliceId: string): Promise<void> {
  const gate = (durationMs: number) => ({
    type: 'gate.result',
    payload: {
      sliceId,
      passed: true,
      results: [{ command: 'npm test', passed: true, durationMs }],
    },
  });
  await appendEvents(sliceId, [
    // gate-slow 的基线：8 次 1000ms 的历史，再来一次 40 秒
    gate(1000),
    gate(1000),
    gate(1000),
    gate(1000),
    gate(1000),
    gate(1000),
    gate(1000),
    gate(1000),
    gate(40000),
    // repeat-question
    { type: 'stall.classified', payload: { sliceId, class: 'need_clarify' } },
    { type: 'stall.classified', payload: { sliceId, class: 'need_clarify' } },
    { type: 'stall.classified', payload: { sliceId, class: 'need_clarify' } },
    // churn-writeset
    { type: 'policy.decision', payload: { sliceId, decision: 'allow', targets: ['src/a.ts'] } },
    { type: 'policy.decision', payload: { sliceId, decision: 'allow', targets: ['src/a.ts'] } },
    { type: 'policy.decision', payload: { sliceId, decision: 'allow', targets: ['src/a.ts'] } },
    { type: 'policy.decision', payload: { sliceId, decision: 'allow', targets: ['src/a.ts'] } },
    { type: 'policy.decision', payload: { sliceId, decision: 'allow', targets: ['src/a.ts'] } },
    // scope-creep
    { type: 'policy.violation', payload: { sliceId, violations: ['src/evil.ts'] } },
  ]);
}

/** 读某片的事件类型清单（按写入顺序）。 */
function eventTypesOf(sliceId: string): string[] {
  const file = join(ROOT, '.zelto', 'events', sliceId, 'events.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf-8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => (JSON.parse(l) as { type: string }).type);
}

/** 找到某部草稿的 JSON（扫 scope 目录，与编排层同一读法）。 */
function findReportFile(debriefId: string): string | null {
  const store = new DebriefStore(ROOT);
  for (const dir of store.listScopesSync()) {
    const p = join(store.root, dir, `${debriefId}.json`);
    if (existsSync(p)) return p;
  }
  return null;
}

function readReport(debriefId: string): DebriefReport {
  const p = findReportFile(debriefId);
  assert.ok(p, `找不到草稿文件 ${debriefId}`);
  return JSON.parse(readFileSync(p, 'utf-8')) as DebriefReport;
}

/** 把草稿改写成「伪造的目标」—— 模拟人手改文件。 */
function forgeTarget(debriefId: string, insightId: string, target: string): void {
  const p = findReportFile(debriefId);
  assert.ok(p);
  const report = JSON.parse(readFileSync(p, 'utf-8')) as DebriefReport;
  const insight = report.insights.find((i) => i.id === insightId);
  assert.ok(insight, `找不到建议 ${insightId}`);
  (insight as { target: string }).target = target;
  writeFileSync(p, JSON.stringify(report), 'utf-8');
}

beforeEach(() => {
  ROOT = mkdtempSync(join(tmpdir(), 'zelto-debrief-lifecycle-'));
  for (const d of ['slices', 'events', 'locks']) {
    mkdirSync(join(ROOT, '.zelto', d), { recursive: true });
  }
  const events = new EventStream(join(ROOT, '.zelto', 'events'));
  ctx = {
    repoRoot: ROOT,
    store: new SliceStore(join(ROOT, '.zelto', 'slices')),
    events,
    actor: 'human',
    via: 'cli',
  };
});

after(() => {
  if (ROOT) rmSync(ROOT, { recursive: true, force: true });
});

// ─── 生成 ─────────────────────────────────────────────────────────────

describe('generateDebrief', () => {
  it('生成一份草稿：JSON + Markdown 两份落盘，内容同源', async () => {
    writeSlice('s1');
    await seedFacts('s1');

    const out = await generateDebrief(
      ctx,
      { kind: 'slice', id: 's1' },
      {
        now: '2026-12-12T00:00:00.000Z',
      },
    );
    assert.equal(out.ok, true, out.reason);

    const id = String(out.facts?.debriefId);
    assert.match(id, /^slice-s1-2026/);

    const report = readReport(id);
    assert.equal(report.sliceCount, 1);
    assert.equal(report.scope.kind, 'slice');
    assert.deepEqual(report.decisions, [], '新生成的草稿还没有任何决定');

    // Markdown 必须与 JSON 渲染结果是同一份（不许手写两份）
    const mdPath = join(ROOT, '.zelto', 'debriefs', 'slice-s1', `${id}.md`);
    assert.ok(existsSync(mdPath), 'Markdown 必须落盘 —— 人要能直接打开读');
    assert.equal(
      readFileSync(mdPath, 'utf-8'),
      renderMarkdown(report),
      'Markdown 必须从同一份报告渲染 —— 两份手写迟早分叉',
    );

    // 事件（C4）
    const types = eventTypesOf('s1');
    assert.ok(types.includes('debrief.generated'), '生成必须写一条 append-only 事件');
  });

  it('没有命中的归因类别时产出空报告（不凑数），且仍写事件', async () => {
    writeSlice('s1');
    const out = await generateDebrief(
      ctx,
      { kind: 'slice', id: 's1' },
      {
        now: '2026-12-12T00:00:00.000Z',
      },
    );
    assert.equal(out.ok, true);
    assert.equal(out.facts?.insightCount, 0);
    assert.match(out.reason, /空报告是合法结果/);
    assert.ok(eventTypesOf('s1').includes('debrief.generated'));
  });

  it('切片不存在时失败，并说明「拼错 id 不该得到空报告」', async () => {
    const out = await generateDebrief(ctx, { kind: 'slice', id: 'nope' }, {});
    assert.equal(out.ok, false);
    assert.match(out.reason, /不存在/);
    assert.ok(
      out.details.some((d) => d.includes('空报告')),
      '要解释为什么不能给一份空报告',
    );
  });

  it('同样的事实跑两次（同一 now），草稿逐字节相同', async () => {
    writeSlice('s1');
    await seedFacts('s1');

    const a = await generateDebrief(
      ctx,
      { kind: 'slice', id: 's1' },
      {
        now: '2026-12-12T00:00:00.000Z',
      },
    );
    const firstPath = findReportFile(String(a.facts?.debriefId)) as string;
    const first = readFileSync(firstPath, 'utf-8');
    const b = await generateDebrief(
      ctx,
      { kind: 'slice', id: 's1' },
      {
        now: '2026-12-12T00:00:00.000Z',
      },
    );
    const second = readFileSync(findReportFile(String(b.facts?.debriefId)) as string, 'utf-8');

    assert.equal(first, second, '同样输入逐字节同输出（D3 / 验收标准 1）');
  });

  it('gate-slow 的基线取**跨切片**历史 —— 计划 scope 也判得出来（2026-12-12 实修）', async () => {
    // 病灶：`generateDebrief` 曾只 `read()` scope 内的切片，于是
    // `commandDurationHistory` 拿到的是 **scope 内**历史 —— 与
    // `computeInsights` 注释里「基线用全量」的承诺不符。
    //
    // 现场实测（本仓）：同一条 `lint` 慢 4.1s，
    //   `debrief adr-134-symlink-containment` → gate-slow 2 条
    //   `debrief --plan plan-1795507341754`   → gate-slow 0 条
    // 因为那个计划 6 片里 `lint` 只有 3 次样本。
    //
    // 判据没报错，只是悄悄不命中 —— 这是最坏的形态。
    writeSlice('s1'); // 计划内：只跑过一次门禁，而且是慢的那次
    writeSlice('s2'); // 计划内：一条门禁事件都没有
    writePlan('plan-base', ['s1', 's2']);

    // 计划**外**的切片提供历史基线：8 次 1s 的常态
    writeSlice('history');
    await appendEvents(
      'history',
      Array.from({ length: 8 }, () => ({
        type: 'gate.result',
        payload: {
          passed: true,
          results: [{ command: 'npm run lint', passed: true, durationMs: 1000 }],
        },
      })),
    );
    // 计划内的 s1：这一次 40s
    await appendEvents('s1', [
      {
        type: 'gate.result',
        payload: {
          sliceId: 's1',
          passed: true,
          results: [{ command: 'npm run lint', passed: true, durationMs: 40000 }],
        },
      },
    ]);

    const out = await generateDebrief(
      ctx,
      { kind: 'plan', id: 'plan-base' },
      { now: '2026-12-12T00:00:00.000Z' },
    );
    assert.equal(out.ok, true, out.reason);

    const report = readReport(String(out.facts?.debriefId));
    const slow = report.insights.filter((i) => i.kind === 'gate-slow');
    assert.equal(
      slow.length,
      1,
      '计划内只有 1 次样本，但基线必须取全仓历史 —— 否则这条判据在小 scope 上静默失效',
    );
    assert.equal(slow[0].sliceId, 's1', '证据只能来自 scope 内 —— 基线的片子不该变成被指认的对象');
    assert.equal(
      report.insights.some((i) => i.sliceId === 'history'),
      false,
      '基线切片只提供 p90，不该被报成「有问题的切片」',
    );
  });
});

// ─── 采纳 ─────────────────────────────────────────────────────────────

describe('acceptInsights', () => {
  it('pending-hint 落到 hints.json —— 只影响呈现，不改任何判定', async () => {
    writeSlice('s1');
    await seedFacts('s1');
    const gen = await generateDebrief(
      ctx,
      { kind: 'slice', id: 's1' },
      {
        now: '2026-12-12T00:00:00.000Z',
      },
    );
    const id = String(gen.facts?.debriefId);
    const report = readReport(id);
    const hint = report.insights.find((i) => i.target === 'pending-hint');
    assert.ok(hint, '这份事实里应当有一条 pending-hint 的建议');

    const out = await acceptInsights(ctx, id, [hint.id], { now: '2026-12-12T01:00:00.000Z' });
    assert.equal(out.ok, true, out.reason);

    const hints = JSON.parse(readFileSync(join(ROOT, HINTS_FILE), 'utf-8')) as Array<{
      debriefId: string;
      insightId: string;
      text: string;
    }>;
    assert.equal(hints.length, 1);
    assert.equal(hints[0].debriefId, id);
    assert.equal(hints[0].insightId, hint.id);

    // 草稿里的决定要记下「写到了哪里」
    const after = readReport(id);
    const decided = after.decisions.find((d) => d.insightId === hint.id);
    assert.equal(decided?.decision, 'accepted');
    assert.equal(decided?.writtenTo, '.zelto/debriefs/hints.json');

    assert.ok(eventTypesOf('s1').includes('debrief.accepted'));
  });

  it('spec-fragment 落到 snippets/ —— 片段是草稿，没有任何代码路径自动读它', async () => {
    writeSlice('s1');
    await seedFacts('s1');
    const gen = await generateDebrief(
      ctx,
      { kind: 'slice', id: 's1' },
      {
        now: '2026-12-12T00:00:00.000Z',
      },
    );
    const id = String(gen.facts?.debriefId);
    const report = readReport(id);
    const frag = report.insights.find((i) => i.target === 'spec-fragment');
    assert.ok(frag, '这份事实里应当有一条 spec-fragment 的建议');

    const out = await acceptInsights(ctx, id, [frag.id], { now: '2026-12-12T01:00:00.000Z' });
    assert.equal(out.ok, true, out.reason);

    const dir = join(ROOT, SNIPPETS_DIR);
    assert.ok(existsSync(dir), '片段目录必须存在');
    const files = readdirSync(dir);
    assert.equal(files.length, 1, '恰好写一个片段');
    const body = readFileSync(join(dir, String(files[0])), 'utf-8');
    assert.match(body, /草稿片段/, '片段必须自己说明「没有代码路径自动读它」');
    assert.match(body, new RegExp(frag.id), '片段必须标出来源建议 id（可追溯）');
  });

  it('plan-note 写进版本计划的 note —— 走 applyPlanPatch 的同一条通道', async () => {
    writeSlice('s1');
    writePlan('plan-1', ['s1']);
    await seedFacts('s1');
    const gen = await generateDebrief(
      ctx,
      { kind: 'slice', id: 's1' },
      {
        now: '2026-12-12T00:00:00.000Z',
      },
    );
    const id = String(gen.facts?.debriefId);
    const report = readReport(id);
    const planNote = report.insights.find((i) => i.target === 'plan-note');
    assert.ok(planNote, '这份事实里应当有一条 plan-note 的建议（churn-writeset / scope-creep）');

    const out = await acceptInsights(ctx, id, [planNote.id], { now: '2026-12-12T01:00:00.000Z' });
    assert.equal(out.ok, true, out.reason);

    const plan = JSON.parse(
      readFileSync(join(ROOT, '.zelto', 'versions', 'plan-1.json'), 'utf-8'),
    ) as { versions: Array<{ slices: Array<{ id: string; note?: string }> }> };
    const slice = plan.versions[0].slices[0];
    assert.ok(slice.note, 'note 必须被写进去');
    assert.match(slice.note as string, new RegExp(`\\[复盘 ${id}`), 'note 必须能追回来源草稿');
  });

  it('伪造的 target（policy）被运行时白名单拒绝，且**什么都不写**', async () => {
    writeSlice('s1');
    await seedFacts('s1');
    const gen = await generateDebrief(
      ctx,
      { kind: 'slice', id: 's1' },
      {
        now: '2026-12-12T00:00:00.000Z',
      },
    );
    const id = String(gen.facts?.debriefId);
    const report = readReport(id);
    const target = report.insights[0].id;
    forgeTarget(id, target, 'policy');
    const typesBefore = eventTypesOf('s1');

    const out = await acceptInsights(ctx, id, [target], {});
    assert.equal(out.ok, false, '伪造的落点必须被拒绝');
    assert.match(out.reason, /拒绝/);
    assert.ok(
      out.details.some((d) => d.includes('不在允许的三类里')),
      '要说清「允许的只有三类」',
    );
    assert.equal(
      existsSync(join(ROOT, HINTS_FILE)),
      false,
      '拒绝时不许写 hints.json（整批预检，半批写入会让「采纳了哪些」说不清）',
    );
    assert.deepEqual(eventTypesOf('s1'), typesBefore, '被拒绝的采纳不许写 debrief.accepted 事件');
  });

  it('批量采纳中途失败时：已写文件保留，但必须写 `debrief.accepted`（partial: true）留痕', async () => {
    writeSlice('s1');
    await seedFacts('s1');
    const gen = await generateDebrief(
      ctx,
      { kind: 'slice', id: 's1' },
      { now: '2026-12-12T00:00:00.000Z' },
    );
    const id = String(gen.facts?.debriefId);
    const report = readReport(id);
    const hint = report.insights.find((i) => i.target === 'pending-hint');
    const planNote = report.insights.find((i) => i.target === 'plan-note');
    assert.ok(hint && planNote, '这份事实里应当有 pending-hint 与 plan-note');

    // 让第二条（计划备注）写不进去：不建任何版本计划 → applyPlanNote 失败。
    // 第一条（待办提示）先写成功，第二条失败 → 正是「半批」。
    const typesBefore = eventTypesOf('s1');
    const out = await acceptInsights(ctx, id, [hint.id, planNote.id], {
      now: '2026-12-12T01:00:00.000Z',
    });
    assert.equal(out.ok, false, '第二条写失败 → 整批失败');
    // 第一条的写入已经落盘：这就是「有写入」。
    assert.ok(existsSync(join(ROOT, HINTS_FILE)), '第一条已经写了 hints.json');
    // 有写入就必须有审计事件（不是静默的）。
    const appended = eventTypesOf('s1').slice(typesBefore.length);
    assert.ok(
      appended.includes('debrief.accepted'),
      `已写文件而不写事件 = 有写入无审计。实际追加：${appended.join(',') || '（无）'}`,
    );
    const file = join(ROOT, '.zelto', 'events', 's1', 'events.jsonl');
    const last = JSON.parse(readFileSync(file, 'utf-8').trim().split('\n').pop() as string) as {
      payload: { partial?: boolean; failedInsightId?: string; insightIds?: string[] };
    };
    assert.equal(last.payload.partial, true, '半批必须显式标 partial');
    assert.equal(last.payload.failedInsightId, planNote.id);
    assert.deepEqual(last.payload.insightIds, [hint.id], '事件只记真正写进去的那条');
    // 草稿里不记决定（决定只在整批成功时记）。
    const after = readReport(id);
    assert.equal(after.decisions.length, 0, '半批不记决定 —— 草稿保持原样');
  });

  it('已采纳过的建议不重复写（不重复追加 hint）', async () => {
    writeSlice('s1');
    await seedFacts('s1');
    const gen = await generateDebrief(
      ctx,
      { kind: 'slice', id: 's1' },
      {
        now: '2026-12-12T00:00:00.000Z',
      },
    );
    const id = String(gen.facts?.debriefId);
    const report = readReport(id);
    const hint = report.insights.find((i) => i.target === 'pending-hint');
    assert.ok(hint);

    await acceptInsights(ctx, id, [hint.id], { now: '2026-12-12T01:00:00.000Z' });
    const again = await acceptInsights(ctx, id, [hint.id], { now: '2026-12-12T02:00:00.000Z' });
    assert.equal(again.ok, false, '重复采纳必须被挡住');
    assert.match(again.details.join('\n'), /已经采纳过/);
  });

  it('已被拒绝的建议不能再采纳 —— 拒绝是留痕的决定', async () => {
    writeSlice('s1');
    await seedFacts('s1');
    const gen = await generateDebrief(
      ctx,
      { kind: 'slice', id: 's1' },
      {
        now: '2026-12-12T00:00:00.000Z',
      },
    );
    const id = String(gen.facts?.debriefId);
    const report = readReport(id);
    const target = report.insights[0].id;

    await rejectInsights(ctx, id, [target], {
      reason: '这条判断我不认同',
      now: '2026-12-12T01:00:00.000Z',
    });
    const out = await acceptInsights(ctx, id, [target], {});
    assert.equal(out.ok, false);
    assert.match(out.details.join('\n'), /已被拒绝/);
    assert.match(out.details.join('\n'), /重跑 debrief/, '要给出下一步（拒绝是终态）');
  });

  it('不存在的建议 id 被拒绝，并列出这份草稿里有什么', async () => {
    writeSlice('s1');
    await seedFacts('s1');
    const gen = await generateDebrief(
      ctx,
      { kind: 'slice', id: 's1' },
      {
        now: '2026-12-12T00:00:00.000Z',
      },
    );
    const id = String(gen.facts?.debriefId);

    const out = await acceptInsights(ctx, id, ['ins-nope'], {});
    assert.equal(out.ok, false);
    assert.match(out.details.join('\n'), /这份草稿里没有建议 inset-nope|这份草稿里没有建议/);
  });

  it('草稿不存在时失败，并告诉人去哪儿找', async () => {
    const out = await acceptInsights(ctx, 'slice-nope-2026', ['ins-1'], {});
    assert.equal(out.ok, false);
    assert.match(out.reason, /不存在/);
    assert.ok(out.details.some((d) => d.includes('zelto debrief')));
  });

  it('运行时不写规格、不写策略（D5 / §8 验收标准 5）', async () => {
    writeSlice('s1');
    await seedFacts('s1');
    // 先摆好「规格」与「策略」的假文件，采纳之后逐字比对
    mkdirSync(join(ROOT, 'specs', 'slices'), { recursive: true });
    writeFileSync(join(ROOT, 'specs', 'slices', 's1.md'), '# 规格原文\n', 'utf-8');
    mkdirSync(join(ROOT, 'policy'), { recursive: true });
    writeFileSync(join(ROOT, 'policy', 'policy.yaml'), 'version: 1\nrules: []\n', 'utf-8');

    const specBefore = readFileSync(join(ROOT, 'specs', 'slices', 's1.md'), 'utf-8');
    const policyBefore = readFileSync(join(ROOT, 'policy', 'policy.yaml'), 'utf-8');

    const gen = await generateDebrief(
      ctx,
      { kind: 'slice', id: 's1' },
      {
        now: '2026-12-12T00:00:00.000Z',
      },
    );
    const id = String(gen.facts?.debriefId);
    const report = readReport(id);
    // 采纳这份草稿里全部能采纳的条目
    const ids = report.insights.map((i) => i.id);
    // plan-note 在没有计划时不可落 —— 只采纳能落的两类
    const acceptable = report.insights.filter((i) => i.target !== 'plan-note').map((i) => i.id);
    assert.ok(acceptable.length > 0, '应当至少有一条可采纳');
    const out = await acceptInsights(ctx, id, acceptable, { now: '2026-12-12T01:00:00.000Z' });
    assert.equal(out.ok, true, `${out.details.join('; ')} (总条数 ${ids.length})`);

    assert.equal(
      readFileSync(join(ROOT, 'specs', 'slices', 's1.md'), 'utf-8'),
      specBefore,
      '采纳**绝不**改规格 —— 规格是人冻结过的基线',
    );
    assert.equal(
      readFileSync(join(ROOT, 'policy', 'policy.yaml'), 'utf-8'),
      policyBefore,
      '采纳**绝不**改策略',
    );
    assert.ok(
      !eventTypesOf('s1').some((t) => t.startsWith('spec.') && t !== 'spec.frozen'),
      '事件流里不该出现任何 spec.* 写入（D5）',
    );
  });
});

// ─── 拒绝 ─────────────────────────────────────────────────────────────

describe('rejectInsights', () => {
  it('理由必填 —— 不给理由的拒绝拒绝执行', async () => {
    writeSlice('s1');
    await seedFacts('s1');
    const gen = await generateDebrief(
      ctx,
      { kind: 'slice', id: 's1' },
      {
        now: '2026-12-12T00:00:00.000Z',
      },
    );
    const id = String(gen.facts?.debriefId);
    const target = readReport(id).insights[0].id;

    for (const reason of ['', '   ']) {
      const out = await rejectInsights(ctx, id, [target], { reason });
      assert.equal(out.ok, false, '空理由必须被挡住');
      assert.match(out.reason, /必须给出理由/);
    }
  });

  it('拒绝留痕：草稿记决定 + 事件带理由', async () => {
    writeSlice('s1');
    await seedFacts('s1');
    const gen = await generateDebrief(
      ctx,
      { kind: 'slice', id: 's1' },
      {
        now: '2026-12-12T00:00:00.000Z',
      },
    );
    const id = String(gen.facts?.debriefId);
    const target = readReport(id).insights[0].id;

    const out = await rejectInsights(ctx, id, [target], {
      reason: '这条判据在这片不适用',
      now: '2026-12-12T01:00:00.000Z',
    });
    assert.equal(out.ok, true, out.reason);

    const after = readReport(id);
    const decided = after.decisions.find((d) => d.insightId === target);
    assert.equal(decided?.decision, 'rejected');
    assert.equal(decided?.reason, '这条判据在这片不适用');
    assert.equal(decided?.writtenTo, null, '拒绝不写任何位置');

    // 事件里必须带理由 —— 否则事后只知道「有人拒过」，不知道「凭什么拒」
    const line = readFileSync(join(ROOT, '.zelto', 'events', 's1', 'events.jsonl'), 'utf-8')
      .split('\n')
      .filter((l) => l.trim() !== '')
      .map((l) => JSON.parse(l) as { type: string; payload: Record<string, unknown> })
      .find((e) => e.type === 'debrief.rejected');
    assert.ok(line, '拒绝必须写一条事件');
    assert.equal(line?.payload.reason, '这条判据在这片不适用');
    assert.deepEqual(line?.payload.insightIds, [target]);
  });

  it('已经做过决定的条目不重复记', async () => {
    writeSlice('s1');
    await seedFacts('s1');
    const gen = await generateDebrief(
      ctx,
      { kind: 'slice', id: 's1' },
      {
        now: '2026-12-12T00:00:00.000Z',
      },
    );
    const id = String(gen.facts?.debriefId);
    const target = readReport(id).insights[0].id;

    await rejectInsights(ctx, id, [target], { reason: '第一次' });
    const again = await rejectInsights(ctx, id, [target], { reason: '第二次' });
    assert.equal(again.ok, false);
    assert.match(again.details.join('\n'), /已经做过决定/);
  });
});

// ─── D8：LLM 只能补说明，不能改判定 ──────────────────────────────────

describe('--describe（D8：LLM 只产 narration）', () => {
  it('端口返回的解释只落进 narration，结论与证据逐字节不变', async () => {
    writeSlice('s1');
    await seedFacts('s1');

    // 先跑一次**不带** describe 的，作为「确定性原始版本」。
    const plain = await generateDebrief(
      ctx,
      { kind: 'slice', id: 's1' },
      { now: '2026-12-12T00:00:00.000Z' },
    );
    assert.equal(plain.ok, true, plain.reason);
    const plainReport = readReport(String(plain.facts?.debriefId));
    assert.equal(plainReport.narration, undefined, '不传 describe 时不该有 narration');

    // 再跑一次带 describe 的，端口故意**多塞一条编造的 id**。
    const described = await generateDebrief(
      ctx,
      { kind: 'slice', id: 's1' },
      {
        now: '2026-12-12T00:00:00.000Z',
        describe: async (insights) => {
          const out: Record<string, string> = { 'ins-000000000000': '编造的建议' };
          for (const i of insights) out[i.id] = `解释：${i.title}`;
          return out;
        },
      },
    );
    assert.equal(described.ok, true, described.reason);
    const describedReport = readReport(String(described.facts?.debriefId));

    // ① 只有 narration 填上了，且编造的 id 被过滤掉
    assert.ok(describedReport.narration, '带 describe 时必须有 narration');
    assert.equal(
      Object.hasOwn(describedReport.narration, 'ins-000000000000'),
      false,
      '编造的建议 id 必须被过滤 —— 草稿里没有这条建议',
    );
    for (const insight of describedReport.insights) {
      assert.ok(describedReport.narration?.[insight.id], `每条建议都该有解释：${insight.id}`);
    }

    // ② 除 narration 外，两份报告**逐字节相同**
    const strip = (r: DebriefReport) => {
      const { narration: _ignored, ...rest } = r;
      return JSON.stringify(rest);
    };
    assert.equal(
      strip(describedReport),
      strip(plainReport),
      'narration 之外的字段必须逐字节不变（D8：模型不参与判定）',
    );
  });

  it('解释为空 / 全空白时丢掉，不留空字符串', async () => {
    writeSlice('s1');
    await seedFacts('s1');

    const described = await generateDebrief(
      ctx,
      { kind: 'slice', id: 's1' },
      {
        now: '2026-12-12T00:00:00.000Z',
        describe: async (insights) => {
          const out: Record<string, string> = {};
          for (const i of insights) out[i.id] = '   ';
          return out;
        },
      },
    );
    const report = readReport(String(described.facts?.debriefId));
    assert.equal(report.narration, undefined, '全是空白等于没解释 —— 不该写进草稿');
  });

  it('端口抛错时草稿照常生成（--describe 是可选增强）', async () => {
    writeSlice('s1');
    await seedFacts('s1');

    const described = await generateDebrief(
      ctx,
      { kind: 'slice', id: 's1' },
      {
        now: '2026-12-12T00:00:00.000Z',
        describe: async () => {
          throw new Error('模型挂了');
        },
      },
    );
    assert.equal(described.ok, true, '说明生成失败不该让复盘失败');
    const report = readReport(String(described.facts?.debriefId));
    assert.ok(report.insights.length > 0, '确定性建议必须有');
    assert.equal(report.narration, undefined);
  });

  it('narration 不进 factsDigest —— 换个模型说明不该换事实摘要', async () => {
    writeSlice('s1');
    await seedFacts('s1');

    const a = await generateDebrief(
      ctx,
      { kind: 'slice', id: 's1' },
      { now: '2026-12-12T00:00:00.000Z' },
    );
    const b = await generateDebrief(
      ctx,
      { kind: 'slice', id: 's1' },
      {
        now: '2026-12-12T00:00:00.000Z',
        describe: async (insights) =>
          Object.fromEntries(insights.map((i) => [i.id, `另一种说法：${i.title}`])),
      },
    );
    assert.equal(a.facts?.factsDigest, b.facts?.factsDigest, '事实摘要的口径不含表述');
  });
});

// ─── 事件的 append-only 性质 ──────────────────────────────────────────

describe('事件流（C4）', () => {
  it('生成 / 采纳 / 拒绝各写一条，且只追加不改写历史', async () => {
    writeSlice('s1');
    await seedFacts('s1');
    const gen = await generateDebrief(
      ctx,
      { kind: 'slice', id: 's1' },
      {
        now: '2026-12-12T00:00:00.000Z',
      },
    );
    const id = String(gen.facts?.debriefId);
    const report = readReport(id);
    const hint = report.insights.find((i) => i.target === 'pending-hint');
    const frag = report.insights.find((i) => i.target === 'spec-fragment');
    assert.ok(hint && frag);

    const beforeLines = readFileSync(join(ROOT, '.zelto', 'events', 's1', 'events.jsonl'), 'utf-8')
      .split('\n')
      .filter((l) => l.trim() !== '');

    await acceptInsights(ctx, id, [hint.id], {});
    await rejectInsights(ctx, id, [frag.id], { reason: '不适用' });

    const afterLines = readFileSync(join(ROOT, '.zelto', 'events', 's1', 'events.jsonl'), 'utf-8')
      .split('\n')
      .filter((l) => l.trim() !== '');

    assert.ok(afterLines.length > beforeLines.length, '事件流必须增长');
    assert.deepEqual(
      afterLines.slice(0, beforeLines.length),
      beforeLines,
      '既有事件必须逐字不变（append-only，C4）',
    );
  });
});
