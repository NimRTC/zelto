// 驾驶舱的「停机原因」展示 —— 端到端
//
// 起真实的 Web 服务器、发真实的 HTTP 请求，因为要验的是**进程边界**上的事：
//   - /api/stalls 是否从事件流里带出原因 / 细节 / 下一步（而不只是分类串）
//   - /api/summary 的停机清单是否带中文分类名与原因
//   - 分类判定是否仍走 core（C3：Web 侧不另立判据）

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { WebServer } from '../src/adapters/web/server.js';

const ROOT = mkdtempSync(join(tmpdir(), 'zelto-web-stall-facts-'));

let server: WebServer;
let baseUrl: string;
let token: string;

async function get(path: string): Promise<{ status: number; body: unknown }> {
  const res = await fetch(`${baseUrl}${path}`, { headers: { 'X-Zelto-Token': token } });
  return { status: res.status, body: await res.json() };
}

/** 造一片处于停机状态的切片。 */
function writeStalledSlice(id: string, stallClass: string): void {
  writeFileSync(
    join(ROOT, '.zelto', 'slices', `${id}.json`),
    JSON.stringify({
      id,
      title: `测试切片 ${id}`,
      state: 'frozen',
      type: 'feature',
      writes: ['src/**'],
      trace: { requirements: [], contracts: [], tests: [] },
      stall: { class: stallClass, autoResolved: 1, gateRetries: 0 },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      runs: [],
    }),
    'utf-8',
  );
}

/** 往某片名下追加一条 stall.classified 事件。 */
function writeStallEvent(id: string, payload: Record<string, unknown>): void {
  mkdirSync(join(ROOT, '.zelto', 'events', id), { recursive: true });
  writeFileSync(
    join(ROOT, '.zelto', 'events', id, 'events.jsonl'),
    `${JSON.stringify({
      ts: new Date().toISOString(),
      runSeq: 1,
      slice: id,
      run: null,
      type: 'stall.classified',
      actor: 'zelto',
      payload: { sliceId: id, ...payload },
    })}\n`,
    'utf-8',
  );
}

interface StallRow {
  id: string;
  stallClass: string | null;
  stallLabel: string | null;
  stallSummary: string | null;
  stallDetails: Array<{ key: string; value: string }>;
  nextStep: string | null;
}

describe('驾驶舱的停机原因展示', () => {
  before(async () => {
    for (const d of ['slices', 'events', 'locks']) {
      mkdirSync(join(ROOT, '.zelto', d), { recursive: true });
    }

    writeStalledSlice('budget-1', 'budget_exhausted');
    writeStallEvent('budget-1', { class: 'budget_exhausted', spent: 2.5, limit: 2 });

    writeStalledSlice('halt-1', 'human_halt');
    writeStallEvent('halt-1', { class: 'human_halt', reason: '门禁反复失败，先停下看现场' });

    // 没有事件的老停机片：不编数字，按分类兜底
    writeStalledSlice('question-1', 'agent_question');

    server = new WebServer({ port: 0, repoRoot: ROOT });
    await server.start();
    baseUrl = server.url;
    token = server.sessionToken;
  });

  after(async () => {
    await server?.stop();
    rmSync(ROOT, { recursive: true, force: true });
  });

  it('/api/stalls 带出中文分类、原因、细节与下一步', async () => {
    const res = await get('/api/stalls');
    assert.equal(res.status, 200);
    const rows = res.body as StallRow[];

    const budget = rows.find((x) => x.id === 'budget-1');
    assert.ok(budget, '预算耗尽的片必须在停机列表里');
    assert.equal(budget.stallLabel, '预算耗尽');
    assert.match(budget.stallSummary ?? '', /\$2\.50/);
    assert.ok(budget.stallDetails.some((d) => d.key === '花费' && d.value.includes('$2.00')));
    assert.ok(budget.nextStep, '必须有下一步建议');

    const halt = rows.find((x) => x.id === 'halt-1');
    assert.ok(halt);
    assert.equal(halt.stallLabel, '人工拉闸');
    assert.equal(halt.stallSummary, '门禁反复失败，先停下看现场');

    const question = rows.find((x) => x.id === 'question-1');
    assert.ok(question);
    assert.equal(question.stallLabel, 'agent 提问');
    assert.ok(question.stallSummary, '没事件也要有兜底原因');
    // 没事件就不许编数字：只允许来自状态文件的计数，不许有花费 / 退出码这类事件字段
    assert.ok(!question.stallDetails.some((d) => d.key === '花费'), '没事件就不许编花费');
    assert.ok(!question.stallDetails.some((d) => d.key === '退出码'), '没事件就不许编退出码');
  });

  it('/api/summary 的停机清单带中文名与原因', async () => {
    const res = await get('/api/summary');
    assert.equal(res.status, 200);
    const body = res.body as {
      stalledCount: number;
      stalledSlices: Array<{ id: string; stallLabel: string | null; stallSummary: string | null }>;
    };
    assert.equal(body.stalledCount, 3);
    const budget = body.stalledSlices.find((x) => x.id === 'budget-1');
    assert.ok(budget);
    assert.equal(budget.stallLabel, '预算耗尽');
    assert.match(budget.stallSummary ?? '', /\$2\.50/);
  });
});
