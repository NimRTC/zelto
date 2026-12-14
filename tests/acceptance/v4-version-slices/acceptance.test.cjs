// 验收测试 —— slice: v4-version-slices
//
// 本切片当前没有已批准的关联需求正文（规格「需求」章节为「无」），
// 因此不实现任何由需求驱动的具体行为。规格「目的」描述的是需求补齐后的方向
// （在指定版本分支上逐片列出该分支已合入的切片，信息从事件流与
// promote.executed 事件中获取，并结合 git commit 证据输出），但验收标准明确
// 要求：在人工补齐关联需求正文并更新本规格的验收标准之前，本片不进行任何
// 代码改动。本片只固定写集边界 —— 写集源码路径
// `src/cli/commands/version-slices.ts` 与 `src/core/promotion/**`
// 不得出现本片新增或修改的代码。
//
// 与本片同形态的参考：v4-sign-review-evidence（需求为空、只固定写集边界）。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const SLICE_ID = 'v4-version-slices';
const SPEC_PATH = path.join(ROOT, 'specs', 'slices', `${SLICE_ID}.md`);
const FROZEN_SHA256 = 'sha256:047e966b9ac55c008bf97f4f7bc0fd90aa4b04df04c092388666af9c8e3caeca';
const BUNDLE_PATH = path.join(ROOT, '.zelto', `${SLICE_ID}-bundle.json`);

/** 写集内源码路径 —— 规格要求本片在这些路径下不得有新增或修改的代码。 */
const WRITE_SET_SOURCES = ['src/cli/commands/version-slices.ts', 'src/core/promotion/**'];

/** 只读参考路径 —— 本片不得触碰（规格「范围」逐条列出）。 */
const READ_ONLY_REFERENCES = [
  'src/core/events',
  'src/core/slice',
  'src/core/spec-snapshot',
  'src/cli/commands/promote-slice.ts',
];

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

/**
 * 本片所有改动文件的集合（ADR-075 越界检查的历史读）。
 *
 * 三个来源并起来判：
 *   1. 工作区未提交差异：git diff HEAD --name-only
 *   2. 本片自己产出的提交：标题 `feat(<id>):` 或 `Refs-Slice: <id>` trailer
 *   3. 未跟踪文件：git ls-files --others --exclude-standard
 */
function collectSliceChanges() {
  const changed = new Set();
  for (const f of gitOut(['diff', 'HEAD', '--name-only'])) changed.add(f);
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
  for (const f of gitOut(['ls-files', '--others', '--exclude-standard'])) changed.add(f);
  return changed;
}

/** 相对路径是否命中写集源码路径（`src/core/promotion/**` glob + 单文件）。 */
function touchesWriteSetSource(rel) {
  return WRITE_SET_SOURCES.some((w) =>
    w.endsWith('/**') ? rel.startsWith(w.slice(0, -2)) : rel === w,
  );
}

// ─── AC-1 需求为空 / 冻结哈希 / 验收标准占位态 ──────────────────────────────
test('在人工补齐关联需求正文并更新本规格的验收标准之前，本片不进行任何代码改动 —— 需求章节仍为「无」、冻结哈希一致、验收标准处于待转写占位态', () => {
  const spec = readSpec();

  // ① 需求关联列表确为空：规格「需求」章节以「无」开头
  //    （验收标准明说的「人工核对」在这里由测试读规格文件完成）
  const req = extractSection(spec, '需求');
  assert.ok(req, '规格必须包含「需求」章节');
  assert.match(req, /^无/, '规格「需求」章节必须为空（当前没有已批准的关联需求正文）');

  // ② 冻结哈希一致：跑的就是冻结版规格 —— 需求为空是冻结时的事实
  const digest = crypto.createHash('sha256').update(spec, 'utf8').digest('hex');
  assert.equal(`sha256:${digest}`, FROZEN_SHA256, '规格文件必须与冻结基线 sha256 一致');

  // ③ 验收标准必须处于「待转写」占位态：只有规格里那一条边界占位条目，
  //    且不得引用任何需求正文内容（需求为空 → 尚无需求驱动的口径）
  const ac = extractSection(spec, '验收标准');
  assert.ok(ac, '规格必须包含「验收标准」章节');
  const items = ac
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  assert.equal(items.length, 1, '需求为空时验收标准应只有一条占位条目');
  assert.match(items[0], /^1\. 在人工补齐关联需求正文并更新本规格的验收标准之前/);

  // ④ 若 planner bundle 在场：切片信息与冻结哈希一致
  if (fs.existsSync(BUNDLE_PATH)) {
    const bundle = JSON.parse(fs.readFileSync(BUNDLE_PATH, 'utf8'));
    assert.equal(bundle.sliceId, SLICE_ID);
    assert.equal(bundle.frozenHash, FROZEN_SHA256, 'planner bundle 的冻结哈希必须与规格一致');
  }
});

// ─── AC-2 写集源码路径无本片改动（越界检查 + 产物检查）─────────────────────
test('写集路径 src/cli/commands/version-slices.ts 与 src/core/promotion/** 下不存在本片新增或修改的代码 —— git 改动检查确认', () => {
  // ── ① 越界检查（历史读）：三处并起来判，任一命中即算本片改动 ──────────
  const changed = collectSliceChanges();

  const touchedWriteSet = [...changed]
    .map((f) => f.replace(/\\/g, '/'))
    .filter(touchesWriteSetSource);
  assert.deepEqual(
    touchedWriteSet,
    [],
    `本片改动触碰了写集源码路径（规格验收标准要求无改动）：${touchedWriteSet.join(', ')}`,
  );

  // ── ② 只读参考路径不得被触碰（规格「范围」逐条列出）───────────────────
  const touchedReadOnly = [...changed]
    .map((f) => f.replace(/\\/g, '/'))
    .filter((rel) => READ_ONLY_REFERENCES.some((ref) => rel === ref || rel.startsWith(`${ref}/`)));
  assert.deepEqual(
    touchedReadOnly,
    [],
    `本片改动触碰了只读参考路径（规格「范围」）：${touchedReadOnly.join(', ')}`,
  );

  // ── ③ 产物检查（状态读）：本片交付物 = 验收测试文件；写集源码路径
  //      处于规格要求的「未实现」状态 ──────────────────────────────────────
  const tracked = gitLsFiles();
  const deliverable = `tests/acceptance/${SLICE_ID}/acceptance.test.cjs`;
  assert.ok(
    tracked.has(deliverable) || fs.existsSync(path.join(ROOT, deliverable)),
    '本片交付物验收测试文件必须在树上',
  );
  assert.ok(
    !fs.existsSync(path.join(ROOT, 'src/cli/commands/version-slices.ts')),
    'src/cli/commands/version-slices.ts 不得存在 —— 本片不实现任何功能',
  );
  assert.ok(
    fs.existsSync(path.join(ROOT, 'src/core/promotion')),
    'src/core/promotion/ 必须在场（v3-promotion-strategy 的既有产物）',
  );
  for (const ref of READ_ONLY_REFERENCES) {
    assert.ok(fs.existsSync(path.join(ROOT, ref)), `只读参考路径 ${ref} 必须在场`);
  }

  // ── ④ planner 固定的写集与本切片一致（bundle 在场时核对）────────────────
  if (fs.existsSync(BUNDLE_PATH)) {
    const bundle = JSON.parse(fs.readFileSync(BUNDLE_PATH, 'utf8'));
    const expectedWrites = [
      'src/cli/commands/version-slices.ts',
      'src/core/promotion/**',
      'tests/acceptance/v4-version-slices/acceptance.test.cjs',
    ];
    assert.deepEqual(
      [...bundle.writes].sort(),
      [...expectedWrites].sort(),
      'planner 固定的写集必须与本切片一致',
    );
  }
});
