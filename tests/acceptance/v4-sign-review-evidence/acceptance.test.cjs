// 验收测试 —— slice: v4-sign-review-evidence
//
// 本切片当前没有已批准的关联需求正文（规格「需求」章节为「无」），
// 因此**不实现任何由需求驱动的具体行为**。规格「目的」描述的是需求补齐后
// 的方向（签字评审时采集范围证据并写入事件流），但 AC-2 明确要求
// 「不实现需求未要求的行为」—— 本片只固定写集边界与只读参考范围，
// 源码改动仅落在 `src/cli/sign-review/collect-facts.ts` 与
// `src/cli/sign-review/render.ts`，具体实现由需求补齐后的切片落地。
//
// AC-1 验「验收标准处于待转写占位态」：需求为空时验收标准必须还是规格里
//       那三条边界占位条目，不得引用任何需求正文内容；冻结哈希一致。
// AC-2 验「当前阶段不实现需求未要求的行为」：对两个写集源码做代码审阅，
//       模块职责（范围证据采集与渲染）之外不得有服务器、第三方库或额外功能。
// AC-3 验「不触碰只读参考路径」：git 改动检查确认 `src/core/**` 无变更，
//       写集产物与只读参考路径在场。

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const SLICE_ID = 'v4-sign-review-evidence';
const SPEC_PATH = path.join(ROOT, 'specs', 'slices', `${SLICE_ID}.md`);
const FROZEN_SHA256 = 'sha256:bcc12859bc6319a141c17076f27c2cb6ffc5f59652ed2a466894ec33c6063304';
const BUNDLE_PATH = path.join(ROOT, '.zelto', `${SLICE_ID}-bundle.json`);

/** 写集内既有源码路径 —— 需求补齐后的范围证据采集/渲染会落在这两个文件上。 */
const WRITE_SET_SOURCES = ['src/cli/sign-review/collect-facts.ts', 'src/cli/sign-review/render.ts'];

/** 只读参考路径 —— 本片不得触碰 src/core/**（规格 AC-3 的验证口径）。 */
const READ_ONLY_REFERENCES = ['src/core/events', 'src/core/slice', 'src/core/spec-snapshot'];

/** 读规格正文（git 已跟踪文件，任何工作区都存在）。 */
function readSpec() {
  return fs.readFileSync(SPEC_PATH, 'utf8');
}

/** 取 `## <heading>` 章节正文（不含标题行；章节不存在返回 null）。 */
function extractSection(specText, heading) {
  const lines = specText.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === `## ${heading}`);
  if (start === -1) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^#{1,6}\s+/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines
    .slice(start + 1, end)
    .join('\n')
    .trim();
}

/** git 输出（写集边界断言用，ADR-075）。 */
function gitOut(args) {
  const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  return (r.stdout || '').split(/\r?\n/).filter(Boolean);
}

/** 树上所有已追踪文件。 */
function gitLsFiles() {
  return new Set(gitOut(['ls-files']));
}

// ─── AC-1（验收标准处于待转写占位态）──────────────────────────────────────────
test('AC-1 待关联需求正文补齐后，将需求中的验收口径与测试形态逐条转写为本切片验收标准 —— 当前需求为空，验收标准是待转写占位态', () => {
  const spec = readSpec();

  // ① 需求关联列表确为空：规格「需求」章节以「无」开头（没有已批准的关联需求正文）
  const req = extractSection(spec, '需求');
  assert.ok(req, '规格必须包含「需求」章节');
  assert.match(req, /^无/, '规格「需求」章节必须为空（当前没有已批准的关联需求正文）');

  // ② 冻结哈希一致：跑的就是冻结版规格 —— 需求为空是冻结时的事实，不是运行时的巧合
  const digest = crypto.createHash('sha256').update(spec, 'utf8').digest('hex');
  assert.equal(`sha256:${digest}`, FROZEN_SHA256, '规格文件必须与冻结基线 sha256 一致');

  // ③ 验收标准必须处于「待转写」占位态：只有规格里那三条边界占位条目，
  //    且不得引用任何需求正文内容（需求为空 → 尚无需求驱动的口径）
  const ac = extractSection(spec, '验收标准');
  assert.ok(ac, '规格必须包含「验收标准」章节');
  const items = ac
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  assert.equal(items.length, 3, '需求为空时验收标准应只有三条占位条目');
  assert.match(items[0], /^1\. 待关联需求正文补齐后/);
  assert.match(items[1], /^2\. 在当前无需求正文阶段/);
  assert.match(items[2], /^3\. 本切片改动不触碰只读参考路径/);

  // ④ 若 planner bundle 在场：切片信息不得携带需求关联字段，冻结哈希一致
  if (fs.existsSync(BUNDLE_PATH)) {
    const bundle = JSON.parse(fs.readFileSync(BUNDLE_PATH, 'utf8'));
    assert.equal(bundle.sliceId, SLICE_ID);
    assert.equal(bundle.frozenHash, FROZEN_SHA256, 'planner bundle 的冻结哈希必须与规格一致');
    assert.ok(!('requirements' in bundle), '切片信息不得携带需求关联字段');
  }
});

// ─── AC-2（当前阶段不实现需求未要求的行为）────────────────────────────────────
test('AC-2 在当前无需求正文阶段，collect-facts.ts 与 render.ts 不实现需求未要求的行为 —— 无额外服务器、库或功能', () => {
  const reviews = [
    {
      rel: 'src/cli/sign-review/collect-facts.ts',
      exports: ['collectSignReviewFacts'],
      duty: '范围证据采集（CLI 侧依赖装配 + 事实收集入口）',
    },
    {
      rel: 'src/cli/sign-review/render.ts',
      exports: ['SignReviewViewport', 'renderSignReview'],
      duty: '范围证据渲染（单屏结构化文本，纯函数）',
    },
  ];

  for (const { rel, exports, duty } of reviews) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');

    // ① 不得有服务器 / 网络行为（「额外服务器」）
    for (const [what, pattern] of [
      ['监听端口', /\.listen\s*\(/],
      ['创建服务器', /\bcreateServer\s*\(/],
      ['发起网络请求', /\bfetch\s*\(/],
      ['HTTP 客户端请求', /https?\.request\s*\(/],
    ]) {
      assert.ok(!pattern.test(src), `${rel} 不得出现「${what}」行为（模块职责：${duty}）`);
    }

    // ② 不得引入第三方库或 node: 内置（「额外库」）：所有 import 必须指向仓库内相对模块
    const imports = [];
    for (const m of src.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)) imports.push(m[1]);
    assert.ok(imports.length >= 1, `${rel} 必须 import 仓库内模块（它是消费方装配/渲染模块）`);
    const bare = imports.filter((specifier) => !/^\.{1,2}\//.test(specifier));
    assert.deepEqual(
      bare,
      [],
      `${rel} 不得 import 第三方库或 node: 内置（只许仓库内相对模块），实际：${bare.join(', ')}`,
    );

    // ③ 导出面必须落在模块职责内（「额外功能」）：除范围证据采集/渲染的入口外无额外导出
    const exported = [];
    for (const m of src.matchAll(
      /export\s+(?:async\s+)?(?:function|const|class|interface|type)\s+([A-Za-z0-9_]+)/g,
    )) {
      exported.push(m[1]);
    }
    assert.deepEqual(
      exported.sort(),
      [...exports].sort(),
      `${rel} 的导出必须只有职责内的入口（${duty}）`,
    );
  }
});

// ─── AC-3（不触碰只读参考路径）───────────────────────────────────────────────
test('AC-3 本切片改动不触碰只读参考路径中的任何文件 —— git 改动检查确认 src/core/** 无变更', () => {
  // ── ① 越界检查（历史读）：三处并起来判，任一命中即算本片改动 ────────────
  const changed = new Set();

  // 1. 工作区未提交差异
  for (const f of gitOut(['diff', 'HEAD', '--name-only'])) changed.add(f);

  // 2. 本片自己产出的提交 —— 两个判据任一命中即算（trailer 会被 Windows
  //    cmd.exe 吞换行弄丢，所以标题也要认）
  const log = spawnSync('git', ['log', '--format=%H%x00%s%x00%b%x00', 'HEAD'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  const parts = (log.stdout || '').split('\x00');
  for (let i = 0; i + 2 < parts.length; i += 3) {
    const sha = parts[i];
    const subject = parts[i + 1];
    const body = parts[i + 2];
    const own =
      new RegExp(`^feat\\(${SLICE_ID}\\):`).test(subject) ||
      new RegExp(`Refs-Slice:\\s*${SLICE_ID}`).test(body);
    if (!own) continue;
    for (const f of gitOut(['diff', '--name-only', `${sha}^`, sha])) changed.add(f);
  }

  // 3. 未跟踪文件
  for (const f of gitOut(['ls-files', '--others', '--exclude-standard'])) changed.add(f);

  // 只读参考路径的边界：规格 AC-3 要求 src/core/** 下无变更
  const touchedCore = [...changed].filter((f) => f.replace(/\\/g, '/').startsWith('src/core/'));
  assert.deepEqual(
    touchedCore,
    [],
    `本片改动触碰了只读参考路径 src/core/**：${touchedCore.join(', ')}`,
  );

  // ── ② 产物检查（状态读）：写集产物与只读参考路径在场 ────────────────────
  const tracked = gitLsFiles();
  const deliverables = [...WRITE_SET_SOURCES, `tests/acceptance/${SLICE_ID}/acceptance.test.cjs`];
  for (const rel of deliverables) {
    const onTree = tracked.has(rel) || fs.existsSync(path.join(ROOT, rel));
    assert.ok(onTree, `写集内交付物 ${rel} 必须在树上`);
  }
  for (const ref of READ_ONLY_REFERENCES) {
    assert.ok(fs.existsSync(path.join(ROOT, ref)), `只读参考路径 ${ref} 必须在场`);
  }

  // ── ③ planner 固定的写集与本切片一致（bundle 在场时核对）──────────────────
  if (fs.existsSync(BUNDLE_PATH)) {
    const bundle = JSON.parse(fs.readFileSync(BUNDLE_PATH, 'utf8'));
    assert.deepEqual(
      [...bundle.writes].sort(),
      [...deliverables].sort(),
      'planner 固定的写集必须与本切片一致',
    );
  }
});
