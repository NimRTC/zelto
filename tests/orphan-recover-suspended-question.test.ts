/**
 * 挂起等回答的那一轮不是孤儿 —— 孤儿收尾不许重放它。
 *
 * 病灶（实测 `adr181-a-server-ownership-metadata`，2026-12-17）：
 *
 *   01:44  起跑，runId = adr181-a-…#2026-12-17T01:44:02Z
 *   02:16  agent 退出，提问登记、切片挂起（agent_question）、预约释放、
 *          监督进程退出。这一轮**没有** run.finished。
 *   03:30  某个入口（status / reap / resume 都会调）跑了 `recoverOrphanRuns`：
 *          它只问「这一轮有没有结论」→ 没有 → 当成没人管的孤儿 →
 *          重放 finishRun → 同一份会话输出被再解析一次 →
 *          **同一条问题登记了第二遍**（q-…1797478217005）。
 *
 *   后果：驾驶舱报「切片有 2 个待答问题，无法确定回答哪一个」，
 *   人必须先把重复的那条答掉才能续跑。
 *
 * 为什么「没有结论」不能当成「没人收尾」：`zelto answer` 的续跑归属
 * （ADR-130，`resumeRunIdForAnswer`）正是靠「没有结论 + 停在 agent_question」
 * 认定「这一轮在等这次回答」。挂起的那一轮不写结论是**设计**。
 *
 * 修法：`recoverOne` 在补写之前先判「这一轮是不是在等人回答」
 * （`isRunAwaitingHumanAnswer`，core/question/awaiting.ts，纯计算 C3）。
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { recoverOrphanRuns } from '../src/cli/commands/orphan-recover.js';
import { isRunAwaitingHumanAnswer } from '../src/core/question/awaiting.js';
import type { QuestionRecord } from '../src/core/question/types.js';

const SLICE_ID = 'slice-suspended';
const SESSION_ID = `claude-agent-${SLICE_ID}-1`;
const RUN_ID = `${SLICE_ID}#2026-12-17T01:44:02Z`;
const STARTED_AT = '2026-12-17T01:44:07.895Z';

const QUESTION_OUTPUT = [
  'write set blocked',
  '<<<ZELTO_QUESTION',
  'type: blocker',
  'question: 是否批准把验收目录加入本片写集？',
  'options: 批准 | 不批准',
  '>>>',
].join('\n');

function question(overrides: Partial<QuestionRecord> = {}): QuestionRecord {
  return {
    id: `q-${SLICE_ID}-1`,
    sliceId: SLICE_ID,
    type: 'blocker',
    severity: 'blocking',
    question: '是否批准把验收目录加入本片写集？',
    options: ['批准', '不批准'],
    status: 'pending',
    askedAt: '2026-12-17T02:16:54.938Z',
    answeredAt: null,
    answer: null,
    zeltoSessionId: SESSION_ID,
    agentSessionId: 'agent-uuid',
    adapterName: 'claude-agent',
    ...overrides,
  };
}

const answeredEvent = {
  type: 'question.answered',
  ts: '2026-12-17T03:32:53.438Z',
  payload: { questionId: `q-${SLICE_ID}-1` },
};
const resumedEvent = {
  type: 'run.resumed',
  ts: '2026-12-17T03:32:54.082Z',
  payload: { questionId: `q-${SLICE_ID}-1` },
};

describe('挂起等回答的一轮不是孤儿', () => {
  // ─── 判据本身（纯函数）────────────────────────────────────────────────

  it('pending 的问题 = 还在等回答', () => {
    assert.equal(isRunAwaitingHumanAnswer([question()], [], STARTED_AT), true);
  });

  it('已答但答案还没送到 agent（没有 run.resumed）= 仍在等', () => {
    const q = question({ status: 'answered', answer: '批准', answeredAt: answeredEvent.ts });
    assert.equal(isRunAwaitingHumanAnswer([q], [answeredEvent], STARTED_AT), true);
  });

  it('已答且已续跑（run.resumed 带同一 questionId）= 不再等', () => {
    const q = question({ status: 'answered', answer: '批准', answeredAt: answeredEvent.ts });
    assert.equal(isRunAwaitingHumanAnswer([q], [answeredEvent, resumedEvent], STARTED_AT), false);
  });

  it('更早轮次遗留的 pending 问题不堵住后来的收尾', () => {
    // 问题在本轮起跑**之前**提出 → 不属于这一轮
    const q = question({ askedAt: '2026-12-17T00:10:00.000Z' });
    assert.equal(isRunAwaitingHumanAnswer([q], [], STARTED_AT), false);
  });

  it('没有问题记录 = 不在等回答', () => {
    assert.equal(isRunAwaitingHumanAnswer([], [], STARTED_AT), false);
  });

  // ─── 端到端：孤儿收尾真的不再重放 ──────────────────────────────────────

  describe('recoverOrphanRuns', () => {
    const originalCwd = process.cwd();
    let dir: string;

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'zelto-orphan-question-'));
      process.chdir(dir);
      for (const sub of ['slices', 'events', 'sessions', 'tasks', 'questions', 'locks']) {
        mkdirSync(join(dir, '.zelto', sub), { recursive: true });
      }
      // 切片：卡在 running，停机分类是提问回路（人在回答前不会解卡）
      writeFileSync(
        join(dir, '.zelto', 'slices', `${SLICE_ID}.json`),
        JSON.stringify({
          id: SLICE_ID,
          title: SLICE_ID,
          state: 'running',
          spec: { path: `specs/slices/${SLICE_ID}.md` },
          writes: ['src/x.ts'],
          trace: { requirements: ['R: x'], contracts: [], tests: [] },
          runs: [],
          stall: { class: 'agent_question', autoResolved: 0, gateRetries: 0 },
          clarifyRounds: 0,
        }),
      );
      // 会话：agent 已退出（已终态，pid 全灭）
      writeFileSync(
        join(dir, '.zelto', 'sessions', `${SESSION_ID}.json`),
        JSON.stringify({
          sessionId: SESSION_ID,
          sliceId: SLICE_ID,
          status: 'completed',
          exitCode: 0,
          startedAt: STARTED_AT,
          lastActivityAt: '2026-12-17T02:16:47.581Z',
          runId: RUN_ID,
          output: [QUESTION_OUTPUT],
        }),
      );
      // 任务：监督进程已退出
      writeFileSync(
        join(dir, '.zelto', 'tasks', `task-${SLICE_ID}-1.json`),
        JSON.stringify({
          taskId: `task-${SLICE_ID}-1`,
          sliceId: SLICE_ID,
          sessionId: SESSION_ID,
          startedAt: STARTED_AT,
          status: 'completed',
          runId: RUN_ID,
        }),
      );
      // 问题：已登记、仍 pending（人还没答）
      writeFileSync(
        join(dir, '.zelto', 'questions', `q-${SLICE_ID}-1.json`),
        JSON.stringify(question()),
      );
    });

    afterEach(() => {
      process.chdir(originalCwd);
      rmSync(dir, { recursive: true, force: true });
    });

    it('这一轮在等回答时不补写收尾，也不登记第二条问题', async () => {
      const result = await recoverOrphanRuns({ sliceIds: [SLICE_ID], write: () => {} });

      assert.equal(result.recovered.length, 0, '挂起的一轮不该被补写收尾');
      const questions = readdirSync(join(dir, '.zelto', 'questions')).filter((f) =>
        f.endsWith('.json'),
      );
      assert.equal(questions.length, 1, '同一条问题不许登记第二遍');
    });
  });
});
