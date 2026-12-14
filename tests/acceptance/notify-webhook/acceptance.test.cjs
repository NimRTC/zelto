// 验收测试 —— slice: notify-webhook
//
// 测的是外部通知旁路（R1-R4）：
//   AC-01 没有 notify 配置 → 一个请求都不发
//   AC-02 匹配事件 → 正好发一次；关掉 → 不发
//   AC-03 消息内容来自 core/pending，不是另写一份
//   AC-04 只读旁路：.zelto 状态与事件流不变
//   AC-05 服务器 500 → 主流程继续，重试有上限（最多 MAX_RETRIES+1 次）
//   AC-06 notify 配置段被正确解析（格式即契约；正式 ADR/schema 后续切片补齐）
//   R3   IM 渠道渲染同一份摘要（webhook 结构化 JSON / wecom / slack 文本）
//
// 全部在系统临时目录里做：起本地 HTTP 服务器当 webhook 端点，跑真实 CLI
// 进程（dist/cli/index.js）与直调 dist 里的 notify 适配器，不碰仓库任何状态。
//
// 注意：凡是要跟 webhook 服务器交互的 CLI 用例，必须用**异步** spawn ——
// spawnSync 会阻塞测试进程的事件循环，服务器在此期间无法应答，请求全超时。

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

// ─── 仓库定位 ────────────────────────────────────────────────────────────────

const ROOT = path.resolve(__dirname, '..', '..', '..');

function findRepoRoot(start) {
  const cli = path.join(start, 'dist', 'cli', 'index.js');
  if (fs.existsSync(cli)) return start;
  const parent = path.dirname(start);
  if (parent === start) throw new Error(`找不到 dist/cli/index.js（从 ${start} 向上找）`);
  return findRepoRoot(parent);
}

const REPO = findRepoRoot(ROOT);
const CLI = path.join(REPO, 'dist', 'cli', 'index.js');

function importDist(...segments) {
  return import(pathToFileURL(path.join(REPO, 'dist', ...segments)).href);
}

// ─── 工具函数 ────────────────────────────────────────────────────────────────

/** 同步跑 CLI（不涉及 webhook 服务器时可安全使用）。 */
function runCli(args, cwd, env = {}) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 60000,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  });
  return { status: res.status, out: res.stdout, err: res.stderr };
}

/** 异步跑 CLI —— 测试进程的事件循环保持运行，本地 webhook 服务器才能应答。 */
function runCliAsync(args, cwd, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...env },
      timeout: 60000,
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => {
      out += c;
    });
    child.stderr.on('data', (c) => {
      err += c;
    });
    child.on('error', reject);
    child.on('exit', (code, signal) => resolve({ status: code, signal, out, err }));
  });
}

function tempProject(tag) {
  const dir = path.join(
    os.tmpdir(),
    `zelto-notify-${tag}-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
  );
  fs.mkdirSync(path.join(dir, '.zelto', 'slices'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.zelto', 'events'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.zelto', 'locks'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.zelto', 'questions'), { recursive: true });
  return dir;
}

function writeConfig(root, content) {
  fs.writeFileSync(path.join(root, '.zelto', 'config.yaml'), content);
}

/** 写一份「正统形态」的切片状态文件（store.read 归一化后原样返回）。 */
function writeSlice(root, id, overrides = {}) {
  const now = '2026-12-14T00:00:00.000Z';
  const slice = {
    id,
    title: `验收切片 ${id}`,
    state: 'frozen',
    type: 'feature',
    writes: ['src/**'],
    trace: { requirements: ['实现 src/** 下的功能'], contracts: [], tests: [] },
    stall: { class: null, autoResolved: 0, gateRetries: 0 },
    baseCommit: null,
    drift: { detected: false, reason: null, at: null },
    traceWaiver: null,
    baseline: false,
    clarifyRounds: 0,
    runs: [],
    createdAt: now,
    updatedAt: now,
    spec: {
      path: `specs/slices/${id}.md`,
      frozenHash: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
      frozenAt: now,
      boundaryHash: null,
      acceptanceDigest: null,
      acceptanceDigestAt: null,
    },
    acceptance: { dir: `tests/acceptance/${id}/`, oracleSrc: null },
    ...overrides,
  };
  fs.writeFileSync(
    path.join(root, '.zelto', 'slices', `${id}.json`),
    JSON.stringify(slice, null, 2),
  );
  return slice;
}

/** 写一份 pending 的签字请求（与 SignManager.request 同形态，id 可自定义）。 */
function writeSignRequest(root, sliceId, id = `sign-${sliceId}-1700000000000`) {
  const req = {
    id,
    sliceId,
    requestedAt: '2026-12-14T00:00:00.000Z',
    requestedBy: 'zelto',
    status: 'pending',
    decidedAt: null,
    decidedBy: null,
    comment: null,
  };
  fs.writeFileSync(path.join(root, '.zelto', 'locks', `${id}.json`), JSON.stringify(req, null, 2));
  return req;
}

/** 记录整个目录树里每个文件的字节数与 sha256 —— 用于「只读旁路不写文件」。 */
function snapshotFiles(root) {
  const out = {};
  const walk = (dir, prefix) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, rel);
      else {
        const buf = fs.readFileSync(full);
        out[rel] = {
          size: buf.length,
          sha256: crypto.createHash('sha256').update(buf).digest('hex'),
        };
      }
    }
  };
  walk(root, '');
  return out;
}

/** 本地 webhook 端点：记录收到的每个请求，可固定响应状态码。 */
function startWebhookServer({ status = 200 } = {}) {
  const requests = [];
  let server;
  const ready = new Promise((resolve) => {
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        let parsed = null;
        try {
          parsed = JSON.parse(body);
        } catch {
          /* 保留 raw 文本 */
        }
        requests.push({
          url: req.url,
          method: req.method,
          contentType: req.headers['content-type'] ?? null,
          auth: req.headers.authorization ?? null,
          body: parsed,
          raw: body,
        });
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const url = () => `http://127.0.0.1:${server.address().port}/hook`;
  const stop = () => new Promise((resolve) => server.close(resolve));
  return { server, requests, ready, url, stop };
}

// ─── AC-01 ────────────────────────────────────────────────────────────────────

test('AC-01 没有 notify 配置 → 一个请求都不发', async () => {
  const tmp = tempProject('ac01');
  const server = startWebhookServer();
  await server.ready;
  try {
    const res = await runCliAsync(['halt'], tmp);
    assert.equal(res.status, 0, `zelto halt 应正常退出：${res.err}`);
    assert.equal(server.requests.length, 0, '没有 notify 配置时不能发出任何请求（AC-01）');
  } finally {
    await server.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── AC-02 ────────────────────────────────────────────────────────────────────

test('AC-02 匹配事件 → 正好发一次（webhook 收到结构化 JSON）', async () => {
  const tmp = tempProject('ac02');
  const server = startWebhookServer();
  await server.ready;
  try {
    writeConfig(tmp, ['notify:', '  webhook:', `    url: "${server.url()}"`].join('\n'));

    const res = await runCliAsync(['halt'], tmp);
    assert.equal(res.status, 0, `zelto halt 应正常退出：${res.err}`);
    assert.equal(
      server.requests.length,
      1,
      `匹配事件必须正好发一次，实际 ${server.requests.length}`,
    );

    const hit = server.requests[0];
    assert.equal(hit.method, 'POST');
    assert.match(hit.contentType, /application\/json/);
    assert.equal(hit.body.event.type, 'batch.halted', 'R3：webhook 收到结构化事件');
    assert.equal(hit.body.event.slice, 'batch');
    assert.equal(hit.body.pending.label, '拉闸');
    assert.equal(hit.body.pending.title, '人工拉闸', '消息内容来自事件/待办判定，不是硬编码');
  } finally {
    await server.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('AC-02 关掉 → 不发（events 列表不含该事件）', async () => {
  const tmp = tempProject('ac02b');
  const server = startWebhookServer();
  await server.ready;
  try {
    writeConfig(
      tmp,
      [
        'notify:',
        '  webhook:',
        `    url: "${server.url()}"`,
        '    events:',
        '      - sign.requested',
      ].join('\n'),
    );

    const res = await runCliAsync(['halt'], tmp);
    assert.equal(res.status, 0, `zelto halt 应正常退出：${res.err}`);
    assert.equal(server.requests.length, 0, 'events 列表不含 halt 事件时不能发（AC-02）');
  } finally {
    await server.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── AC-03 ────────────────────────────────────────────────────────────────────

test('AC-03 消息内容来自 core/pending，不是另写一份', async () => {
  const tmp = tempProject('ac03');
  const server = startWebhookServer();
  await server.ready;
  try {
    const id = 's-ac03-1';
    writeSlice(tmp, id, { title: 'Alpha 切片' });
    writeSignRequest(tmp, id);
    writeConfig(tmp, ['notify:', '  webhook:', `    url: "${server.url()}"`].join('\n'));

    const { dispatchEvent } = await importDist('adapters', 'notify', 'dispatch.js');
    const envelope = {
      ts: '2026-12-14T00:00:01.000Z',
      runSeq: 1,
      slice: id,
      run: null,
      type: 'sign.requested',
      actor: 'zelto',
      payload: { signId: `sign-${id}-1700000000000`, sliceId: id },
    };
    await dispatchEvent(envelope, tmp);

    assert.equal(
      server.requests.length,
      1,
      `sign.requested 应发一次，实际 ${server.requests.length}`,
    );
    const pending = server.requests[0].body.pending;
    // 待办事实由 core/pending 的 collectPendingFacts 产出（AC-03：不另写一份）
    // prepare 文案在 af3fc6b 由英文改为中文（collect.ts 只改文案，判定不动）——
    // 这里断言的是「通知里的文案来自 core/pending」，所以按当前文案核对。
    assert.equal(pending.label, '待签字');
    assert.equal(pending.title, 'Alpha 切片');
    assert.equal(pending.prepare, '评审后签字');
    assert.equal(pending.action, `zelto sign ${id} --approve`);
    assert.equal(pending.reason, '门禁过了，等人签字');
  } finally {
    await server.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── AC-04 ────────────────────────────────────────────────────────────────────

test('AC-04 只读旁路：分发后 .zelto 状态与事件流不变', async () => {
  const tmp = tempProject('ac04');
  const server = startWebhookServer();
  await server.ready;
  try {
    const id = 's-ac04-1';
    writeSlice(tmp, id, { title: '只读测试' });
    writeSignRequest(tmp, id);
    writeConfig(tmp, ['notify:', '  webhook:', `    url: "${server.url()}"`].join('\n'));

    const before = snapshotFiles(tmp);
    const { dispatchEvent } = await importDist('adapters', 'notify', 'dispatch.js');
    const envelope = {
      ts: '2026-12-14T00:00:01.000Z',
      runSeq: 1,
      slice: id,
      run: null,
      type: 'sign.requested',
      actor: 'zelto',
      payload: { signId: `sign-${id}-1700000000000`, sliceId: id },
    };
    await dispatchEvent(envelope, tmp);
    assert.equal(server.requests.length, 1, '分发本身应发出一次');

    const after = snapshotFiles(tmp);
    assert.deepEqual(after, before, '通知旁路不能写任何 .zelto 状态与事件（AC-04/R4）');
  } finally {
    await server.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── AC-05 ────────────────────────────────────────────────────────────────────

test('AC-05 服务器 500 → 主流程继续，重试有上限', async () => {
  const tmp = tempProject('ac05');
  const server = startWebhookServer({ status: 500 });
  await server.ready;
  try {
    writeConfig(tmp, ['notify:', '  webhook:', `    url: "${server.url()}"`].join('\n'));

    const res = await runCliAsync(['halt'], tmp);
    // 主流程不被通知拖垮（R4）：命令照常以 0 退出
    assert.equal(res.status, 0, `拉闸流程必须照常完成：${res.err}`);
    // 重试有上限：初始 1 次 + MAX_RETRIES 次额外尝试
    const { MAX_RETRIES } = await importDist('adapters', 'notify', 'send.js');
    assert.equal(server.requests.length, MAX_RETRIES + 1, '5xx 必须重试且封顶');
  } finally {
    await server.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── AC-06 ────────────────────────────────────────────────────────────────────

test('AC-06 notify 配置段按文档格式被正确解析（格式即契约）', async () => {
  const tmp = tempProject('ac06');
  const { loadNotifyConfig } = await importDist('adapters', 'notify', 'config.js');

  try {
    writeConfig(
      tmp,
      [
        'notify:',
        '  webhook:',
        '    url: "http://127.0.0.1:9/hook"',
        '    events:',
        '      - sign.requested',
        '      - batch.halted',
        '  wecom:',
        '    webhookUrl: "${ZELTO_WECOM_URL}"',
        '  slack:',
        '    webhookUrl: "${ZELTO_SLACK_URL}"',
      ].join('\n'),
    );

    const env = {
      ZELTO_WECOM_URL: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=k',
      ZELTO_SLACK_URL: 'https://hooks.slack.com/services/T/X/B',
      ZELTO_NOTIFY_TOKEN: 'tok-123',
    };
    const cfg = loadNotifyConfig(tmp, env);

    assert.equal(cfg.enabled, true);
    assert.equal(cfg.sourcePath, path.join(tmp, '.zelto', 'config.yaml'));
    assert.equal(cfg.bearerToken, 'tok-123');

    const names = cfg.channels.map((c) => c.name);
    assert.deepEqual(names, ['webhook', 'wecom', 'slack'], '三种渠道都应解析出来');

    const webhook = cfg.channels[0];
    assert.equal(webhook.url, 'http://127.0.0.1:9/hook');
    // events 列表按触发类别归并：batch.halted → halt.*
    assert.deepEqual(webhook.triggers, ['sign.requested', 'halt.*']);

    const wecom = cfg.channels[1];
    assert.equal(wecom.url, 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=k');
    // 缺省 events = 全部触发类别
    const { NOTIFY_TRIGGERS } = await importDist('adapters', 'notify', 'types.js');
    assert.deepEqual(wecom.triggers, NOTIFY_TRIGGERS);

    const slack = cfg.channels[2];
    assert.equal(slack.url, 'https://hooks.slack.com/services/T/X/B');
    assert.deepEqual(slack.triggers, NOTIFY_TRIGGERS);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('AC-06 环境变量未设置 → 该渠道不启用；没有 notify 段 → 整体关闭', async () => {
  const tmp = tempProject('ac06b');
  const { loadNotifyConfig } = await importDist('adapters', 'notify', 'config.js');

  try {
    writeConfig(tmp, ['notify:', '  wecom:', '    webhookUrl: "${ZELTO_WECOM_URL}"'].join('\n'));
    // 引用的环境变量没设 → wecom 不启用 → 没有任何可用渠道
    const cfg = loadNotifyConfig(tmp, {});
    assert.equal(cfg.enabled, false);
    assert.deepEqual(cfg.channels, []);

    // events 列表里的事件名认不出 → 该渠道 triggers 为空（宁可少发，不猜）
    writeConfig(
      tmp,
      [
        'notify:',
        '  webhook:',
        '    url: "http://127.0.0.1:9/hook"',
        '    events:',
        '      - not-a-real-event',
      ].join('\n'),
    );
    const cfg2 = loadNotifyConfig(tmp, {});
    assert.equal(cfg2.enabled, true, 'url 可用就算启用，但 triggers 为空 = 什么都不发');
    assert.deepEqual(cfg2.channels[0].triggers, []);

    // 配置文件里根本没有 notify 段 → 整体关闭（AC-01 的解析侧判据）
    fs.writeFileSync(path.join(tmp, '.zelto', 'config.yaml'), 'agent:\n  model: x\n');
    const cfg3 = loadNotifyConfig(tmp, {});
    assert.equal(cfg3.enabled, false);
    assert.deepEqual(cfg3.channels, []);

    // 连 config.yaml 都不存在 → 关闭
    fs.rmSync(path.join(tmp, '.zelto', 'config.yaml'), { force: true });
    const cfg4 = loadNotifyConfig(tmp, {});
    assert.equal(cfg4.enabled, false);
    assert.equal(cfg4.sourcePath, null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 源码审阅：配置格式契约说明必须落在 notify.ts / config.ts 里 ────────────

test('AC-06 配置格式契约说明记录在 notify.ts 与 config.ts 头部', () => {
  for (const rel of ['src/cli/commands/notify.ts', 'src/adapters/notify/config.ts']) {
    const src = fs.readFileSync(path.join(REPO, rel), 'utf-8');
    assert.match(src, /notify:/, `${rel} 必须记录 notify: 段`);
    assert.match(src, /webhook:/, `${rel} 必须记录 webhook 渠道格式`);
    assert.match(src, /wecom:/, `${rel} 必须记录 wecom 渠道格式`);
    assert.match(src, /slack:/, `${rel} 必须记录 slack 渠道格式`);
    assert.match(src, /ZELTO_NOTIFY_TOKEN/, `${rel} 必须记录出站 Bearer 的环境变量`);
  }
});

// ─── R3 / CLI：notify list / notify test ──────────────────────────────────────

test('zelto notify list 展示配置的渠道与触发（--json 同口径）', async () => {
  const tmp = tempProject('notify-list');
  try {
    writeConfig(
      tmp,
      [
        'notify:',
        '  webhook:',
        '    url: "http://127.0.0.1:9/hook"',
        '  slack:',
        '    webhookUrl: "${ZELTO_SLACK_URL}"',
      ].join('\n'),
    );
    // 没有 slack env → 只有 webhook 可用
    const res = await runCliAsync(['notify', 'list', '--json'], tmp, {
      ZELTO_SLACK_URL: 'https://hooks.slack.com/services/T/X/B',
    });
    assert.equal(res.status, 0, `notify list --json 应正常退出：${res.err}`);
    const data = JSON.parse(res.out);
    assert.equal(data.enabled, true);
    assert.deepEqual(
      data.channels.map((c) => c.name),
      ['webhook', 'slack'],
    );
    assert.equal(data.channels[0].url, 'http://127.0.0.1:9/hook');
    assert.ok(data.channels[0].triggers.length === 5, '缺省 events = 全部触发类别');

    // 没有 notify 配置 → 提示未启用，仍以 0 退出（查询不失败）
    const tmp2 = tempProject('notify-list-empty');
    const res2 = await runCliAsync(['notify', 'list'], tmp2);
    assert.equal(res2.status, 0);
    assert.match(res2.out, /未启用/);
    fs.rmSync(tmp2, { recursive: true, force: true });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('zelto notify test 给每个启用渠道发一条测试消息', async () => {
  const tmp = tempProject('notify-test');
  const server = startWebhookServer();
  await server.ready;
  try {
    writeConfig(tmp, ['notify:', '  webhook:', `    url: "${server.url()}"`].join('\n'));

    const res = await runCliAsync(['notify', 'test'], tmp);
    assert.equal(res.status, 0, `notify test 应正常退出：${res.err}`);
    assert.equal(server.requests.length, 1, '每个启用渠道恰好一条测试消息');
    const body = server.requests[0].body;
    assert.equal(body.event.type, 'notify.test');
    assert.equal(body.pending.label, '通知测试');

    // 没有配置 → 拒绝执行（退出码 1）
    const tmp2 = tempProject('notify-test-empty');
    const res2 = runCli(['notify', 'test'], tmp2);
    assert.equal(res2.status, 1, '没有启用渠道时 notify test 应拒绝执行');
    assert.match(res2.err, /未启用/);
    fs.rmSync(tmp2, { recursive: true, force: true });
  } finally {
    await server.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── R3：IM 渠道渲染同一份摘要 ───────────────────────────────────────────────

test('R3 wecom/slack 渠道把同一份摘要渲染成渠道格式', async () => {
  const { bodyForChannel, renderText } = await importDist('adapters', 'notify', 'send.js');
  const { buildTestMessage } = await importDist('adapters', 'notify', 'dispatch.js');
  const msg = buildTestMessage();

  const webhook = bodyForChannel('webhook', msg);
  assert.equal(webhook.event.type, 'notify.test');
  assert.equal(webhook.pending.label, '通知测试');

  const wecom = bodyForChannel('wecom', msg);
  assert.equal(wecom.msgtype, 'text');
  assert.equal(wecom.text.content, renderText(msg));
  assert.match(wecom.text.content, /通知测试：zelto 通知渠道连通性测试/);

  const slack = bodyForChannel('slack', msg);
  assert.equal(slack.text, renderText(msg));
  assert.match(slack.text, /zelto notify test/);
});
