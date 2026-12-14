// 8 类归因判据 —— 纯函数单测（ADR-175 §4 / D3）
//
// ── 这一条测试为什么重要 ─────────────────────────────────────────────
//
// ADR-175 §4.1 记了一次实测教训：`gate-slow` 的初稿判据
// （「某命令累计耗时 > 门禁总时长 50%」）在本仓 **44/51 次门禁上恒真**
// （p50 = 98%）。一条「每次都命中」的判据产出的不是洞察，是噪声。
//
// 所以这里每一条判据都**逐条**验两件事：
//   ① 命中时：确实命中，且证据的四要素（来源 / 条数 / 时间窗 / 样本）齐备；
//   ② **不命中时：不许命中** —— 边界值正好在阈值两侧的情形要各测一次。
//
// 第二条是关键。只测「会命中」的测试写得再多，也防不住「恒真」那种噪声判据。
//
// 还有一条总纪律：**同样输入两次得到逐字节相同的输出**（D3 / §8 验收标准 1）。
// 它由最后那个 `describe` 兜住。

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { DebriefFacts, GateCommandRun, GateRun } from '../src/core/debrief/facts.js';
import {
  CHURN_MIN_WRITES,
  computeInsights,
  GATE_FLAKY_MIN_FLIPS,
  GATE_SLOW_MIN_SAMPLES,
  GATE_SLOW_P90_FACTOR,
  insightId,
  REPEAT_MIN_STALLS,
  REVIEW_MIN_ROUNDS,
  type SliceSideFacts,
} from '../src/core/debrief/insights.js';
import type { Insight } from '../src/core/debrief/types.js';

// ─── 造事实的帮手 ─────────────────────────────────────────────────────

function emptyFacts(): DebriefFacts {
  return { gateRuns: [], stalls: [], signLoops: [], violations: [], writes: [] };
}

function cmd(
  command: string,
  passed: boolean,
  durationMs: number | null = null,
  failureNames: string[] = [],
  gateMode: GateCommandRun['gateMode'] = null,
): GateCommandRun {
  return { command, passed, durationMs, failureNames, gateMode };
}

function run(
  sliceId: string,
  ts: string,
  opts: {
    runGeneration?: number;
    passed?: boolean;
    commands?: GateCommandRun[];
    acceptanceStatus?: string | null;
    acceptanceRanViaCommand?: boolean;
  } = {},
): GateRun {
  const commands = opts.commands ?? [];
  return {
    sliceId,
    ts,
    runGeneration: opts.runGeneration ?? 1,
    passed: opts.passed ?? commands.every((c) => c.passed),
    commands,
    acceptanceStatus: opts.acceptanceStatus ?? null,
    acceptanceRanViaCommand: opts.acceptanceRanViaCommand ?? false,
  };
}

/** 跑一遍判据，返回按 kind 分组的建议。 */
function runAll(
  facts: DebriefFacts,
  sliceIds: string[],
  sliceFacts: Map<string, SliceSideFacts> = new Map(),
): { insights: Insight[]; advisories: string[] } {
  return computeInsights({ facts, sliceIds, sliceFacts });
}

function ofKind(insights: Insight[], kind: string): Insight[] {
  return insights.filter((i) => i.kind === kind);
}

/** 每条建议都必须有四要素齐备的证据（D4：没证据就不该有建议）。 */
function assertEvidenceComplete(insight: Insight): void {
  assert.ok(insight.evidence.length > 0, `${insight.id} 必须至少有一条证据`);
  for (const ev of insight.evidence) {
    assert.equal(typeof ev.source, 'string', '证据必须有来源');
    assert.ok(ev.source.length > 0, '证据来源不能是空串');
    assert.equal(typeof ev.count, 'number', '证据必须有条数');
    assert.ok(ev.count > 0, '证据条数必须 > 0');
    assert.ok(Array.isArray(ev.sample), '证据必须有样本数组');
    assert.ok(ev.sample.length > 0, '证据样本不能为空 —— 人当场复核要靠它');
    assert.ok(ev.sample.length <= 5, '样本最多 5 条（草稿是给人看的）');
  }
}

// ─── 判据 1：gate-slow ────────────────────────────────────────────────

describe('判据 gate-slow（自身历史 p90 × 1.5）', () => {
  it('历史样本不足 ≥5 时不判定 —— 「测不到就不判定」', () => {
    // 4 次历史 + 1 次极慢 = 样本只有 4 次（不含本次）
    const facts = emptyFacts();
    for (let i = 0; i < GATE_SLOW_MIN_SAMPLES - 1; i += 1) {
      facts.gateRuns.push(
        run('s1', `2026-12-01T00:00:0${i}.000Z`, { commands: [cmd('test', true, 1000)] }),
      );
    }
    facts.gateRuns.push(
      run('s1', '2026-12-01T00:00:09.000Z', { commands: [cmd('test', true, 999999)] }),
    );

    const { insights } = runAll(facts, ['s1']);
    assert.equal(ofKind(insights, 'gate-slow').length, 0, '样本不足时必须一条都不给');
  });

  it('超过 p90 × 1.5 时命中，且证据带 p90 与本次耗时', () => {
    const facts = emptyFacts();
    // 8 次历史：1..8 秒 → p90 取最近秩，落在 8000ms 左右
    for (let i = 1; i <= 8; i += 1) {
      facts.gateRuns.push(
        run('s1', `2026-12-01T00:00:0${i}.000Z`, {
          commands: [cmd('npm test', true, i * 1000)],
        }),
      );
    }
    // 一次极慢
    facts.gateRuns.push(
      run('s1', '2026-12-01T00:00:20.000Z', { commands: [cmd('npm test', true, 40000)] }),
    );

    const { insights } = runAll(facts, ['s1']);
    const hits = ofKind(insights, 'gate-slow');
    assert.equal(hits.length, 1, '一次极慢应当恰好命中一条');
    assertEvidenceComplete(hits[0]);
    assert.equal(hits[0].sliceId, 's1');
    assert.equal(hits[0].target, 'pending-hint');
    assert.match(hits[0].title, /npm test/, '标题必须点名是哪条命令');
    assert.ok(
      hits[0].evidence[0].sample.some((s) => s.includes('p90')),
      '证据必须报出该命令的 p90 —— 没有基线就无从复核',
    );
  });

  it('正好等于阈值（p90 × 1.5）时不命中 —— 边界是严格大于', () => {
    const facts = emptyFacts();
    // 造一组 p90 可预期的历史：全部 1000ms，共 8 次
    for (let i = 1; i <= 8; i += 1) {
      facts.gateRuns.push(
        run('s1', `2026-12-01T00:00:0${i}.000Z`, { commands: [cmd('consist', true, 1000)] }),
      );
    }
    // p90 = 1000 → 阈值 = 1500；正好 1500 不该命中
    facts.gateRuns.push(
      run('s1', '2026-12-01T00:00:20.000Z', {
        commands: [cmd('consist', true, 1000 * GATE_SLOW_P90_FACTOR)],
      }),
    );

    const { insights } = runAll(facts, ['s1']);
    assert.equal(ofKind(insights, 'gate-slow').length, 0, '正好等于阈值不算「超过」');
  });

  it('基线用**全量**历史算 —— scope 只选一片时仍然判得出来', () => {
    // 病灶：若基线只从 scope 内取，单片 scope 的样本必然 < 5，永不判定。
    const facts = emptyFacts();
    for (let i = 1; i <= 8; i += 1) {
      facts.gateRuns.push(
        run('other', `2026-12-01T00:00:0${i}.000Z`, { commands: [cmd('npm test', true, 1000)] }),
      );
    }
    facts.gateRuns.push(
      run('s1', '2026-12-01T00:00:20.000Z', { commands: [cmd('npm test', true, 30000)] }),
    );

    // scope 只有 s1 —— 片内历史样本是 0
    const { insights } = runAll(facts, ['s1']);
    const hits = ofKind(insights, 'gate-slow');
    assert.equal(hits.length, 1, '基线必须跨切片取 —— 否则单片 scope 永远判不出');
    assert.equal(hits[0].sliceId, 's1', '证据只能来自 scope 内的切片');
  });

  it('基线切片只提供 p90，绝不被报成「有问题的切片」', () => {
    // 与上一条互补：基线用的是 scope 外的事实，但**判定对象**永远只有 scope 内的。
    // 少了这条，修「基线用全量」时容易顺手把「证据选择」也放宽成全量 ——
    // 那样每份报告都会指着别人的切片说话。
    const facts = emptyFacts();
    // 20 次常态样本：p90 稳稳落在 1000（21 条里第 19 名），
    // 这样后面两条异常都能被自己的基线判出来 —— 差值来自「谁在 scope 内」。
    for (let i = 1; i <= 20; i += 1) {
      facts.gateRuns.push(
        run('other', `2026-12-01T00:00:${String(i).padStart(2, '0')}.000Z`, {
          commands: [cmd('npm test', true, 1000)],
        }),
      );
    }
    // scope 内的 s1 慢一次 → 必须报
    facts.gateRuns.push(
      run('s1', '2026-12-01T01:00:00.000Z', { commands: [cmd('npm test', true, 30000)] }),
    );
    // scope 外的 `other` 也慢一次 → 同样超阈值，但它不在 scope 内，不许出现在结论里
    facts.gateRuns.push(
      run('other', '2026-12-01T01:00:01.000Z', { commands: [cmd('npm test', true, 90000)] }),
    );

    const { insights } = runAll(facts, ['s1']);
    const hits = ofKind(insights, 'gate-slow');
    assert.deepEqual(
      [...new Set(hits.map((i) => i.sliceId))],
      ['s1'],
      'scope 外的切片只用来算基线，不许被指认',
    );
  });

  it('durationMs 为 null 的命令不参与判定（坏数据不该被当成「特别快」）', () => {
    const facts = emptyFacts();
    for (let i = 1; i <= 8; i += 1) {
      facts.gateRuns.push(
        run('s1', `2026-12-01T00:00:0${i}.000Z`, { commands: [cmd('x', true, 1000)] }),
      );
    }
    facts.gateRuns.push(
      run('s1', '2026-12-01T00:00:20.000Z', { commands: [cmd('x', true, null)] }),
    );

    const { insights } = runAll(facts, ['s1']);
    assert.equal(ofKind(insights, 'gate-slow').length, 0);
  });
});

// ─── 判据 2：gate-flaky ───────────────────────────────────────────────

describe('判据 gate-flaky（同一运行代内翻转 ≥2 次）', () => {
  it('同一运行代内 过→败→过 翻转 2 次 → 命中', () => {
    const facts = emptyFacts();
    facts.gateRuns.push(
      run('s1', '2026-12-01T00:00:01.000Z', { runGeneration: 1, commands: [cmd('t', true)] }),
      run('s1', '2026-12-01T00:00:02.000Z', { runGeneration: 1, commands: [cmd('t', false)] }),
      run('s1', '2026-12-01T00:00:03.000Z', { runGeneration: 1, commands: [cmd('t', true)] }),
    );

    const { insights } = runAll(facts, ['s1']);
    const hits = ofKind(insights, 'gate-flaky');
    assert.equal(hits.length, 1);
    assertEvidenceComplete(hits[0]);
    assert.equal(hits[0].evidence[0].count, GATE_FLAKY_MIN_FLIPS);
  });

  it('跨运行代的 过→败 是正常返工，不算抖动', () => {
    const facts = emptyFacts();
    facts.gateRuns.push(
      run('s1', '2026-12-01T00:00:01.000Z', { runGeneration: 1, commands: [cmd('t', true)] }),
      run('s1', '2026-12-01T00:00:02.000Z', { runGeneration: 2, commands: [cmd('t', false)] }),
    );

    const { insights } = runAll(facts, ['s1']);
    assert.equal(ofKind(insights, 'gate-flaky').length, 0, '不同代之间的结论变化是返工，不是抖动');
  });

  it('只翻转 1 次不命中 —— 一次翻转等价于「改完再跑」', () => {
    const facts = emptyFacts();
    facts.gateRuns.push(
      run('s1', '2026-12-01T00:00:01.000Z', { runGeneration: 1, commands: [cmd('t', true)] }),
      run('s1', '2026-12-01T00:00:02.000Z', { runGeneration: 1, commands: [cmd('t', false)] }),
    );

    const { insights } = runAll(facts, ['s1']);
    assert.equal(ofKind(insights, 'gate-flaky').length, 0);
  });
});

// ─── 判据 3：retry-wasted ─────────────────────────────────────────────

describe('判据 retry-wasted（相邻失败门禁的失败用例名集合完全相同）', () => {
  it('连续两次失败、失败用例名完全相同 → 命中', () => {
    const facts = emptyFacts();
    facts.gateRuns.push(
      run('s1', '2026-12-01T00:00:01.000Z', {
        passed: false,
        commands: [cmd('npm test', false, 1000, ['a.test.ts > x'])],
      }),
      run('s1', '2026-12-01T00:00:02.000Z', {
        passed: false,
        commands: [cmd('npm test', false, 1000, ['a.test.ts > x'])],
      }),
    );

    const { insights } = runAll(facts, ['s1']);
    const hits = ofKind(insights, 'retry-wasted');
    assert.equal(hits.length, 1);
    assertEvidenceComplete(hits[0]);
    // ADR-175 §4：`retry-wasted` → T1 / T3（这里给 T3 待办提示）
    assert.equal(hits[0].target, 'pending-hint');
    assert.ok(hits[0].evidence[0].sample.includes('a.test.ts > x'), '证据必须点名失败用例');
  });

  it('两次失败但用例名不同 → 不命中（那是真在查，不是白重试）', () => {
    const facts = emptyFacts();
    facts.gateRuns.push(
      run('s1', '2026-12-01T00:00:01.000Z', {
        passed: false,
        commands: [cmd('npm test', false, 1000, ['a.test.ts > x'])],
      }),
      run('s1', '2026-12-01T00:00:02.000Z', {
        passed: false,
        commands: [cmd('npm test', false, 1000, ['b.test.ts > y'])],
      }),
    );

    const { insights } = runAll(facts, ['s1']);
    assert.equal(ofKind(insights, 'retry-wasted').length, 0);
  });

  it('失败但没有结构化失败清单 → **不命中**，且输出 advisory 说「测不出」', () => {
    // 这是 ADR-175 §4.2 的执行记录：本仓 57 次失败门禁里 52 次没有清单。
    // 把它当成「没有浪费」就是静默丢事实。
    const facts = emptyFacts();
    facts.gateRuns.push(
      run('s1', '2026-12-01T00:00:01.000Z', {
        passed: false,
        commands: [cmd('npm test', false, 1000, [])],
      }),
      run('s1', '2026-12-01T00:00:02.000Z', {
        passed: false,
        commands: [cmd('npm test', false, 1000, [])],
      }),
    );

    const { insights, advisories } = runAll(facts, ['s1']);
    assert.equal(ofKind(insights, 'retry-wasted').length, 0, '测不出时不许给建议');
    assert.equal(advisories.length, 1, '必须明确说「测不出」');
    assert.match(advisories[0], /没有结构化失败清单/, 'advisory 要指出缺的是什么');
    assert.match(advisories[0], /不是「没有浪费」/, 'advisory 要防止被读成「没问题」');
  });

  it('中间夹着一次通过 → 连击断开，不命中', () => {
    const facts = emptyFacts();
    facts.gateRuns.push(
      run('s1', '2026-12-01T00:00:01.000Z', {
        passed: false,
        commands: [cmd('npm test', false, 1000, ['a'])],
      }),
      run('s1', '2026-12-01T00:00:02.000Z', {
        passed: true,
        commands: [cmd('npm test', true, 1000)],
      }),
      run('s1', '2026-12-01T00:00:03.000Z', {
        passed: false,
        commands: [cmd('npm test', false, 1000, ['a'])],
      }),
    );

    const { insights } = runAll(facts, ['s1']);
    assert.equal(ofKind(insights, 'retry-wasted').length, 0, '中间通过了就不是「连续失败」');
  });
});

// ─── 判据 4：repeat-question ──────────────────────────────────────────

describe('判据 repeat-question（同片同类停机 ≥2 次）', () => {
  it('同类停机达到阈值 → 命中', () => {
    const facts = emptyFacts();
    for (let i = 0; i < REPEAT_MIN_STALLS; i += 1) {
      facts.stalls.push({
        sliceId: 's1',
        ts: `2026-12-01T00:00:0${i}.000Z`,
        stallClass: 'need_clarify',
      });
    }

    const { insights } = runAll(facts, ['s1']);
    const hits = ofKind(insights, 'repeat-question');
    assert.equal(hits.length, 1);
    assertEvidenceComplete(hits[0]);
    assert.equal(hits[0].target, 'spec-fragment');
    assert.match(hits[0].title, /need_clarify/);
  });

  it('不同类的停机各一次 → 不命中（不是「反复卡在同一处」）', () => {
    const facts = emptyFacts();
    facts.stalls.push(
      { sliceId: 's1', ts: '2026-12-01T00:00:01.000Z', stallClass: 'need_clarify' },
      { sliceId: 's1', ts: '2026-12-01T00:00:02.000Z', stallClass: 'budget_exhausted' },
    );

    const { insights } = runAll(facts, ['s1']);
    assert.equal(ofKind(insights, 'repeat-question').length, 0);
  });

  it('低于阈值（只 1 次）不命中', () => {
    const facts = emptyFacts();
    facts.stalls.push({
      sliceId: 's1',
      ts: '2026-12-01T00:00:01.000Z',
      stallClass: 'need_clarify',
    });

    const { insights } = runAll(facts, ['s1']);
    assert.equal(ofKind(insights, 'repeat-question').length, 0);
  });
});

// ─── 判据 5：review-loop ──────────────────────────────────────────────

describe('判据 review-loop（同片被退回 ≥2 次）', () => {
  it('退回达到阈值 → 命中', () => {
    const facts = emptyFacts();
    for (let i = 0; i < REVIEW_MIN_ROUNDS; i += 1) {
      facts.signLoops.push({
        sliceId: 's1',
        ts: `2026-12-01T00:00:0${i}.000Z`,
        type: i === 0 ? 'sign.revised' : 'sign.returned',
      });
    }

    const { insights } = runAll(facts, ['s1']);
    const hits = ofKind(insights, 'review-loop');
    assert.equal(hits.length, 1);
    assertEvidenceComplete(hits[0]);
    assert.equal(hits[0].evidence[0].source, 'sign.revised + sign.returned');
  });

  it('只退回 1 次不命中', () => {
    const facts = emptyFacts();
    facts.signLoops.push({ sliceId: 's1', ts: '2026-12-01T00:00:01.000Z', type: 'sign.revised' });

    const { insights } = runAll(facts, ['s1']);
    assert.equal(ofKind(insights, 'review-loop').length, 0);
  });
});

// ─── 判据 6：churn-writeset ───────────────────────────────────────────

describe('判据 churn-writeset（同一路径被反复写）', () => {
  it('达到阈值 → 命中', () => {
    const facts = emptyFacts();
    for (let i = 0; i < CHURN_MIN_WRITES; i += 1) {
      facts.writes.push({
        sliceId: 's1',
        ts: `2026-12-01T00:00:0${i}.000Z`,
        path: 'src/a.ts',
      });
    }

    const { insights } = runAll(facts, ['s1']);
    const hits = ofKind(insights, 'churn-writeset');
    assert.equal(hits.length, 1);
    assertEvidenceComplete(hits[0]);
    assert.equal(hits[0].target, 'plan-note');
    assert.match(hits[0].title, /src\/a\.ts/);
  });

  it('低于阈值（阈值 - 1 次）不命中', () => {
    const facts = emptyFacts();
    for (let i = 0; i < CHURN_MIN_WRITES - 1; i += 1) {
      facts.writes.push({ sliceId: 's1', ts: `2026-12-01T00:00:0${i}.000Z`, path: 'src/a.ts' });
    }

    const { insights } = runAll(facts, ['s1']);
    assert.equal(ofKind(insights, 'churn-writeset').length, 0);
  });

  it('多个路径各被写几次、总和超阈值但单路径不够 → 不命中', () => {
    const facts = emptyFacts();
    for (let i = 0; i < 4; i += 1) {
      facts.writes.push({ sliceId: 's1', ts: `2026-12-01T00:00:0${i}.000Z`, path: 'src/a.ts' });
      facts.writes.push({ sliceId: 's1', ts: `2026-12-01T00:00:05.000Z`, path: 'src/b.ts' });
    }

    const { insights } = runAll(facts, ['s1']);
    assert.equal(
      ofKind(insights, 'churn-writeset').length,
      0,
      '判的是「同一路径」，不是「同一片」',
    );
  });
});

// ─── 判据 7：scope-creep ──────────────────────────────────────────────

describe('判据 scope-creep（越界写入）', () => {
  it('有越界记录时命中，且证据点名越界路径', () => {
    const facts = emptyFacts();
    facts.violations.push({
      sliceId: 's1',
      ts: '2026-12-01T00:00:01.000Z',
      paths: ['src/x.ts', 'src/y.ts'],
    });

    const { insights } = runAll(facts, ['s1']);
    const hits = ofKind(insights, 'scope-creep');
    assert.equal(hits.length, 1);
    assertEvidenceComplete(hits[0]);
    assert.deepEqual(hits[0].evidence[0].sample, ['src/x.ts', 'src/y.ts']);
    assert.match(hits[0].title, /2 条越界写入/);
  });

  it('没有越界记录时不命中', () => {
    const facts = emptyFacts();
    const { insights } = runAll(facts, ['s1']);
    assert.equal(ofKind(insights, 'scope-creep').length, 0);
  });
});

// ─── 判据 8：unverified-acceptance ────────────────────────────────────

describe('判据 unverified-acceptance（门禁过了但验收没跑）', () => {
  function passedRun(sliceId: string, acceptanceStatus: string | null): GateRun {
    return run(sliceId, '2026-12-01T00:00:01.000Z', {
      passed: true,
      commands: [cmd('npm test', true, 100)],
      acceptanceStatus,
    });
  }

  it('盘上有验收目录 + 门禁过了 + 验收没跑 → 命中', () => {
    const facts = emptyFacts();
    facts.gateRuns.push(passedRun('s1', null));
    const side = new Map<string, SliceSideFacts>([
      ['s1', { hasAcceptanceDir: true, state: 'frozen' }],
    ]);

    const { insights } = runAll(facts, ['s1'], side);
    const hits = ofKind(insights, 'unverified-acceptance');
    assert.equal(hits.length, 1);
    assertEvidenceComplete(hits[0]);
    // ADR-175 §4：`unverified-acceptance` → T2（规格片段）
    assert.equal(hits[0].target, 'spec-fragment');
  });

  it('**盘上没有验收目录** → 不命中（实测校准：不叠加会命中 58 片噪声）', () => {
    const facts = emptyFacts();
    facts.gateRuns.push(passedRun('s1', null));
    const side = new Map<string, SliceSideFacts>([
      ['s1', { hasAcceptanceDir: false, state: 'frozen' }],
    ]);

    const { insights } = runAll(facts, ['s1'], side);
    assert.equal(ofKind(insights, 'unverified-acceptance').length, 0);
  });

  it('验收确实跑过（passed）→ 不命中', () => {
    const facts = emptyFacts();
    facts.gateRuns.push(passedRun('s1', 'passed'));
    const side = new Map<string, SliceSideFacts>([
      ['s1', { hasAcceptanceDir: true, state: 'frozen' }],
    ]);

    const { insights } = runAll(facts, ['s1'], side);
    assert.equal(ofKind(insights, 'unverified-acceptance').length, 0);
  });

  it('门禁里跑了名字含 acceptance 的命令且通过 → 不命中（ADR-033 回退口径）', () => {
    const facts = emptyFacts();
    facts.gateRuns.push(
      run('s1', '2026-12-01T00:00:01.000Z', {
        passed: true,
        commands: [cmd('node --test tests/acceptance/s1', true, 100)],
        acceptanceStatus: null,
        acceptanceRanViaCommand: true,
      }),
    );
    const side = new Map<string, SliceSideFacts>([
      ['s1', { hasAcceptanceDir: true, state: 'frozen' }],
    ]);

    const { insights } = runAll(facts, ['s1'], side);
    assert.equal(ofKind(insights, 'unverified-acceptance').length, 0);
  });

  it('切片已 completed / abandoned → 不命中（那是历史，报出来只是让人白翻）', () => {
    for (const state of ['completed', 'abandoned']) {
      const facts = emptyFacts();
      facts.gateRuns.push(passedRun('s1', null));
      const side = new Map<string, SliceSideFacts>([['s1', { hasAcceptanceDir: true, state }]]);
      const { insights } = runAll(facts, ['s1'], side);
      assert.equal(
        ofKind(insights, 'unverified-acceptance').length,
        0,
        `状态 ${state} 不该报「还能改」类建议`,
      );
    }
  });

  it('门禁没过 → 不命中', () => {
    const facts = emptyFacts();
    facts.gateRuns.push(
      run('s1', '2026-12-01T00:00:01.000Z', {
        passed: false,
        commands: [cmd('npm test', false, 100, ['x'])],
      }),
    );
    const side = new Map<string, SliceSideFacts>([
      ['s1', { hasAcceptanceDir: true, state: 'frozen' }],
    ]);

    const { insights } = runAll(facts, ['s1'], side);
    assert.equal(ofKind(insights, 'unverified-acceptance').length, 0);
  });
});

// ─── 总纪律：空报告合法 + 确定性 ──────────────────────────────────────

describe('空报告与确定性', () => {
  it('什么都没发生时不凑数 —— 空报告是合法结果', () => {
    const { insights, advisories } = runAll(emptyFacts(), []);
    assert.deepEqual(insights, []);
    assert.deepEqual(advisories, []);
  });

  it('同样输入跑两次，结果逐字节相同（D3 / 验收标准 1）', () => {
    const facts = emptyFacts();
    // 造一份同时命中 4 类判据的事实
    for (let i = 0; i < 8; i += 1) {
      facts.gateRuns.push(
        run('s1', `2026-12-01T00:00:0${i}.000Z`, { commands: [cmd('npm test', true, 1000)] }),
      );
    }
    facts.gateRuns.push(
      run('s1', '2026-12-01T00:00:99.000Z', { commands: [cmd('npm test', true, 60000)] }),
    );
    facts.stalls.push(
      { sliceId: 's1', ts: '2026-12-01T00:00:01.000Z', stallClass: 'need_clarify' },
      { sliceId: 's1', ts: '2026-12-01T00:00:02.000Z', stallClass: 'need_clarify' },
    );
    for (let i = 0; i < 5; i += 1) {
      facts.writes.push({ sliceId: 's1', ts: `2026-12-01T00:00:0${i}.000Z`, path: 'src/a.ts' });
    }
    const side = new Map<string, SliceSideFacts>([
      ['s1', { hasAcceptanceDir: true, state: 'frozen' }],
    ]);

    const a = runAll(facts, ['s1'], side);
    const b = runAll(facts, ['s1'], side);
    assert.equal(JSON.stringify(a), JSON.stringify(b), '同样输入必须逐字节同输出');
    assert.ok(a.insights.length >= 3, '这份事实应当命中多类判据（用于验排序稳定）');
  });

  it('建议按 kind 固定顺序再按 id 排序 —— 保证逐字节可比', () => {
    const facts = emptyFacts();
    facts.stalls.push(
      { sliceId: 's1', ts: '2026-12-01T00:00:01.000Z', stallClass: 'a' },
      { sliceId: 's1', ts: '2026-12-01T00:00:02.000Z', stallClass: 'a' },
    );
    facts.violations.push({ sliceId: 's1', ts: '2026-12-01T00:00:03.000Z', paths: ['zz'] });

    const { insights } = runAll(facts, ['s1']);
    const kinds = insights.map((i) => i.kind);
    const expectedOrder = ['repeat-question', 'scope-creep'];
    assert.deepEqual(
      kinds.filter((k) => expectedOrder.includes(k)),
      expectedOrder,
      'repeat-question 必须排在 scope-creep 之前（固定顺序表）',
    );
  });

  it('id 稳定 —— 同一判据同一键永远得到同一个 id', () => {
    assert.equal(insightId('gate-slow', 'a|b|1'), insightId('gate-slow', 'a|b|1'));
    assert.notEqual(insightId('gate-slow', 'a|b|1'), insightId('gate-slow', 'a|b|2'));
    assert.match(insightId('gate-slow', 'x'), /^ins-[0-9a-f]{12}$/);
  });

  it('scope 外的切片不产出建议（过滤在选证据那一层）', () => {
    const facts = emptyFacts();
    facts.stalls.push(
      { sliceId: 'other', ts: '2026-12-01T00:00:01.000Z', stallClass: 'a' },
      { sliceId: 'other', ts: '2026-12-01T00:00:02.000Z', stallClass: 'a' },
    );

    const { insights } = runAll(facts, ['s1']);
    assert.equal(insights.length, 0, 'scope 外的事实不该进这份报告');
  });
});
