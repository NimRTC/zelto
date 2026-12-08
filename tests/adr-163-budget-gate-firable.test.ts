// ADR-163 回归测试 —— 预算闸门：**造得出**才算有
//
// ADR-163 的三条缺陷（实测发现，ZD-068 登记里说的是「未实测」，实际更严重）：
//
//   ① 空闸门静默通过 —— 造闸门查两条（上限有限 + 适配器有 getLiveUsage），
//      诊断查四条（再加 pricing / streamJson）。两套判据 →
//      shell + streamJson:true + 缺 pricing → 闸门**造得出来**（非 null）
//      → 不告警（告警条件是 `!budgetGuard`）
//      → 但每次 check() 都是 `unknown` → **永不开火**。
//      「一个永远开不了火的闸门，在报告里长得像一个正常的闸门。」
//
//   ② 叫停的那一轮花费**不落账** —— 被拦下后直接 return，
//      绕过了 `settleRunCost`（写 `budget.spent` 的唯一入口）
//      → `BudgetCollector.getSpent` 只读 `budget.spent` → 账本上记为 0。
//
//   ③ 重试轮次守卫**静默失效** —— 守卫在重试循环外构造，闭包捕获旧 sessionId；
//      重试换会话 → getLiveUsage 返回 null → unknown → 不判定超支。
//      而重试正是超支最典型的场景。
//
// 本测试钉住这三条 + ADR-163 决策 10（定价档漏写单价不静默按 0 算）。

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import {
  createRuntimeBudgetGuard,
  diagnoseRuntimeBudgetGate,
} from '../src/cli/commands/run-support.js';
import { parseConfigYaml, resolvePricePerKToken } from '../src/cli/commands/shared.js';
import type { AdapterUsage, ExecutorAdapter } from '../src/core/ports/executor.js';

// ─── 测试替身 ───────────────────────────────────────────────────────────

/** 能报运行中用量、且金额由测试控制的适配器。 */
function usageAdapter(opts: {
  costUsd: number | null;
  hasGetLiveUsage?: boolean;
}): ExecutorAdapter {
  return {
    name: 'test-adapter',
    async start() {
      return { sessionId: 's1' };
    },
    async stop() {},
    async waitForExit() {
      return 0;
    },
    async getOutput() {
      return '';
    },
    ...(opts.hasGetLiveUsage === false
      ? {}
      : {
          getLiveUsage(_sessionId: string): AdapterUsage | null {
            if (opts.costUsd === null) return null;
            return { costUsd: opts.costUsd };
          },
        }),
  } as unknown as ExecutorAdapter;
}

/** 记录被调用过的 sessionId —— 用来验「守卫读的是当前会话」。 */
function trackingAdapter(costUsd: number): ExecutorAdapter & { seen: string[] } {
  const seen: string[] = [];
  const adapter = {
    name: 'test-adapter',
    seen,
    async start() {
      return { sessionId: 's1' };
    },
    async stop() {},
    async waitForExit() {
      return 0;
    },
    getLiveUsage(sessionId: string): AdapterUsage | null {
      seen.push(sessionId);
      return { costUsd };
    },
  } as unknown as ExecutorAdapter & { seen: string[] };
  return adapter;
}

// ─── 决策 1/2/3：造闸门与诊断闸门用同一个判据 ─────────────────────────

describe('ADR-163 · 决策 1-3：造闸门与诊断闸门必须用同一个判据', () => {
  it('诊断说「缺单价」→ 闸门必须造不出来（空闸门不许存在）', () => {
    const adapter = usageAdapter({ costUsd: 1 });
    const availability = diagnoseRuntimeBudgetGate({
      adapter,
      limitUsd: 6,
      hasPricing: false,
      streamJson: true,
    });
    assert.equal(availability.available, false, '诊断应判「测不到」');

    const guard = createRuntimeBudgetGuard({
      adapter,
      sessionId: 's1',
      limitUsd: 6,
      hasPricing: false,
      streamJson: true,
    });
    assert.equal(guard, null, '诊断说测不到 → 闸门必须造不出来');
  });

  it('诊断说「没开 streamJson」→ 闸门必须造不出来', () => {
    const adapter = usageAdapter({ costUsd: 1 });
    const guard = createRuntimeBudgetGuard({
      adapter,
      sessionId: 's1',
      limitUsd: 6,
      hasPricing: true,
      streamJson: false,
    });
    assert.equal(guard, null, 'shell 没开 streamJson → 中途拿不到用量 → 不该有闸门');
  });

  it('诊断说「适配器报不出用量」→ 闸门必须造不出来', () => {
    const adapter = usageAdapter({ costUsd: 1, hasGetLiveUsage: false });
    const guard = createRuntimeBudgetGuard({
      adapter,
      sessionId: 's1',
      limitUsd: 6,
      hasPricing: true,
      streamJson: true,
    });
    assert.equal(guard, null, '适配器没有 getLiveUsage → 不该有闸门');
  });

  it('诊断说可用 → 闸门必须造得出来（反向）', () => {
    const adapter = usageAdapter({ costUsd: 1 });
    const availability = diagnoseRuntimeBudgetGate({
      adapter,
      limitUsd: 6,
      hasPricing: true,
      streamJson: true,
    });
    assert.equal(availability.available, true);

    const guard = createRuntimeBudgetGuard({
      adapter,
      sessionId: 's1',
      limitUsd: 6,
      hasPricing: true,
      streamJson: true,
    });
    assert.notEqual(guard, null, '诊断说可用 → 必须造得出闸门');
  });

  it('不限预算 → 诊断与闸门都判「没有闸门」', () => {
    const adapter = usageAdapter({ costUsd: 1 });
    const availability = diagnoseRuntimeBudgetGate({
      adapter,
      limitUsd: Number.POSITIVE_INFINITY,
      hasPricing: true,
      streamJson: true,
    });
    assert.equal(availability.available, false);
    assert.equal(
      availability.available === false && availability.reason === 'no_limit',
      true,
      '「不限」是明确的人为意图，不该判成「测不到」',
    );

    const guard = createRuntimeBudgetGuard({
      adapter,
      sessionId: 's1',
      limitUsd: Number.POSITIVE_INFINITY,
      hasPricing: true,
      streamJson: true,
    });
    assert.equal(guard, null);
  });

  it('**缺陷一的回归护栏**：shell + streamJson + 缺 pricing → 闸门必须是 null', () => {
    // 这正是实测踩中的那一格：闸门非 null → 不告警 → 但永不开火。
    const adapter = usageAdapter({ costUsd: 5 });
    const guard = createRuntimeBudgetGuard({
      adapter,
      sessionId: 's1',
      limitUsd: 6,
      hasPricing: false,
      streamJson: true,
    });
    assert.equal(guard, null, '永远只会返回 unknown 的闸门不许存在');
  });
});

// ─── 决策 6/7：守卫读的是**当前**会话 ─────────────────────────────────

describe('ADR-163 · 决策 6/7：守卫绑当前会话，不闭包捕获', () => {
  it('sessionId 换了之后，守卫读的是新会话', () => {
    const adapter = trackingAdapter(5);
    let currentSession = 's1';

    const guard = createRuntimeBudgetGuard({
      adapter,
      sessionId: 's1',
      limitUsd: 6,
      hasPricing: true,
      streamJson: true,
      currentSessionId: () => currentSession,
    });
    assert.ok(guard, '闸门应造得出来');

    guard.check();
    assert.deepEqual(adapter.seen, ['s1'], '先读当前会话 s1');

    // 重试换会话
    currentSession = 's2';
    guard.check();
    assert.deepEqual(adapter.seen, ['s1', 's2'], '换会话后必须读新会话');
  });

  it('**缺陷三的回归护栏**：换会话后守卫仍能判定超支', () => {
    // 金额 7 > 上限 6 → 本来就该判 exceeded
    const adapter = trackingAdapter(7);
    let currentSession = 's1';
    const guard = createRuntimeBudgetGuard({
      adapter,
      sessionId: 's1',
      limitUsd: 6,
      hasPricing: true,
      streamJson: true,
      currentSessionId: () => currentSession,
    });
    assert.ok(guard, '闸门应造得出来');

    currentSession = 's2';
    const verdict = guard.check();
    assert.equal(verdict.status, 'exceeded', '换会话后仍必须能判定超支');
  });
});

// ─── 决策 10：定价档漏写单价不静默按 0 算 ───────────────────────────

describe('ADR-163 · 决策 10：不完整的定价档不可用', () => {
  it('档缺 outputPer1k → 该档不可用（不按 0 折算）', () => {
    const config = parseConfigYaml(`
llm:
  model: deepseek-ai/DeepSeek-V3
  pricing:
    deepseek-ai/DeepSeek-V3:
      inputPer1k: 0.00027
`);
    const price = resolvePricePerKToken(config?.llm?.model, config?.llm?.pricing);
    assert.equal(price, null, '漏写单价 → 该档不可用（不能按 0 折算）');
  });

  it('档完整 → 正常折算', () => {
    const config = parseConfigYaml(`
llm:
  model: deepseek-ai/DeepSeek-V3
  pricing:
    deepseek-ai/DeepSeek-V3:
      inputPer1k: 0.00027
      outputPer1k: 0.0011
`);
    const price = resolvePricePerKToken(config?.llm?.model, config?.llm?.pricing);
    assert.notEqual(price, null);
    assert.equal(price?.input, 0.00027);
    assert.equal(price?.output, 0.0011);
  });

  it('漏写单价时诊断判「缺单价」→ 起跑前会告警', () => {
    const config = parseConfigYaml(`
llm:
  model: deepseek-ai/DeepSeek-V3
  pricing:
    deepseek-ai/DeepSeek-V3:
      inputPer1k: 0.00027
`);
    const adapter = usageAdapter({ costUsd: 1 });
    const availability = diagnoseRuntimeBudgetGate({
      adapter,
      limitUsd: 6,
      hasPricing: resolvePricePerKToken(config?.llm?.model, config?.llm?.pricing) !== null,
      streamJson: true,
    });
    assert.equal(
      availability.available === false && availability.reason === 'not_measurable',
      true,
      '漏写单价的档必须落进「测不到」→ 告警，而不是静默按 0 折算',
    );
  });
});

// ─── 决策 4/5：叫停时记账 ─────────────────────────────────────────────

describe('ADR-163 · 决策 4/5：被闸门叫停的那一轮必须认账', () => {
  it('**缺陷二的回归护栏**：叫停后写 budget.spent，账本认账', async () => {
    const { mkdtemp } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { EventStream } = await import('../src/core/events/stream.js');
    const { BudgetCollector } = await import('../src/core/budget/collector.js');
    const { recordBudgetGateSpend } = await import('../src/cli/commands/run-support.js');

    const dir = await mkdtemp(join(tmpdir(), 'zelto-adr163-'));
    try {
      const events = new EventStream(join(dir, 'events'));
      const adapter = usageAdapter({ costUsd: 30.61 });

      // 闸门判定时读到的金额 —— 超支 5 倍那一轮的实测数字
      await recordBudgetGateSpend('gated-slice', adapter, 's1', 30.61, 6, events);

      const budget = new BudgetCollector(events, join(dir, '.zelto'));
      const spent = await budget.getSpent('gated-slice');
      assert.equal(spent, 30.61, '被闸门叫停的那一轮必须在账本上认账（不能记为 0）');
    } finally {
      const { rm } = await import('node:fs/promises');
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('记账事件的来源标成 budget_gate（与正常结束的 agent 区分）', async () => {
    const { mkdtemp } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { EventStream } = await import('../src/core/events/stream.js');
    const { recordBudgetGateSpend } = await import('../src/cli/commands/run-support.js');

    const dir = await mkdtemp(join(tmpdir(), 'zelto-adr163-src-'));
    try {
      const events = new EventStream(join(dir, 'events'));
      const adapter = usageAdapter({ costUsd: 12.32 });

      await recordBudgetGateSpend('src-slice', adapter, 's1', 12.32, 6, events);

      const all = await events.read('src-slice');
      const spent = all.find((e) => e.type === 'budget.spent');
      assert.ok(spent, '必须写 budget.spent 事件');
      assert.equal(spent.payload.source, 'budget_gate', '来源要标出来');
      assert.equal(spent.payload.limitUsd, 6, '上限一起记下来');
    } finally {
      const { rm } = await import('node:fs/promises');
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('测不到（金额不是有限数）→ 不记账（不能记成 0 冒充「没花钱」）', async () => {
    const { mkdtemp } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { EventStream } = await import('../src/core/events/stream.js');
    const { recordBudgetGateSpend } = await import('../src/cli/commands/run-support.js');

    const dir = await mkdtemp(join(tmpdir(), 'zelto-adr163-nan-'));
    try {
      const events = new EventStream(join(dir, 'events'));
      const adapter = usageAdapter({ costUsd: null });

      await recordBudgetGateSpend('nan-slice', adapter, 's1', Number.NaN, 6, events);

      const all = await events.read('nan-slice');
      assert.equal(
        all.filter((e) => e.type === 'budget.spent').length,
        0,
        '测不到就不记 —— 记成 0 等于谎称「没花钱」',
      );
    } finally {
      const { rm } = await import('node:fs/promises');
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// ─── 决策 4/5 的接线护栏：单片路径**真的调了**记账 ────────────────────
//
// 上面的用例测的是 `recordBudgetGateSpend` 这个**函数**。
// 但缺陷二的真病灶不是「函数写错了」—— 是**没人调它**：
// 单片前台与后台路径在闸门叫停时直接 `return 1`，
// 绕过了 `settleRunCost`（`budget.spent` 的唯一入口），
// 而 `recordBudgetGateSpend` 只在**并行**路径被调用。
//
// 后果：并行记账了，单片没记 —— 同一个仓库、同一个上限，
// 两条路径给出**两个不同的累计花费**。而单片恰恰是人最常跑的那条。
//
// 所以这里钉的是**接线**：三条路径都必须调到。
// 判据读源码 —— 「函数被定义」与「函数被调用」是两件事，
// 少一个接线点，账本上就少一笔，而没人会发现。

describe('ADR-163 · 决策 4/5：三条路径都必须记账（接线护栏）', () => {
  /**
   * 找仓库根。
   *
   * 路径解析要同时适配两种布局：
   * - 源码直跑（`tsx tests/x.ts`）→ 仓库根 = `tests/` 的上一级；
   * - 编译后跑（`dist-test/tests/x.js`）→ 仓库根 = `dist-test/` 的上一级。
   *
   * `import.meta.url` 在这两种布局下层级不同（`..` vs `../..`），
   * 所以改成**从 cwd 往上找仓库根**（认 `package.json`）—— 两种布局都对。
   */
  const repoRoot = (): string => {
    let dir = process.cwd();
    for (let i = 0; i < 4; i++) {
      if (existsSync(join(dir, 'package.json'))) return dir;
      dir = dirname(dir);
    }
    throw new Error(`找不到仓库根（cwd=${process.cwd()}）`);
  };

  it('单片前台 / 后台 / 并行 三条路径都调用 recordBudgetGateSpend', async () => {
    const { readFile } = await import('node:fs/promises');

    const root = repoRoot();
    const read = async (rel: string): Promise<string> => readFile(join(root, rel), 'utf-8');

    const coreSlice = await read('src/cli/commands/core-slice.ts');
    const parallel = await read('src/cli/commands/parallel-executor.ts');

    // 单片路径有**两处**闸门叫停分支：前台与后台监督。
    // 少一处 = 那条路径的账本记 0（口径漂移）。
    //
    // 判据数**真实的调用**（`recordBudgetGateSpend(`）——
    // import 行没有左括号，本来就不该被算进去。
    const coreCalls = coreSlice.match(/recordBudgetGateSpend\(/g) ?? [];
    assert.equal(
      coreCalls.length,
      2,
      `单片路径应有 2 处调用（前台 + 后台）；实得 ${coreCalls.length}\n` +
        '两处调用分别是：前台 `waited.budgetExceeded` 分支、后台监督 `waited.budgetExceeded` 分支。\n' +
        '少一处 → 那条路径被闸门叫停时账本记 0，与并行路径口径漂移。',
    );

    const parallelCalls = parallel.match(/recordBudgetGateSpend\(/g) ?? [];
    assert.equal(parallelCalls.length, 1, `并行路径应有 1 处调用；实得 ${parallelCalls.length}`);
  });

  it('记账发生在 run.aborted 之前（账本先认账，再留痕）', async () => {
    const { readFile } = await import('node:fs/promises');

    const root = repoRoot();
    const coreSlice = await readFile(join(root, 'src/cli/commands/core-slice.ts'), 'utf-8');

    // 记账必须在**自己那处** `run.aborted` 之前 ——
    // 顺序反了的话，事件流里会先看到「被叫停」后看到「钱记上了」，
    // 审计读到中断点就断了，后面的记录像是没发生。
    //
    // 注意：单片文件里有**多处** `run.aborted`（看门狗、拉闸、预算闸门各一处），
    // 所以不能数总数 —— 要看**每一处记账调用后面紧跟的那次** `run.aborted`。
    const callIdx: number[] = [];
    const abortIdx: number[] = [];
    const collect = (haystack: string, needle: string): number[] => {
      const hits: number[] = [];
      let from = 0;
      for (;;) {
        const at = haystack.indexOf(needle, from);
        if (at === -1) break;
        hits.push(at);
        from = at + 1;
      }
      return hits;
    };
    callIdx.push(...collect(coreSlice, 'recordBudgetGateSpend('));
    abortIdx.push(...collect(coreSlice, "'run.aborted'"));

    assert.equal(callIdx.length, 2, '单片路径应有两处记账调用（前台 + 后台）');
    assert.ok(abortIdx.length >= 2, '至少要有两处 run.aborted');

    for (const c of callIdx) {
      // 记账调用之后**紧接着**必须就是 `run.aborted` —— 顺序反了的话，
      // 事件流里会先看到「被叫停」后看到「钱记上了」，
      // 审计读到中断点就断了，后面的记录像是没发生。
      //
      // 判据取「**下一次** `run.aborted` 与本次记账的距离」——
      // 必须近到只隔得下参数对象那几行。
      // （不能取「上一次 `run.aborted` 的距离」：那衡量的是**上一处**分支有多远，
      //  与本次记账属不属于同一处闸门分支无关。）
      const nextAbort = abortIdx.find((a) => a > c);
      assert.ok(
        nextAbort !== undefined,
        '记账调用之后必须还有 run.aborted —— 记账要在叫停留痕之前',
      );
      assert.ok(
        nextAbort - c < 800,
        `记账调用之后必须紧跟 run.aborted（距离 ${nextAbort - c} 字符）—— ` +
          '说明它属于同一处闸门分支',
      );
    }
  });
});

// ─── 决策 9：告警覆盖三条路径 ──────────────────────────────────────

describe('ADR-163 · 决策 9：告警文案与覆盖', () => {
  it('三种「测不到」的原因各自给出具体补法', async () => {
    const { budgetGateUnavailableMessage } = await import(
      '../src/core/budget/gate-availability.js'
    );

    const pricing = budgetGateUnavailableMessage({
      sliceId: 'x',
      limitUsd: 6,
      cause: 'missing_pricing',
    }).join('\n');
    assert.ok(pricing.includes('llm.pricing'), '缺单价要说清缺什么');
    assert.ok(pricing.includes('inputPer1k'), '要给出一行能抄的配置');

    const stream = budgetGateUnavailableMessage({
      sliceId: 'x',
      limitUsd: 6,
      cause: 'stream_json_disabled',
    }).join('\n');
    assert.ok(stream.includes('streamJson: true'), '要给出一行能抄的配置');

    const adapter = budgetGateUnavailableMessage({
      sliceId: 'x',
      limitUsd: 6,
      cause: 'adapter_cannot_report_usage',
      adapterType: 'cursor-agent',
    }).join('\n');
    assert.ok(adapter.includes('cursor-agent'), '要说清是哪个适配器');
  });

  it('告警文案里不许出现「可能」这种猜测（指「事实未知却断言」的那种）', async () => {
    const { budgetGateUnavailableMessage } = await import(
      '../src/core/budget/gate-availability.js'
    );
    for (const cause of [
      'missing_pricing',
      'stream_json_disabled',
      'adapter_cannot_report_usage',
    ] as const) {
      const text = budgetGateUnavailableMessage({ sliceId: 'x', limitUsd: 6, cause }).join('\n');
      // 「原因」那一行必须是**确定的**因果，不许「可能是…」
      assert.ok(!text.includes('可能是'), `cause=${cause}：原因那一行不许出现「可能是」这种猜测`);
      // 「实测有跑到 5 倍」那类**有出处**的陈述是允许的（它不是猜测）
      assert.ok(text.includes('上限'), `cause=${cause}：要说清上限只是事后复判`);
    }
  });
});
