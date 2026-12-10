// 验收测试 —— 切片 v1-core-events：核心事件流与归档（需求补齐前的占位验收）
//
// 对应 specs/slices/v1-core-events.md。规格明确：在「关联需求正文补齐并由人确认前」，
// 本切片**不进入** `src/core/events/**` 的实现，也不做出功能行为承诺 ——
// 需求为空、验收标准只有一条占位项。因此本片不写任何实现代码，
// 验收也只验「占位状态是否保持」，不验任何功能行为。
//
// 验证方式（规格原文）：核查「关联需求」列表仍为空且本验收标准尚未填入任何功能条目；
// 待需求补齐后，必须按该需求正文中的验收口径与测试形态**逐条替换**本清单。
//
// 本文件是 CommonJS（.cjs），直接由 node --test 执行：
//   node --test tests/acceptance/v1-core-events/acceptance.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const SPEC_PATH = path.join(ROOT, 'specs', 'slices', 'v1-core-events.md');

/** 取规格某章节正文：从 `## 标题` 到下一个 `##` 标题之间的行。 */
function sectionAfter(text, heading) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => l.trim() === heading);
  if (start === -1) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^#{1,6}\s+\S/.test(lines[i].trim())) {
      end = i;
      break;
    }
  }
  return lines
    .slice(start + 1, end)
    .join('\n')
    .trim();
}

function readSpec() {
  assert.ok(fs.existsSync(SPEC_PATH), `规格文件必须存在：${SPEC_PATH}`);
  return fs.readFileSync(SPEC_PATH, 'utf8');
}

// ─── 验收标准（唯一一条，占位）──────────────────────────────────────────
// 在关联需求正文补齐并由人确认前，本切片不进入 src/core/events/** 的实现，
// 也不做出功能行为承诺。

test('关联需求列表仍为空 —— 规格「需求」章节仍为「无。」', () => {
  const req = sectionAfter(readSpec(), '## 需求');
  assert.ok(req !== null, '规格必须存在「需求」章节');
  assert.ok(
    req.length === 0 || /^无[。.]?$/.test(req),
    `「需求」章节必须仍为空占位（「无。」），实际：${JSON.stringify(req)}`,
  );
});

test('验收标准尚未填入任何功能条目 —— 仍只有一条占位验收项', () => {
  const ac = sectionAfter(readSpec(), '## 验收标准');
  assert.ok(ac !== null, '规格必须存在「验收标准」章节');

  const items = ac.split(/\r?\n/).filter((l) => /^\s*\d+\.\s+\S/.test(l));
  assert.equal(
    items.length,
    1,
    `验收标准只能有 1 条占位项（尚未填入功能条目），实际 ${items.length} 条`,
  );

  const stray = ac
    .split(/\r?\n/)
    .filter((l) => !/^\s*\d+\.\s+\S/.test(l))
    .filter((l) => l.trim().length > 0);
  assert.deepEqual(stray, [], '验收标准章节不得出现编号项之外的任何内容（未填入功能条目）');

  const only = items[0];
  assert.ok(/不进入/.test(only), '占位验收项必须声明「不进入 src/core/events/** 实现」');
  assert.ok(/验证方式/.test(only), '占位验收项必须保留「验证方式」说明');
  assert.ok(/逐条替换本清单/.test(only), '占位验收项必须声明「需求补齐后逐条替换本清单」');
});

test('本切片未向 src/core/events/** 新增任何实现文件', () => {
  const eventsDir = path.join(ROOT, 'src', 'core', 'events');
  assert.ok(fs.existsSync(eventsDir), 'src/core/events/ 必须存在（既有事件模块所在）');
  const entries = fs
    .readdirSync(eventsDir)
    .filter((e) => !e.startsWith('.'))
    .sort();
  assert.deepEqual(
    entries,
    ['chain.ts', 'index.ts', 'lock.ts', 'stream.ts'],
    '本切片不得向 src/core/events/** 新增实现文件（需求补齐前的占位状态）',
  );
});
