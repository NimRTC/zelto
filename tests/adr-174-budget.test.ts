// ADR-174 §3.4：批次级预算与起跑前配额预检 —— 纯逻辑与接线
//
// 本切片把「批次这一档」的预算上限与起跑前预检收口。这里守的是**可判定的**部分：
//   1. 配置解析 —— `batch.budget`（loader，与片级 budgetLimitUsd 并存）
//   2. 批次上限聚合 —— resolveBatchCap（配置优先；未配置 = 各片上限之和；0 = 不限）
//   3. 批次已用聚合 —— aggregateBatchSpend（三态：测到 / 核查过拿不到 / 没核查）
//   4. 预检判定 —— evaluateBatchPreflight（测不到 ≠ 判为 0；读不到上限 → null → 不判定）
//   5. 一次性告警锁 —— markBatchUnmeasurableWarned（进程内布尔锁）
//   6. 接线断言（源码，d66 同款）—— 预检接线 + 读上限复用点

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { readBatchBudgetLimit } from '../src/cli/commands/run-support.js';
import { resolveBatchCap, UNLIMITED_BUDGET } from '../src/core/budget/index.js';
import { parseConfigYaml } from '../src/core/config/loader.js';
import {
  aggregateBatchSpend,
  batchPreflightInsufficientMessage,
  batchUnmeasurableMessage,
  evaluateBatchPreflight,
  markBatchUnmeasurableWarned,
  resetBatchUnmeasurableWarnedForTests,
} from '../src/core/parallel/batch-budget.js';

/** 在临时「仓库根」里跑（有 `.git` 目录才能让 resolveRepoRoot 认它）。 */
async function inTempRepo(fn: (root: string) => void | Promise<void>): Promise<void> {
  const prev = process.cwd();
  const tmp = mkdtempSync(join(tmpdir(), 'zelto-adr174-budget-'));
  mkdirSync(join(tmp, '.git'));
  process.chdir(tmp);
  try {
    await fn(tmp);
  } finally {
    process.chdir(prev);
    try {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      /* 残留不致命 */
    }
  }
}

function writeConfig(lines: string[], root: string): void {
  mkdirSync(join(root, '.zelto'));
  writeFileSync(join(root, '.zelto', 'config.yaml'), lines.join('\n'), 'utf-8');
}

describe('parseConfigYaml — batch.budget 配置键（ADR-174 §3.4）', () => {
  it('`batch.budget: N` → config.batch.budget === N，与片级 budgetLimitUsd 并存', () => {
    const cfg = parseConfigYaml('budgetLimitUsd: 2\nbatch:\n  budget: 10\n');
    assert.equal(cfg?.batch?.budget, 10);
    assert.equal(cfg?.budgetLimitUsd, 2, '片级上限照常解析，互不覆盖');
  });

  it('`batch.budget: 0` → 0（不限，与片级同义）', () => {
    const cfg = parseConfigYaml('batch:\n  budget: 0\n');
    assert.equal(cfg?.batch?.budget, 0);
  });

  it('没有 batch 段 → config.batch undefined', () => {
    const cfg = parseConfigYaml('gate:\n  commands:\n    - name: test\n      run: echo hi\n');
    assert.equal(cfg?.batch, undefined);
  });

  it('负数 / 解析不出数 → 当作没配（batch undefined）', () => {
    assert.equal(parseConfigYaml('batch:\n  budget: -5\n')?.batch, undefined);
    assert.equal(parseConfigYaml('batch:\n  budget: nope\n')?.batch, undefined);
  });

  it('batch 段之后 gate 段照常解析（平级节互不污染）', () => {
    const cfg = parseConfigYaml(
      'batch:\n  budget: 10\ngate:\n  commands:\n    - name: test\n      run: echo hi\n',
    );
    assert.equal(cfg?.batch?.budget, 10);
    assert.equal(cfg?.gate?.commands.length, 1);
    assert.equal(cfg?.gate?.commands[0]?.run, 'echo hi');
  });
});

describe('resolveBatchCap — 批次上限聚合（ADR-174 §3.4）', () => {
  it('配置了 `batch.budget > 0` → 上限就是 N（与片级并存，配置优先）', () => {
    assert.equal(resolveBatchCap({ configured: 10, sliceLimits: [1, 2, 3] }), 10);
  });

  it('`batch.budget: 0` → 不限（Infinity，与片级同义）', () => {
    assert.equal(resolveBatchCap({ configured: 0, sliceLimits: [1, 2, 3] }), UNLIMITED_BUDGET);
  });

  it('未配置 → 各片上限之和（默认沿用片级口径，语义不变）', () => {
    assert.equal(resolveBatchCap({ sliceLimits: [1, 2, 3] }), 6);
  });

  it('未配置 + 空片集 → 0', () => {
    assert.equal(resolveBatchCap({ sliceLimits: [] }), 0);
  });

  it('未配置 + 某片不限 → 不限', () => {
    assert.equal(resolveBatchCap({ sliceLimits: [UNLIMITED_BUDGET, 2] }), UNLIMITED_BUDGET);
  });
});

describe('aggregateBatchSpend — 批次已用聚合（ADR-174 §3.4）', () => {
  it('全 measured → 求和 + measured', () => {
    const agg = aggregateBatchSpend([
      { spent: 1.5, measurement: 'measured' },
      { spent: 0.5, measurement: 'measured' },
    ]);
    assert.equal(agg.spentUsd, 2);
    assert.equal(agg.measurement, 'measured');
  });

  it('mixed measured + unmeasured → 只和 measured，仍判 measured', () => {
    const agg = aggregateBatchSpend([
      { spent: 2, measurement: 'measured' },
      { spent: 0, measurement: 'unmeasured' },
    ]);
    assert.equal(agg.spentUsd, 2);
    assert.equal(agg.measurement, 'measured');
  });

  it('mixed measured + unavailable → 只和 measured，仍判 measured（measured 优先）', () => {
    const agg = aggregateBatchSpend([
      { spent: 2, measurement: 'measured' },
      { spent: 0, measurement: 'unavailable' },
    ]);
    assert.equal(agg.spentUsd, 2);
    assert.equal(agg.measurement, 'measured');
  });

  it('全 unmeasured → 0 + unmeasured（测不到 ≠ 判为 0）', () => {
    const agg = aggregateBatchSpend([
      { spent: 0, measurement: 'unmeasured' },
      { spent: 0, measurement: 'unmeasured' },
    ]);
    assert.equal(agg.spentUsd, 0);
    assert.equal(agg.measurement, 'unmeasured');
  });

  it('全 unavailable → 0 + unavailable', () => {
    const agg = aggregateBatchSpend([
      { spent: 0, measurement: 'unavailable' },
      { spent: 0, measurement: 'unavailable' },
    ]);
    assert.equal(agg.spentUsd, 0);
    assert.equal(agg.measurement, 'unavailable');
  });

  it('空片集 → 0 + unmeasured', () => {
    const agg = aggregateBatchSpend([]);
    assert.equal(agg.spentUsd, 0);
    assert.equal(agg.measurement, 'unmeasured');
  });
});

describe('evaluateBatchPreflight — 起跑前预检判定（ADR-174 §3.4）', () => {
  it('读不到上限（null）→ 不判定（不得当作 0 或当作无限）', () => {
    const verdict = evaluateBatchPreflight({
      capUsd: null,
      perSliceSpend: [{ spent: 99, measurement: 'measured' }],
    });
    assert.equal(verdict.capUsd, null);
    assert.equal(verdict.insufficient, false, '读不到上限不阻断、不判不足');
  });

  it('上限「不限」（Infinity）→ 不判定不足', () => {
    const verdict = evaluateBatchPreflight({
      capUsd: UNLIMITED_BUDGET,
      perSliceSpend: [{ spent: 999, measurement: 'measured' }],
    });
    assert.equal(verdict.insufficient, false);
  });

  it('已用 measured 且 ≥ 上限 → insufficient（只告知，不阻断由接线负责）', () => {
    const verdict = evaluateBatchPreflight({
      capUsd: 2,
      perSliceSpend: [{ spent: 2.5, measurement: 'measured' }],
    });
    assert.equal(verdict.insufficient, true);
    assert.equal(verdict.spentUsd, 2.5);
    assert.equal(verdict.capUsd, 2);
  });

  it('已用 measured 且 < 上限 → 不判不足', () => {
    const verdict = evaluateBatchPreflight({
      capUsd: 10,
      perSliceSpend: [{ spent: 2.5, measurement: 'measured' }],
    });
    assert.equal(verdict.insufficient, false);
  });

  it('已用 unmeasured → 不判不足（测不到 ≠ 判为 0）', () => {
    const verdict = evaluateBatchPreflight({
      capUsd: 2,
      perSliceSpend: [{ spent: 0, measurement: 'unmeasured' }],
    });
    assert.equal(verdict.insufficient, false, '没测到已用不参与超限判定');
  });

  it('已用 unavailable → 不判不足（核查过但拿不到金额）', () => {
    const verdict = evaluateBatchPreflight({
      capUsd: 2,
      perSliceSpend: [{ spent: 0, measurement: 'unavailable' }],
    });
    assert.equal(verdict.insufficient, false);
  });
});

describe('markBatchUnmeasurableWarned — 一次性告警锁（ADR-174 §3.4）', () => {
  it('第一次抢到 → true；第二次 → false；reset 后恢复', () => {
    resetBatchUnmeasurableWarnedForTests();
    assert.equal(markBatchUnmeasurableWarned(), true, '第一次该告警');
    assert.equal(markBatchUnmeasurableWarned(), false, '同进程只告警一次');
    resetBatchUnmeasurableWarnedForTests();
    assert.equal(markBatchUnmeasurableWarned(), true, '重置后再次抢到');
    resetBatchUnmeasurableWarnedForTests();
  });
});

describe('消息渲染（ADR-174 §3.4）', () => {
  it('batchUnmeasurableMessage 说清「测不到 ≠ 判为 0」+ 上限 + 原因', () => {
    const lines = batchUnmeasurableMessage({ capUsd: 6, cause: 'missing_pricing' });
    const text = lines.join('\n');
    assert.match(text, /测不到 ≠ 判为 0/);
    assert.match(text, /上限 \$6\.00/);
    assert.match(text, /llm\.pricing/);
  });

  it('batchPreflightInsufficientMessage 含上限、已用、原因', () => {
    const lines = batchPreflightInsufficientMessage({
      capUsd: 2,
      spentUsd: 2.5,
      sliceCount: 3,
      reason: '累计已用达到/超过批次上限',
    });
    const text = lines.join('\n');
    assert.match(text, /批次上限 \$2\.0000/);
    assert.match(text, /\$2\.5000/);
    assert.match(text, /累计已用达到\/超过批次上限/);
    assert.match(text, /不阻断/);
  });
});

describe('readBatchBudgetLimit — 读批次上限（ADR-174 §3.4）', () => {
  it('配置 batch.budget → 返回该数（与片级并存）', async () => {
    await inTempRepo(async (root) => {
      writeConfig(['budgetLimitUsd: 2', 'batch:', '  budget: 10'], root);
      const cap = await readBatchBudgetLimit(['a', 'b']);
      assert.equal(cap, 10);
    });
  });

  it('配置 batch.budget: 0 → Infinity（不限）', async () => {
    await inTempRepo(async (root) => {
      writeConfig(['batch:', '  budget: 0'], root);
      const cap = await readBatchBudgetLimit(['a']);
      assert.equal(cap, UNLIMITED_BUDGET);
    });
  });

  it('没配 batch.budget → 各片上限之和（默认沿用片级口径）', async () => {
    await inTempRepo(async (root) => {
      writeConfig([], root);
      const cap = await readBatchBudgetLimit(['a', 'b', 'c']);
      assert.equal(cap, 3, '默认片级上限 1.0 × 3 片');
    });
  });

  it('没配 batch.budget 但配了片级 budgetLimitUsd → 和按片级上限算', async () => {
    await inTempRepo(async (root) => {
      writeConfig(['budgetLimitUsd: 2'], root);
      const cap = await readBatchBudgetLimit(['a', 'b']);
      assert.equal(cap, 4, '片级上限 2.0 × 2 片');
    });
  });
});

describe('parallel-executor / run-support 接线（源码断言，d66 同款）', () => {
  const executor = readFileSync(
    join(process.cwd(), 'src', 'cli', 'commands', 'parallel-executor.ts'),
    'utf-8',
  );
  const support = readFileSync(
    join(process.cwd(), 'src', 'cli', 'commands', 'run-support.ts'),
    'utf-8',
  );

  it('预检接线：读上限 → 诊断 → 告警/告知，且不阻断起跑（ADR-174 §3.4）', () => {
    assert.match(executor, /readBatchBudgetLimit\(ids\)/);
    assert.match(executor, /diagnoseRuntimeBudgetGate\(\{/);
    assert.match(executor, /markBatchUnmeasurableWarned\(\)/);
    assert.match(executor, /batchUnmeasurableMessage\(/);
    assert.match(executor, /evaluateBatchPreflight\(\{/);
    assert.match(executor, /batchPreflightInsufficientMessage\(/);
  });

  it('接线里预检只告知 —— 告知走 console.log，告警走 console.error', () => {
    assert.match(executor, /console\.log\(line\);\s*\n\s*}\s*\n\s*console\.log\(''\);/);
    assert.match(executor, /console\.error\(line\);\s*\n\s*}\s*\n\s*console\.error\(''\);/);
  });

  it('run-support 提供读批次上限的复用点（读不到 → null）', () => {
    assert.match(support, /export async function readBatchBudgetLimit\(ids: string\[\]\)/);
    assert.match(support, /resolveBatchCap\(\{ sliceLimits \}\)/);
    assert.match(support, /return null;/);
  });

  it('loader 解析 batch.budget（源码断言）', () => {
    const loader = readFileSync(join(process.cwd(), 'src', 'core', 'config', 'loader.ts'), 'utf-8');
    assert.match(loader, /if \(trimmed === 'batch:'/);
    assert.match(loader, /startsWith\('budget:'\)/);
    assert.match(loader, /batch: \{ budget: batchBudget \}/);
  });
});
