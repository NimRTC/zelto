// 验收测试 —— slice: v2-spec-decompose（规格自动分解草稿）
//
// 本片只铺设扩展点（分解规则待需求补齐后再固化），规格的验收标准 AC-01/AC-02
// 都是非行为性的，这里把它们翻译成**仓库状态读法**的断言（规格正文本身是
// git 上的唯一真源）。除此之外，本片实现了「生成草稿 → 人工确认/作废」这条
// 完整链路，所以再用进程内直调 `specDecomposeCli` 验证实现确实工作：
//
//   - draft（无 LLM）→ 确定性降级草稿：status 永远是 'draft'（C7），写 draft.created
//   - draft（有 LLM）→ source='llm'，但**仍然**是草稿（C7：模型产出可被覆盖）
//   - confirm → draft.confirmed 事件 + status='confirmed' + confirmedBy='human'
//   - discard → draft.discarded 事件 + status='discarded'；终态不可再确认
//   - 已确认/已作废的草稿重复处置 → 拒绝（退出码 1），状态不变
//   - list --json / show 与 store 同口径
//   - parseDecompositionResponse 容忍代码块包裹，结构不合法整体判 null
//
// 写集边界断言（ADR-075）：① 越界检查读历史（git diff + 本片提交 + 未跟踪），
// ② 产物检查读状态（git ls-files）。
//
// spec-decompose 命令注册在 index.ts / catalog.ts 之外（本片写集不含它们），
// 所以这里**进程内直调**导出的 `specDecomposeCli(args, ctx)`，以临时目录为 cwd。

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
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

function importDist(...segments) {
  return import(pathToFileURL(path.join(REPO, 'dist', ...segments)).href);
}

// ─── 工具函数 ─────────────────────────────────────────────────────────────────

function tempProject(tag) {
  const dir = path.join(
    os.tmpdir(),
    `zelto-decompose-${tag}-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
  );
  fs.mkdirSync(path.join(dir, '.zelto', 'slices'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.zelto', 'events'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.zelto', 'locks'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.zelto', 'questions'), { recursive: true });
  return dir;
}

function writeSpec(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

function parseEventLog(root, id) {
  const file = path.join(root, '.zelto', 'events', id, 'events.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf-8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

/** 进程内跑 CLI 并捕获 stdout/stderr（spec-decompose 没接进 dist 命令导入链）。 */
async function runCli(fn) {
  const out = [];
  const err = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...a) => out.push(a.map(String).join(' '));
  console.error = (...a) => err.push(a.map(String).join(' '));
  try {
    const status = await fn();
    return { status, out: out.join('\n'), err: err.join('\n') };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

/** 返回一个永远返回固定正文的假 LLM —— 把「模型不确定」挡在测试之外。 */
function mockLlm(content, model = 'mock-model') {
  return {
    async chat() {
      return { content, model, usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
    },
  };
}

const TWO_SLICES_JSON = JSON.stringify([
  { id: 'v2-foo', title: 'Foo', module: 'core', writes: ['src/core/foo/**'], requirements: [] },
  {
    id: 'v2-bar',
    title: 'Bar',
    module: 'cli',
    writes: ['src/cli/bar.ts'],
    requirements: ['REQ-1'],
  },
]);

// ─── AC-01 / AC-02（规格正文是仓库真源，读状态不读历史）───────────────────────

test('AC-01 关联需求为空 —— 规格“需求”章节为“无”', () => {
  const text = fs.readFileSync(path.join(REPO, 'specs', 'slices', 'v2-spec-decompose.md'), 'utf-8');
  const req = text.match(/^## 需求\r?\n([^\n]*)/m);
  assert.ok(req, '规格必须包含“需求”章节');
  assert.equal(req[1].trim(), '无。', 'AC-01：本片没有已批准的需求条目');
});

test('AC-02 规格承诺：需求补齐后重新制定并发布验收标准', () => {
  const text = fs.readFileSync(path.join(REPO, 'specs', 'slices', 'v2-spec-decompose.md'), 'utf-8');
  assert.match(text, /待关联需求补齐后，按需求正文重新制定并发布验收标准/);
});

// ─── draft：确定性降级 ────────────────────────────────────────────────────────

test('draft（无 LLM）→ 确定性降级草稿：status=draft、切片空、写 draft.created', async () => {
  const tmp = tempProject('draft-deterministic');
  try {
    writeSpec(tmp, 'specs/my-spec.md', '# My Spec\n\n## 需求\n无。\n');
    const { specDecomposeCli } = await importDist('cli', 'commands', 'spec-decompose.js');
    const { status, err } = await runCli(() =>
      specDecomposeCli(['draft', 'specs/my-spec.md'], { cwd: tmp, llm: null }),
    );
    assert.equal(status, 0, `draft 应正常退出：${err}`);

    const { DecomposeDraftStore } = await importDist('core', 'decompose', 'index.js');
    const store = new DecomposeDraftStore(path.join(tmp, '.zelto'));
    const drafts = await store.list();
    assert.equal(drafts.length, 1);
    const d = drafts[0];
    assert.equal(d.specPath, 'specs/my-spec.md');
    assert.equal(d.source, 'deterministic');
    assert.equal(d.status, 'draft', 'C7：未确认前永远是 draft');
    assert.equal(d.model, null);
    assert.deepEqual(d.slices, []);
    assert.match(d.note, /分解规则与验收标准待需求补齐后再固化/);

    const events = parseEventLog(tmp, `draft-decompose-${d.id}`);
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'draft.created');
    assert.equal(events[0].payload.kind, 'decompose');
    assert.equal(events[0].payload.status, 'draft');
    assert.equal(events[0].payload.sliceCount, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── draft：LLM 产出也必须只算草稿（C7）──────────────────────────────────────

test('C7：LLM 产出的分解也一律是草稿（source=llm，但 status 仍是 draft）', async () => {
  const tmp = tempProject('draft-llm');
  try {
    writeSpec(tmp, 'specs/big-spec.md', '# Big Spec\n\n## 需求\n无。\n');
    const { specDecomposeCli } = await importDist('cli', 'commands', 'spec-decompose.js');
    const { status, err } = await runCli(() =>
      specDecomposeCli(['draft', 'specs/big-spec.md'], { cwd: tmp, llm: mockLlm(TWO_SLICES_JSON) }),
    );
    assert.equal(status, 0, `draft 应正常退出：${err}`);

    const { DecomposeDraftStore } = await importDist('core', 'decompose', 'index.js');
    const store = new DecomposeDraftStore(path.join(tmp, '.zelto'));
    const [d] = await store.list();
    assert.equal(d.source, 'llm');
    assert.equal(d.model, 'mock-model');
    assert.equal(d.status, 'draft', 'C7：模型产出也只是可被覆盖的草稿');
    assert.equal(d.slices.length, 2);
    assert.equal(d.slices[0].id, 'v2-foo');
    assert.equal(d.slices[0].writes[0], 'src/core/foo/**');
    assert.equal(d.slices[1].writes[0], 'src/cli/bar.ts');
    assert.equal(d.slices[1].requirements[0], 'REQ-1');

    const events = parseEventLog(tmp, `draft-decompose-${d.id}`);
    assert.equal(events[0].type, 'draft.created');
    assert.equal(events[0].payload.source, 'llm');
    assert.equal(events[0].payload.sliceCount, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── confirm / discard / 终态守卫 ─────────────────────────────────────────────

test('confirm → draft.confirmed 事件、status=confirmed、confirmedBy=human', async () => {
  const tmp = tempProject('confirm');
  try {
    writeSpec(tmp, 'specs/s.md', '# S\n');
    const { specDecomposeCli } = await importDist('cli', 'commands', 'spec-decompose.js');
    await specDecomposeCli(['draft', 'specs/s.md'], { cwd: tmp, llm: null });

    const { DecomposeDraftStore } = await importDist('core', 'decompose', 'index.js');
    const store = new DecomposeDraftStore(path.join(tmp, '.zelto'));
    const [draft] = await store.list();

    const { status, err } = await runCli(() =>
      specDecomposeCli(['confirm', draft.id, '--reason', '已审阅'], { cwd: tmp, llm: null }),
    );
    assert.equal(status, 0, `confirm 应正常退出：${err}`);

    const after = await store.read(draft.id);
    assert.equal(after.status, 'confirmed');
    assert.equal(after.confirmedBy, 'human');
    assert.equal(after.confirmNote, '已审阅');
    assert.ok(after.confirmedAt, '确认时间必须被记录');

    const events = parseEventLog(tmp, `draft-decompose-${draft.id}`);
    assert.equal(events.length, 2);
    assert.equal(events[1].type, 'draft.confirmed');
    assert.equal(events[1].payload.kind, 'decompose');
    assert.equal(events[1].payload.confirmedBy, 'human');
    assert.equal(events[1].payload.reason, '已审阅');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('discard → draft.discarded 事件、status=discarded、discardReason', async () => {
  const tmp = tempProject('discard');
  try {
    writeSpec(tmp, 'specs/s.md', '# S\n');
    const { specDecomposeCli } = await importDist('cli', 'commands', 'spec-decompose.js');
    await specDecomposeCli(['draft', 'specs/s.md'], { cwd: tmp, llm: null });

    const { DecomposeDraftStore } = await importDist('core', 'decompose', 'index.js');
    const store = new DecomposeDraftStore(path.join(tmp, '.zelto'));
    const [draft] = await store.list();

    const { status, err } = await runCli(() =>
      specDecomposeCli(['discard', draft.id, '--reason', '拆得太碎'], { cwd: tmp, llm: null }),
    );
    assert.equal(status, 0, `discard 应正常退出：${err}`);

    const after = await store.read(draft.id);
    assert.equal(after.status, 'discarded');
    assert.equal(after.discardReason, '拆得太碎');
    assert.ok(after.discardedAt, '作废时间必须被记录');

    const events = parseEventLog(tmp, `draft-decompose-${draft.id}`);
    assert.equal(events.length, 2);
    assert.equal(events[1].type, 'draft.discarded');
    assert.equal(events[1].payload.kind, 'decompose');
    assert.equal(events[1].payload.reason, '拆得太碎');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('已确认/已作废的草稿不能再 confirm/discard（退出码 1，状态不变）', async () => {
  const { specDecomposeCli } = await importDist('cli', 'commands', 'spec-decompose.js');
  const { DecomposeDraftStore } = await importDist('core', 'decompose', 'index.js');

  const tmp = tempProject('invalid-confirmed');
  try {
    writeSpec(tmp, 'specs/s.md', '# S\n');
    await specDecomposeCli(['draft', 'specs/s.md'], { cwd: tmp, llm: null });
    const store = new DecomposeDraftStore(path.join(tmp, '.zelto'));
    const [draft] = await store.list();

    await specDecomposeCli(['confirm', draft.id], { cwd: tmp, llm: null });
    assert.equal(await specDecomposeCli(['confirm', draft.id], { cwd: tmp, llm: null }), 1);
    assert.equal(await specDecomposeCli(['discard', draft.id], { cwd: tmp, llm: null }), 1);
    const after = await store.read(draft.id);
    assert.equal(after.status, 'confirmed', '确认过的草稿不能被重复确认或被作废');
    assert.equal(
      parseEventLog(tmp, `draft-decompose-${draft.id}`).length,
      2,
      '被拒绝的重复处置不写事件（只 append 成功动作）',
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const tmp2 = tempProject('invalid-discarded');
  try {
    writeSpec(tmp2, 'specs/s.md', '# S\n');
    await specDecomposeCli(['draft', 'specs/s.md'], { cwd: tmp2, llm: null });
    const store2 = new DecomposeDraftStore(path.join(tmp2, '.zelto'));
    const [d2] = await store2.list();

    await specDecomposeCli(['discard', d2.id], { cwd: tmp2, llm: null });
    assert.equal(await specDecomposeCli(['confirm', d2.id], { cwd: tmp2, llm: null }), 1);
    assert.equal((await store2.read(d2.id)).status, 'discarded', 'discarded 是终态，不可再确认');
  } finally {
    fs.rmSync(tmp2, { recursive: true, force: true });
  }
});

// ─── list / show ──────────────────────────────────────────────────────────────

test('list --json / show 与 store 同口径', async () => {
  const tmp = tempProject('list-show');
  try {
    writeSpec(tmp, 'specs/a.md', '# A\n');
    const { specDecomposeCli } = await importDist('cli', 'commands', 'spec-decompose.js');
    await specDecomposeCli(['draft', 'specs/a.md'], { cwd: tmp, llm: null });
    await specDecomposeCli(['draft', 'specs/a.md'], { cwd: tmp, llm: null });

    const { DecomposeDraftStore } = await importDist('core', 'decompose', 'index.js');
    const store = new DecomposeDraftStore(path.join(tmp, '.zelto'));
    const drafts = await store.list();
    assert.equal(drafts.length, 2);

    const listed = await runCli(() =>
      specDecomposeCli(['list', '--json'], { cwd: tmp, llm: null }),
    );
    assert.equal(listed.status, 0);
    const data = JSON.parse(listed.out);
    assert.equal(data.length, 2);
    assert.deepEqual(
      data.map((x) => x.id),
      drafts.map((x) => x.id),
      'list --json 与 store 同一份数据、同一份顺序（createdAt 倒序）',
    );
    assert.equal(data[0].status, 'draft');
    assert.equal(data[0].source, 'deterministic');

    const shown = await runCli(() =>
      specDecomposeCli(['show', drafts[0].id], { cwd: tmp, llm: null }),
    );
    assert.equal(shown.status, 0);
    const detail = JSON.parse(shown.out);
    assert.equal(detail.id, drafts[0].id);
    assert.equal(detail.specPath, 'specs/a.md');
    assert.equal(detail.slices.length, 0);

    // 查不存在的草稿 → 退出码 1
    const missing = await runCli(() =>
      specDecomposeCli(['show', 'decomp-999'], { cwd: tmp, llm: null }),
    );
    assert.equal(missing.status, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── LLM 输出解析（容错，但结构不合法就整体降级）──────────────────────────────

test('parseDecompositionResponse：容忍代码块包裹，结构不合法整体判 null', async () => {
  const { parseDecompositionResponse } = await importDist('llm', 'generators', 'decompose.js');

  const fenced = parseDecompositionResponse(
    `好的，以下是拆分：\n\n\`\`\`json\n${TWO_SLICES_JSON}\n\`\`\`\n希望对你有帮助`,
  );
  assert.ok(fenced && fenced.length === 2, 'Markdown 代码块包裹的 JSON 必须能解析');
  assert.equal(fenced[0].id, 'v2-foo');
  assert.equal(fenced[1].requirements[0], 'REQ-1');

  const bare = parseDecompositionResponse(TWO_SLICES_JSON);
  assert.ok(bare && bare.length === 2, '裸数组必须能解析');

  assert.equal(parseDecompositionResponse(''), null, '空输出 → 不可用');
  assert.equal(parseDecompositionResponse('{}'), null, '非数组 → 不可用');
  assert.equal(parseDecompositionResponse('[{"id":"x"}]'), null, '缺字段的切片 → 整体不可用');
});

// ─── 写集边界（ADR-075）───────────────────────────────────────────────────────

const WRITE_SET = [
  'src/core/decompose/',
  'src/cli/commands/spec-decompose.ts',
  'src/llm/',
  'tests/acceptance/v2-spec-decompose/',
];
const ALLOWED_PATHS = [...WRITE_SET, 'specs/slices/v2-spec-decompose.md'];

function gitOut(args) {
  const r = spawnSync('git', args, { cwd: REPO, encoding: 'utf8' });
  return (r.stdout || '').split(/\r?\n/).filter(Boolean);
}

function gitLsFiles() {
  return new Set(gitOut(['ls-files']));
}

function isAllowed(rel) {
  const normalized = rel.replace(/\\/g, '/');
  return ALLOWED_PATHS.some((p) => normalized === p || normalized.startsWith(p));
}

test('写集边界 —— 改动都在写集内，交付物都在树上', () => {
  // ── ② 产物检查（状态读）：写集内的交付物必须在树上（squash 合并后依然成立）
  const tracked = gitLsFiles();
  for (const deliverable of [
    'src/core/decompose/engine.ts',
    'src/core/decompose/index.ts',
    'src/core/decompose/store.ts',
    'src/core/decompose/types.ts',
    'src/cli/commands/spec-decompose.ts',
    'src/llm/generators/decompose.ts',
    'src/llm/prompts/decompose.ts',
    'tests/acceptance/v2-spec-decompose/acceptance.test.cjs',
  ]) {
    assert.ok(tracked.has(deliverable), `交付物 ${deliverable} 必须在树上`);
  }

  // ── ① 越界检查（历史读）：三处并起来判 ────────────────────────────────
  const changed = new Set();

  // 1. 工作区未提交差异
  for (const f of gitOut(['diff', 'HEAD', '--name-only'])) changed.add(f);

  // 2. 本片自己产出的提交 —— 两个判据任一命中即算（trailer 会被 Windows
  //    cmd.exe 吞换行弄丢，所以标题也要认）。空 body 不能 filter 掉，
  //    否则 3 段一组会错位 —— 只按 \x00 切、按 3 步进。
  const log = spawnSync('git', ['log', '--format=%H%x00%s%x00%b%x00', 'HEAD'], {
    cwd: REPO,
    encoding: 'utf8',
  });
  const parts = (log.stdout || '').split('\x00');
  for (let i = 0; i + 2 < parts.length; i += 3) {
    const sha = parts[i];
    const subject = parts[i + 1];
    const body = parts[i + 2];
    const own =
      /^feat\(v2-spec-decompose\):/.test(subject) || /Refs-Slice:\s*v2-spec-decompose/.test(body);
    if (!own) continue;
    for (const f of gitOut(['diff', '--name-only', `${sha}^`, sha])) changed.add(f);
  }

  // 3. 未跟踪文件
  for (const f of gitOut(['ls-files', '--others', '--exclude-standard'])) changed.add(f);

  const outside = [...changed].filter((f) => !isAllowed(f));
  assert.deepEqual(outside, [], `以下改动越出写集：${outside.join(', ')}`);
});
