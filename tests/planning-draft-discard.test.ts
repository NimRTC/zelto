// 规划草稿的「作废」语义（ADR-146）—— **行为**守卫
//
// ── 病灶（2026-11-30 实测）─────────────────────────────────────────
//
// 驾驶舱与 `zelto next` 把两条 `--help` 需求草稿列为最优先待办：
//
//   规划草稿待确认（2）
//     req-1794530874393   --help 功能需求文档
//     req-1795422140168   命令行工具 --help 帮助功能需求文档
//
// 而 `--help` 功能**早已实现**（`v3-help-system` 切片，2026-11-16 合并）。
//
// 于是人看到的是「上游没确认，下游跑了也白跑」—— 而事实是
// **下游早就跑完了**。这是一条**永远做不完的待办**：
// 人看完草稿、确认它，然后呢？切片已经存在、代码已在主干上、
// 追溯链上也没有任何切片引用这两条需求 id。
//
// ── 为什么不能直接「确认」了事 ─────────────────────────────────────
//
// 确认的语义是「这是人批准的出处，下面的代码都该能追溯到这里」。
// 而这两条需求**下面什么都没有** —— 确认它会造出
// 「已批准但无下游」的假批准：追溯链里有一条**指向空的边**，
// 看起来比「缺一条边」更完整，实际更坏。
//
// ── 本 ADR 的解 ────────────────────────────────────────────────────
//
// 新增终态 `discarded`（不复用 `superseded` —— 语义不同，
// 详见 ADR-146 决策一），三类草稿各加一条 `discard` 命令。
//
// **判据在 core/pending/drafts.ts —— 一个字都不用改**：
// 那里判的是 `status === 'draft'`，`discarded` 自然被排除。
// 这正是 ADR-146 决策三强调的：新增终态不往判据上加条件。
//
// C3：判定仍是确定性的 —— 只读文件，不调模型、不触网。

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { collectPlanningDrafts } from '../src/core/pending/drafts.js';
import { RequirementStore } from '../src/core/requirements/store.js';
import type { RequirementDoc } from '../src/core/requirements/types.js';

/** 一份需求文档（字段齐 —— `RequirementDoc` 要求作废那两个字段）。 */
function reqDoc(id: string, status: RequirementDoc['status'] = 'draft'): RequirementDoc {
  return {
    id,
    title: `--help 功能需求文档 ${id}`,
    userInput: '--help',
    spec: '# 规格\n\n功能1：展示版本号',
    status,
    supersedes: null,
    acceptanceCriteria: ['功能1：展示版本号'],
    createdAt: '2026-11-13T00:47:54.393Z',
    confirmedAt: status === 'confirmed' ? '2026-11-14T00:00:00.000Z' : null,
    discardReason: null,
    discardedAt: null,
  };
}

describe('作废的草稿不再出现在待办里（ADR-146 决策三）', () => {
  it('discarded 的需求**不产生**任何待办', async () => {
    const base = mkdtempSync(join(tmpdir(), 'zelto-discard-'));
    try {
      const reqDir = join(base, 'requirements');
      mkdirSync(reqDir, { recursive: true });
      const store = new RequirementStore(base);
      await store.save(reqDoc('req-discarded', 'discarded'));
      await store.save(reqDoc('req-draft'));

      const drafts = await collectPlanningDrafts(base);
      const ids = drafts.map((d) => d.id);

      assert.ok(
        !ids.includes('req-discarded'),
        `作废的需求不该出现在待办里 —— 实际：${JSON.stringify(ids)}`,
      );
      assert.ok(
        ids.includes('req-draft'),
        `草稿该出现在待办里 —— 实际：${JSON.stringify(ids)}`,
      );
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('判据**只**看 draft —— 不需要额外维护排除名单', async () => {
    // 这条用例钉住 ADR-146 决策三的纪律：
    // 「哪些草稿待确认」这个判定**只**住在 core/pending/drafts.ts 一处。
    // 将来若有人给它加个 `status !== 'discarded'` 的条件，
    // 本用例仍会绿 —— 所以它不是这条纪律的守卫。
    //
    // 它守的是**行为**：四种状态里，只有 draft 算待办。
    const base = mkdtempSync(join(tmpdir(), 'zelto-discard-'));
    try {
      const store = new RequirementStore(base);
      await store.save(reqDoc('req-draft', 'draft'));
      await store.save(reqDoc('req-confirmed', 'confirmed'));
      await store.save(reqDoc('req-discarded', 'discarded'));
      await store.save(reqDoc('req-superseded', 'superseded'));

      const ids = (await collectPlanningDrafts(base)).map((d) => d.id);
      assert.deepEqual(ids, ['req-draft'], '只有 draft 算待办');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('作废状态能被持久化并读回（ADR-146 决策四）', () => {
  it('discardReason 与 discardedAt 跟着状态一起落盘', async () => {
    const base = mkdtempSync(join(tmpdir(), 'zelto-discard-'));
    try {
      const store = new RequirementStore(base);
      const doc = reqDoc('req-1');
      doc.status = 'discarded';
      doc.discardReason = '功能已由 v3-help-system 切片实现，需求作废';
      doc.discardedAt = '2026-11-30T00:00:00.000Z';
      await store.save(doc);

      const back = await store.read('req-1');
      assert.equal(back.status, 'discarded');
      assert.equal(back.discardReason, '功能已由 v3-help-system 切片实现，需求作废');
      assert.equal(back.discardedAt, '2026-11-30T00:00:00.000Z');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('老文档没有这两个字段 → 读出来是 null（不是 undefined）', async () => {
    // 向后兼容：ADR-146 之前写的需求文档没有 discardReason / discardedAt。
    // 读出来必须是 null —— undefined 会让「给了就一定存」这条判据
    // 在 `?? null` 与 `=== null` 两种写法间飘。
    const base = mkdtempSync(join(tmpdir(), 'zelto-discard-'));
    try {
      const reqDir = join(base, 'requirements');
      mkdirSync(reqDir, { recursive: true });
      writeFileSync(
        join(reqDir, 'req-old.md'),
        [
          '---',
          'id: req-old',
          'title: 老需求',
          'status: draft',
          'supersedes: ',
          'createdAt: 2026-11-01T00:00:00.000Z',
          'confirmedAt: ',
          '---',
          '',
          '# 老需求',
          '',
          '## 用户输入',
          '',
          '老输入',
          '',
          '## 验收标准',
          '',
          '- 功能1：xxx',
          '',
          '## AI 生成规格',
          '',
          '正文',
          '',
        ].join('\n'),
      );

      const store = new RequirementStore(base);
      const back = await store.read('req-old');
      assert.equal(back.discardReason, null);
      assert.equal(back.discardedAt, null);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('作废的草稿不进下游需求正文池（ADR-146 决策六）', () => {
  it('下游取需求正文时按 confirmed 过滤 —— discarded 自然被排除', async () => {
    // 判据住在下游（`slice-spec.ts` 的 `loadRequirementDetails`、
    // `ai-pipeline.ts` 的 `deriveSliceRequirements`），都是
    // `status === 'confirmed'` —— `discarded` 自然不在池子里。
    //
    // 这里直接断言那个判据的形状：作废的需求不会被当成「已确认」。
    const base = mkdtempSync(join(tmpdir(), 'zelto-discard-'));
    try {
      const store = new RequirementStore(base);
      await store.save(reqDoc('req-confirmed', 'confirmed'));
      await store.save(reqDoc('req-discarded', 'discarded'));

      const all = await store.list();
      const confirmed = all.filter((r) => r.status === 'confirmed').map((r) => r.id);
      assert.deepEqual(confirmed, ['req-confirmed'], '只有 confirmed 进下游池子');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('作废是终态（ADR-146 决策二）', () => {
  it('discarded 的需求不再被算成草稿 —— 不会被 refine 改', async () => {
    // `require refine` 的守卫是 `status !== 'draft'` ——
    // `discarded` 自然被挡住。
    const base = mkdtempSync(join(tmpdir(), 'zelto-discard-'));
    try {
      const store = new RequirementStore(base);
      await store.save(reqDoc('req-discarded', 'discarded'));
      const doc = await store.read('req-discarded');
      assert.notEqual(doc.status, 'draft', 'discarded 的需求不该还能被 refine');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
