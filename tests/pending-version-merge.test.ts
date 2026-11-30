// 版本级待办与待合并候选的**行为**守卫
//
// ── 为什么要有这个 ────────────────────────────────────────────────────
//
// 2026-11-30 实测（`zelto suggest`）：48 条待办里，
// **18 条版本待办全部指向已交付的版本**，**24 条待合并里绝大多数是空转**。
//
// 人照着待办敲命令只会撞错：
//
//   $ zelto version deliver v3
//   INVALID_STATE: Version "v3" is delivered. Must be "in_progress" to deliver.
//
//   $ zelto merge v1-cli-entry
//   ❌ 以下切片既没有对应分支，产物也不在目标分支，无法合并
//
// 待办是「**该你做什么**」，不是「这版做完了」「这个切片还在」——
// 它列的每一条都必须是**人现在能敲得动、敲了有效果**的事。
//
// ── 病灶一：版本待办只看「片都 completed 吗」，不看版本状态 ──────────
//
// 切片状态是**跨版本累积**的：一版交付完、片还是 completed。
// 于是已交付的版本被反复列为「交付这一版」。
//
// 另外：多份计划里都可能有 `v1`，命令不带 `--plan` 就落到
// `confirmed[0]`（很可能是别的计划的 v1）—— 待办给的命令必须点得出是哪一版。
//
// ── 病灶二：待合并候选按「本次收集的默认目标」判落点 ─────────────────
//
// 落点必须**跟着交付状态走**：
//   - 这一版已 ship 进主干 → 产物该在主干上，且**没有分支可合**
//   - 这一版还没 ship     → 产物该在版本分支上
//   - 版本分支已删         → 落点是这一版的 tag（不可变锚点，D6-C）
//
// 按「默认目标」（主仓 HEAD）判，会把合进 `version/v1` 的切片
// 错判成「产物不在 main 上」→ 列成「待合并」→ 人敲了必错。
//
// ── 为什么是**行为**测试 ─────────────────────────────────────────────
//
// 静态断言（正则查源码形状）钉不住行为：形状对了、行为照样可能错。
// 所以这里**直接调用** `collectVersionTodos`（纯计算，不碰 git）
// 与 `resolveEffectiveTargetFor`（读文件 + git 事实），
// 断言它们**输出什么**。
//
// C3：判定仍是确定性的 —— 只读文件与 git，不调模型、不触网。

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { collectVersionTodos } from '../src/core/pending/slice-state.js';
import { resolveEffectiveTargetFor } from '../src/core/pending/merge-candidates.js';
import type { VersionPlan } from '../src/core/version/types.js';

/** 一份版本计划（字段齐 —— `VersionPlan` 要求 status 与时间戳）。 */
function plan(
  id: string,
  versions: Array<{
    version: string;
    status: VersionPlan['versions'][number]['status'];
    slices: string[];
    tag?: string;
  }>,
): VersionPlan {
  return {
    id,
    designId: `dsg-${id}`,
    title: `计划 ${id}`,
    status: 'confirmed',
    createdAt: '2026-11-01T00:00:00.000Z',
    confirmedAt: '2026-11-01T00:00:00.000Z',
    versions: versions.map((v) => ({
      version: v.version,
      dependsOn: [],
      description: `${v.version} 描述`,
      slices: v.slices.map((id) => ({
        id,
        module: '模块',
        title: id,
        writes: [],
        specPath: `specs/slices/${id}.md`,
      })),
      integrationTestDir: `tests/acceptance/${v.version}/`,
      status: v.status,
      ...(v.tag ? { tag: v.tag } : {}),
    })),
  };
}

/**
 * 写一份版本计划到临时目录。
 *
 * 返回 `{ root, versionsDir }`：
 *   - `versionsDir` = `collectVersionTodos` 直接读的那个目录
 *   - `root`       = 临时根（给 `resolveEffectiveTargetFor` 的 repoRoot 用）
 */
function writePlans(plans: VersionPlan[]): { root: string; versionsDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'zelto-pending-'));
  const versionsDir = join(root, 'versions');
  mkdirSync(versionsDir, { recursive: true });
  for (const p of plans) {
    writeFileSync(join(versionsDir, `${p.id}.json`), JSON.stringify(p, null, 2));
  }
  return { root, versionsDir };
}

/** 切片 id → 状态。 */
function states(ids: string[], status = 'completed'): Map<string, string> {
  return new Map(ids.map((id) => [id, status]));
}

describe('版本级待办（已交付的版本不该再被列为待办）', () => {
  it('已交付（delivered）的版本**不产生**任何待办', async () => {
    // 病灶：交付完片还是 completed → 「交付这一版」被反复列出。
    // 人照着敲 → INVALID_STATE: Version "v3" is delivered.
    const { root, versionsDir } = writePlans([
      plan('plan-1', [{ version: 'v3', status: 'delivered', slices: ['a', 'b'] }]),
    ]);
    try {
      const todos = await collectVersionTodos(versionsDir, states(['a', 'b']));
      assert.equal(
        todos.length,
        0,
        `已交付的版本不该出现在待办里 —— 实际列了 ${todos.length} 条：${JSON.stringify(todos)}`,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('已集成的版本给的是 ship（合入主干），不是 deliver', async () => {
    // ADR-056 §3.5：deliver 的终点是 integrated；
    // integrated → delivered 只能由 ship 给（版本分支合入主干）。
    const { root, versionsDir } = writePlans([
      plan('plan-1', [{ version: 'v1', status: 'integrated', slices: ['a'] }]),
    ]);
    try {
      const todos = await collectVersionTodos(versionsDir, states(['a']));
      assert.equal(todos.length, 1);
      assert.match(
        todos[0].action,
        /zelto version ship v1/,
        '已集成的版本该提示 ship（合入主干），不是 deliver',
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('未交付且片都做完了 → deliver', async () => {
    const { root, versionsDir } = writePlans([
      plan('plan-1', [{ version: 'v1', status: 'in_progress', slices: ['a', 'b'] }]),
    ]);
    try {
      const todos = await collectVersionTodos(versionsDir, states(['a', 'b']));
      assert.equal(todos.length, 1);
      assert.match(todos[0].action, /zelto version deliver v1/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('命令**必须带 --plan** —— 多计划共用 v1 时照抄才不会合错版本', async () => {
    // 病灶：`zelto version deliver v1` 不给 --plan 会落到 confirmed[0]，
    // 很可能是**别的计划**的 v1（实测 7 份计划都有 v1）。
    const { root, versionsDir } = writePlans([
      plan('plan-alpha', [{ version: 'v1', status: 'in_progress', slices: ['a'] }]),
      plan('plan-beta', [{ version: 'v1', status: 'in_progress', slices: ['b'] }]),
    ]);
    try {
      const todos = await collectVersionTodos(versionsDir, states(['a', 'b']));
      assert.equal(todos.length, 2);
      for (const t of todos) {
        assert.match(
          t.action,
          /--plan plan-/,
          `待办的命令必须带 --plan 消歧 —— 实际是「${t.action}」`,
        );
      }
      // 每条待办带的是**自己**那个计划的 id
      const alpha = todos.find((t) => t.id === 'plan-alpha/v1');
      const beta = todos.find((t) => t.id === 'plan-beta/v1');
      assert.ok(alpha && beta);
      assert.match(alpha.action, /--plan plan-alpha$/);
      assert.match(beta.action, /--plan plan-beta$/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('未交付但还有片没做完 → 提示看状态（不催交付）', async () => {
    // b 还在跑（state = 'in_progress'）→ 这一版还没做完
    const { root, versionsDir } = writePlans([
      plan('plan-1', [{ version: 'v1', status: 'in_progress', slices: ['a', 'b'] }]),
    ]);
    try {
      const todos = await collectVersionTodos(versionsDir, states(['a', 'b'], 'completed'));
      // b 已 completed → 这一版做完了 → 提示交付
      assert.equal(todos.length, 1);
      assert.match(todos[0].action, /zelto version deliver v1/);

      // b 还在跑 → 不催交付，只提示看状态
      const busy = new Map([
        ['a', 'completed'],
        ['b', 'in_progress'],
      ]);
      const todos2 = await collectVersionTodos(versionsDir, busy);
      assert.equal(todos2.length, 1);
      assert.match(todos2[0].action, /zelto version status v1/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('还没开工的版本（planned）不催交付 —— deliver 的前置是 in_progress', async () => {
    // ADR-056 §3.5：deliver 要求 `in_progress`。
    // planned 的版本即使片都 completed（历史状态残留）也不该被列为「交付这一版」——
    // 人照着敲 → INVALID_STATE。
    const { root, versionsDir } = writePlans([
      plan('plan-1', [{ version: 'v1', status: 'planned', slices: ['a'] }]),
    ]);
    try {
      const todos = await collectVersionTodos(versionsDir, states(['a']));
      assert.equal(
        todos.length,
        0,
        `planned 的版本不该被列为「交付这一版」—— 实际：${JSON.stringify(todos)}`,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('版本分支不存在时提示 adopt（不是 ship）—— ship 会直接 NOT_FOUND', async () => {
    // 实测 2026-11-30：`zelto version ship v1 --plan plan-1795507341754`
    //   报「版本分支 "version/v1" 不存在 —— 先跑 zelto version start v1」。
    // 人照待办敲 ship 只会撞错 —— 该先 adopt 补建分支。
    const { root, versionsDir } = writePlans([
      plan('plan-1', [{ version: 'v1', status: 'integrated', slices: ['a'] }]),
    ]);
    try {
      const todos = await collectVersionTodos(versionsDir, states(['a']), () => false);
      assert.equal(todos.length, 1);
      assert.match(
        todos[0].action,
        /zelto version adopt v1/,
        '版本分支不存在时该提示 adopt（ship 会 NOT_FOUND）',
      );
      assert.match(todos[0].action, /--plan plan-1$/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('版本分支存在时提示 ship（合入主干）', async () => {
    const { root, versionsDir } = writePlans([
      plan('plan-1', [{ version: 'v1', status: 'integrated', slices: ['a'] }]),
    ]);
    try {
      const todos = await collectVersionTodos(versionsDir, states(['a']), () => true);
      assert.equal(todos.length, 1);
      assert.match(todos[0].action, /zelto version ship v1/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('落点解析（已交付的版本落点是主干，不是版本分支）', () => {
  /** 造一个够用的 `MergeCandidateSource`（只用到 versionsDir / repoRoot / branchFor）。 */
  function sourceFor(root: string, versionsDir: string) {
    return {
      store: { slicesDir: join(root, 'slices') } as never,
      events: {} as never,
      repoRoot: root,
      worktreePath: () => null,
      branchFor: (id: string) => `slice/${id}`,
      versionsDir,
      zeltoDir: root,
    };
  }

  it('已交付的版本：落点是主干（HEAD），且标记为 delivered', async () => {
    // 这一版已经 ship 进主干了 —— 版本分支随 ship 走了，
    // 产物在主干上。落点判成版本分支的话，
    // 「产物在不在落点上」永远查不到（分支已不存在）→
    // 已交付的切片被反复列为「待合并」。
    const { root, versionsDir } = writePlans([
      plan('plan-1', [{ version: 'v1', status: 'delivered', slices: ['a'] }]),
    ]);
    try {
      const target = resolveEffectiveTargetFor(sourceFor(root, versionsDir), 'a');
      assert.equal(target.delivered, true, '已交付的版本必须标记 delivered');
      assert.equal(target.ref, 'HEAD', '已交付的版本落点应是主干');
      assert.equal(target.branch, null);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('事件比对用**版本分支**标签（合进 version/v1 ≠ 合进 main，D-74）', async () => {
    // 切片合进 `version/v1` 时事件记的 target 是 `version/v1`，
    // 哪怕后来这一版 ship 进了主干 —— 事件说的是**那次合并**。
    // 拿主干去比事件 → 永远比不上 → 又变成「待合并」。
    const { root, versionsDir } = writePlans([
      plan('plan-1', [{ version: 'v1', status: 'delivered', slices: ['a'] }]),
    ]);
    try {
      const target = resolveEffectiveTargetFor(sourceFor(root, versionsDir), 'a');
      assert.equal(
        target.eventLabel,
        'version/v1',
        '事件比对该按版本分支标签，不是落点',
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('无版本归属的切片 → 落点是主干', async () => {
    const { root, versionsDir } = writePlans([
      plan('plan-1', [{ version: 'v1', status: 'planned', slices: [] }]),
    ]);
    try {
      const target = resolveEffectiveTargetFor(sourceFor(root, versionsDir), 'orphan-slice');
      assert.equal(target.delivered, false);
      assert.equal(target.ref, 'HEAD');
      assert.equal(target.eventLabel, 'main');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
