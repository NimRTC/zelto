// ADR-174 §2.2–§2.7：阶段编排吞吐 —— 纯逻辑与接线
//
// 本切片把「准备串行、agent 全开、门禁集中、失败整批 skip、冲突整批 abort、
// 亲和硬串行、几十个定时器」这些吞吐瓶颈一次收口。这里守的是**可判定的**部分：
//   1. 下游闭包（C3 纯图运算）—— 阶段失败只跳过失败片的下游闭包
//   2. 计数信号量 —— `maxConcurrency` 并发上限（排队等许可）
//   3. 共享轮询枢纽 —— 轮询合并成单一 tick
//   4. 亲和收窄 —— 同组写集不相交仍并行，重叠才串行（配置可退回旧行为）
//   5. 阶段配置解析 —— `maxConcurrency` / `affinityStrictSerial`
//   6. 接线断言（源码，d66 同款）—— 冲突不再整批 abort、失败只跳闭包

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { readPhaseConfig } from '../src/core/parallel/config.js';
import { downstreamClosure } from '../src/core/parallel/downstream.js';
import { PollHub } from '../src/core/parallel/poll-hub.js';
import { Semaphore } from '../src/core/parallel/semaphore.js';
import { splitPhaseByAffinity } from '../src/core/sched/batch.js';

/** 在临时「仓库根」里跑（有 `.git` 目录才能让 resolveRepoRoot 认它）。 */
async function inTempRepo(fn: (root: string) => void | Promise<void>): Promise<void> {
  const prev = process.cwd();
  const tmp = mkdtempSync(join(tmpdir(), 'zelto-adr174-'));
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

function deps(m: Record<string, string[]>): Map<string, string[]> {
  return new Map(Object.entries(m));
}

describe('downstreamClosure — 失败只跳下游闭包（ADR-174 §2.4）', () => {
  it('链式 A → B → C：失败 A 跳过 B、C', () => {
    const closure = downstreamClosure(deps({ b: ['a'], c: ['b'] }), ['a']);
    assert.deepEqual([...closure].sort(), ['b', 'c']);
  });

  it('失败片本身不进闭包', () => {
    const closure = downstreamClosure(deps({ b: ['a'], c: ['b'] }), ['a', 'c']);
    assert.deepEqual([...closure].sort(), ['b']);
  });

  it('无关分支继续跑：失败 A 不跳过 D', () => {
    const closure = downstreamClosure(deps({ b: ['a'], d: ['x'] }), ['a']);
    assert.deepEqual([...closure].sort(), ['b']);
  });

  it('菱形依赖：汇流处的片只算一次', () => {
    const closure = downstreamClosure(deps({ b: ['a'], c: ['a'], d: ['b', 'c'] }), ['a']);
    assert.deepEqual([...closure].sort(), ['b', 'c', 'd']);
  });

  it('空失败集 → 空闭包', () => {
    assert.equal(downstreamClosure(deps({ b: ['a'] }), []).size, 0);
  });

  it('闭包里的片不越过依赖图边界（只跳图内可达的下游）', () => {
    const closure = downstreamClosure(deps({ b: ['a'], c: ['b'], x: ['y'] }), ['a']);
    assert.ok(!closure.has('x'));
  });
});

describe('Semaphore — 并发上限（ADR-174 §2.3）', () => {
  it('最多 N 个同时持有许可，其余排队', async () => {
    const sem = new Semaphore(2);
    let current = 0;
    let peak = 0;
    const work = async (): Promise<void> => {
      await sem.acquire();
      current += 1;
      peak = Math.max(peak, current);
      await new Promise((r) => setTimeout(r, 15));
      current -= 1;
      sem.release();
    };
    await Promise.all([0, 1, 2, 3].map(() => work()));
    assert.equal(peak, 2, '4 片抢 2 个许可，同时最多 2 片在跑');
  });

  it('release 把许可直接交给等待者（不空转一轮）', async () => {
    const sem = new Semaphore(1);
    await sem.acquire();
    let acquired = false;
    const waiting = sem.acquire().then(() => {
      acquired = true;
    });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(acquired, false, '许可未释放，第二片还在等');
    sem.release();
    await waiting;
    assert.equal(acquired, true, '释放后等待者立即拿到许可');
  });

  it('Infinity = 不设限：acquire 立即放行', async () => {
    const sem = new Semaphore(Infinity);
    let current = 0;
    let peak = 0;
    const work = async (): Promise<void> => {
      await sem.acquire();
      current += 1;
      peak = Math.max(peak, current);
      await new Promise((r) => setTimeout(r, 10));
      current -= 1;
      sem.release();
    };
    await Promise.all([0, 1, 2, 3, 4].map(() => work()));
    assert.equal(peak, 5, '不限并发时 5 片同时持有许可');
  });
});

describe('PollHub — 轮询合并成单一 tick（ADR-174 §2.7）', () => {
  it('第一个订阅者启动、最后一个退订停止', () => {
    const hub = new PollHub(1000);
    assert.equal(hub.listenerCount, 0);
    const unsub = hub.subscribe(() => {});
    assert.equal(hub.listenerCount, 1);
    unsub();
    assert.equal(hub.listenerCount, 0);
  });

  it('tick 按间隔派发给全部订阅者', async () => {
    const hub = new PollHub(20);
    let a = 0;
    let b = 0;
    hub.subscribe(() => {
      a += 1;
    });
    hub.subscribe(() => {
      b += 1;
    });
    await new Promise((r) => setTimeout(r, 70));
    assert.ok(a >= 2, `订阅者 A 该被 tick 至少两次（实际 ${a}）`);
    assert.ok(b >= 2, `订阅者 B 该被 tick 至少两次（实际 ${b}）`);
    hub.stop();
  });
});

describe('splitPhaseByAffinity — 亲和收窄（ADR-174 §2.6）', () => {
  const groups = new Map<string, string | null>([
    ['a', 'g1'],
    ['b', 'g1'],
    ['d', null],
  ]);

  // 收窄判据显式固定为契约层 —— 测的是「收窄逻辑」本身，
  // 不是 judge 模式的解析（后者是 ADR-157 的地盘，已有单独测试）。
  const judgeMode = 'contract-layer' as const;

  it('同组写集不相交 → 仍并行（同一轮）', () => {
    const rounds = splitPhaseByAffinity(['a', 'b', 'd'], groups, {
      writesBySlice: new Map([
        ['a', ['src/a.ts']],
        ['b', ['src/b.ts']],
        ['d', ['docs/d.md']],
      ]),
      judgeMode,
    });
    assert.equal(rounds.length, 1, '写集不相交的组内成员不该被串行化');
    assert.deepEqual(rounds[0].sort(), ['a', 'b', 'd']);
  });

  it('同组写集重叠（契约层）→ 分轮串行', () => {
    const rounds = splitPhaseByAffinity(['a', 'b'], groups, {
      writesBySlice: new Map([
        ['a', ['src/core/types.ts']],
        ['b', ['src/core/types.ts']],
      ]),
      judgeMode,
    });
    assert.equal(rounds.length, 2, '契约层重叠的组内成员必须串行');
  });

  it('同组写集仅普通代码路径重叠（deferred）→ 仍并行', () => {
    // ADR-157：普通代码路径的重叠由合并期 merge-tree 实测兜底，
    // 调度期放行 —— 与阶段规划（planExecutionPhases）同一判据。
    const rounds = splitPhaseByAffinity(['a', 'b'], groups, {
      writesBySlice: new Map([
        ['a', ['src/shared.ts']],
        ['b', ['src/shared.ts']],
      ]),
      judgeMode,
    });
    assert.equal(rounds.length, 1, 'deferred 重叠不该被亲和收窄串行化');
  });

  it('软重叠（共享只追加文档）也算要串行', () => {
    const rounds = splitPhaseByAffinity(['a', 'b'], groups, {
      writesBySlice: new Map([
        ['a', ['src/a.ts', 'CHANGELOG.md']],
        ['b', ['src/b.ts', 'CHANGELOG.md']],
      ]),
      judgeMode,
    });
    assert.equal(rounds.length, 2, 'soft 重叠同样收窄为串行（fail closed）');
  });

  it('strictSerial: true 退回旧的整组串行', () => {
    const rounds = splitPhaseByAffinity(['a', 'b', 'd'], groups, {
      writesBySlice: new Map([
        ['a', ['src/a.ts']],
        ['b', ['src/b.ts']],
        ['d', ['docs/d.md']],
      ]),
      strictSerial: true,
      judgeMode,
    });
    assert.equal(rounds.length, 2, '整组串行：组内每片独占一轮');
    assert.deepEqual(rounds[0].sort(), ['a', 'd']);
    assert.deepEqual(rounds[1], ['b']);
  });

  it('没传写集数据 → 保守整组串行（与旧行为一致）', () => {
    const rounds = splitPhaseByAffinity(['a', 'b', 'd'], groups);
    assert.equal(rounds.length, 2, '缺写集数据时不许猜并行');
    assert.deepEqual(rounds[0].sort(), ['a', 'd']);
    assert.deepEqual(rounds[1], ['b']);
  });
});

describe('readPhaseConfig — 阶段编排配置（ADR-174 §2.3 / §2.6）', () => {
  it('读不到配置 → 默认（不限并发 / 亲和收窄）', async () => {
    await inTempRepo(() => {
      const cfg = readPhaseConfig();
      assert.equal(cfg.maxConcurrency, Infinity);
      assert.equal(cfg.affinityStrictSerial, false);
    });
  });

  it('maxConcurrency 与 affinityStrictSerial 解析', async () => {
    await inTempRepo((root) => {
      mkdirSync(join(root, '.zelto'));
      writeFileSync(
        join(root, '.zelto', 'config.yaml'),
        'project: x\nmaxConcurrency: 3\naffinityStrictSerial: true\n',
        'utf-8',
      );
      const cfg = readPhaseConfig();
      assert.equal(cfg.maxConcurrency, 3);
      assert.equal(cfg.affinityStrictSerial, true);
    });
  });

  it('非法值忽略 → 默认', async () => {
    await inTempRepo((root) => {
      mkdirSync(join(root, '.zelto'));
      writeFileSync(
        join(root, '.zelto', 'config.yaml'),
        'maxConcurrency: 0\nmaxConcurrency: -1\naffinityStrictSerial: maybe\n',
        'utf-8',
      );
      const cfg = readPhaseConfig();
      assert.equal(cfg.maxConcurrency, Infinity);
      assert.equal(cfg.affinityStrictSerial, false);
    });
  });
});

describe('parallel-executor 接线（源码断言，d66 同款）', () => {
  const source = readFileSync(
    join(process.cwd(), 'src', 'cli', 'commands', 'parallel-executor.ts'),
    'utf-8',
  );

  it('准入冲突不再整批 abort（ADR-174 §2.5）', () => {
    assert.match(source, /console\.warn\(\s*`\s*⚠️\s*Write-set overlap/);
    assert.match(source, /已由执行计划降级，不再整批 abort/);
    assert.doesNotMatch(
      source,
      /checkConflicts\([\s\S]{0,200}?\);\s*\n[\s\S]{0,120}?return\s+{[\s\S]{0,200}?aborted:\s*true/,
    );
  });

  it('并发上限：排队状态 + 信号量（ADR-174 §2.3）', () => {
    assert.match(source, /readPhaseConfig\(\)\.maxConcurrency/);
    assert.match(source, /new Semaphore\(maxConcurrency\)/);
    assert.match(source, /st\.status = 'queued'/);
    assert.match(source, /排队/);
  });

  it('失败只跳下游闭包（ADR-174 §2.4）', () => {
    assert.match(source, /const deps = options\.deps;/);
    assert.match(source, /downstreamClosure\(deps, failedIds\)/);
  });

  it('轮询合并成单一枢纽（ADR-174 §2.7）', () => {
    assert.match(source, /new PollHub\(1000\)/);
    assert.match(source, /pollHub\.subscribe\(/);
    assert.match(source, /pollHub,/);
  });
});

describe('execution-plan 接线（源码断言，ADR-174 §2.6 亲和收窄）', () => {
  const source = readFileSync(
    join(process.cwd(), 'src', 'cli', 'commands', 'execution-plan.ts'),
    'utf-8',
  );

  it('把写集与亲和开关传给 splitPhaseByAffinity', () => {
    assert.match(source, /readPhaseConfig\(\)/);
    assert.match(source, /splitPhaseByAffinity\(phase, affinityPlan\.groups, \{/);
    assert.match(source, /writesBySlice/);
    assert.match(source, /strictSerial: phaseConfig\.affinityStrictSerial/);
  });

  it('亲和组说明改成「写集重叠才串行」', () => {
    assert.match(source, /组内写集重叠才串行/);
  });
});
