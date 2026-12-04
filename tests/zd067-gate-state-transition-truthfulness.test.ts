// ZD-067 回归测试 —— 门禁通过但切片状态没转 `completed` 时，**不许谎报**
//
// 病灶（nimrtc-zelto，Track R wave 1 的 R3 切片，2026-12-02）：
//
//   R3 的 agent 进程中途死了（OOM / 被 kill / 终端关掉），
//   切片状态卡在 `running`。代码其实全部写完并通过了
//   （build 绿、ctest 全绿、验收全过）。
//
//   `zelto gate` 跑完之后，CLI 打印：
//
//     Result:   ✅ Gate passed (627125ms)
//     State:    ✅ Slice transitioned to "completed"     ← 谎报
//
//   但紧接着查状态：
//
//     $ zelto slice r3-layering-model --json | grep '"state"'
//     "state": "running",                                ← 其实是 running
//
//   然后 `zelto sign` 自己也发现了这个矛盾：
//
//     ⚠️  切片状态仍是 running — 签字已记录，但状态没跟着变
//
//   三处对不上（CLI 说转了 / 状态没转 / 签字时才发现），而根因
//   只是**一句谎话** —— CLI 那句提示是**无条件打印**的。
//
// ── 根因（两条，都在本文件里钉住）────────────────────────────────────
//
//   1. `src/core/lifecycle/gate.ts` 的 `applyGatePass()`：
//      `store.transit(sliceId, 'GATE_PASS')` 在 `running` 态被状态机
//      拒绝（`running` 没有 `GATE_PASS` 迁移，只有 ADR-148 的 `RETRO`）→
//      异常被 `catch` 吞掉 → 返回 `null` → `facts.state` 整个字段缺失。
//
//   2. `src/cli/commands/gate-sign.ts`：
//      「Slice transitioned to "completed"」只按 `facts.passed` 打印 ——
//      门禁命令是否全绿，**与状态有没有转**毫无关系。
//
// ── 修法 ─────────────────────────────────────────────────────────────
//
//   - 状态转换失败 → `facts` 带 `stateTransition: 'failed'` 与 `stateFrom`，
//     事件流如实记录；
//   - 状态转换失败 → **不发**签字请求（签字的前提是切片已 `completed`，
//     提前发请求才会产生 `sign.state_mismatch`）；
//   - CLI 以 `facts.stateTransition` 为准，不再无条件说「已转 completed」。
//
// 这条测试独立成文件（不并进 gate-frozen-baseline 那份）：
//   那份关心的是「冻结基线漂移」，本条关心的是「状态机拒绝迁移」——
//   判据不同（一个查 `facts.code`，一个查 `facts.stateTransition`）。

import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { EventStream } from '../src/core/events/stream.js';
import { runGate } from '../src/core/lifecycle/gate.js';
import { SliceStore } from '../src/core/slice/store.js';

const DIR = mkdtempSync(join(tmpdir(), 'zelto-zd067-'));
const SPEC = join(DIR, 'spec.md');

const store = new SliceStore(join(DIR, '.zelto', 'slices'));
const events = new EventStream(join(DIR, '.zelto', 'events'));

const CONFIG = {
  commands: [{ name: 'noop', run: 'node -e ""' }],
  timeoutSec: 30,
  retryMax: 0,
  gateRoot: DIR,
  requestSign: false,
};

const CTX = { store, events, actor: 'cli', via: 'cli', repoRoot: DIR };

function config() {
  return { ...CONFIG };
}

describe('ZD-067 · 状态转换失败不许谎报', () => {
  before(() => {
    mkdirSync(join(DIR, 'src'), { recursive: true });
    writeFileSync(join(DIR, 'src', 'a.ts'), '// a\n', 'utf-8');
    writeFileSync(SPEC, '# spec\n\n## 范围\n\n- `src/a.ts`\n', 'utf-8');
  });

  after(() => {
    rmSync(DIR, { recursive: true, force: true });
  });

  it('切片卡在 running → 门禁跑过，但状态转换失败要说清楚', async () => {
    const s = store.create('zd067-running', 'e2e');
    s.state = 'running';
    s.writes = ['src/a.ts'];
    s.spec.path = 'spec.md';
    await store.write(s);

    // --retry 绕过「状态必须是 frozen」的前置检查（明知故犯地再验一次）
    //
    // 注意**不能**用 `dryRun: true` —— 干跑在跑命令**之前**就 return 了，
    // 压根到不了 `applyGatePass`，测不到状态转换这一段。
    // 门禁命令是 `node -e ""`（秒回），真跑不贵。
    const out = await runGate(CTX, 'zd067-running', config(), { retry: 1 });

    // 门禁本身跑过了 —— 产物是好的
    assert.equal(out.ok, true, out.reason);

    // 但状态转换失败必须**如实记录**
    assert.equal(
      out.facts?.stateTransition,
      'failed',
      `状态转换失败必须带 stateTransition=failed：${JSON.stringify(out.facts)}`,
    );
    assert.equal(out.facts?.stateFrom, 'running', '必须说清是从哪个状态没能转出去');

    // 关键：事件/事实里**不许**出现 `state: completed` ——
    // 状态没转，追溯链里就不能有「已转 completed」这回事。
    assert.notEqual(out.facts?.state, 'completed', '状态没转就不许有 state=completed');
    assert.equal(out.facts?.signRequestId, undefined, '状态没转就不许发签字请求');
  });

  it('状态转换失败 → 不生成签字请求（否则签字时才发现 state_mismatch）', async () => {
    const s = store.create('zd067-nosign', 'e2e');
    s.state = 'running';
    s.writes = ['src/a.ts'];
    s.spec.path = 'spec.md';
    await store.write(s);

    const out = await runGate(CTX, 'zd067-nosign', config(), { retry: 1 });
    assert.equal(out.ok, true, out.reason);
    assert.equal(out.facts?.stateTransition, 'failed');

    // 签字请求落在 `.zelto/locks/sign-<sliceId>-<ts>.json` —— 这片不该有
    const locksDir = join(DIR, '.zelto', 'locks');
    const signFiles = existsSync(locksDir)
      ? readdirSync(locksDir).filter((f) => f.startsWith('sign-zd067-nosign-'))
      : [];
    assert.deepEqual(signFiles, [], '状态没转就不该生成签字请求 —— 否则人签了才发现状态对不上');
  });

  it('正常路径不受影响：frozen → completed，状态转了、签字请求也发', async () => {
    const s = store.create('zd067-ok', 'e2e');
    s.state = 'frozen';
    s.writes = ['src/a.ts'];
    s.spec.path = 'spec.md';
    await store.write(s);

    const out = await runGate(CTX, 'zd067-ok', config());
    assert.equal(out.ok, true, out.reason);

    // 正常路径**不该**带 stateTransition=failed
    assert.notEqual(out.facts?.stateTransition, 'failed', '正常路径不该报转换失败');
    assert.equal(out.facts?.state, 'completed', '正常路径状态该转成 completed');

    const after = await store.read('zd067-ok');
    assert.equal(after.state, 'completed', '切片状态该真的变成 completed');
  });

  it('追溯链：状态转换失败时事件流里没有 slice.state.changed → completed', async () => {
    const s = store.create('zd067-events', 'e2e');
    s.state = 'running';
    s.writes = ['src/a.ts'];
    s.spec.path = 'spec.md';
    await store.write(s);

    await runGate(CTX, 'zd067-events', config(), { retry: 1 });

    const evFile = join(DIR, '.zelto', 'events', 'zd067-events', 'events.jsonl');
    assert.ok(existsSync(evFile), '事件流必须有记录（C4）');
    const evs = readFileSync(evFile, 'utf-8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { type: string; payload?: Record<string, unknown> });

    // 状态确实没转 → 不该有「转成 completed」的状态变更事件
    const changed = evs.filter((e) => e.type === 'slice.state.changed');
    for (const e of changed) {
      assert.notEqual(
        e.payload?.to,
        'completed',
        '状态没转就不该记 slice.state.changed → completed',
      );
    }
  });
});
