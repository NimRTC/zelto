// 驾驶舱的复盘视图 —— **只读**（ADR-175 D13 = B）
//
// 这一条验三件事：
//   ① `GET /api/debriefs` 列出每个 scope 的最新一份草稿（不含全文 —— 列表页不该背证据）
//   ② `GET /api/debriefs/:id` 给全文（JSON + 与 JSON 同源的 Markdown + 中文类别名）
//   ③ **同路径的 POST 一律 405** —— 采纳/拒绝**故意**没有 Web 端点，
//      因为 D13 选的是 B（驾驶舱只读）。这一条是那次决策的**执行记录**：
//      谁哪天想「顺手加个采纳按钮」，会先撞上这条测试。

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { WebServer } from '../src/adapters/web/server.js';
import { DEBRIEF_ROOT } from '../src/core/debrief/index.js';
import type { DebriefReport } from '../src/core/debrief/types.js';

const ROOT = mkdtempSync(join(tmpdir(), 'zelto-web-debrief-'));

let server: WebServer;
let baseUrl: string;
let token: string;

/** 接口回包 —— 只在测试里用，字段都按需断言，所以 body 用宽松记录类型。 */
type Json = Record<string, unknown>;

async function get(path: string): Promise<{ status: number; body: Json }> {
  const res = await fetch(`${baseUrl}${path}`, { headers: { 'X-Zelto-Token': token } });
  return { status: res.status, body: (await res.json()) as Json };
}

async function post(path: string, payload: unknown): Promise<{ status: number; body: Json }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Zelto-Token': token },
    body: JSON.stringify(payload),
  });
  return { status: res.status, body: (await res.json()) as Json };
}

/** 摆一份草稿（JSON + .md 两份，模拟 `generateDebrief` 的落盘）。 */
function writeReport(report: DebriefReport, markdown = '# 复盘\n'): void {
  const suffix =
    report.scope.kind === 'version'
      ? (report.scope as { label: string }).label
      : (report.scope as { id: string }).id;
  const dir = join(ROOT, DEBRIEF_ROOT, `${report.scope.kind}-${suffix}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${report.id}.json`), JSON.stringify(report, null, 2), 'utf-8');
  writeFileSync(join(dir, `${report.id}.md`), markdown, 'utf-8');
}

function reportOf(
  id: string,
  scope: DebriefReport['scope'],
  extra: Partial<DebriefReport> = {},
): DebriefReport {
  return {
    id,
    scope,
    generatedAt: '2026-12-12T00:00:00.000Z',
    factsDigest: 'sha256:deadbeef',
    window: { from: '2026-12-01T00:00:00.000Z', to: '2026-12-11T00:00:00.000Z' },
    sliceCount: 1,
    insights: [
      {
        id: 'ins-aaaaaaaaaaaa',
        title: '`npm test` 这次跑了 40.0s',
        kind: 'gate-slow',
        evidence: [{ source: 'gate.result', count: 1, sample: ['s1 · npm test · 40000ms'] }],
        target: 'pending-hint',
        proposal: '查一下这次为什么慢。',
        sliceId: 's1',
      },
    ],
    advisories: ['`s1` 有 1 次门禁失败没有结构化失败清单 —— 测不出'],
    decisions: [],
    ...extra,
  };
}

describe('驾驶舱的复盘只读视图（ADR-175 D13=B）', () => {
  before(async () => {
    for (const d of ['slices', 'events', 'locks']) {
      mkdirSync(join(ROOT, '.zelto', d), { recursive: true });
    }

    writeReport(
      reportOf('slice-s1-20261212T000000000Z', { kind: 'slice', id: 's1' }),
      '# 复盘：切片 `s1`\n',
    );
    // 同 scope 的更新一份（列表必须取**最新**）
    writeReport(
      reportOf(
        'slice-s1-20261212T010000000Z',
        { kind: 'slice', id: 's1' },
        {
          insights: [],
          advisories: [],
          decisions: [
            {
              insightId: 'ins-aaaaaaaaaaaa',
              decision: 'accepted',
              at: '2026-12-12T01:30:00.000Z',
              actor: 'human',
              reason: null,
              writtenTo: '.zelto/debriefs/hints.json',
            },
          ],
        },
      ),
    );
    writeReport(reportOf('version-v1-20261212T000000000Z', { kind: 'version', label: 'v1' }));

    // 待办提示（T3 的落点）
    mkdirSync(join(ROOT, DEBRIEF_ROOT), { recursive: true });
    writeFileSync(
      join(ROOT, DEBRIEF_ROOT, 'hints.json'),
      JSON.stringify(
        [
          {
            debriefId: 'slice-s1-20261212T010000000Z',
            insightId: 'ins-aaaaaaaaaaaa',
            sliceId: 's1',
            text: '`npm test` 这次跑了 40.0s',
            at: '2026-12-12T01:30:00.000Z',
          },
        ],
        null,
        2,
      ),
      'utf-8',
    );

    server = new WebServer({ port: 0, repoRoot: ROOT });
    await server.start();
    baseUrl = server.url;
    token = server.sessionToken;
  });

  after(async () => {
    await server?.stop();
    rmSync(ROOT, { recursive: true, force: true });
  });

  it('GET /api/debriefs 每个 scope 取最新一份，只给摘要', async () => {
    const res = await get('/api/debriefs');
    assert.equal(res.status, 200);

    const scopes = res.body.scopes as Array<{
      debriefId: string;
      scope: { kind: string };
      insightCount: number;
      decisionCount: number;
      insights?: unknown;
    }>;
    assert.equal(scopes.length, 2, '两个 scope 各一份');

    const s1 = scopes.find((s) => s.debriefId.startsWith('slice-s1'));
    assert.ok(s1, '切片 scope 必须在列表里');
    assert.equal(s1?.debriefId, 'slice-s1-20261212T010000000Z', '必须取**最新**那份');
    assert.equal(s1?.insightCount, 0);
    assert.equal(s1?.decisionCount, 1);

    // 列表**不含**主打载荷（建议全文）—— 列表页不该背着全部证据
    assert.equal(s1?.insights, undefined, '列表必须只给摘要 —— 全文走 /api/debriefs/:id');

    const hints = res.body.hints as Array<{ insightId: string }>;
    assert.equal(hints.length, 1, '待办提示要一并给出（它只影响呈现）');
  });

  it('GET /api/debriefs/:id 给全文：JSON + 同源 Markdown + 中文类别名', async () => {
    const res = await get('/api/debriefs/slice-s1-20261212T000000000Z');
    assert.equal(res.status, 200);

    const report = res.body.report as DebriefReport;
    assert.equal(report.id, 'slice-s1-20261212T000000000Z');
    assert.equal(report.insights.length, 1);
    assert.equal(report.advisories.length, 1);

    // Markdown 必须从**同一份报告**渲染 —— 不许读盘上那份手写的
    const markdown = res.body.markdown as string;
    assert.match(markdown, /# 复盘：切片 `s1`/, 'Markdown 必须被重新渲染');
    assert.notEqual(markdown, '# 复盘：切片 `s1`\n', '不能原样吐出盘上的 .md');

    // 中文类别名来自 core（前端不另写一张表）
    const labels = res.body.kindLabels as Record<string, string>;
    assert.equal(labels['gate-slow'], '门禁变慢');

    // 落点要报出来 —— 人要知道「盘上那份在哪」
    const paths = res.body.paths as { json: string; markdown: string };
    assert.match(paths.json, /^\.zelto\/debriefs\/slice-s1\//);
    assert.match(paths.markdown, /\.md$/);
  });

  it('GET /api/debriefs/:id 对不存在的 id 返回 404', async () => {
    const res = await get('/api/debriefs/slice-nope-20260101T000000000Z');
    assert.equal(res.status, 404);
    assert.match(res.body.error as string, /不存在/);
  });

  it('GET /api/debriefs/:id 对非法 id 返回 400 或 404（路径穿越原料）', async () => {
    const res = await get('/api/debriefs/..%2F..%2Fetc%2Fpasswd');
    assert.ok(res.status === 400 || res.status === 404, '非法 id 不许被当成文件名');
  });

  it('同路径的 POST 一律 405 —— 采纳/拒绝**故意**没有 Web 端点（D13=B）', async () => {
    // 这一条是那次决策的执行记录：想「顺手加个采纳按钮」的人会先撞上它。
    for (const path of ['/api/debriefs', '/api/debriefs/slice-s1-20261212T000000000Z']) {
      const res = await post(path, { accept: ['ins-aaaaaaaaaaaa'] });
      assert.equal(res.status, 405, `${path} 不该接受 POST`);
      const msg = res.body.error as string;
      assert.match(msg, /只读/, '错误信息必须说清「为什么这里不做」');
      assert.match(msg, /zelto debrief accept\|reject/, '要告诉人去终端怎么做（而不是让人猜）');
    }
  });

  it('前端：导航里有「复盘」入口，且视图函数真的存在', async () => {
    const res = await fetch(`${baseUrl}/`);
    const html = await res.text();
    assert.ok(html.includes('data-view="debriefs"'), '导航里必须有复盘入口');
    assert.ok(html.includes('function viewDebriefs'), '必须有 viewDebriefs 实现');
  });

  it('前端：复盘视图**没有**采纳/拒绝按钮（只读），但把终端命令列出来', async () => {
    const res = await fetch(`${baseUrl}/`);
    const html = await res.text();

    // 视图函数体（截到下一个顶层函数）
    const start = html.indexOf('function showDebriefDetail');
    assert.ok(start > -1, '必须有 showDebriefDetail');
    const end = html.indexOf('\nasync function ', start + 10);
    const body = html.slice(start, end > 0 ? end : start + 20000);

    assert.doesNotMatch(
      body,
      /apiPost\(/,
      '复盘详情**不许**发任何写请求 —— D13 选的是 B（驾驶舱只读）',
    );
    assert.match(body, /zelto debrief accept/, '要列出终端命令（人的动线：看网页 → 去终端决定）');
    assert.match(body, /zelto debrief reject/, '拒绝的命令也要列出来');
  });
});
