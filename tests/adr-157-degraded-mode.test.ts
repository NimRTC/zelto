// ADR-157 §6.1：降级路径必须 fail closed —— 判定测试
//
// 这一组守的是**降级纪律**：
//
// > **降级路径必须 fail closed**：git 版本低于 2.38 → **退回现行路径级硬拦**
// > （`writeSetsConflict().hard` 口径，即本 ADR 实施前的行为），
// > 而不是「放行但不检测」。
//
// ── 为什么这个文件存在 ────────────────────────────────────────────────
//
// 实施 ADR-157 时，§6.1 这条纪律**被漏掉了**：
// 准入（`Scheduler.admit`）、阶段划分（`planExecutionPhases`）、
// 批次冲突（`evaluateBatchConflicts`）、合并计划（`MergePlanner`）
// 四处**无条件**收窄到契约层，只有合并执行器里的预演做了版本判据。
//
// 结果：在 git < 2.38 的机器上，真冲突**只能等真实 merge 失败才暴露** ——
// 而 §8 明确写了「反过来做会出事：先做第 2 步（放宽准入）而不做第 1 步
// = 真冲突漏到主干」。第 1 步的兜底在老 git 上等于不存在。
//
// ── 怎么测 ────────────────────────────────────────────────────────────
//
// 降级的真值判据是「本机 git 版本够不够」—— 而开发机装的通常是**新版**，
// 于是降级路径在正常测试运行里**永远走不到**。
//
// 两条出路都不行：
// - 「装个老 git 再测」—— CI 机器与开发机版本不可控，测试成了环境彩票；
// - 「不测降级路径」—— 那条路径就是**没有测试的代码**，
//   而它恰好是 fail closed 的关键分支。
//
// 所以：**版本探测要能被注入**（`setGitVersionForTest`）。
// 被测的是「判定逻辑」，不是「git 本身的行为」。
//
// C3: 判定只读输入 + git 事实，纯计算。

import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { gitVersion, resetGitVersionCache, setGitVersionForTest } from '../src/core/git/facts.js';
import type { BatchMember } from '../src/core/sched/batch.js';
import { evaluateBatchConflicts, planExecutionPhases } from '../src/core/sched/batch.js';
import {
  blocksParallel,
  type ConflictJudgeMode,
  describeJudgeMode,
  gradeWriteSetsConflict,
  resolveConflictJudgeMode,
} from '../src/core/sched/conflict-mode.js';
import { MergePlanner } from '../src/core/sched/merge.js';
import type { SliceData } from '../src/core/slice/store.js';

/** 构造一个批次成员。 */
function member(id: string, writes: string[]): BatchMember {
  return {
    id,
    state: 'frozen',
    writes,
    specFrozen: true,
    specDrift: false,
    trace: { requirements: 1, contracts: 0, tests: 0 },
    traceWaiver: null,
    acceptancePresent: true,
    budgetExhausted: false,
  };
}

/** 构造一片最小切片数据（合并计划用）。 */
function slice(id: string, writes: string[]): SliceData {
  return {
    id,
    title: id,
    state: 'completed',
    writes,
    spec: { path: `specs/slices/${id}.md`, frozenHash: 'sha256:abc' },
    acceptance: { dir: `tests/acceptance/${id}/` },
    stall: { class: null, autoResolved: 0, gateRetries: 0 },
    trace: { requirements: 1, contracts: 0, tests: 0 },
    traceWaiver: null,
    baseline: false,
  } as unknown as SliceData;
}

/** 降级模式（路径级硬拦）。 */
const DEGRADED: ConflictJudgeMode = 'path-level';
/** 正常模式（契约层收窄）。 */
const NORMAL: ConflictJudgeMode = 'contract-layer';

afterEach(() => {
  resetGitVersionCache();
});

describe('ADR-157 §6.1 — 判据模式的解析', () => {
  it('git ≥ 2.38 → 契约层收窄（未降级）', () => {
    setGitVersionForTest({ major: 2, minor: 38 });
    const resolution = resolveConflictJudgeMode();
    assert.equal(resolution.mode, 'contract-layer');
    assert.equal(resolution.degraded, false);
    assert.equal(resolution.reason, null);
  });

  it('git < 2.38 → 路径级硬拦（降级）', () => {
    setGitVersionForTest({ major: 2, minor: 37 });
    const resolution = resolveConflictJudgeMode();
    assert.equal(resolution.mode, 'path-level');
    assert.equal(resolution.degraded, true);
    assert.ok(resolution.reason, '降级必须给出原因 —— 否则人只觉得「今天怎么这么严」');
  });

  it('git 2.37.x 也是降级（minor 逐位比）', () => {
    setGitVersionForTest({ major: 2, minor: 37 });
    assert.equal(resolveConflictJudgeMode().mode, 'path-level');
  });

  it('**判不出来**（git 不存在）→ 落在「不支持」这一侧（fail closed）', () => {
    // 这是最要紧的一条：「判不了 ≠ 判为安全」。
    // git 起不来时必须判「不支持」→ 走路径级硬拦，而不是放行。
    setGitVersionForTest(null);
    const resolution = resolveConflictJudgeMode();
    assert.equal(resolution.mode, 'path-level', '判不出来必须降级，不能放行');
    assert.equal(resolution.degraded, true);
  });

  it('git 1.x / 3.x 都能判对（主版本不同）', () => {
    setGitVersionForTest({ major: 1, minor: 99 });
    assert.equal(resolveConflictJudgeMode().mode, 'path-level');
    setGitVersionForTest({ major: 3, minor: 0 });
    assert.equal(resolveConflictJudgeMode().mode, 'contract-layer');
  });

  it('降级时给出的人话说明了「为什么严」', () => {
    assert.match(describeJudgeMode('path-level'), /2\.38/);
    assert.match(describeJudgeMode('path-level'), /fail closed/);
    assert.match(describeJudgeMode('contract-layer'), /merge-tree/);
  });
});

describe('ADR-157 §6.1 — 降级模式下的判定口径', () => {
  it('降级：普通代码路径重叠 = 挡路（收窄不生效）', () => {
    const graded = gradeWriteSetsConflict(DEGRADED, ['src/shared/x.ts'], ['src/shared/x.ts']);
    assert.equal(graded.blocking.length, 1, '降级时普通代码路径必须挡路');
    assert.deepEqual(graded.deferred, [], '降级时没有「延后」这一档');
  });

  it('正常：普通代码路径重叠 = 放行（延后到合并期实测）', () => {
    const graded = gradeWriteSetsConflict(NORMAL, ['src/shared/x.ts'], ['src/shared/x.ts']);
    assert.equal(graded.blocking.length, 0, '正常模式下普通代码路径不该挡路');
    assert.equal(graded.deferred.length, 1);
  });

  it('降级：契约层重叠仍然挡路（两种模式一致）', () => {
    for (const mode of [NORMAL, DEGRADED]) {
      const graded = gradeWriteSetsConflict(mode, ['src/core/types.ts'], ['src/core/types.ts']);
      assert.equal(graded.blocking.length, 1, `模式 ${mode} 下契约层必须挡路`);
    }
  });

  it('降级：只追加文档仍是软重叠（ADR-107 不变）', () => {
    // 降级的是「契约层收窄」这一层，不是「文档是追加式的」这一事实 ——
    // 两片各写各的一节 CHANGELOG.md，本来就合不到一块去。
    const graded = gradeWriteSetsConflict(DEGRADED, ['CHANGELOG.md'], ['CHANGELOG.md']);
    assert.equal(graded.blocking.length, 0, '只追加文档不该被降级成硬冲突');
    assert.equal(graded.soft.length, 1);
  });

  it('降级：两边都是只追加文档 → 软；一边是 glob → 硬', () => {
    // ADR-107 的原口径：一边是 glob 就不算「共享同一份文档」。
    const bothDocs = gradeWriteSetsConflict(DEGRADED, ['docs/a.md'], ['docs/a.md']);
    assert.equal(bothDocs.soft.length, 1);
    const oneGlob = gradeWriteSetsConflict(DEGRADED, ['docs/**'], ['docs/a.md']);
    assert.equal(oneGlob.blocking.length, 1, 'glob 形态不共享「同一份文档」→ 硬冲突');
  });

  it('blocksParallel 与 gradeWriteSetsConflict 同口径', () => {
    assert.equal(blocksParallel(DEGRADED, ['src/a.ts'], ['src/a.ts']), true);
    assert.equal(blocksParallel(NORMAL, ['src/a.ts'], ['src/a.ts']), false);
  });
});

describe('ADR-157 §6.1 — 阶段划分：降级时退回串行', () => {
  it('正常模式：公共文件不拆阶段（并行度上升）', () => {
    const plan = planExecutionPhases(
      [member('a', ['src/shared/component.ts']), member('b', ['src/shared/component.ts'])],
      new Map(),
      NORMAL,
    );
    assert.equal(plan.phases.length, 1, '正常模式下两片应进同一阶段');
    assert.equal(plan.downgrades.length, 0);
  });

  it('降级模式：公共文件**拆成两个阶段**（fail closed）', () => {
    const plan = planExecutionPhases(
      [member('a', ['src/shared/component.ts']), member('b', ['src/shared/component.ts'])],
      new Map(),
      DEGRADED,
    );
    assert.equal(plan.phases.length, 2, '降级时没有实测兜底 → 必须串行');
    assert.equal(plan.downgrades.length, 1);
  });

  it('降级模式：契约层重叠仍拆开（两种模式一致）', () => {
    const plan = planExecutionPhases(
      [member('a', ['src/core/types.ts']), member('b', ['src/core/types.ts'])],
      new Map(),
      DEGRADED,
    );
    assert.equal(plan.phases.length, 2);
  });

  it('降级模式：只追加文档不拆阶段（ADR-107 不变）', () => {
    const plan = planExecutionPhases(
      [member('a', ['docs/guide/x.md']), member('b', ['docs/guide/x.md'])],
      new Map(),
      DEGRADED,
    );
    assert.equal(plan.phases.length, 1, '只追加文档不拆阶段');
  });
});

describe('ADR-157 §6.1 — 批次冲突报告：降级时报 error', () => {
  it('正常模式：普通代码路径重叠 → warning（放行但报出来）', () => {
    const issues = evaluateBatchConflicts(
      [member('a', ['src/shared/x.ts']), member('b', ['src/shared/x.ts'])],
      [['a', 'b']],
      NORMAL,
    );
    assert.equal(issues.filter((i) => i.severity === 'error').length, 0);
    assert.equal(issues.filter((i) => i.code === 'deferred_write_overlap').length, 1);
  });

  it('降级模式：普通代码路径重叠 → error（必须拆开）', () => {
    const issues = evaluateBatchConflicts(
      [member('a', ['src/shared/x.ts']), member('b', ['src/shared/x.ts'])],
      [['a', 'b']],
      DEGRADED,
    );
    const errors = issues.filter((i) => i.severity === 'error');
    assert.equal(errors.length, 1, '降级时普通代码路径重叠必须是 error');
    assert.equal(errors[0].code, 'write_set_overlap');
    // 报告里要**说清是降级模式** —— 否则人不知道为什么这次这么严
    assert.match(errors[0].message, /降级模式/);
  });

  it('降级模式：只追加文档重叠 → warning（不拦）', () => {
    const issues = evaluateBatchConflicts(
      [member('a', ['docs/guide/x.md']), member('b', ['docs/guide/x.md'])],
      [['a', 'b']],
      DEGRADED,
    );
    assert.equal(issues.filter((i) => i.severity === 'error').length, 0);
    assert.equal(issues.filter((i) => i.code === 'shared_doc_overlap').length, 1);
  });
});

describe('ADR-157 §6.1 — 合并计划：降级时判 manual', () => {
  it('正常模式：普通代码路径重叠 → merge_commit（放行）', () => {
    const planner = new MergePlanner(NORMAL);
    const slices = new Map<string, SliceData>([
      ['slice-a', slice('slice-a', ['src/shared.ts'])],
      ['slice-b', slice('slice-b', ['src/shared.ts'])],
    ]);
    const plan = planner.planFromDependencyGraph(
      [
        { sliceId: 'slice-a', dependsOn: [], phase: 0 },
        { sliceId: 'slice-b', dependsOn: [], phase: 0 },
      ],
      slices,
    );
    assert.equal(plan.strategy, 'merge_commit', '正常模式下不该判 manual');
  });

  it('降级模式：普通代码路径重叠 → manual（fail closed）', () => {
    const planner = new MergePlanner(DEGRADED);
    const slices = new Map<string, SliceData>([
      ['slice-a', slice('slice-a', ['src/shared.ts'])],
      ['slice-b', slice('slice-b', ['src/shared.ts'])],
    ]);
    const plan = planner.planFromDependencyGraph(
      [
        { sliceId: 'slice-a', dependsOn: [], phase: 0 },
        { sliceId: 'slice-b', dependsOn: [], phase: 0 },
      ],
      slices,
    );
    assert.equal(plan.strategy, 'manual', '降级时没有实测兜底 → 必须判 manual');
    assert.ok(plan.estimatedConflicts.length > 0, '要报出撞了哪些路径');
  });

  it('降级模式：契约层重叠 → manual（两种模式一致）', () => {
    for (const mode of [NORMAL, DEGRADED]) {
      const planner = new MergePlanner(mode);
      const slices = new Map<string, SliceData>([
        ['slice-a', slice('slice-a', ['src/core/types.ts'])],
        ['slice-b', slice('slice-b', ['src/core/types.ts'])],
      ]);
      const plan = planner.planFromDependencyGraph(
        [
          { sliceId: 'slice-a', dependsOn: [], phase: 0 },
          { sliceId: 'slice-b', dependsOn: [], phase: 0 },
        ],
        slices,
      );
      assert.equal(plan.strategy, 'manual', `模式 ${mode} 下契约层重叠必须判 manual`);
    }
  });
});

describe('ADR-157 §6.1 — 注入点本身也要有牙齿', () => {
  it('注入老版本后，判据模式解析为降级', () => {
    // 这条守住「注入点真的生效」——
    // 注入点失效的话，上面那些降级用例其实**没在测降级**，
    // 它们只是碰巧断言对了（因为本机 git 是新版，注入没生效的话
    // 「降级模式」显式传参会失效，但「按 git 事实解析」的那些会全挂）。
    setGitVersionForTest({ major: 2, minor: 30 });
    assert.equal(resolveConflictJudgeMode().mode, 'path-level');
  });

  it('resetGitVersionCache 清掉注入（不留脏状态给后面的用例）', () => {
    setGitVersionForTest({ major: 2, minor: 30 });
    resetGitVersionCache();
    // 回到**本机真实版本**。
    //
    // ⚠️ 这里**不断言**「真实版本一定支持 merge-tree」——
    // 那会让本用例在 git < 2.38 的机器上**必红**，而那不是「zelto 有 bug」，
    // 是「环境版本不同」。ADR-157 §6.1 照顾的正是那些机器，
    // 在它们身上这个测试文件必须能跑。
    //
    // 要断言的是「**注入被清掉了**」，不是「本机 git 够新」：
    // 重置后解析出的模式必须与**直接问 git**的结果一致。
    resetGitVersionCache();
    const resolution = resolveConflictJudgeMode();
    const realVersion = gitVersion(process.cwd());
    const expectedDegraded =
      !realVersion || realVersion.major < 2 || (realVersion.major === 2 && realVersion.minor < 38);
    assert.equal(
      resolution.degraded,
      expectedDegraded,
      '重置后必须回到本机真实 git 版本的判定（而不是继续用注入值）',
    );
  });
});
