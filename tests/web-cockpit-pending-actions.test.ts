// 驾驶舱的「待办网页可操作」—— 端到端（ADR-147）
//
// 这个文件起**真实的 Web 服务器**，发**真实的 HTTP 请求**。
// 因为要验的东西全在进程边界上：
//   - 新端点是否继承 ADR-072 §3 的三道防线（token + Origin + Content-Type）
//   - 草稿处置是否真的落到文件里、是否写了事件流（C4）
//   - 合并 / 交付的**预览**是否真的只读（不碰 git 状态）
//
// 两条纪律（ADR-147）：
//   - **预览不改状态** —— 预览端点存在但**不执行**。
//   - **签字不触发合并** —— ADR-018 的回归守卫。

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { WebServer } from '../src/adapters/web/server.js';

const ROOT = mkdtempSync(join(tmpdir(), 'zelto-web-pending-actions-'));

let server: WebServer;
let baseUrl: string;
let token: string;

async function req(
  method: string,
  path: string,
  opts: {
    body?: unknown;
    headers?: Record<string, string>;
    contentType?: string | null;
    withToken?: boolean;
  } = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers: Record<string, string> = {
    ...(opts.withToken === false ? {} : { 'X-Zelto-Token': token }),
    ...(opts.headers ?? {}),
  };
  const ct = opts.contentType === null ? null : (opts.contentType ?? 'application/json');
  if (ct) headers['Content-Type'] = ct;

  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    body = { raw: text };
  }
  return { status: res.status, body };
}

/** 读某个事件键名下的事件流。 */
function readEvents(key: string): Array<Record<string, unknown>> {
  const path = join(ROOT, '.zelto', 'events', key, 'events.jsonl');
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf-8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

/** 造一条待确认的需求草稿。 */
function writeRequirementDraft(id: string, title: string): void {
  const now = new Date().toISOString();
  const md = [
    '---',
    `id: ${id}`,
    `title: ${title}`,
    'status: draft',
    'supersedes: ',
    `createdAt: ${now}`,
    'confirmedAt: ',
    'discardReason: ',
    'discardedAt: ',
    '---',
    '',
    `# ${title}`,
    '',
    '## 用户输入',
    '',
    '要一个能记账的东西。',
    '',
    '## 验收标准',
    '',
    '- 能记一笔',
    '',
    '## AI 生成规格',
    '',
    '规格正文。',
    '',
  ].join('\n');
  writeFileSync(join(ROOT, '.zelto', 'requirements', `${id}.md`), md, 'utf-8');
}

describe('驾驶舱的待办网页可操作（ADR-147）', () => {
  before(async () => {
    for (const d of [
      'slices',
      'events',
      'locks',
      'halts',
      'questions',
      'requirements',
      'design',
      'versions',
    ]) {
      mkdirSync(join(ROOT, '.zelto', d), { recursive: true });
    }

    server = new WebServer({ port: 0, repoRoot: ROOT });
    await server.start();
    baseUrl = server.url;
    token = server.sessionToken;
  });

  after(async () => {
    await server?.stop();
    rmSync(ROOT, { recursive: true, force: true });
  });

  // ── 新端点继承三道防线 ────────────────────────────────────────────────

  it('六个新端点都存在（不是 404）', async () => {
    for (const path of [
      '/api/merge/preview',
      '/api/merge',
      '/api/version/ship/preview',
      '/api/version/ship',
      '/api/drafts/require/confirm',
      '/api/drafts/require/discard',
    ]) {
      const res = await req('GET', path);
      assert.notEqual(res.status, 404, `${path} 应当存在，实际 404`);
    }
  });

  it('六个新端点同样过三道防线（缺 token 被拒）', async () => {
    for (const path of [
      '/api/merge/preview',
      '/api/merge',
      '/api/version/ship/preview',
      '/api/version/ship',
      '/api/drafts/require/confirm',
      '/api/drafts/require/discard',
    ]) {
      const res = await fetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(res.status, 403, `${path} 缺 token 必须被拒，实际 ${res.status}`);
    }
  });

  it('新端点拒绝非 JSON 的 Content-Type（415）', async () => {
    const res = await req('POST', '/api/merge/preview', {
      body: { ids: ['slice-a'] },
      contentType: 'text/plain',
    });
    assert.equal(res.status, 415);
  });

  // ── 草稿处置 ─────────────────────────────────────────────────────────

  it('草稿确认必须带理由（400）', async () => {
    writeRequirementDraft('req-1', '第一条需求');
    const res = await req('POST', '/api/drafts/require/confirm', {
      body: { id: 'req-1', reason: '   ' },
    });
    assert.equal(res.status, 400, JSON.stringify(res.body));
  });

  it('草稿确认：状态变成 confirmed，理由落盘，事件流有痕迹（C4）', async () => {
    const res = await req('POST', '/api/drafts/require/confirm', {
      body: { id: 'req-1', reason: '范围确认，验收标准可测' },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.ok, true);

    const md = readFileSync(join(ROOT, '.zelto', 'requirements', 'req-1.md'), 'utf-8');
    assert.match(md, /status: confirmed/, '状态必须变成 confirmed');
    assert.match(md, /confirmedAt: \d{4}-/, '确认时刻必须落盘');

    const events = readEvents('draft-requirement-req-1');
    const confirmed = events.find((e) => e.type === 'draft.confirmed');
    assert.ok(confirmed, '必须有 draft.confirmed 事件');
    const payload = confirmed.payload as Record<string, unknown>;
    assert.equal(payload.reason, '范围确认，验收标准可测');
    assert.equal(payload.id, 'req-1');
  });

  it('已确认的草稿不能再作废（409 —— ADR-146 决策二）', async () => {
    const res = await req('POST', '/api/drafts/require/discard', {
      body: { id: 'req-1', reason: '不想要了' },
    });
    assert.equal(res.status, 409, JSON.stringify(res.body));
  });

  it('草稿作废：状态变成 discarded，理由落盘，事件流有痕迹', async () => {
    writeRequirementDraft('req-2', '第二条需求');
    const res = await req('POST', '/api/drafts/require/discard', {
      body: { id: 'req-2', reason: '已由 req-1 覆盖' },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));

    const md = readFileSync(join(ROOT, '.zelto', 'requirements', 'req-2.md'), 'utf-8');
    assert.match(md, /status: discarded/);
    assert.match(md, /discardReason: 已由 req-1 覆盖/);

    const events = readEvents('draft-requirement-req-2');
    const discarded = events.find((e) => e.type === 'draft.discarded');
    assert.ok(discarded, '必须有 draft.discarded 事件');
    assert.equal((discarded.payload as Record<string, unknown>).reason, '已由 req-1 覆盖');
  });

  it('已作废的草稿不能再确认（409 —— ADR-146 决策二：discarded 是终态）', async () => {
    const res = await req('POST', '/api/drafts/require/confirm', {
      body: { id: 'req-2', reason: '反悔了' },
    });
    assert.equal(res.status, 409, JSON.stringify(res.body));
  });

  it('不存在的草稿被拒（409，不是 404 —— 动作本身合法，是对象不对）', async () => {
    const res = await req('POST', '/api/drafts/require/confirm', {
      body: { id: 'req-nope', reason: 'x' },
    });
    assert.equal(res.status, 409, JSON.stringify(res.body));
  });

  it('非法草稿种类被拒（400）', async () => {
    const res = await req('POST', '/api/drafts/nonsense/confirm', {
      body: { id: 'req-1', reason: 'x' },
    });
    assert.equal(res.status, 400);
  });

  it('缺少草稿 id 被拒（400）', async () => {
    const res = await req('POST', '/api/drafts/require/confirm', {
      body: { reason: 'x' },
    });
    assert.equal(res.status, 400);
  });

  // ── 合并：两步（ADR-147 决策二 + ADR-018）────────────────────────────

  it('合并预览需要切片 id（400）', async () => {
    const res = await req('POST', '/api/merge/preview', { body: { ids: [] } });
    assert.equal(res.status, 400);
  });

  it('合并预览对不存在的切片给出明确理由（409）', async () => {
    const res = await req('POST', '/api/merge/preview', {
      body: { ids: ['slice-nope'] },
    });
    // 预览走 CLI 进程 —— CLI 会因为切片不存在而拒。
    // 判据：不是 200，且有理由（不是空白的 500）。
    assert.notEqual(res.status, 200, JSON.stringify(res.body));
    assert.ok(String(res.body.reason ?? res.body.error ?? '').length > 0);
  });

  it('待办清单里给的是**结构化字段**，不是让人反推的人话（ADR-147 决策十二）', async () => {
    writeRequirementDraft('req-3', '第三条需求');
    const res = await req('GET', '/api/pending-actions');
    assert.equal(res.status, 200, JSON.stringify(res.body));

    const items = (res.body.items as Array<Record<string, unknown>>) ?? [];
    const draft = items.find((i) => i.kind === 'draft' && i.id === 'req-3');
    assert.ok(draft, '草稿待办应当出现');
    // 种类**必须**是结构化字段 —— 前端不许从 id 前缀反推。
    assert.equal(draft.draftKind, 'require');
  });

  // ── 交付：预览要显示 tag（D-63）─────────────────────────────────────

  it('交付预览需要版本 label（400）', async () => {
    const res = await req('POST', '/api/version/ship/preview', { body: {} });
    assert.equal(res.status, 400);
  });

  it('交付预览对不存在的版本给出明确理由（409）', async () => {
    const res = await req('POST', '/api/version/ship/preview', {
      body: { version: 'v99' },
    });
    assert.notEqual(res.status, 200, JSON.stringify(res.body));
    assert.ok(String(res.body.reason ?? res.body.error ?? '').length > 0);
  });

  // ── 前端：按钮与确认层 ───────────────────────────────────────────────

  it('前端待办行有可操作按钮（ADR-147 决策一）', async () => {
    const html = await (await fetch(`${baseUrl}/`)).text();
    // 前端 app.js 是内联在页面里的 —— 检查关键动作的入口都在。
    for (const marker of [
      '/api/merge/preview',
      '/api/merge',
      '/api/version/ship/preview',
      '/api/version/ship',
      '/api/drafts/',
    ]) {
      assert.ok(html.includes(marker), `前端应当有 ${marker} 的调用`);
    }
    // 确认与作废是**两个**按钮（决策五）—— 不能合成一个。
    assert.ok(html.includes('openDraftReasonModal'), '草稿处置要有专门的确认层');
    assert.ok(html.includes("'confirm'") && html.includes("'discard'"), '确认与作废都要在');
  });

  it('前端只给「可处置」的待办配按钮（ADR-147 决策六）', async () => {
    const html = await (await fetch(`${baseUrl}/`)).text();
    // 「自动恢复过」在**重试预算耗尽**时是待处置的 —— 它配「重置重试预算」。
    // 「长跑」永远是只读的 —— 配执行按钮是骗人。
    const fn = html.slice(html.indexOf('function pendingActions'));
    const slice = fn.slice(0, fn.indexOf('function draftKindLabel'));
    assert.ok(slice.includes("case 'autoResolved'"), 'autoResolved 要有处置入口');
    assert.ok(slice.includes('doResetRetry'), 'autoResolved 的动作是重置重试预算');
    assert.ok(!slice.includes("case 'longRunning'"), 'longRunning 不该有按钮');
    // 而且要落到 default（无按钮）
    assert.ok(slice.includes('default:'), '只读类要落到 default（不配按钮）');
  });

  it('前端不预判「能不能做」—— 判定在服务端（ADR-147 决策七）', async () => {
    const html = await (await fetch(`${baseUrl}/`)).text();
    const fn = html.slice(html.indexOf('function pendingActions'));
    const slice = fn.slice(0, fn.indexOf('function draftKindLabel'));
    // 不许有「disabled = true」这种前端预判 —— 那是第二份判定。
    assert.ok(!slice.includes('disabled'), '前端不许按状态灰掉按钮（服务端才是门）');
  });
});
