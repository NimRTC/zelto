// ADR-174 §3.6 / §3.7 / §3.8：计划期信号
//
// 本切片把「计划期就能看到的风险」提前暴露，三条都只读、不改准入：
//   1. §3.6 合并序预演 —— merge plan 用 merge-tree 两两预演冲突数，
//      按冲突升序稳定重排同阶段切片；预演结果写进 merge.planned 事件；
//   2. §3.7 跨版本冲突 —— 同一个检出函数，多两个呈现点
//      （执行计划打印接可选警告块）；
//   3. §3.8 前序片对外接口摘要 —— 从冻结规格与已合入 diff 确定性提取。
//
// C3：全部纯计算，不调模型、不触网。真实 git 预演用 merge-tree 实测。

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { type ExecutionPlan, printExecutionPlan } from '../src/cli/commands/execution-plan.js';
import {
  gitSupportsMergeTree,
  gitVersion,
  mergeTreePreview,
  resetGitVersionCache,
} from '../src/core/git/facts.js';
import {
  extractInterfaceSummary,
  interfaceSummaryBlock,
} from '../src/core/sched/affinity-context.js';
import {
  type CrossVersionConflict,
  detectCrossVersionConflicts,
  formatCrossVersionWarningLines,
} from '../src/core/sched/cross-version.js';
import {
  buildRehearsalSummary,
  formatRehearsalPreview,
  optimizeMergeOrder,
  type RehearsalPairResult,
  type RehearsalSummary,
  rehearsalPairsFor,
  sumRehearsalConflicts,
} from '../src/core/sched/merge-plan.js';

// 测试跑在 `dist-test/tests/` 下 —— 仓库根要上两级（源接线断言要读 `.ts` 源码）。
const REPO_ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..');

// ─── git 实测定制的仓库工具（与 tests/merge-tree-preview.test.ts 同一套）──────

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    timeout: 30_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/** 一次性仓库：一条 base 提交（5 行，便于改首行/末行）。 */
function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'zelto-signals-'));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(dir, 'base.txt'), 'l1\nl2\nl3\nl4\nl5\n');
  git(dir, ['add', 'base.txt']);
  git(dir, ['commit', '-m', 'base']);
  return dir;
}

/** 从 main 拉一个分支，改指定文件的指定行内容，然后回到 main。 */
function branchWithLineChange(
  repo: string,
  branch: string,
  file: string,
  lineIndex: number,
  content: string,
): string {
  git(repo, ['checkout', '-b', branch]);
  const path = join(repo, file);
  const lines = readFileSync(path, 'utf-8').split('\n');
  lines[lineIndex] = content;
  writeFileSync(path, lines.join('\n'));
  git(repo, ['add', file]);
  git(repo, ['commit', '-m', `change ${file}`]);
  git(repo, ['checkout', 'main']);
  return branch;
}

/**
 * 需要 git ≥ 2.38 才跑得起来的用例 —— 版本不够就**跳过**（并说清原因）。
 */
function requireMergeTree(t: { skip: (reason: string) => void }): boolean {
  resetGitVersionCache();
  const repo = makeRepo();
  try {
    const version = gitVersion(repo);
    if (gitSupportsMergeTree(repo)) return true;
    t.skip(
      `本机 git ${version ? `${version.major}.${version.minor}` : '（版本判不出来）'} < 2.38` +
        ' —— merge-tree --write-tree 不可用，本用例跳过',
    );
    return false;
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

describe('ADR-174 §3.6 —— 预演对选择（纯计算）', () => {
  it('空阶段 → 无对、全量、无说明', () => {
    const sel = rehearsalPairsFor([]);
    assert.deepEqual(sel.pairs, []);
    assert.equal(sel.partial, false);
    assert.equal(sel.note, null);
  });

  it('单片阶段 → 无对', () => {
    const sel = rehearsalPairsFor([['only']]);
    assert.deepEqual(sel.pairs, []);
    assert.equal(sel.partial, false);
  });

  it('阶段内两两枚举，顺序固定（i<j）', () => {
    const sel = rehearsalPairsFor(
      [
        ['a', 'b', 'c'],
        ['d', 'e'],
      ],
      100,
    );
    assert.deepEqual(sel.pairs, [
      ['a', 'b'],
      ['a', 'c'],
      ['b', 'c'],
      ['d', 'e'],
    ]);
    assert.equal(sel.partial, false);
  });

  it('恰好等于上限 → 全量', () => {
    const sel = rehearsalPairsFor([['a', 'b', 'c', 'd']], 6);
    assert.equal(sel.partial, false);
    assert.equal(sel.pairs.length, 6);
  });

  it('超过上限 → 只预演相邻对并注明部分预演', () => {
    const sel = rehearsalPairsFor([['a', 'b', 'c', 'd']], 5);
    assert.equal(sel.partial, true);
    assert.deepEqual(sel.pairs, [
      ['a', 'b'],
      ['b', 'c'],
      ['c', 'd'],
    ]);
    assert.ok(sel.note?.includes('部分预演'), '部分预演必须明说，不能让人当全局结论');
  });
});

describe('ADR-174 §3.6 —— 冲突数聚合与重排（纯计算）', () => {
  it('只累计可判定的对', () => {
    const counts = sumRehearsalConflicts([
      { a: 'x', b: 'y', conflictCount: 2, determinable: true },
      { a: 'y', b: 'z', conflictCount: 3, determinable: true },
    ]);
    assert.equal(counts.get('x'), 2);
    assert.equal(counts.get('y'), 5);
    assert.equal(counts.get('z'), 3);
  });

  it('判不了的对不参与（不是 0，是不计）', () => {
    const counts = sumRehearsalConflicts([
      { a: 'x', b: 'y', conflictCount: 0, determinable: false, reason: '无共同祖先' },
      { a: 'y', b: 'z', conflictCount: 1, determinable: true },
    ]);
    assert.equal(counts.has('x'), false, '判不了的对不应贡献计数');
    assert.equal(counts.get('y'), 1);
    assert.equal(counts.get('z'), 1);
  });

  it('按冲突数升序重排，稳定保留同分片的拓扑序', () => {
    const counts = new Map([
      ['a', 1],
      ['b', 1],
      ['c', 0],
    ]);
    const optimized = optimizeMergeOrder([['a', 'b', 'c']], counts);
    assert.deepEqual(optimized, [['c', 'a', 'b']], '稳定排序：同分片 a、b 保持原相对序');
  });

  it('没预演到的切片按 0 计（部分预演的已知近似）', () => {
    const optimized = optimizeMergeOrder([['b', 'a']], new Map([['b', 5]]));
    assert.deepEqual(optimized, [['a', 'b']]);
  });

  it('阶段划分与顺序不变 —— 只动阶段内', () => {
    const counts = new Map([
      ['a', 5],
      ['b', 0],
      ['c', 3],
      ['d', 1],
    ]);
    const optimized = optimizeMergeOrder(
      [
        ['a', 'b'],
        ['c', 'd'],
      ],
      counts,
    );
    assert.deepEqual(optimized, [
      ['b', 'a'],
      ['d', 'c'],
    ]);
  });
});

describe('ADR-174 §3.6 —— 预演汇总与预览输出', () => {
  function fullSummary(): RehearsalSummary {
    const phases = [['a', 'b', 'c']];
    const selection = rehearsalPairsFor(phases, 10);
    const pairs: RehearsalPairResult[] = [
      { a: 'a', b: 'b', conflictCount: 1, determinable: true },
      { a: 'a', b: 'c', conflictCount: 0, determinable: true },
      { a: 'b', b: 'c', conflictCount: 0, determinable: true },
    ];
    return buildRehearsalSummary(phases, pairs, selection);
  }

  it('汇总：mode 跟随选择，给出重排结果', () => {
    const summary = fullSummary();
    assert.equal(summary.mode, 'full');
    assert.equal(summary.note, null);
    assert.deepEqual(summary.optimizedPhases, [['c', 'a', 'b']]);
    assert.equal(summary.pairs.length, 3);
  });

  it('预览行：只列有结果的对、按 sliceId 排序、带只读说明', () => {
    const lines = formatRehearsalPreview(fullSummary());
    assert.deepEqual(lines, [
      '预估冲突（merge-tree 预演，只读，不合并）：',
      '  a: 1',
      '  b: 1',
      '  c: 0',
    ]);
  });

  it('部分预演 → 预览带 ℹ️ 说明', () => {
    const phases = [['a', 'b', 'c', 'd', 'e', 'f']];
    const selection = rehearsalPairsFor(phases, 5);
    const pairs: RehearsalPairResult[] = selection.pairs.map(([a, b]) => ({
      a,
      b,
      conflictCount: 0,
      determinable: true,
    }));
    const summary = buildRehearsalSummary(phases, pairs, selection);
    assert.equal(summary.mode, 'partial');
    const lines = formatRehearsalPreview(summary);
    assert.ok(lines.some((l) => l.includes('ℹ️') && l.includes('部分预演')));
  });

  it('全部判不了 → 预览不输出（不把判不了当 0）', () => {
    const phases = [['x', 'y']];
    const selection = rehearsalPairsFor(phases, 10);
    const pairs: RehearsalPairResult[] = [
      { a: 'x', b: 'y', conflictCount: 0, determinable: false, reason: '切片分支不存在' },
    ];
    const summary = buildRehearsalSummary(phases, pairs, selection);
    assert.deepEqual(formatRehearsalPreview(summary), []);
  });
});

describe('ADR-174 §3.6 —— 真实 git：merge-tree 预演', () => {
  it('按实测冲突数重排同阶段切片', (t) => {
    if (!requireMergeTree(t)) return;
    const repo = makeRepo();
    try {
      // a 与 b 都改首行 → 预演出 1 个冲突文件；c 只改末行 → 0
      branchWithLineChange(repo, 'slice/a', 'base.txt', 1, 'A_VERSION');
      branchWithLineChange(repo, 'slice/b', 'base.txt', 1, 'B_VERSION');
      branchWithLineChange(repo, 'slice/c', 'base.txt', 4, 'C_BOTTOM');

      const phases = [['slice/a', 'slice/b', 'slice/c']];
      const selection = rehearsalPairsFor(phases);
      const pairs: RehearsalPairResult[] = [];
      for (const [a, b] of selection.pairs) {
        const preview = mergeTreePreview(a, b, repo);
        pairs.push({
          a,
          b,
          conflictCount: preview.determinable ? preview.conflictFiles.length : 0,
          determinable: preview.determinable,
          reason: preview.determinable ? undefined : preview.reason,
        });
      }

      const summary = buildRehearsalSummary(phases, pairs, selection);
      assert.equal(summary.mode, 'full');
      assert.ok(
        summary.pairs.every((p) => p.determinable),
        '本机 git 够新，预演应全部判得出来',
      );
      assert.deepEqual(summary.optimizedPhases, [['slice/c', 'slice/a', 'slice/b']]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('ADR-174 §3.7 —— 跨版本冲突的呈现（core 可复用层）', () => {
  const errorConflict: CrossVersionConflict = {
    artifact: 'cxx-header',
    category: 'type_definition',
    severity: 'error',
    versionA: 'v2',
    versionB: 'v3',
    paths: ['src/core/types.hpp'],
    description: '版本 "v2" 与 "v3" 都动 "cxx-header"（type_definition）：src/core/types.hpp',
  };
  const warningConflict: CrossVersionConflict = {
    artifact: '(路径重叠)',
    category: 'config',
    severity: 'warning',
    versionA: 'v2',
    versionB: 'v3',
    paths: ['config.yaml'],
    description: '版本 "v2" 与 "v3" 写集重叠（config.yaml）—— 没有映射到已知工件，按路径重叠报',
  };

  it('空 → 空数组', () => {
    assert.deepEqual(formatCrossVersionWarningLines([]), []);
  });

  it('只有 error 级 → 高风险块 + 启发式声明', () => {
    const lines = formatCrossVersionWarningLines([errorConflict]);
    assert.ok(lines[0].includes('⚠️') && lines[0].includes('1 处高风险重叠'));
    assert.ok(lines.some((l) => l.includes(errorConflict.description)));
    assert.ok(lines.some((l) => l.includes('后合的那个会覆盖先合的')));
    assert.ok(lines.some((l) => l.includes('启发式判断')));
    assert.ok(lines.some((l) => l.includes('合并或版本级验收')));
  });

  it('只有 warning 级 → 较低风险块', () => {
    const lines = formatCrossVersionWarningLines([warningConflict]);
    assert.ok(lines.some((l) => l.includes('ℹ️') && l.includes('1 处较低风险重叠')));
    assert.ok(!lines.some((l) => l.includes('高风险重叠')));
  });

  it('error 与 warning 都有 → 两块都出', () => {
    const lines = formatCrossVersionWarningLines([errorConflict, warningConflict]);
    assert.ok(lines.some((l) => l.includes('高风险重叠')));
    assert.ok(lines.some((l) => l.includes('较低风险重叠')));
  });

  it('检出：两个版本动同一个 .hpp → error（type_definition）', () => {
    const conflicts = detectCrossVersionConflicts([
      { version: 'v2', writes: ['src/core/types.hpp'] },
      { version: 'v3', writes: ['src/core/types.hpp'] },
    ]);
    assert.equal(conflicts.length, 1);
    assert.equal(conflicts[0].severity, 'error');
    assert.equal(conflicts[0].category, 'type_definition');
    assert.equal(conflicts[0].artifact, 'cxx-header');
  });
});

describe('ADR-174 §3.7 —— 执行计划打印接警告（不阻断）', () => {
  function makePlan(): ExecutionPlan {
    return {
      phases: [['slice-a', 'slice-b']],
      cycle: null,
      downgrades: [],
      affinity: new Map([
        ['slice-a', null],
        ['slice-b', null],
      ]),
      affinityGroups: [],
      affinityPrevious: new Map([
        ['slice-a', []],
        ['slice-b', []],
      ]),
      deps: new Map([
        ['slice-a', []],
        ['slice-b', []],
      ]),
    };
  }

  function captureLog(fn: () => void): string[] {
    const out: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => {
      out.push(args.map(String).join(' '));
    };
    try {
      fn();
    } finally {
      console.log = original;
    }
    return out;
  }

  const errConflict: CrossVersionConflict = {
    artifact: 'cxx-header',
    category: 'type_definition',
    severity: 'error',
    versionA: 'v2',
    versionB: 'v3',
    paths: ['src/core/types.hpp'],
    description: '版本 "v2" 与 "v3" 都动 "cxx-header"（type_definition）：src/core/types.hpp',
  };

  it('不带冲突 → 只打计划，无警告块', () => {
    const lines = captureLog(() => printExecutionPlan(makePlan()));
    assert.ok(lines.some((l) => l.includes('执行计划：')));
    assert.ok(lines.some((l) => l.includes('阶段 1:')));
    assert.ok(!lines.some((l) => l.includes('高风险重叠')));
  });

  it('带冲突 → 计划后追加警告块', () => {
    const lines = captureLog(() => printExecutionPlan(makePlan(), [errConflict]));
    assert.ok(lines.some((l) => l.includes('阶段 1:')));
    assert.ok(lines.some((l) => l.includes('⚠️') && l.includes('高风险重叠')));
    assert.ok(lines.some((l) => l.includes('启发式判断')));
  });

  it('依赖成环 → 只报环，不掺警告', () => {
    const cyclePlan: ExecutionPlan = {
      phases: [],
      cycle: ['a', 'b', 'a'],
      downgrades: [],
      affinity: new Map(),
      affinityGroups: [],
      affinityPrevious: new Map(),
      deps: new Map(),
    };
    const lines = captureLog(() => printExecutionPlan(cyclePlan, [errConflict]));
    assert.ok(lines.some((l) => l.includes('依赖成环')));
    assert.ok(!lines.some((l) => l.includes('高风险重叠')));
  });
});

describe('ADR-174 §3.8 —— 对外接口摘要（确定性提取）', () => {
  const diffFixture = [
    'diff --git a/src/x.ts b/src/x.ts',
    '--- a/src/x.ts',
    '+++ b/src/x.ts',
    '@@ -1,3 +1,10 @@',
    ' export function kept(): void {}',
    '+export function newFunc(): string;',
    '+export const VALUE = 42;',
    '+export class Klass {}',
    '+export interface Shape { name: string }',
    '+export type Alias = string;',
    '+export enum Color { Red }',
    "+export { foo, bar } from './mod';",
    "+export * from './extra';",
    '+export let loose: number;',
    '+export var looseVar = 1;',
  ].join('\n');

  const specWithSubheadings = [
    '# slice-x',
    '',
    '## 目标',
    '做一件事。',
    '',
    '## 4. Interfaces',
    '对外接口如下：',
    '',
    '### CLI',
    '```',
    'zelto run --slice slice-x',
    '```',
    '',
    '### 函数',
    '- `process(input): string` —— 处理输入',
    '',
    '## 5. 验收标准',
    '全部通过。',
  ].join('\n');

  it('diff：各种导出形态都收，跳过 +++ 头行', () => {
    const r = extractInterfaceSummary('## 目标\n没有接口。\n', diffFixture);
    const expected =
      '导出符号: newFunc, VALUE, Klass, Shape, Alias, Color, foo, bar, *:./extra, loose, looseVar';
    assert.equal(r.summary, expected);
    assert.equal(r.reason, null);
  });

  it('规格：接口小节里的代码块与声明条目都收；子标题不退出小节', () => {
    const r = extractInterfaceSummary(specWithSubheadings, null);
    assert.ok(r.summary?.includes('规格接口:'));
    assert.ok(r.summary?.includes('zelto run --slice slice-x'));
    assert.ok(
      r.summary?.includes('process(input): string'),
      '### CLI 子标题下的声明不应丢（§3.8 小节层级修复）',
    );
    assert.equal(r.reason, null);
  });

  it('两边都提取不到 → null + 明说无摘要（不猜）', () => {
    const r = extractInterfaceSummary('## 目标\n没有任何接口声明。\n', null);
    assert.equal(r.summary, null);
    assert.ok(r.reason?.includes('无摘要'));
  });

  it('重复符号稳定去重', () => {
    const r = extractInterfaceSummary('', '+export function dup(): void;\n+export const dup = 1;');
    assert.equal(r.summary, '导出符号: dup');
  });

  it('声明行超过上限 → 截断（防上下文被撑爆）', () => {
    const fenceLines = Array.from({ length: 30 }, (_, i) => `line ${i}`);
    const spec = ['## Interfaces', '```', ...fenceLines, '```'].join('\n');
    const r = extractInterfaceSummary(spec, null);
    const count = r.summary?.split('; ').length ?? 0;
    assert.equal(count, 16);
  });

  it('interfaceSummaryBlock：成功给摘要块，失败明说无摘要', () => {
    const block = interfaceSummaryBlock(specWithSubheadings, diffFixture);
    assert.ok(block.startsWith('对外接口摘要:'));
    assert.ok(block.includes('导出符号:'));
    assert.ok(block.includes('规格接口:'));
    const noneBlock = interfaceSummaryBlock('no interface here', null);
    assert.ok(noneBlock.startsWith('对外接口摘要: 无摘要（'));
  });
});

describe('ADR-174 —— 源接线（d66：读源码，防接线漂移）', () => {
  it('merge.ts：预演只在预览路径、≥2 片时跑，且不碰 git 状态', () => {
    const src = readFileSync(join(REPO_ROOT, 'src', 'cli', 'commands', 'merge.ts'), 'utf-8');
    assert.ok(
      src.includes('if (previewOnly && plan.slices.length >= 2 && plan.phases.length > 0)'),
      '预演只在预览路径且至少两片待合并时跑（默认计划路径不跑，O(n²) 风险控制）',
    );
    assert.ok(
      src.includes('rehearsal = await rehearseMergePlan(plan, branchIndex, process.cwd());'),
      '预演接线：CLI 层调 merge-tree',
    );
    assert.ok(
      src.includes('plan.phases[i].slices = rehearsal.optimizedPhases[i];'),
      '重排结果要写回阶段',
    );
    assert.ok(
      src.includes("await events.append(id, 'merge.planned', 'zelto', {"),
      '预演结果写进 merge.planned 事件',
    );
    assert.ok(src.includes('rehearsal: {'), 'merge.planned 事件要带 rehearsal 载荷');
    assert.ok(
      src.includes('previewResult.rehearsal = rehearsal;'),
      'JSON 预览要把预演结果交给驾驶舱（MergeResult 在写集外，用类型扩展接上）',
    );
    assert.ok(src.includes('formatRehearsalPreview'), '预览输出要打印预估冲突段');

    const rehearsalIdx = src.indexOf('rehearsal = await rehearseMergePlan');
    const commitIdx = src.indexOf('await commitPendingWorktrees(ids);');
    assert.ok(
      rehearsalIdx >= 0 && commitIdx > rehearsalIdx,
      '预演（预览路径）必须在提交 worktree 之前 —— 预演是只读的，不碰 git 状态',
    );
  });

  it('execution-plan.ts：打印层接可选的跨版本冲突', () => {
    const src = readFileSync(
      join(REPO_ROOT, 'src', 'cli', 'commands', 'execution-plan.ts'),
      'utf-8',
    );
    assert.ok(
      src.includes('crossVersionConflicts?: CrossVersionConflict[]'),
      'printExecutionPlan 要接可选的跨版本冲突',
    );
    assert.ok(
      src.includes('formatCrossVersionWarningLines(crossVersionConflicts)'),
      '打印层要调 core 的警告呈现',
    );
  });

  it('cross-version.ts：core 层导出可复用警告呈现', () => {
    const src = readFileSync(join(REPO_ROOT, 'src', 'core', 'sched', 'cross-version.ts'), 'utf-8');
    assert.ok(src.includes('export function formatCrossVersionWarningLines'));
  });

  it('affinity-context.ts：提取函数与接线点导出；失败路径明说无摘要', () => {
    const src = readFileSync(
      join(REPO_ROOT, 'src', 'core', 'sched', 'affinity-context.ts'),
      'utf-8',
    );
    assert.ok(src.includes('export function extractInterfaceSummary'));
    assert.ok(
      src.includes('export function interfaceSummaryBlock'),
      'buildAffinityContext 的接线点',
    );
    assert.ok(src.includes('无摘要'), '提取不了必须明说「无摘要」，不猜');
  });
});
