// 驾驶舱慢聚合的服务端短 TTL 缓存 —— 端到端守卫
//
// 病灶（2026-12-16 实测）：总览首屏并发四路重聚合
// （summary / pending-actions / plan-coverage / worktrees），每路扫上百片
// 事件流并问 git；浏览器四路并发互相抢，单路 9~11 秒涨到约 60 秒，
// 5 秒轮询再重复请求，自我拥塞成约 2 分钟。
//
// 这里守三件事（用真实服务器 + 真实 HTTP）：
//   ① 并发去重：同一时刻多路同名请求只算一份（以磁盘写入之间的窗口验证——
//      缓存命中时第二份结果与第一份一致且中途新增的切片不出现）；
//   ② TTL 新鲜：TTL（4s < 5s 轮询间隔）过期后重算，能看到新切片；
//   ③ 写后失效：POST 成功（拉闸）后立即重算，不等 TTL。

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { AGGREGATE_TTL_MS } from '../src/adapters/web/api.js';
import { WebServer } from '../src/adapters/web/server.js';

const ROOT = mkdtempSync(join(tmpdir(), 'zelto-web-agg-cache-'));

let server: WebServer;
let baseUrl: string;
let token: string;

function writeSlice(id: string, state = 'frozen'): void {
  const now = new Date().toISOString();
  writeFileSync(
    join(ROOT, '.zelto', 'slices', `${id}.json`),
    JSON.stringify({
      id,
      title: `测试切片 ${id}`,
      state,
      type: 'feature',
      kind: 'development',
      writes: ['src/**'],
      trace: { requirements: [], contracts: [], tests: [] },
      createdAt: now,
      updatedAt: now,
      runs: [],
    }),
    'utf-8',
  );
}

async function getSummary(): Promise<{ totalSlices: number }> {
  const res = await fetch(`${baseUrl}/api/summary`, {
    headers: { 'X-Zelto-Token': token },
  });
  assert.equal(res.status, 200);
  return (await res.json()) as { totalSlices: number };
}

describe('驾驶舱慢聚合缓存（summary / pending-actions / plan-coverage / worktrees）', () => {
  before(async () => {
    for (const d of ['slices', 'events', 'locks', 'halts', 'questions']) {
      mkdirSync(join(ROOT, '.zelto', d), { recursive: true });
    }
    writeSlice('agg-1');

    server = new WebServer({ port: 0, repoRoot: ROOT });
    await server.start();
    baseUrl = server.url;
    token = server.sessionToken;
  });

  after(async () => {
    await server?.stop();
    rmSync(ROOT, { recursive: true, force: true });
  });

  it('TTL 小于前端 5 秒轮询间隔——下一轮轮询必然重算', () => {
    assert.ok(AGGREGATE_TTL_MS > 0 && AGGREGATE_TTL_MS < 5000);
  });

  it('并发去重 + TTL 内复用：写入的新片在 TTL 内不可见，过期后可见', async () => {
    // 两路并发同名请求应拿到同一份结果
    const [a, b] = await Promise.all([getSummary(), getSummary()]);
    assert.equal(a.totalSlices, 1);
    assert.deepEqual(b, a);

    // TTL 内新增一片：复用缓存，看不到
    writeSlice('agg-2');
    const cached = await getSummary();
    assert.equal(cached.totalSlices, 1, 'TTL 内的重复请求必须复用缓存（不重扫）');

    // 等 TTL 过期后重算：看得到
    await new Promise((r) => setTimeout(r, AGGREGATE_TTL_MS + 300));
    const fresh = await getSummary();
    assert.equal(fresh.totalSlices, 2, 'TTL 过期后必须重算');
  });

  it('写后失效：POST 成功后下一次读立即重算，不等 TTL', async () => {
    const before = await getSummary();
    assert.equal(before.totalSlices, 2);

    // TTL 内写入第三片，但先不读——直接走一次真实写（拉闸）
    writeSlice('agg-3');
    const post = await fetch(`${baseUrl}/api/halt`, {
      method: 'POST',
      headers: { 'X-Zelto-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'all', reason: '缓存失效测试' }),
    });
    assert.equal(post.status, 200, await post.text());

    const after = await getSummary();
    assert.equal(after.totalSlices, 3, '写成功后缓存必须立即失效并重算');
  });

  it('被拒的写不失效：409/403 后仍吃缓存', async () => {
    const before = await getSummary();
    assert.equal(before.totalSlices, 3);

    writeSlice('agg-4');
    // 无 token 的 POST 必被拒（403），且不许连累缓存
    const post = await fetch(`${baseUrl}/api/halt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'all', reason: '无凭据' }),
    });
    assert.ok(post.status >= 400);

    const after = await getSummary();
    assert.equal(after.totalSlices, before.totalSlices, '被拒的写没改状态，不许失效缓存');
  });
});
