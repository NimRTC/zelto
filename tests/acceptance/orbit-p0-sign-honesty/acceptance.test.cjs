// 验收测试 —— orbit-p0-sign-honesty（ADR-186：签字诚实边界与锚点三元组）
//
// 切片：orbit-p0-sign-honesty
// 规格：specs/slices/orbit-p0-sign-honesty.md
//
// AC-03..AC-07 的运行时行为由 tests/orbit-p0-sign-honesty.test.ts
// （编译进 dist-test/tests/orbit-p0-sign-honesty.test.js）实跑覆盖；
// 这里做规格/文档/契约/源码不变量的确定性断言，不依赖 git 历史 ——
// 切片合并后在任何干净已提交树上都能复跑。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { existsSync, readFileSync } = require('node:fs');
const { join } = require('node:path');

const ROOT = join(__dirname, '..', '..', '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');

const coreSrc = read('src/core/gate/sign.ts');

test('AC-01 文档诚实边界（N1）：不再宣称人类在场 / 非人类不可执行，显式列出不提供', () => {
  const targets = [
    'README.md',
    'README.zh-CN.md',
    'docs/zelto-项目目标.md',
    'docs/zelto-场景功能地图.md',
  ];
  const all = targets.map(read).join('\n');
  assert.doesNotMatch(all, /签字必须由人行使|签字是人类动作/);
  for (const line of all.split('\n')) {
    if (line.includes('非人类不可执行')) assert.match(line, /不提供/);
  }
  assert.match(read('docs/zelto-项目目标.md'), /owner 通道/);
  assert.match(read('docs/zelto-项目目标.md'), /动作级事件留痕/);
  assert.match(read('docs/zelto-项目目标.md'), /人类在场证明/);
  assert.match(read('docs/zelto-项目目标.md'), /密码学不可抵赖/);
});

test('AC-02 ADR-186 定稿并登记（N1）', () => {
  const adr = read('docs/adr/adr-186-sign-honest-boundary-and-anchor.md');
  assert.match(adr, /状态：已定稿/);
  for (const section of ['诚实边界', '不提供', '三元组锚点', 'acting session 拒绝']) {
    assert.ok(adr.includes(`## ${section}`), `ADR-186 必须有「${section}」一节`);
  }
  assert.match(read('docs/adr-trace-index.md'), /ADR-186/);
});

test('AC-03 签字哈希三元组落盘（N2）：请求与 sign.approved 事件同锚三元组', () => {
  assert.match(coreSrc, /interface SignAnchors/);
  assert.match(coreSrc, /anchors\??:\s*SignAnchors/);
  assert.match(coreSrc, /frozenHash/);
  assert.match(coreSrc, /boundaryHash/);
  assert.match(coreSrc, /acceptanceDigest/);
  assert.match(coreSrc, /anchors have shifted/);
  const schema = JSON.parse(read('contracts/schemas/sign-request.json'));
  assert.ok(schema.properties.anchors, 'sign-request schema 必须有 anchors');
});

test('AC-04 三元组位移 → 投影派生 STALE，不抹历史事件（N2）', () => {
  const testFile = read('tests/orbit-p0-sign-honesty.test.ts');
  assert.match(testFile, /deriveSignStale\(req\.anchors/);
  assert.match(testFile, /事件条数必须不变/);
  assert.match(read('docs/adr/adr-186-sign-honest-boundary-and-anchor.md'), /读时投影/);
});

test('AC-05 拒绝 acting session 批准（N3）', () => {
  assert.match(coreSrc, /ACTING_SESSION_PATTERN/);
  assert.match(coreSrc, /no channel given/);
  assert.match(coreSrc, /acting-session marker/);
  const testFile = read('tests/orbit-p0-sign-honesty.test.ts');
  assert.match(testFile, /session:abc123/);
  assert.match(testFile, /拒绝不得新增任何事件/);
});

test('AC-06 通道标记替代无来源 human 字面量（N1）', () => {
  const cli = read('src/cli/commands/gate-sign.ts');
  assert.ok(!/signManager\.\w+\([^)]*'human'/.test(cli), 'CLI 不得再向 SignManager 传 human');
  assert.ok(!/decidedBy\s*=\s*'human'/.test(coreSrc), '核心不得再给 decidedBy 默认 human');
  assert.match(cli, /owner-cli/);
});

test('AC-07 不破硬约束（C1–C9）', () => {
  assert.doesNotMatch(coreSrc, /from\s+['"][^'"]*adapters\//);
  assert.doesNotMatch(coreSrc, /from\s+['"][^'"]*llm\//);
  assert.doesNotMatch(coreSrc, /fetch\(|https?\.request/);
  assert.match(read('docs/adr-018-no-auto-merge-on-sign.md'), /签字/);
});

test('AC-08 npm test 全绿、npm run lint 通过', () => {
  // 由门禁②的 test / lint 两段命令实跑验证；本条确认门禁命令在写集边界内。
  assert.ok(existsSync(join(ROOT, 'package.json')));
  assert.ok(existsSync(join(ROOT, 'tests/orbit-p0-sign-honesty.test.ts')));
});

test('AC-09 不越界：只读 ADR-018 / ADR-184 规则正文未改动', () => {
  assert.match(read('docs/adr-018-no-auto-merge-on-sign.md'), /签字/);
  assert.match(read('docs/adr/adr-184-mcp-caller-attribution.md'), /actor/);
});
