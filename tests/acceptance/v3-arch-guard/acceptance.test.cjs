// 验收测试 —— slice: v3-arch-guard
//
// 本切片当前没有已批准的关联需求正文（规格「需求」章节为「无」），
// 因此**不实现任何由需求驱动的具体行为**。本切片只固定写集边界与只读参考范围
// （规格「目的」：「本规格先固定写集边界与只读参考范围」；「风险」：
// 「在需求补齐前不开展实质实现，先仅完成边界与路径确认」）。
//
// AC-1 验「需求关联列表确为空」：读冻结规格确认「需求」章节为「无」；
//      若本切片的 planner bundle 在场，进一步确认它不携带任何需求关联字段。
// AC-2 验「验收标准处于待重写占位态」：当前验收标准必须是规格里那两条边界
//      占位条目，且不得引用任何需求正文内容（需求为空 → 尚无需求驱动的口径）。

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const SPEC_PATH = path.join(ROOT, 'specs', 'slices', 'v3-arch-guard.md');
const FROZEN_SHA256 = 'sha256:916ac8f3fd14dc30dd534597f93215c001e4d2a04c83608847d26714c2bf81da';
const BUNDLE_PATH = path.join(ROOT, '.zelto', 'v3-arch-guard-bundle.json');

/** 写集内既有的源码路径 —— 需求补齐后的实现会落在这些路径上。 */
const WRITE_SET_SOURCES = [
  'src/cli/commands/architecture.ts',
  'src/cli/commands/catalog.ts',
  'scripts/test.mjs',
];

/** 只读参考路径 —— 对接事件流与契约演进检查时要仿照它们，不得修改。 */
const READ_ONLY_REFERENCES = [
  'src/core/events',
  'src/core/contracts',
  'src/cli/commands/contract.ts',
  'contracts/schemas',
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

test('AC-1 本切片当前关联需求正文为空，因此不实现任何由需求驱动的具体行为', () => {
  const spec = readSpec();

  // ① 需求关联列表确为空：规格「需求」章节必须是「无」
  assert.equal(
    extractSection(spec, '需求'),
    '无',
    '规格「需求」章节必须为空（当前没有已批准的关联需求正文）',
  );

  // ② 冻结哈希一致：跑的就是冻结版规格 —— 需求为空是冻结时的事实，不是运行时的巧合
  const digest = crypto.createHash('sha256').update(spec, 'utf8').digest('hex');
  assert.equal(`sha256:${digest}`, FROZEN_SHA256, '规格文件必须与冻结基线 sha256 一致');

  // ③ 若 planner bundle 在场：切片信息不得携带任何需求关联字段
  if (fs.existsSync(BUNDLE_PATH)) {
    const bundle = JSON.parse(fs.readFileSync(BUNDLE_PATH, 'utf8'));
    assert.equal(bundle.sliceId, 'v3-arch-guard');
    assert.ok(!('requirements' in bundle), '切片信息不得携带需求关联字段');
  }
});

test('AC-2 在关联需求正文补齐后，本规格的验收标准必须按该正文的验收口径逐条重写', () => {
  const spec = readSpec();
  const ac = extractSection(spec, '验收标准');
  assert.ok(ac, '规格必须包含「验收标准」章节');

  // 当前验收标准只能是需求补齐前的两条边界占位条目（与冻结规格一致）
  const items = ac.split('\n').map((line) => line.trim());
  assert.equal(items.length, 2, '需求为空时验收标准应只有两条占位条目');
  assert.match(items[0], /^1\. 本切片当前关联需求正文为空/);
  assert.match(items[1], /^2\. 在关联需求正文补齐后/);

  // 规格自己声明了重写义务：需求补齐后必须按需求正文的验收口径逐条重写
  assert.match(items[1], /逐条重写/);
  assert.match(items[1], /与需求正文的每一条要求一一对应/);

  // 需求为空 ⇒ 验收标准不引用任何需求正文内容（否则就是需求驱动的口径）
  assert.equal(extractSection(spec, '需求'), '无');
});

test('写集边界与只读参考范围：路径确认（需求补齐前不做实质实现）', () => {
  // ① 写集内的既有源码路径在场
  for (const rel of WRITE_SET_SOURCES) {
    assert.ok(fs.existsSync(path.join(ROOT, rel)), `${rel} 必须在写集内且存在`);
  }

  // ② 只读参考路径在场
  for (const rel of READ_ONLY_REFERENCES) {
    assert.ok(fs.existsSync(path.join(ROOT, rel)), `${rel} 必须是可读参考路径`);
  }

  // ③ planner 固定的写集与本切片一致（bundle 在场时核对）
  if (fs.existsSync(BUNDLE_PATH)) {
    const bundle = JSON.parse(fs.readFileSync(BUNDLE_PATH, 'utf8'));
    assert.deepEqual(
      [...bundle.writes].sort(),
      [
        'src/cli/commands/architecture.ts',
        'src/cli/commands/catalog.ts',
        'scripts/arch-guard.mjs',
        'scripts/test.mjs',
        'tests/acceptance/v3-arch-guard/acceptance.test.cjs',
      ].sort(),
      'planner 固定的写集必须与本切片一致',
    );
  }
});
