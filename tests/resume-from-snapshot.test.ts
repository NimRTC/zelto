// 拉闸快照续跑执行路径的直接测试（0722c09 的补网）
//
// 旧验收只钉了 `planResume` 的判定，没有覆盖 `resumeFromHaltSnapshot` 这个
// 真正「起 agent → 重装守卫 → 运行后审计 → 状态收尾」的包装器。
// 本文件用可注入的守卫/门禁/适配器桩把执行路径完整跑起来，钉住三件事：
//
//   1. non-resume 判定不起 agent、不装守卫、不写事件；
//   2. 越界回 frozen、不写 run.finished；
//   3. 成功写 run.resumed 与 run.finished，并清停机、进 frozen。
//
// 这些用例只碰临时目录；agent、钩子与门禁全部由测试桩替代，不拉起真实进程。
// 审计仍走真实 `enforceWriteSet`：这样「越界 → run.aborted → frozen」这条
// 因果链不是靠测试自己复述一遍，而是真的从守卫的审计结果流出来。

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  type ResumeFromSnapshotContext,
  resumeFromHaltSnapshot,
} from '../src/cli/commands/resume-from-snapshot.js';
import type { RuntimeGuard } from '../src/cli/commands/runtime-guard.js';
import { events, store } from '../src/cli/commands/shared.js';
import type { ZeltoConfig } from '../src/core/config/loader.js';
import type { ResumeJudgment } from '../src/core/halt/safe-resume.js';
import type { HaltSnapshot } from '../src/core/halt/snapshot-types.js';
import type { ResumePlan } from '../src/core/lifecycle/resume.js';
import type { ExecutorAdapter } from '../src/core/ports/executor.js';
import type { SliceData } from '../src/core/slice/store.js';

const ORIG_CWD = process.cwd();
const SLICE_ID = 'halt-resume-test';
const SESSION_ID = 'sess-old';
const NEW_SESSION_ID = 'sess-continued';

let root: string;
let calls: {
  createdAdapter: number;
  continued: number;
  installedGuard: number;
  releasedGuard: number;
  autoGated: number;
};

function makeJudgment(decision: ResumeJudgment['decision']): ResumeJudgment {
  return {
    decision,
    reasons: decision === 'resume-from-snapshot' ? [] : ['测试判定：不安全'],
    advisories: [],
    snapshotId: decision === 'resume-from-snapshot' ? 'snap-1' : null,
  };
}

function makePlan(decision: ResumeJudgment['decision'] = 'resume-from-snapshot'): ResumePlan {
  const cwd = join(root, 'worktree');
  const snapshot = {
    schemaVersion: 1,
    id: 'snap-1',
    sliceId: SLICE_ID,
    capturedAt: '2026-01-01T00:00:00.000Z',
    cause: { reason: 'test', scope: null, requestedBy: 'human', haltId: null },
    position: {
      sliceId: SLICE_ID,
      runId: 'run-1',
      sessionId: SESSION_ID,
      agentSessionId: null,
      cwd,
      startupPhase: null,
      lastActivityAt: null,
      lastOutputAt: null,
      outputChunks: 0,
    },
    stdout: { lines: [], truncated: false, totalLines: 0, totalBytes: 0 },
    stderr: { lines: [], truncated: false, totalLines: 0, totalBytes: 0 },
    digest: 'sha256:test',
  } satisfies HaltSnapshot;

  return {
    sliceId: SLICE_ID,
    judgment: makeJudgment(decision),
    sessionId: decision === 'resume-from-snapshot' ? SESSION_ID : null,
    cwd: decision === 'resume-from-snapshot' ? cwd : null,
    summary: decision === 'resume-from-snapshot' ? '从快照续跑' : '全量重跑',
    snapshot,
  };
}

function makeAdapter(): ExecutorAdapter {
  return {
    name: 'test-adapter',
    metadata: {
      version: '1.0.0',
      description: 'test adapter',
      capabilities: {
        resume: true,
        events: false,
        modelSelection: false,
        sessionContinuation: 'load-resume',
        writeGuard: 'hook',
      },
    },
    start: async () => {
      throw new Error('start should not be called in snapshot resume');
    },
    resume: async () => {
      throw new Error('resume should not be called in snapshot resume');
    },
    continueSession: async () => {
      calls.continued += 1;
      return { sessionId: NEW_SESSION_ID };
    },
    getOutput: () => '',
    getAgentSessionId: () => null,
    stop: async () => {},
    events: async () => (async function* () {})(),
    waitForExit: async () => 0,
  };
}

/** `audit()` 的结果决定写集判定；release() 的计数验证所有路径都清理守卫。 */
function makeGuard(violations: string[]): RuntimeGuard {
  return {
    sliceId: SLICE_ID,
    reservation: {
      sliceId: SLICE_ID,
      writes: ['src/**'],
      worktree: null,
      projectRoot: root,
      acquiredAt: '2026-01-01T00:00:00.000Z',
      releasedAt: null,
      pid: process.pid,
    },
    hookRoot: root,
    exec: { command: 'node', args: [] },
    managedPaths: [],
    baselineChanged: [],
    audit: () => ({
      changed: violations.length > 0 ? violations : [],
      violations,
      tampered: [],
      error: null,
    }),
    setAgentPid: async () => true,
    release: async () => {
      calls.releasedGuard += 1;
    },
    attachAgentPid: async () => true,
    attachAgentForSession: async () => true,
  };
}

const fakeConfig = {
  gate: { commands: [], timeoutSec: 1, retry: { max: 0 } },
  agent: { command: 'fake-agent', adapter: 'test-adapter' },
} as unknown as ZeltoConfig;

function ctx(violations: string[]): ResumeFromSnapshotContext {
  const adapter = makeAdapter();
  return {
    projectRoot: root,
    zeltoDir: join(root, '.zelto'),
    sliceId: SLICE_ID,
    store,
    events,
    existingWorktreePath: () => join(root, 'worktree'),
    loadConfigFn: () => fakeConfig,
    createAdapterFn: () => {
      calls.createdAdapter += 1;
      return adapter;
    },
    installResumeGuardFn: async () => {
      calls.installedGuard += 1;
      return makeGuard(violations);
    },
    autoGateAfterRunFn: async () => {
      calls.autoGated += 1;
    },
  };
}

async function makeSlice(): Promise<SliceData> {
  const slice: SliceData = {
    id: SLICE_ID,
    title: 'halt resume test',
    state: 'running',
    spec: { path: 'specs/slices/halt-resume-test.md', frozenHash: null, frozenAt: null },
    acceptance: { dir: 'tests/acceptance/halt-resume-test/', oracleSrc: null },
    baseCommit: null,
    drift: { detected: false, reason: null, at: null },
    trace: { requirements: [], contracts: [], tests: [] },
    traceWaiver: null,
    baseline: false,
    writes: ['src/**'],
    runs: [],
    stall: { class: 'human_halt', autoResolved: 0, gateRetries: 0 },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  await writeFile(join(root, '.zelto', 'slices', `${SLICE_ID}.json`), JSON.stringify(slice));
  return slice;
}

async function eventTypes(): Promise<string[]> {
  return (await events.read(SLICE_ID)).map((e) => e.type);
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'zelto-resume-snapshot-'));
  await mkdir(join(root, '.zelto', 'slices'), { recursive: true });
  await mkdir(join(root, '.zelto', 'events'), { recursive: true });
  calls = { createdAdapter: 0, continued: 0, installedGuard: 0, releasedGuard: 0, autoGated: 0 };
  // shared 里的 store / events 用相对路径，越界处理会写到这里；
  // 切 cwd 让被测路径与断言路径落在同一份临时状态上。
  process.chdir(root);
  await makeSlice();
});

afterEach(async () => {
  process.chdir(ORIG_CWD);
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
});

describe('resumeFromHaltSnapshot —— 真执行路径', () => {
  it('non-resume 判定：不起 agent、不装守卫、不写事件', async () => {
    const result = await resumeFromHaltSnapshot(ctx([]), { plan: makePlan('full-rerun') });

    assert.equal(result.action, 'full-rerun');
    assert.equal(result.sessionId, undefined);
    assert.match(result.message, /全量重跑/);
    assert.equal(calls.createdAdapter, 0);
    assert.equal(calls.continued, 0);
    assert.equal(calls.installedGuard, 0);
    assert.equal(calls.releasedGuard, 0);
    assert.deepEqual(await eventTypes(), []);
    assert.equal((await store.read(SLICE_ID)).state, 'running');
  });

  it('写集越界：退回 frozen、不写 run.finished、守卫释放', async () => {
    const result = await resumeFromHaltSnapshot(ctx(['secret.txt']), {
      plan: makePlan(),
      runId: 'run-2',
    });

    assert.equal(result.action, 'continued');
    assert.match(result.message, /越界.*secret\.txt.*frozen/);
    const slice = await store.read(SLICE_ID);
    assert.equal(slice.state, 'frozen', '越界必须退回可重跑状态');
    assert.equal(slice.stall.class, 'human_halt', '不伪造停机已被人解决');
    assert.equal(slice.runs.length, 1);
    assert.equal(slice.runs[0].phase, 'resume');
    const types = await eventTypes();
    assert.ok(types.includes('run.resumed'));
    assert.ok(types.includes('run.aborted'));
    assert.ok(!types.includes('run.finished'), '越界不能写完成事件');
    assert.equal(calls.autoGated, 0, '越界不能进自动门禁');
    assert.equal(calls.releasedGuard, 1, '越界路径也必须释放守卫');
  });

  it('成功续跑：写 run.resumed / run.finished，清停机并进 frozen', async () => {
    const result = await resumeFromHaltSnapshot(ctx([]), { plan: makePlan(), runId: 'run-2' });

    assert.equal(result.action, 'continued');
    assert.equal(result.sessionId, NEW_SESSION_ID);
    const slice = await store.read(SLICE_ID);
    assert.equal(slice.state, 'frozen');
    assert.equal(slice.stall.class, null);
    assert.equal(slice.runs.length, 1);
    assert.equal(slice.runs[0].phase, 'resume');
    const types = await eventTypes();
    assert.deepEqual(
      types.filter((t) => t === 'run.resumed' || t === 'run.finished'),
      ['run.resumed', 'run.finished'],
    );
    assert.equal(calls.installedGuard, 1);
    assert.equal(calls.autoGated, 1);
    assert.equal(calls.releasedGuard, 1);
  });
});
