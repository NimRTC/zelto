// ADR-157 §3.2：准入期硬拦收窄到「一定撞」的类别 —— 判定测试
//
// 这一组守的是**收窄后的边界**：
//
// 1. **契约层仍硬拦** —— 类型定义 / API 契约的重叠照旧拆成先后两个阶段；
// 2. **普通代码路径放行** —— 两片碰同一个公共文件不再拆阶段（并行度真的上升）；
// 3. **成对判定** —— 目录形态 × 具体契约文件算挡路；
//    目录形态 × 普通文件不算挡路；
// 4. **ADR-107 不变** —— 只追加文档仍是软重叠（放行、只提示）。
//
// 第 2 条是 ADR-157 的**全部意义所在**：公共文件在中大型项目里几乎必然存在，
// 一律硬拦会让整个阶段的并行度塌成 1（ADR-157 §1.2）。
//
// C3: 判定只读输入，纯计算。

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { contractPathsOverlap, isContractPath } from '../src/core/sched/artifact.js';
import type { BatchMember } from '../src/core/sched/batch.js';
import { evaluateBatchConflicts, planExecutionPhases } from '../src/core/sched/batch.js';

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

describe('ADR-157 — 契约层判定（成对）', () => {
  it('类型定义路径算契约类', () => {
    assert.equal(isContractPath('src/core/types.ts'), true);
    assert.equal(isContractPath('src/types.ts'), true);
    assert.equal(isContractPath('src/app/api/routes.ts'), true);
  });

  it('普通代码路径不算契约类', () => {
    assert.equal(isContractPath('src/core/engine.hpp'), false);
    assert.equal(isContractPath('src/cli/main.ts'), false);
  });

  it('目录形态不算契约类（否则每个目录都成契约路径）', () => {
    // 「types.ts 在任何目录下都『可能』命中」——
    // 若目录形态也算契约类，硬拦面会扩大到几乎所有路径，收窄就没意义了。
    assert.equal(isContractPath('src/core/'), false);
    assert.equal(isContractPath('docs/'), false);
  });

  it('目录 × 具体契约文件 = 挡路', () => {
    assert.equal(contractPathsOverlap('src/core/', 'src/core/types.ts'), true);
    assert.equal(contractPathsOverlap('src/', 'src/api/routes.ts'), true);
  });

  it('目录 × 普通文件 = 不挡路', () => {
    assert.equal(contractPathsOverlap('src/core/', 'src/core/engine.hpp'), false);
    assert.equal(contractPathsOverlap('src/cli/', 'src/cli/main.ts'), false);
    assert.equal(contractPathsOverlap('docs/', 'docs/readme.md'), false);
    assert.equal(contractPathsOverlap('src/shared/', 'src/shared/component.ts'), false);
  });

  it('同一条契约文件 = 挡路', () => {
    assert.equal(contractPathsOverlap('src/core/types.ts', 'src/core/types.ts'), true);
  });

  it('两份不同的契约文件 = 不挡路（改的是不同文件，类型系统不会自相矛盾）', () => {
    assert.equal(
      contractPathsOverlap('src/core/types.ts', 'src/other/types.ts'),
      false,
      '两份不同的类型定义文件不冲突 —— 硬拦面不该扩大到这种程度',
    );
  });

  it('glob 形态 × 具体契约文件 = 挡路', () => {
    assert.equal(contractPathsOverlap('src/**', 'src/core/types.ts'), true);
  });

  it('双方都是宽 glob = 挡路（旧「代表路径推断」判不出，漏拦）', () => {
    // `src/**` × `src/**` 的交集里有 `src/types.ts` 这类契约文件。
    assert.equal(contractPathsOverlap('src/**', 'src/**'), true);
    assert.equal(contractPathsOverlap('src/**/*.ts', 'src/**'), true);
  });

  it('双方都是文档 glob = 不挡路（交集里没有契约文件形态时）', () => {
    // `docs/a.md` × `docs/b.md` 是不同具体文件；契约 glob 命中的
    // `docs/types.ts` 虽在字面交集里，但两侧写集只声明了 .md 文件。
    assert.equal(contractPathsOverlap('docs/a.md', 'docs/b.md'), false);
  });
});

describe('ADR-157 — 阶段划分：并行度真的上升', () => {
  it('公共普通文件不再把两片拆成两个阶段', () => {
    // 显式钉住判据模式：测的是收窄口径本身，不随本机 git 版本漂移（ADR-157 §6.1）。
    const plan = planExecutionPhases(
      [member('a', ['src/shared/component.ts']), member('b', ['src/shared/component.ts'])],
      new Map(),
      'contract-layer',
    );
    assert.equal(plan.phases.length, 1, '两片碰同一个普通文件应进同一阶段 —— 拆开就是并行度塌成 1');
    assert.deepEqual(plan.phases[0].sort(), ['a', 'b']);
    assert.equal(plan.downgrades.length, 0, '不该再记降级');
  });

  it('契约层重叠仍拆成两个阶段', () => {
    const plan = planExecutionPhases(
      [member('a', ['src/core/types.ts']), member('b', ['src/core/types.ts'])],
      new Map(),
    );
    assert.equal(plan.phases.length, 2, '契约层重叠仍必须串行');
    assert.deepEqual(plan.phases[0], ['a']);
    assert.deepEqual(plan.phases[1], ['b']);
    assert.equal(plan.downgrades.length, 1);
    assert.equal(plan.downgrades[0].sliceId, 'b');
    assert.deepEqual(plan.downgrades[0].conflictsWith, ['a']);
  });

  it('目录形态 × 契约文件仍拆开', () => {
    const plan = planExecutionPhases(
      [member('a', ['src/core/']), member('b', ['src/core/types.ts'])],
      new Map(),
    );
    assert.equal(plan.phases.length, 2, '目录写集覆盖契约文件 → 仍要串行');
  });

  it('只追加文档仍是软重叠（ADR-107 不变）', () => {
    const plan = planExecutionPhases(
      [member('a', ['docs/guide/x.md']), member('b', ['docs/guide/x.md'])],
      new Map(),
    );
    assert.equal(plan.phases.length, 1, '只追加文档不拆阶段（ADR-107）');
  });
});

describe('ADR-157 — 批次冲突报告', () => {
  it('契约层重叠 → error', () => {
    const issues = evaluateBatchConflicts(
      [member('a', ['src/core/types.ts']), member('b', ['src/core/types.ts'])],
      [['a', 'b']],
    );
    const writeSetErrors = issues.filter(
      (i) => i.severity === 'error' && i.code === 'write_set_overlap',
    );
    assert.equal(writeSetErrors.length, 1, '契约层重叠应报 write_set_overlap error');
  });

  it('普通代码路径重叠 → 放行但报出来（warning，不是 error）', () => {
    // 显式钉住判据模式：测的是收窄口径本身，不随本机 git 版本漂移（ADR-157 §6.1）。
    const issues = evaluateBatchConflicts(
      [member('a', ['src/shared/x.ts']), member('b', ['src/shared/x.ts'])],
      [['a', 'b']],
      'contract-layer',
    );
    const errors = issues.filter((i) => i.severity === 'error');
    assert.equal(errors.length, 0, '普通代码路径重叠不该是 error —— 那会把并行度打塌');
    const warnings = issues.filter((i) => i.code === 'deferred_write_overlap');
    assert.equal(warnings.length, 1, '但要报出来 —— 人得看得见这两片碰了同一批文件');
  });

  it('只追加文档重叠 → warning（ADR-107 不变）', () => {
    const issues = evaluateBatchConflicts(
      [member('a', ['docs/guide/x.md']), member('b', ['docs/guide/x.md'])],
      [['a', 'b']],
    );
    const errors = issues.filter((i) => i.severity === 'error');
    assert.equal(errors.length, 0);
    assert.ok(issues.some((i) => i.code === 'shared_doc_overlap'));
  });

  // ⚠️ **已知的历史怪癖**（不是 ADR-157 引入的）：
  // 工件映射里有 `**/api/**`（API 契约），所以 `docs/api/x.md` 这个
  // **文档**路径也被归成 `api_contract` → error。
  //
  // 改动前就是这样（`detectArtifactConflicts` 一直这么判），
  // ADR-157 没有让它变好也没让它变坏 —— 它只是沿用了同一份工件真源。
  //
  // 记在这里是因为：将来有人看到「docs/api 下的文档被判 error」时，
  // 需要知道**这是既有问题，不是 ADR-157 的回归**，
  // 修它要改工件映射（另一件事，不在本 ADR 范围内）。
  it('已知怪癖：docs/api/ 下的文档被归成 API 契约（ADR-157 之前就如此）', () => {
    const issues = evaluateBatchConflicts(
      [member('a', ['docs/api/x.md']), member('b', ['docs/api/x.md'])],
      [['a', 'b']],
    );
    const artifactErrors = issues.filter(
      (i) => i.severity === 'error' && i.code === 'artifact_conflict',
    );
    assert.equal(
      artifactErrors.length,
      1,
      '工件映射把 docs/api/ 归成 api_contract —— 这是既有行为，ADR-157 沿用它',
    );
  });
});
