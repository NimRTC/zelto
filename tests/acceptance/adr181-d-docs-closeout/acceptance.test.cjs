// 验收测试 —— adr181-d-docs-closeout（ADR-181 一期 D：文档收尾）
//
// 切片：adr181-d-docs-closeout
// 规格：specs/slices/adr181-d-docs-closeout.md
//
// 本片只改文档（写集：ADR-181 与优化方向文档），不开新 ADR、不改决策。
// 断言读的是写集内两份文档的当前状态，不依赖 git 历史 ——
// 切片合并后在任何干净已提交树上都能复跑。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, readdirSync } = require('node:fs');
const { join } = require('node:path');

const ROOT = join(__dirname, '..', '..', '..');

function read(rel) {
  return readFileSync(join(ROOT, rel), 'utf8');
}

test('AC-01 一期状态行：ADR-181 状态行标注 A/B/C 已落地，且仍声明二、三期待实施', () => {
  const adr = read('docs/adr/adr-181-slice-ownership-governance-and-cockpit-grouping.md');
  const statusLine = adr.split('\n').find((l) => l.startsWith('**状态**'));
  assert.ok(statusLine, 'ADR-181 必须有状态行');
  assert.match(statusLine, /一期/, '状态行必须标注一期');
  assert.match(statusLine, /已实施|已落地/, '状态行必须标注一期已实施/已落地');
  assert.match(statusLine, /A\/B\/C/, '状态行必须反映 A/B/C 三片已落地');
  assert.match(statusLine, /二、三期|二期|二、三/, '一期之外的后续期仍待实施');
});

test('AC-02 优化方向：ADR-181 对应条目标记为已闭合，保留历史说明', () => {
  const doc = read('docs/zelto-下一步优化方向.md');
  const line = doc.split('\n').find((l) => l.includes('ADR-181') && l.includes('已闭合'));
  assert.ok(line, '优化方向文档必须有 ADR-181 对应条目并标记为已闭合');
  assert.match(
    line,
    /切片归属治理|驾驶舱按归属分组/,
    '已闭合条目必须保留历史说明（描述 ADR-181 的内容）',
  );
  assert.match(line, /一期/, '历史说明须提及一期落地范围');
  // 不删除历史说明：原条目与既有剩余缺口描述仍在
  assert.ok(doc.includes('多工作区驾驶舱支持'), '原条目不得被删除');
  assert.ok(doc.includes('已合入哪些切片'), '原有剩余缺口描述必须保留');
});

test('AC-03 无新 ADR 文件，无决策口径变化', () => {
  // 无新 ADR 文件：docs/adr/ 下只有原始那一份 ADR-181
  const adrDir = join(ROOT, 'docs', 'adr');
  const adr181Files = readdirSync(adrDir).filter((f) => /^adr-181/i.test(f));
  assert.deepEqual(
    adr181Files,
    ['adr-181-slice-ownership-governance-and-cockpit-grouping.md'],
    '不得新增 ADR-181 变体文件',
  );
  // 无决策口径变化：ADR-181 的决策节与关键决策口径原样保留
  const adr = read('docs/adr/adr-181-slice-ownership-governance-and-cockpit-grouping.md');
  assert.ok(adr.includes('## 12. 决策'), '决策节必须保留');
  for (const key of [
    '采纳五分类的归属治理',
    '治理拦点在 freeze',
    '取消合并的静默兜底',
    '不猜归属',
  ]) {
    assert.ok(adr.includes(key), `关键决策口径必须原样保留：${key}`);
  }
  // 优化方向文档的决策记录节仍在（未改决策口径）
  const doc = read('docs/zelto-下一步优化方向.md');
  assert.ok(doc.includes('## 决策记录'), '优化方向文档决策记录节必须保留');
});
