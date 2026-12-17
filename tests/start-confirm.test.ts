// `zelto start` 起跑确认的文案生成。
//
// 病灶：原来无论切片处于什么状态都固定打印
//   This will: create → freeze → run an AI agent
// 而下一行又打印 `?? Already exists` / `?? Already frozen`。
// 同一段输出自相矛盾 —— 人对着不会发生的动作点头，
// 这次确认就退化成敲回车。

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { planStartSteps } from '../src/cli/commands/start-confirm.js';

describe('zelto start 起跑确认文案', () => {
  it('切片不存在 → create → run（不报 freeze，因为 create 之后才冻结）', () => {
    assert.deepEqual(planStartSteps(null), ['create', 'run an AI agent']);
  });

  it('draft → 冻结并起跑', () => {
    assert.deepEqual(planStartSteps('draft'), ['freeze', 'run an AI agent']);
  });

  it('clarifying → 冻结并起跑', () => {
    assert.deepEqual(planStartSteps('clarifying'), ['freeze', 'run an AI agent']);
  });

  it('frozen → 只起跑，不再谎报 create / freeze', () => {
    assert.deepEqual(planStartSteps('frozen'), ['run an AI agent']);
  });

  it('running → 无事可做（steps 为空，调用方据此不再问人）', () => {
    assert.deepEqual(planStartSteps('running'), []);
  });

  it('completed / signed → 仍可起跑（不谎报 create / freeze）', () => {
    for (const state of ['completed', 'signed']) {
      assert.deepEqual(planStartSteps(state), ['run an AI agent'], `state=${state}`);
    }
  });
});
