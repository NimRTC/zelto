/**
 * 同一会话的同一提问只登记一次。
 *
 * 病灶（实测 `adr181-a-server-ownership-metadata`，2026-12-17）：
 * 一轮 supervisor 收尾写下问题、挂起切片、释放预约，但任务文件当时没收尾；
 * 之后孤儿恢复/重启路径对**同一个会话**又跑了一遍 `finishRun` →
 * `detectQuestion` 再解析一次输出尾部那块标记 → 无条件 `raise` →
 * 队列里出现两条逐字相同的 pending 问题（
 * `q-…-1797473814938` 与 `q-…-1797478217005`）。
 *
 * 后果：驾驶舱报「切片有 2 个待答问题，无法确定回答哪一个」，
 * 人必须先把重复的那条答掉才能续跑 —— 而两条其实是同一件事。
 *
 * 修法：`detectQuestion` 在 `raise` 之前用 `isAlreadyRegistered`
 * （与 ADR-170 恢复扫描同一个判据：会话 id + 类型 + 问题正文）判重。
 * 已答过的重复也不返回 —— 把切片再挂到一条已答的问题上，它永远解不开。
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { detectQuestion } from '../src/cli/commands/question.js';
import type { ExecutorAdapter } from '../src/core/ports/executor.js';
import { QuestionStore } from '../src/core/question/index.js';

const QUESTION_OUTPUT = [
  'I am blocked on the write set.',
  '<<<ZELTO_QUESTION',
  'type: blocker',
  'question: 是否批准把验收目录加入本片写集？',
  'options: 批准 | 不批准',
  '>>>',
].join('\n');

/** 只提供 detectQuestion 用到的那几个成员（提问检测不碰别的东西）。 */
function fakeAdapter(output: string): ExecutorAdapter {
  return {
    name: 'fake-adapter',
    metadata: { name: 'fake-adapter', capabilities: {} },
    getOutput: () => output,
    getAgentSessionId: () => 'agent-uuid-1',
  } as unknown as ExecutorAdapter;
}

describe('提问登记幂等（同一会话的同一问题只登记一次）', () => {
  const originalCwd = process.cwd();
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'zelto-q-dedup-'));
    process.chdir(dir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    rmSync(dir, { recursive: true, force: true });
  });

  it('第二次检测同一会话的同一问题不再新增记录', async () => {
    const adapter = fakeAdapter(QUESTION_OUTPUT);
    const first = await detectQuestion('slice-1', adapter, 'sess-1');
    const second = await detectQuestion('slice-1', adapter, 'sess-1');

    assert.ok(first);
    assert.ok(second);
    assert.equal(second.id, first.id, '重复检测必须返回同一条记录');

    const store = new QuestionStore({ baseDir: join(dir, '.zelto', 'questions') });
    const bySlice = await store.listBySlice('slice-1');
    assert.equal(bySlice.length, 1, '队列里只能有一条');
    assert.equal((await store.listPending('slice-1')).length, 1);
  });

  it('问题已答过时重复检测不再返回它（切片不能被挂回已答的问题）', async () => {
    const adapter = fakeAdapter(QUESTION_OUTPUT);
    const first = await detectQuestion('slice-1', adapter, 'sess-1');
    assert.ok(first);

    const store = new QuestionStore({ baseDir: join(dir, '.zelto', 'questions') });
    await store.answer(first.id, '批准');

    assert.equal(await detectQuestion('slice-1', adapter, 'sess-1'), null);
    assert.equal((await store.listPending('slice-1')).length, 0);
  });

  it('不同会话的同一问题仍各自登记（判重按会话，不按正文）', async () => {
    const adapter = fakeAdapter(QUESTION_OUTPUT);
    const a = await detectQuestion('slice-1', adapter, 'sess-a');
    const b = await detectQuestion('slice-1', adapter, 'sess-b');

    assert.ok(a);
    assert.ok(b);
    assert.notEqual(a.id, b.id);
  });

  it('输出里没有标记时不登记任何东西', async () => {
    assert.equal(await detectQuestion('slice-1', fakeAdapter('all done'), 'sess-1'), null);
    const store = new QuestionStore({ baseDir: join(dir, '.zelto', 'questions') });
    assert.equal((await store.listBySlice('slice-1')).length, 0);
  });
});
