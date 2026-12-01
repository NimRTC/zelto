// 追认（retro）的判定与拒绝路径 —— ADR-148
//
// ── 为什么要有这个 ────────────────────────────────────────────────────
//
// 「代码已经落地、但治理记录停在 `draft`」是**一类**问题，不是一片切片：
//
// - 开发中途改了主意，直接把代码合进主干，切片就没人管了；
// - 老项目迁移到 zelto 时，历史代码全在，追溯记录是空的；
// - agent 跑完但 CLI 崩了 —— 代码在，状态停在 `running`。
//
// zelto 原本对这类情况**没有任何出口** —— 人只能 `zelto abandon`
// （丢掉追溯）或手工改状态文件（绕过事件流，违反 C4）。
//
// `zelto retro` 是那个出口。而它是**给人签字的动作** ——
// 判据必须能一条条说清，所以这里的用例**大量断言拒绝路径**：
// 该拒的必须拒，拒的理由必须说清。
//
// ── 为什么用真 git 仓库而不是 mock ─────────────────────────────────
//
// 判据的核心是「产物在不在目标 ref 的树上」——
// 那是 git 事实，mock 掉就等于把判据本身也 mock 掉了。
// 所以这里造**真的临时 git 仓库**，真的提交文件，真的核实。

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { retroSlice } from '../src/core/lifecycle/retro.js';
import { hasGlobWrite, isRetroEligibleState } from '../src/core/retro/evidence.js';
import { SliceStore } from '../src/core/slice/store.js';
import { EventStream } from '../src/core/events/stream.js';
import { transitionSlice, type SliceState } from '../src/core/slice/state.js';

// ─── 测试夹具 ─────────────────────────────────────────────────────────

/** 一个真的 git 仓库 + 一片切片 + 一个 store/events。 */
interface Fixture {
  repoRoot: string;
  store: SliceStore;
  events: EventStream;
  /** 造一片切片并写盘 */
  writeSlice(id: string, state: SliceState, writes: string[]): Promise<void>;
  /** 在仓库里提交一个文件（产物） */
  commit(path: string, content: string): void;
  /** 造一条分支，把某个文件提交上去（产物在分支上但不在 HEAD） */
  commitOnBranch(branch: string, path: string, content: string): void;
  cleanup(): void;
}

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function makeFixture(): Fixture {
  const repoRoot = mkdtempSync(join(tmpdir(), 'zelto-retro-'));
  const zeltoDir = join(repoRoot, '.zelto');

  git(['init', '-q'], repoRoot);
  git(['config', 'user.email', 'test@example.com'], repoRoot);
  git(['config', 'user.name', 'Test'], repoRoot);
  git(['config', 'commit.gpgsign', 'false'], repoRoot);
  mkdirSync(join(zeltoDir, 'slices'), { recursive: true });
  mkdirSync(join(zeltoDir, 'events'), { recursive: true });

  const store = new SliceStore(join(zeltoDir, 'slices'));
  const events = new EventStream(join(zeltoDir, 'events'));

  return {
    repoRoot,
    store,
    events,
    async writeSlice(id: string, state: SliceState, writes: string[]) {
      const slice = store.create(id, `切片 ${id}`);
      slice.state = state;
      slice.writes = writes;
      slice.baseline = false;
      await store.write(slice);
    },
    commit(path: string, content: string) {
      const full = join(repoRoot, path);
      mkdirSync(join(full, '..'), { recursive: true });
      writeFileSync(full, content, 'utf-8');
      git(['add', '-A'], repoRoot);
      git(['commit', '-q', '-m', `add ${path}`], repoRoot);
    },
    commitOnBranch(branch: string, path: string, content: string) {
      git(['checkout', '-q', '-b', branch], repoRoot);
      const full = join(repoRoot, path);
      mkdirSync(join(full, '..'), { recursive: true });
      writeFileSync(full, content, 'utf-8');
      git(['add', '-A'], repoRoot);
      git(['commit', '-q', '-m', `add ${path} on ${branch}`], repoRoot);
      git(['checkout', '-q', '-'], repoRoot);
    },
    cleanup() {
      rmSync(repoRoot, { recursive: true, force: true });
    },
  };
}

/** 跑一次追认。 */
async function retro(
  fx: Fixture,
  id: string,
  reason = '代码早已落地，只是记录没跟上',
  target = 'HEAD',
) {
  return retroSlice(
    { repoRoot: fx.repoRoot, store: fx.store, events: fx.events, actor: 'cli', via: 'cli' },
    id,
    { reason, target },
  );
}

// ─── 验收标准 1：产物在目标上 → 追认成功，状态变 completed ────────────

describe('追认（ADR-148）', () => {
  it('产物在落点上 → 追认成功，状态变 completed', async () => {
    const fx = makeFixture();
    try {
      fx.commit('src/feature.ts', 'export const x = 1;\n');
      await fx.writeSlice('slice-a', 'draft', ['src/feature.ts']);

      const outcome = await retro(fx, 'slice-a');

      assert.equal(outcome.ok, true, outcome.reason);
      const slice = await fx.store.read('slice-a');
      assert.equal(slice.state, 'completed');
    } finally {
      fx.cleanup();
    }
  });

  it('从 running 追认也成立（agent 跑完但 CLI 崩了）', async () => {
    const fx = makeFixture();
    try {
      fx.commit('src/feature.ts', 'export const x = 1;\n');
      await fx.writeSlice('slice-r', 'running', ['src/feature.ts']);

      const outcome = await retro(fx, 'slice-r');

      assert.equal(outcome.ok, true, outcome.reason);
      assert.equal((await fx.store.read('slice-r')).state, 'completed');
    } finally {
      fx.cleanup();
    }
  });

  // ── 验收标准 2：产物不在目标上 → 拒绝，并列出缺失路径 ──────────────

  it('产物不在落点上 → 拒绝，并列出缺失路径', async () => {
    const fx = makeFixture();
    try {
      fx.commit('src/other.ts', 'x\n');
      await fx.writeSlice('slice-b', 'draft', ['src/missing.ts']);

      const outcome = await retro(fx, 'slice-b');

      assert.equal(outcome.ok, false);
      assert.match(outcome.reason, /产物不在落点/);
      const missing = (outcome.facts as { missing?: string[] })?.missing ?? [];
      assert.deepEqual(missing, ['src/missing.ts']);
      // 状态**没变** —— 拒绝就不能动记录
      assert.equal((await fx.store.read('slice-b')).state, 'draft');
    } finally {
      fx.cleanup();
    }
  });

  // ── 验收标准 3：写集全是 glob → 拒绝 ───────────────────────────────

  it('写集全是 glob → 拒绝（无法逐条核实）', async () => {
    const fx = makeFixture();
    try {
      fx.commit('src/feature.ts', 'x\n');
      await fx.writeSlice('slice-c', 'draft', ['src/**']);

      const outcome = await retro(fx, 'slice-c');

      assert.equal(outcome.ok, false);
      assert.match(outcome.details.join('\n'), /glob/);
      assert.match(outcome.details.join('\n'), /无法逐条核实/);
    } finally {
      fx.cleanup();
    }
  });

  it('hasGlobWrite 认得出 glob（判据本身也要被测）', () => {
    assert.equal(hasGlobWrite(['src/**']), true);
    assert.equal(hasGlobWrite(['src/a?.ts']), true);
    assert.equal(hasGlobWrite(['src/a.ts']), false);
    assert.equal(hasGlobWrite([]), false);
  });

  // ── 验收标准 4：写集为空 → 拒绝 ───────────────────────────────────

  it('写集为空 → 拒绝（没有产物可核实）', async () => {
    const fx = makeFixture();
    try {
      await fx.writeSlice('slice-d', 'draft', []);

      const outcome = await retro(fx, 'slice-d');

      assert.equal(outcome.ok, false);
      assert.match(outcome.details.join('\n'), /没有写集/);
    } finally {
      fx.cleanup();
    }
  });

  // ── 验收标准 5：终态切片 → 拒绝 ───────────────────────────────────

  it('终态切片 → 拒绝（completed 不必追认，abandoned 推翻人的决定）', async () => {
    const fx = makeFixture();
    try {
      fx.commit('src/feature.ts', 'x\n');
      await fx.writeSlice('slice-e1', 'completed', ['src/feature.ts']);
      await fx.writeSlice('slice-e2', 'abandoned', ['src/feature.ts']);

      const done = await retro(fx, 'slice-e1');
      assert.equal(done.ok, false);
      assert.match(done.reason, /不能追认/);

      const gone = await retro(fx, 'slice-e2');
      assert.equal(gone.ok, false);
      assert.match(gone.reason, /不能追认/);
    } finally {
      fx.cleanup();
    }
  });

  it('可追认的状态清单就是那四个', () => {
    assert.equal(isRetroEligibleState('draft'), true);
    assert.equal(isRetroEligibleState('clarifying'), true);
    assert.equal(isRetroEligibleState('frozen'), true);
    assert.equal(isRetroEligibleState('running'), true);
    assert.equal(isRetroEligibleState('completed'), false);
    assert.equal(isRetroEligibleState('abandoned'), false);
  });

  // ── 验收标准 6：产物在分支上但不在落点 → 拒绝 ─────────────────────

  it('产物在别处分支上但不在落点 → 拒绝', async () => {
    const fx = makeFixture();
    try {
      fx.commit('src/base.ts', 'x\n');
      fx.commitOnBranch('other/branch', 'src/elsewhere.ts', 'y\n');
      await fx.writeSlice('slice-f', 'draft', ['src/elsewhere.ts']);

      // 落点是 HEAD —— 产物在别的分支上，不在 HEAD 的树上
      const outcome = await retro(fx, 'slice-f');

      assert.equal(outcome.ok, false);
      assert.match(outcome.reason, /产物不在落点/);
    } finally {
      fx.cleanup();
    }
  });

  // ── 验收标准 7：事件带 satisfied / target / reason ─────────────────

  it('追认事件带 satisfied / target / reason（审计要能回答「核实了什么」）', async () => {
    const fx = makeFixture();
    try {
      fx.commit('src/feature.ts', 'x\n');
      fx.commit('src/other.ts', 'y\n');
      await fx.writeSlice('slice-g', 'draft', ['src/feature.ts', 'src/other.ts']);

      const outcome = await retro(fx, 'slice-g', '我确认这两份产物已经在主干上');
      assert.equal(outcome.ok, true, outcome.reason);

      const stream = await fx.events.read('slice-g');
      const retroEvent = stream.find((e) => e.type === 'slice.retrospected');
      assert.ok(retroEvent, '必须有 slice.retrospected 事件');

      const payload = retroEvent.payload as {
        satisfied?: string[];
        target?: string;
        reason?: string;
        previousState?: string;
      };
      assert.equal(payload.target, 'HEAD');
      assert.deepEqual([...(payload.satisfied ?? [])].sort(), [
        'src/feature.ts',
        'src/other.ts',
      ]);
      assert.equal(payload.reason, '我确认这两份产物已经在主干上');
      assert.equal(payload.previousState, 'draft');
    } finally {
      fx.cleanup();
    }
  });

  it('状态迁移也留痕（slice.state.changed）', async () => {
    const fx = makeFixture();
    try {
      fx.commit('src/feature.ts', 'x\n');
      await fx.writeSlice('slice-h', 'draft', ['src/feature.ts']);

      await retro(fx, 'slice-h');

      const stream = await fx.events.read('slice-h');
      const changed = stream.find((e) => e.type === 'slice.state.changed');
      assert.ok(changed, '必须有 slice.state.changed 事件');
      const payload = changed.payload as { from?: string; to?: string; event?: string };
      assert.equal(payload.from, 'draft');
      assert.equal(payload.to, 'completed');
      assert.equal(payload.event, 'RETRO');
    } finally {
      fx.cleanup();
    }
  });

  // ── 验收标准 8：追认后待办清单里不再有这片 ───────────────────────

  it('追认后待办清单里不再有这片', async () => {
    const fx = makeFixture();
    try {
      fx.commit('src/feature.ts', 'x\n');
      await fx.writeSlice('slice-i', 'draft', ['src/feature.ts']);

      // 追认前：`collectSliceStateTodos` 会报它（draft 有对应动作）
      const { collectSliceStateTodos } = await import('../src/core/pending/collect.js');
      const before = collectSliceStateTodos(
        new Map([['slice-i', await fx.store.read('slice-i')]]),
      );
      assert.equal(before.length, 1, '追认前它应该在待办里');

      await retro(fx, 'slice-i');

      const after = collectSliceStateTodos(
        new Map([['slice-i', await fx.store.read('slice-i')]]),
      );
      assert.equal(after.length, 0, '追认后它不该再在待办里');
    } finally {
      fx.cleanup();
    }
  });

  // ── 验收标准 9：追认不合并、不签字 ────────────────────────────────

  it('追认不合并、不签字（只写「完成」，不碰别的）', async () => {
    const fx = makeFixture();
    try {
      fx.commit('src/feature.ts', 'x\n');
      await fx.writeSlice('slice-j', 'draft', ['src/feature.ts']);

      await retro(fx, 'slice-j');

      const stream = await fx.events.read('slice-j');
      const types = stream.map((e) => e.type);
      assert.ok(!types.includes('merge.completed'), '不该有合并事件');
      assert.ok(!types.includes('sign.approved'), '不该有签字事件');
      assert.ok(!types.includes('sign.requested'), '不该有签字请求');
      assert.ok(!types.includes('gate.executed'), '不该有门禁事件 —— 追认没跑过门禁');
    } finally {
      fx.cleanup();
    }
  });

  // ── 理由必填 ──────────────────────────────────────────────────────

  it('没给理由 → 拒绝（理由必进事件流）', async () => {
    const fx = makeFixture();
    try {
      fx.commit('src/feature.ts', 'x\n');
      await fx.writeSlice('slice-k', 'draft', ['src/feature.ts']);

      const outcome = await retro(fx, 'slice-k', '   ');

      assert.equal(outcome.ok, false);
      assert.match(outcome.reason, /理由/);
    } finally {
      fx.cleanup();
    }
  });

  it('切片不存在 → 拒绝', async () => {
    const fx = makeFixture();
    try {
      const outcome = await retro(fx, 'no-such-slice');
      assert.equal(outcome.ok, false);
      assert.match(outcome.reason, /不存在/);
    } finally {
      fx.cleanup();
    }
  });

  // ── 状态机：RETRO 是独立转换，不复用 GATE_PASS ────────────────────

  it('RETRO 是独立转换 —— 不复用 GATE_PASS（事件流不许说假话）', () => {
    // GATE_PASS 的语义是「门禁②跑过了」—— 追认**没跑过门禁**。
    assert.equal(transitionSlice('draft', 'RETRO'), 'completed');
    assert.equal(transitionSlice('frozen', 'RETRO'), 'completed');
    assert.equal(transitionSlice('running', 'RETRO'), 'completed');
    assert.equal(transitionSlice('clarifying', 'RETRO'), 'completed');
    // 终态没有 RETRO —— 追认终态没有意义
    assert.throws(() => transitionSlice('completed', 'RETRO'));
    assert.throws(() => transitionSlice('abandoned', 'RETRO'));
  });

  it('事件类型已进契约（事件枚举要对得上）', async () => {
    const { EVENT_TYPES } = await import('../src/core/events/stream.js');
    assert.ok(EVENT_TYPES.includes('slice.retrospected'));
  });
});
