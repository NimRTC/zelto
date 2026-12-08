// ADR-164 回归测试 —— 收尾**过程中**挂住要能被看见
//
// ADR-125 第二节（一直待做）：「收尾挂住要能被看见」。
// 实测（2026-12-08）确认那一节**一行都没写**：
//   - `finishRun` 全程无超时（grep timeout|Promise.race → 零命中）；
//   - ADR-125 承诺的 `lastProgressAt` → 全仓零命中；
//   - 收尾流水线无阶段记录 → 「卡在哪一步」无从取；
//   - `task-watchdog` 的判据是「主管 pid 不在」→ 主管还活着 → 什么都不发生。
//
// 本测试钉住：
//   ① core 纯判据（各阶段阈值、门禁阶段的 (1+retry.max)、超时判定、边界）；
//   ② **误杀侧**：门禁阶段的阈值必须 > 门禁命令自己的超时；
//   ③ 阶段推进语义：同阶段不算推进（不能被死循环骗过）；
//   ④ **接线侧**：主管真的装了看门狗（源码契约 —— 见 ADR-125 同款做法）。

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import {
  advanceFinishPhase,
  decideFinishWatchdog,
  type FinishPhase,
  finishPhaseIndex,
  finishPhaseLabel,
  finishPhaseThresholdMs,
  PHASE_TIMEOUT_MULTIPLIER,
} from '../src/core/lifecycle/finish-watchdog.js';

/**
 * 读仓库里的源文件。
 *
 * 路径解析要同时适配两种布局：
 * - 源码直跑（`tsx tests/x.ts`）→ 仓库根 = `tests/` 的上一级；
 * - 编译后跑（`dist-test/tests/x.js`）→ 仓库根 = `dist-test/` 的上一级。
 *
 * `import.meta.url` 在这两种布局下层级不同（`../` vs `../../`），
 * 所以改成**从 cwd 往上找仓库根**（认 `package.json`）—— 两种布局都对。
 */
function read(rel: string): string {
  let dir = process.cwd();
  for (let i = 0; i < 4; i++) {
    if (existsSync(join(dir, 'package.json'))) {
      return readFileSync(join(dir, rel), 'utf-8');
    }
    dir = dirname(dir);
  }
  throw new Error(`找不到仓库根（cwd=${process.cwd()}）—— 读 ${rel} 失败`);
}

const ALL_PHASES: FinishPhase[] = ['record', 'audit', 'settle', 'transit', 'gate', 'sign', 'done'];

describe('ADR-164 · core 判据：各阶段的超时门槛', () => {
  it('门槛跟着配置走（timeoutSec 变化 → 门槛变化）', () => {
    const a = finishPhaseThresholdMs('record', 120);
    const b = finishPhaseThresholdMs('record', 60);
    assert.equal(a, 120_000);
    assert.equal(b, 60_000);
  });

  it('门槛至少是 1 秒（timeoutSec 配成 0 也不许是 0）', () => {
    assert.equal(finishPhaseThresholdMs('record', 0), 1000);
    assert.equal(finishPhaseThresholdMs('record', -5), 1000);
  });

  it('审计阶段给 2 倍（要调 git + 可能跑验收）', () => {
    assert.equal(PHASE_TIMEOUT_MULTIPLIER.audit, 2);
    assert.equal(finishPhaseThresholdMs('audit', 120), 240_000);
  });

  it('**误杀侧的回归护栏**：门禁阶段的门槛必须 > 门禁命令自己的超时', () => {
    // 门禁命令本身可以跑满 gate.timeoutSec（core/gate/executor.ts 的
    // setTimeout(timeoutSec * 1000)）。门槛小于它 = 会把正常门禁判成卡住。
    const timeoutSec = 120;
    const commandTimeoutMs = timeoutSec * 1000;
    const threshold = finishPhaseThresholdMs('gate', timeoutSec);
    assert.ok(
      threshold > commandTimeoutMs,
      `门禁阶段门槛 ${threshold}ms 必须大于门禁命令超时 ${commandTimeoutMs}ms`,
    );
  });

  it('**误杀侧的回归护栏**：门禁重试次数要算进门槛', () => {
    const timeoutSec = 120;
    const retryMax = 3;
    // 门禁会重试 retry.max 次 → 实际最坏耗时 = timeoutSec × (1 + retry.max)
    const worstCaseMs = timeoutSec * 1000 * (1 + retryMax);
    const threshold = finishPhaseThresholdMs('gate', timeoutSec, retryMax);
    assert.ok(
      threshold >= worstCaseMs,
      `门禁重试 ${retryMax} 次时，门槛 ${threshold}ms 必须覆盖最坏耗时 ${worstCaseMs}ms`,
    );
  });

  it('非门禁阶段不受 retry.max 影响', () => {
    const withRetry = finishPhaseThresholdMs('audit', 120, 5);
    const withoutRetry = finishPhaseThresholdMs('audit', 120, 0);
    assert.equal(withRetry, withoutRetry);
  });
});

describe('ADR-164 · core 判据：超时判定', () => {
  it('没到门槛 → none', () => {
    const d = decideFinishWatchdog({
      phase: 'record',
      phaseSince: 0,
      now: 1000,
      timeoutSec: 120,
    });
    assert.equal(d.action, 'none');
  });

  it('超过门槛 → abort，并说清卡在哪个阶段', () => {
    const d = decideFinishWatchdog({
      phase: 'audit',
      phaseSince: 0,
      now: 300_000,
      timeoutSec: 120,
    });
    assert.equal(d.action, 'abort');
    if (d.action !== 'abort') return;
    assert.equal(d.phase, 'audit');
    assert.equal(d.stuckMs, 300_000);
  });

  it('边界：正好等于门槛 → 不算超时（用 > 不是 >=）', () => {
    const d = decideFinishWatchdog({
      phase: 'record',
      phaseSince: 0,
      now: 120_000,
      timeoutSec: 120,
    });
    assert.equal(d.action, 'none', '正好到门槛不算卡住 —— 避免抖动误杀');
  });

  it('边界：超一毫秒 → 超时', () => {
    const d = decideFinishWatchdog({
      phase: 'record',
      phaseSince: 0,
      now: 120_001,
      timeoutSec: 120,
    });
    assert.equal(d.action, 'abort');
  });

  it('时钟回拨（now < phaseSince）→ 不判超时', () => {
    const d = decideFinishWatchdog({
      phase: 'record',
      phaseSince: 10_000,
      now: 5_000,
      timeoutSec: 120,
    });
    assert.equal(d.action, 'none', '时钟回拨不该被当成「卡了 5 秒」');
  });

  it('阶段名要能翻成人话（写进 run.aborted 的 payload）', () => {
    for (const phase of ALL_PHASES) {
      const label = finishPhaseLabel(phase);
      assert.ok(label.length > 0, `阶段 ${phase} 要有中文标签`);
      assert.notEqual(label, phase, `阶段 ${phase} 要有中文标签（不能原样返回）`);
    }
  });

  it('阶段序号要能报「卡在第几步」', () => {
    assert.ok(finishPhaseIndex('record') < finishPhaseIndex('audit'));
    assert.ok(finishPhaseIndex('audit') < finishPhaseIndex('gate'));
    assert.ok(finishPhaseIndex('gate') < finishPhaseIndex('done'));
  });
});

describe('ADR-164 · 阶段推进语义', () => {
  it('进入不同阶段 → 更新时刻', () => {
    const next = advanceFinishPhase({ phase: 'record', since: 1000 }, 'audit', 5000);
    assert.equal(next.phase, 'audit');
    assert.equal(next.since, 5000);
  });

  it('**同阶段不算推进** —— 死循环不能靠反复写自己骗过看门狗', () => {
    const next = advanceFinishPhase({ phase: 'gate', since: 1000 }, 'gate', 9999);
    assert.equal(next.phase, 'gate');
    assert.equal(next.since, 1000, '同阶段必须保留原时刻，否则卡住时间会被重置');
  });

  it('反复写同一个阶段 → 看门狗仍能判定卡住', () => {
    let state = { phase: 'gate' as FinishPhase, since: 0 };
    for (let i = 0; i < 20; i++) {
      state = advanceFinishPhase(state, 'gate', i * 1000);
    }
    // 门禁阶段的门槛 = timeoutSec × 3 → 用它自己的门槛来判
    const threshold = finishPhaseThresholdMs('gate', 120);
    const d = decideFinishWatchdog({
      phase: state.phase,
      phaseSince: state.since,
      now: threshold + 1000,
      timeoutSec: 120,
    });
    assert.equal(d.action, 'abort', '反复写同一个阶段不能把「卡住」洗掉');
  });
});

// ─── 接线侧：主管真的装了看门狗 ──────────────────────────────────────
//
// 这一组是**源码契约**断言（与 ADR-125 的测试同款做法）。
// 它们守的不是「判定算得对」（上面那组守那个），而是
// **判定有没有被真的接上去** —— 病灶正是「判据存在但没接线」。

describe('ADR-164 · 接线侧：主管装了收尾看门狗', () => {
  const supervisor = read('src/cli/commands/supervisor.ts');
  const finish = read('src/cli/commands/run-finish.ts');
  const heartbeat = read('src/cli/commands/supervisor-heartbeat.ts');

  it('主管要起一个收尾看门狗定时器', () => {
    assert.match(
      supervisor,
      /setInterval\([\s\S]{0,600}?onFinishWatchdogTick/,
      '主管必须起一个周期性的收尾看门狗',
    );
  });

  it('看门狗定时器必须 unref（否则它自己把进程吊住 —— ADR-125 第一节的病）', () => {
    const block = supervisor.match(
      /const finishWatchdogTimer = setInterval\([\s\S]{0,1200}?unref\?\.\(\)/,
    );
    assert.ok(block, '应能找到看门狗定时器');
    assert.match(block[0], /unref\?\.\(\)/, '看门狗定时器必须 unref');
  });

  it('判定要用 core 的纯函数（不许在 cli 里自己抄一份判据）', () => {
    assert.match(supervisor, /decideFinishWatchdog/, '必须调用 core 的判据');
    assert.match(
      supervisor,
      /core\/lifecycle\/finish-watchdog\.js/,
      '必须从 core/lifecycle 取（core 才是判定层）',
    );
  });

  it('超时后要写 run.aborted 并带「卡在哪个阶段」', () => {
    assert.match(supervisor, /'run\.aborted'/, '超时要写事件留痕');
    assert.match(supervisor, /finishPhase:/, '要写清卡在哪个阶段');
    assert.match(supervisor, /finish_watchdog_timeout/, 'reason 要能一眼认出是这个原因');
  });

  it('写不出事件也必须退出（不许挂在进程表上 —— ADR-125 第一节的契约）', () => {
    // 事件写入包在 try/catch 里，catch 之后仍要走到退出
    const block = supervisor.match(
      /catch \{[\s\S]{0,300}?写不出事件也必须退[\s\S]{0,400}?\}[\s\S]{0,400}?return true;/,
    );
    assert.ok(block, '事件写失败要被吞掉（不阻断退出）');
    assert.match(supervisor, /process\.exit\(1\)/, '处置完必须退出');
  });

  it('**退出前必须释放写集预约** —— process.exit 会跳过 finally 块', () => {
    // `process.exit(1)` 绕过 `finally` → 预约不释放 → 下一片撞写集冲突
    // → 整个队列卡住（ADR-129 二的落盘顺序契约）。
    const tick = supervisor.match(/const onFinishWatchdogTick = async[\s\S]{0,3000}?\n {4}\};/);
    assert.ok(tick, '应能找到看门狗的处置函数');
    assert.match(
      tick[0],
      /guard\.release\(\)/,
      '看门狗处置里必须手动释放预约（finally 块会被 process.exit 跳过）',
    );
  });

  it('收尾流水线每个阶段都要报进度（否则「卡在哪一步」无从取）', () => {
    for (const phase of ['record', 'audit', 'settle', 'transit', 'gate', 'sign', 'done']) {
      assert.ok(
        finish.includes(`onPhase?.('${phase}')`),
        `阶段 ${phase} 必须报进度 —— 否则看门狗分不清卡在哪一步`,
      );
    }
  });

  it('阶段推进要记进已有的心跳文件（不新增状态载体 —— C1）', () => {
    assert.match(heartbeat, /finishPhase\?: string/, '心跳要有阶段字段');
    assert.match(heartbeat, /finishPhaseSince\?: string/, '心跳要有「进入时刻」');
    assert.match(supervisor, /heartbeatFinishPhase/, '主管要把阶段写进心跳');
  });
});
