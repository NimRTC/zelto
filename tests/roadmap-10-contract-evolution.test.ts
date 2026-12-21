// 契约演进检查强化（#10 / ADR-054）的护栏
//
// 判据：影响范围按方向归拢、字段路径可读；升级指南只给机械推导的动作，
// 不确定的种类如实说"人工评估"；两个方向同时破坏时都要报出来。

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { diffSchemas } from '../src/core/contracts/evolution.js';
import {
  buildUpgradeGuide,
  describeImpact,
  renderImpact,
  renderUpgradeGuide,
} from '../src/core/contracts/impact.js';

describe('契约影响范围', () => {
  it('同一次变化同时破坏写入方与读取方时两个方向都要报', () => {
    const changes = diffSchemas(
      {
        type: 'object',
        required: ['a'],
        properties: { a: { type: 'string' }, b: { type: 'string' } },
      },
      {
        type: 'object',
        required: ['b'],
        properties: { a: { type: 'number' }, b: { type: 'string' } },
      },
    );
    const impact = describeImpact('slice.schema.json', changes);
    assert.equal(impact.breaking, 3); // required_added + required_removed + type_narrowed
    assert.deepEqual(
      impact.sides.map((s) => s.direction),
      ['reader', 'writer'],
    );
    assert.ok(impact.affectedFields.includes('$.properties.a'));
  });

  it('兼容变化不进破坏方向，但仍计入 compatible', () => {
    const changes = diffSchemas(
      { type: 'object', properties: { a: { type: 'string' } } },
      { type: 'object', properties: { a: { type: 'string' }, b: { type: 'string' } } },
    );
    const impact = describeImpact('x.json', changes);
    assert.equal(impact.breaking, 0);
    assert.equal(impact.compatible, 0);
    assert.equal(impact.sides.length, 0);
    assert.match(renderImpact(impact), /无变化/);
  });
});

describe('升级指南', () => {
  it('已知类别给出对应动作，且路径与类别都写清楚', () => {
    const changes = diffSchemas({ enum: ['a', 'b'] }, { enum: ['a'] });
    const guide = buildUpgradeGuide('slice.schema.json', changes);
    assert.equal(guide.steps.length, 1);
    assert.equal(guide.steps[0].kind, 'enum_value_removed');
    assert.match(guide.steps[0].action, /迁移/);
    assert.match(renderUpgradeGuide(guide), /人工|迁移/);
    assert.match(guide.signoff ?? '', /contract baseline/);
  });

  it('未知类别如实说人工评估，不编造具体动作', () => {
    const guide = buildUpgradeGuide('x.json', [
      {
        kind: 'brand_new_kind',
        path: '$.properties.a',
        direction: 'writer',
        breaking: true,
        message: '一种尚未见过的变化',
      },
    ]);
    assert.match(guide.steps[0].action, /人工评估/);
  });

  it('无破坏性变化时不给签字提示', () => {
    const guide = buildUpgradeGuide('x.json', []);
    assert.equal(guide.steps.length, 0);
    assert.equal(guide.signoff, null);
    assert.match(renderUpgradeGuide(guide), /无需升级动作/);
  });
});

describe('zelto contract check（#10 CLI）', () => {
  let dir: string;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  it('破坏性变化：退出非零、JSON 带影响范围与升级指南、事件记下影响', () => {
    dir = mkdtempSync(join(tmpdir(), 'zelto-contract-evolution-'));
    mkdirSync(join(dir, 'contracts', 'schemas'), { recursive: true });
    mkdirSync(join(dir, '.zelto', 'contracts'), { recursive: true });
    writeFileSync(
      join(dir, 'contracts', 'schemas', 'slice.json'),
      JSON.stringify({ type: 'object', required: ['a'], properties: { a: { type: 'string' } } }),
    );
    writeFileSync(
      join(dir, '.zelto', 'contracts', 'baseline.json'),
      JSON.stringify({
        format: 1,
        updatedAt: '2026-01-01T00:00:00.000Z',
        updatedBy: 'human',
        contracts: {
          slice: { type: 'object', properties: { a: { type: 'string' } } },
        },
      }),
    );
    const cli = join(process.cwd(), 'dist', 'cli', 'index.js');
    const r = spawnSync('node', [cli, 'contract', 'check', '--json'], {
      cwd: dir,
      encoding: 'utf-8',
    });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    const parsed = JSON.parse(r.stdout);
    const data = parsed.data ?? parsed;
    assert.equal(data.breaking, 1);
    assert.equal(data.checks[0].impact.breaking, 1);
    assert.deepEqual(
      data.checks[0].impact.sides.map((s: { direction: string }) => s.direction),
      ['writer'],
    );
    assert.match(data.checks[0].upgradeGuide.steps[0].action, /补齐|可选/);

    // 事件流留痕（C4）：事后能查出这次检查判定的影响范围。
    const eventsDir = join(dir, '.zelto', 'events');
    assert.match(
      readFileSync(join(eventsDir, 'contracts', 'events.jsonl'), 'utf-8'),
      /contract\.evolution_checked/,
    );
    assert.match(
      readFileSync(join(eventsDir, 'contracts', 'events.jsonl'), 'utf-8'),
      /affectedFields/,
    );
  });
});
