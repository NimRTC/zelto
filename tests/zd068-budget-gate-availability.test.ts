// ZD-068 回归测试 —— 预算闸门：要么真的能拦，要么**开跑前就说清楚拦不了**
//
// 病灶（NimRTC Track R，2026-12-02 ~ 12-03，三轮连撞）：
//
//   R4：agent 跑了 7673s，烧了 $15.34 / 上限 $6.00 —— 超支 2.5 倍
//   R2：agent 跑了 12618s（约 3.5 小时），烧了 $30.61 / 上限 $6.00 —— 超支 5 倍
//   R5：agent 跑了 5354s，烧了 $12.32 / 上限 $6.00 —— 超支 2 倍
//
//   三次的**产物都是完好的**（写集 100% 合规、编译通过、ctest 全绿、
//   验收全过），都只差「门禁 + 签字 + 合并」三步，却都因为「超预算」
//   退回 frozen，要人手工补跑门禁。
//
// ── 根因 ─────────────────────────────────────────────────────────────
//
//   运行中预算闸门（ZD-007）**早就造好了**，但它有三条前提：
//
//   1. 适配器实现了 `getLiveUsage`；
//   2. 配置里配了 `llm.pricing`（否则 token 折不成金额）；
//   3. shell 适配器还要 `agent.streamJson: true`
//      （`--output-format json` 一次性输出，中途拿不到用量）。
//
//   这三条**任何一条不满足**，`createRuntimeBudgetGuard` 就返回 null ——
//   闸门**不存在**，但**没有任何一处告诉人这件事**。
//
//   于是 `budgetLimitUsd: 6` 看着像一道闸门，实际是**事后统计**。
//   超支倍数每次都不一样（2.5 / 5 / 2 倍）—— 因为闸门**从来没开过火**。
//
// ── 本测试钉住两件事 ─────────────────────────────────────────────────
//
//   ① `diagnoseBudgetGate` 判得对（三种「不拦」分得清）；
//   ② 判成「测不到」时，**必须说**（消息里不能出现「可能」这种猜测）。
//
// 另外钉住一条 ZD-068 里顺手挖出来的坑：
//   `llm.pricing` 的模型名**带斜杠**（`deepseek-ai/DeepSeek-V3`）
//   时，配置解析器**静默不认** → 单价配了等于没配 → 闸门永远造不出来。
//   「配了却不生效」比「没配」更糟 —— 人只看到「闸门拦不住」。

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { budgetExhaustedMessage } from '../src/cli/commands/run-messages.js';
import { parseConfigYaml } from '../src/cli/commands/shared.js';
import {
  budgetGateUnavailableMessage,
  diagnoseBudgetGate,
} from '../src/core/budget/gate-availability.js';

describe('ZD-068 · 运行中预算闸门能不能造出来', () => {
  it('三条前提都满足 → 闸门可用', () => {
    const a = diagnoseBudgetGate({
      limitUsd: 6,
      canReportUsage: true,
      hasPricing: true,
      streamJson: true,
    });
    assert.equal(a.available, true, '三条都满足就该可用');
  });

  it('「不限」→ 没有闸门，但这不是缺陷（不该报警）', () => {
    const a = diagnoseBudgetGate({
      limitUsd: Infinity,
      canReportUsage: false,
      hasPricing: false,
      streamJson: false,
    });
    assert.equal(a.available, false);
    assert.equal(a.reason, 'no_limit', '「不限」要与「测不到」分开');
  });

  it('适配器报不出运行中用量 → not_measurable', () => {
    const a = diagnoseBudgetGate({
      limitUsd: 6,
      canReportUsage: false,
      hasPricing: true,
      streamJson: true,
    });
    assert.equal(a.available, false);
    if (a.available || a.reason !== 'not_measurable') {
      assert.fail(`应该判成 not_measurable，实际：${JSON.stringify(a)}`);
    }
    assert.equal(a.cause, 'adapter_cannot_report_usage');
  });

  it('没配 pricing → not_measurable（折不出金额）', () => {
    const a = diagnoseBudgetGate({
      limitUsd: 6,
      canReportUsage: true,
      hasPricing: false,
      streamJson: true,
    });
    assert.equal(a.available, false);
    if (a.available || a.reason !== 'not_measurable') {
      assert.fail(`应该判成 not_measurable，实际：${JSON.stringify(a)}`);
    }
    assert.equal(a.cause, 'missing_pricing');
  });

  it('shell 适配器没开 streamJson → not_measurable', () => {
    const a = diagnoseBudgetGate({
      limitUsd: 6,
      canReportUsage: true,
      hasPricing: true,
      streamJson: false,
    });
    assert.equal(a.available, false);
    if (a.available || a.reason !== 'not_measurable') {
      assert.fail(`应该判成 not_measurable，实际：${JSON.stringify(a)}`);
    }
    assert.equal(a.cause, 'stream_json_disabled');
  });

  it('「没配 pricing」优先于「没开 streamJson」——两个都缺时先报更根本的那个', () => {
    // 两个都缺的话，开 streamJson 也没用（只数 token 仍然折不出金额），
    // 所以先修 pricing 才对。
    const a = diagnoseBudgetGate({
      limitUsd: 6,
      canReportUsage: true,
      hasPricing: false,
      streamJson: false,
    });
    // 先判 `available` 再读 `reason` —— 否则 TS 没法把联合类型窄到
    // 「不可用」那一支（`{ available: true }` 上没有 `reason`）。
    assert.equal(a.available, false);
    if (a.available || a.reason !== 'not_measurable') {
      assert.fail(`应该判成 not_measurable，实际：${JSON.stringify(a)}`);
    }
    assert.equal(a.cause, 'missing_pricing');
  });
});

describe('ZD-068 · 拦不了就必须说出来', () => {
  it('消息里要说清「上限只是跑完后的复判，不是花到就停」', () => {
    const lines = budgetGateUnavailableMessage({
      sliceId: 'r4-simulcast-negotiation',
      limitUsd: 6,
      cause: 'missing_pricing',
    });
    const text = lines.join('\n');
    assert.match(text, /运行中.*没有.*预算闸门/, `实际：${text}`);
    assert.match(text, /不是.*花到就停/, `必须说清上限的真实语义：${text}`);
    assert.match(text, /\$6\.00/, '必须说清上限是多少');
  });

  it('缺 pricing 时给出**具体**的补法（不是「请检查配置」）', () => {
    const text = budgetGateUnavailableMessage({
      sliceId: 'x',
      limitUsd: 6,
      cause: 'missing_pricing',
    }).join('\n');
    assert.match(text, /llm\.pricing/, `实际：${text}`);
    assert.match(text, /inputPer1k/, '要给出可直接抄的配置片段');
    assert.match(text, /outputPer1k/);
  });

  it('缺 streamJson 时给出**具体**的补法', () => {
    const text = budgetGateUnavailableMessage({
      sliceId: 'x',
      limitUsd: 6,
      cause: 'stream_json_disabled',
    }).join('\n');
    assert.match(text, /streamJson:\s*true/, `实际：${text}`);
  });

  it('适配器报不出用量时给出换适配器的建议', () => {
    const text = budgetGateUnavailableMessage({
      sliceId: 'x',
      limitUsd: 6,
      cause: 'adapter_cannot_report_usage',
      adapterType: 'claude-agent',
    }).join('\n');
    assert.match(text, /claude-agent/, `实际：${text}`);
    assert.match(text, /claude-agent-sdk/, '要指出哪个适配器支持');
  });
});

describe('ZD-068 · 超支提示要说事实，不说「可能」', () => {
  it('产物已落地 → 说清落地了多少，并给出补跑门禁的命令', () => {
    const text = budgetExhaustedMessage({ sliceId: 'r4-simulcast-negotiation' }, 15.34, 6, {
      changedFileCount: 16,
      changedFiles: ['src/a.cpp', 'src/b.cpp'],
    }).join('\n');
    assert.match(text, /产物已落地/, `实际：${text}`);
    assert.match(text, /16/, '要说清有多少个文件');
    assert.match(text, /zelto gate r4-simulcast-negotiation/, '要给出下一步命令');
  });

  it('产物**没有**落地 → 直说，不要说「可能是空的」', () => {
    const text = budgetExhaustedMessage({ sliceId: 'x' }, 30.61, 6, {
      changedFileCount: 0,
      changedFiles: [],
    }).join('\n');
    assert.match(text, /没有改动/, `实际：${text}`);
    assert.match(text, /没有.*落地/);
  });

  it('**不许**出现「可能」这种猜测', () => {
    // 病灶原文：「这些依赖在 worktree 里**可能是**空的 —— 门禁**可能**会因此失败」
    // 那是个猜测，而且实测猜错了。能检查就别猜。
    const withFacts = budgetExhaustedMessage({ sliceId: 'x' }, 15.34, 6, {
      changedFileCount: 16,
      changedFiles: ['a.cpp'],
    }).join('\n');
    assert.ok(!withFacts.includes('可能是'), `有事实时不该出现「可能」：${withFacts}`);
    assert.ok(!withFacts.includes('可能会'), `有事实时不该出现「可能会」：${withFacts}`);
  });

  it('没查产物（artifacts = null）→ **什么都不说**，不猜', () => {
    const text = budgetExhaustedMessage({ sliceId: 'x' }, 15.34, 6, null).join('\n');
    assert.ok(!text.includes('产物已落地'), '没查就不许断言');
    assert.ok(!text.includes('没有改动'), '没查就不许断言');
    assert.match(text, /预算耗尽/, '但超支这件事本身要说');
  });

  it('紧凑模式（批量输出）也要带上产物状态', () => {
    const text = budgetExhaustedMessage({ sliceId: 'x', compact: true }, 15.34, 6, {
      changedFileCount: 16,
      changedFiles: ['a.cpp'],
    }).join('\n');
    assert.match(text, /产物已落地/, `实际：${text}`);
  });
});

describe('ZD-068 · llm.pricing 配了要真的生效（模型名带斜杠）', () => {
  // 病灶：配置解析器的 pricing 模型名正则 `^([\w.-]+):\s*$` **不允许斜杠**，
  // 所以 `deepseek-ai/DeepSeek-V3` 这种「厂商/模型」写法**匹配不上** →
  // `currentPricingModel` 不被设置 → `inputPer1k`/`outputPer1k` 落不到任何档上 →
  // `llm.pricing` **静默为空** → 运行中预算闸门**永远造不出来**。
  //
  // 「配了却不生效」比「没配」更糟：人只看到「闸门拦不住」，
  // 根本想不到是**单价那一行没被解析**。

  function withPricing(body: string[]): string[] {
    return ['llm:', '  provider: deepseek', '  model: deepseek-ai/DeepSeek-V3', ...body];
  }

  it('模型名带斜杠时，pricing 要能解析出来', () => {
    const cfg = parseConfigYaml(
      [
        'gate:',
        '  - name: t',
        '    run: echo ok',
        ...withPricing([
          '  pricing:',
          '    deepseek-ai/DeepSeek-V3:',
          '      inputPer1k: 0.00027',
          '      outputPer1k: 0.0011',
        ]),
      ].join('\n'),
    );
    assert.ok(cfg?.llm?.pricing, 'pricing 必须解析出来');
    assert.deepEqual(cfg.llm.pricing['deepseek-ai/DeepSeek-V3'], {
      inputPer1k: 0.00027,
      outputPer1k: 0.0011,
    });
  });

  it('模型名不带斜杠时也一样（不许被这次修复带坏）', () => {
    const cfg = parseConfigYaml(
      [
        'gate:',
        '  - name: t',
        '    run: echo ok',
        ...withPricing([
          '  pricing:',
          '    deepseek-chat:',
          '      inputPer1k: 0.00027',
          '      outputPer1k: 0.0011',
        ]),
      ].join('\n'),
    );
    assert.deepEqual(cfg?.llm?.pricing?.['deepseek-chat'], {
      inputPer1k: 0.00027,
      outputPer1k: 0.0011,
    });
  });

  it('`inputPer1k:` / `outputPer1k:` 不会被误当成模型名', () => {
    const cfg = parseConfigYaml(
      [
        'gate:',
        '  - name: t',
        '    run: echo ok',
        ...withPricing([
          '  pricing:',
          '    deepseek-chat:',
          '      inputPer1k: 0.00027',
          '      outputPer1k: 0.0011',
        ]),
      ].join('\n'),
    );
    const keys = Object.keys(cfg?.llm?.pricing ?? {});
    assert.deepEqual(keys, ['deepseek-chat'], `实际解析出的档：${JSON.stringify(keys)}`);
  });
});
