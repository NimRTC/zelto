// 待办排序与分组的**行为**守卫 —— 草稿整组消失的真 bug
//
// ── 为什么要有这个 ────────────────────────────────────────────────────
//
// 2026-11-30 实测（`zelto suggest`）：
//
//   草稿待办混在「Awaiting Merge」那一段里，
//   而「Planning Drafts」那段标题**整段不见** ——
//   人看到的是「待办里没有草稿」，而 `zelto next` 却把草稿排**第一**。
//   同一份事实，两处结论不一样。
//
// ── 病灶 ──────────────────────────────────────────────────────────────
//
// `PendingFacts` 的字段名与 `PendingKind` **不是一一同名**：
//
//   事实集合里叫 `drafts`（复数 —— 那是「一批草稿」）
//   类别里叫     `draft`  （单数 —— 那是「一类待办」）
//
// 原来 `rankPending` 直接 `Object.entries(facts)` 迭代 ——
// 拿到的是 key **`drafts`**，不是 `draft`。后果有两条，**都是静默的**：
//
//   1. `PENDING_PRIORITY['drafts']` 是 `undefined`
//      → priority 变 undefined → 排序 `a.priority - b.priority` 变 `NaN`
//      → 排序结果**不稳**（`NaN` 的比较恒为 false）
//   2. `groupPending` 按 `Object.keys(PENDING_PRIORITY)` 找 `byKind.get('draft')`
//      → map 里存的是 `'drafts'` → **永远找不到**
//      → 「规划草稿待确认」这一组**整个从分组里消失**
//
// ── 为什么是**行为**测试而不是读源码断言 ──────────────────────────────
//
// `web-overview-information-architecture.test.ts` 里已有一组读源码的断言
// （正则查 `Object.keys(PENDING_PRIORITY)`、查 `FACTS_KEY`）。
// 那些断言能钉住**代码形状**，但**钉不住行为** ——
//
//   形状对了、行为照样可能错：比如 `FACTS_KEY` 映射写对了，
//   但 `rankPending` 取字段时写成了 `facts[kind]` 而不是 `facts[FACTS_KEY[kind]]`，
//   正则照样全绿，而草稿组照样消失。
//
// 而且**同类教训这个仓已经吃过一次**（ADR-109 补齐之四/之六）：
// 静态断言全绿、页面行为是错的 ——
// 竞态是「两段各自都对的代码、按错的顺序跑」的结果。
//
// 所以这里**直接调用** `rankPending` / `groupPending`，
// 断言它们**输出什么** —— 不看源码长什么样。
//
// `core/pending/rank.ts` 是纯计算（C3：不 IO、不调模型、不触网），
// 所以可以直接 import 进来调 —— 这也是本仓对 core/ 纯函数的既有做法
// （见 `tests/arch-resolve.test.ts`、`tests/zd009-gate-command-phases.test.ts`）。

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  groupPending,
  PENDING_KIND_LABEL,
  PENDING_PRIORITY,
  rankPending,
} from '../src/core/pending/rank.js';
import type { PendingFact, PendingFacts, PendingKind } from '../src/core/pending/types.js';

/** 一条事实 —— 字段齐（`PendingFact` 要求 id/title/action/prepare）。 */
function fact(id: string, at: string): PendingFact {
  return {
    id,
    title: `待办 ${id}`,
    action: `zelto show ${id}`,
    prepare: '看一眼',
    at,
  };
}

/** 一份只放了草稿与待签字的最小事实集合。 */
function factsWith(overrides: Partial<PendingFacts> = {}): PendingFacts {
  return {
    stalled: [],
    drafts: [],
    rerun: [],
    sign: [],
    requestSign: [],
    merge: [],
    version: [],
    autoResolved: [],
    sliceState: [],
    longRunning: [],
    ...overrides,
  };
}

describe('待办排序与分组（草稿整组消失的真 bug）', () => {
  it('草稿这一类**必须**出现在待办清单里', () => {
    // 修复前：key 是 'drafts'，`groupPending` 找 'draft' 找不到 → 整组消失。
    const items = rankPending(
      factsWith({
        drafts: [fact('slice-draft-1', '2026-11-30T00:00:00Z')],
      }),
    );

    assert.equal(items.length, 1, '一条草稿待办应该被排出来');
    assert.equal(items[0].kind, 'draft', '类别必须是 draft（不是事实字段名 drafts）');
    assert.equal(items[0].id, 'slice-draft-1');
  });

  it('每一类的 priority 都必须有定义 —— 不能是 undefined', () => {
    // 修复前：`PENDING_PRIORITY['drafts']` 是 undefined →
    // 排序 `a.priority - b.priority` 变 NaN → 排序结果不稳。
    const items = rankPending(
      factsWith({
        drafts: [fact('slice-draft-1', '2026-11-30T00:00:00Z')],
        sign: [fact('slice-sign-1', '2026-11-30T00:00:00Z')],
      }),
    );

    for (const item of items) {
      assert.notEqual(
        item.priority,
        undefined,
        `${item.kind} 的 priority 是 undefined —— 排序会算出 NaN，结果不稳`,
      );
      assert.equal(
        item.priority,
        PENDING_PRIORITY[item.kind as PendingKind],
        `${item.kind} 的 priority 必须等于优先级表里的值`,
      );
    }
  });

  it('分组里必须有「规划草稿待确认」这一组', () => {
    const items = rankPending(
      factsWith({
        drafts: [fact('slice-draft-1', '2026-11-30T00:00:00Z')],
      }),
    );

    const draftGroup = groupPending(items).find((g) => g.kind === 'draft');
    assert.ok(draftGroup, '分组里没有 draft 组 —— 草稿待办整组消失了');
    assert.equal(draftGroup.items.length, 1);
    assert.equal(draftGroup.label, PENDING_KIND_LABEL.draft);
  });

  it('草稿按优先级排在待签字**前面**（草稿是「眼下该做什么」）', () => {
    // 优先级表：draft=20 < sign=40。
    // 修复前草稿的 priority 是 undefined → NaN 排序 → 位置随机。
    const items = rankPending(
      factsWith({
        drafts: [fact('slice-draft-1', '2026-11-30T00:00:00Z')],
        sign: [fact('slice-sign-1', '2026-11-30T00:00:00Z')],
      }),
    );

    assert.deepEqual(
      items.map((i) => i.kind),
      ['draft', 'sign'],
      '草稿应排在待签字前面',
    );
  });

  it('排序是**稳定**的 —— 同优先级的按原序，不被 NaN 搞乱', () => {
    // 连着跑三次，结果必须一致。
    // 修复前 NaN 比较恒为 false → 数组 sort 的结果依实现而异，
    // 同一份输入两次跑可能给出不同顺序。
    const build = () =>
      rankPending(
        factsWith({
          drafts: [fact('d1', '2026-11-30T00:00:00Z'), fact('d2', '2026-11-30T00:00:01Z')],
          sign: [fact('s1', '2026-11-30T00:00:00Z'), fact('s2', '2026-11-30T00:00:01Z')],
        }),
      ).map((i) => i.id);

    const first = build();
    assert.deepEqual(build(), first, '同一份输入两次排序结果不同 —— 排序不稳');
    assert.deepEqual(build(), first, '同一份输入三次排序结果不同 —— 排序不稳');
  });

  it('分组与排序**同源** —— 组的顺序与条数都来自同一份排序结果', () => {
    // 这条是「驾驶舱与 CLI 不各说各话」的底：驾驶舱按组折叠，
    // CLI 按段落呈现，两边消费的是同一份 groupPending 输出。
    const items = rankPending(
      factsWith({
        drafts: [fact('d1', '2026-11-30T00:00:00Z')],
        sign: [fact('s1', '2026-11-30T00:00:00Z')],
      }),
    );
    const groups = groupPending(items);

    const totalInGroups = groups.reduce((n, g) => n + g.items.length, 0);
    assert.equal(totalInGroups, items.length, '分组里的条目总数与排序结果不一致 —— 有条目掉队了');

    // 组的顺序必须按优先级（与排序结果一致）
    const priorities = groups.map((g) => g.priority);
    assert.deepEqual(
      priorities,
      [...priorities].sort((a, b) => a - b),
      '分组没有按优先级排序',
    );
  });

  it('每一类都要能查到人话标签 —— 少一个就是漏一个类别', () => {
    // 类别、优先级、标签三张表必须**同样齐**。
    const kinds = Object.keys(PENDING_PRIORITY);
    assert.ok(kinds.length > 0);
    for (const k of kinds) {
      assert.ok(
        PENDING_KIND_LABEL[k as PendingKind],
        `类别 ${k} 在标签表里没有标签 —— 这一组在界面上会是空白标题`,
      );
    }
  });
});
