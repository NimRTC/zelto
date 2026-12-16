// 验收测试 —— 由骨架实现为真实断言（切片 v4-security-docs）。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('SECURITY.md 含报告渠道与支持范围章节且不虚构联系方式', () => {
  const s = read('SECURITY.md');
  assert.match(s, /## 报告渠道/);
  assert.match(s, /## 支持范围/);
  assert.match(s, /TODO\(security\)/);
  assert.doesNotMatch(s, /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
  assert.match(s, /v4/);
  assert.match(s, /更早版本|0\.6\.0|0\.7/);
});

test('驾驶舱 token 威胁模型四部分与五类威胁齐全', () => {
  const s = read('docs/security/cockpit-token-threat-model.md');
  for (const h of ['令牌用途与信任边界', '攻击者模型', '威胁与缓解', '残余风险'])
    assert.ok(s.includes(h), h);
  for (const t of ['传输窃听', '静态存储泄露', '客户端侧窃取', '重放/重用', '撤销缺失'])
    assert.ok(s.includes(t), t);
});

test('ZD-081 记录单用户边界且列明不支持项与守卫提示', () => {
  const s = read('docs/adr/ZD-081-single-user-boundary.md');
  for (const k of ['单用户边界', '多人协作', 'SSO', '集中审计', '守卫提示'])
    assert.ok(s.includes(k), k);
});

test('非 OS 沙箱声明位于文档开头', () => {
  const s = read('docs/security/non-os-sandbox.md');
  const head = s.slice(0, 600);
  assert.match(head, /Zelto 不是操作系统级沙箱|This is not an OS sandbox/);
  assert.ok(s.includes('不是操作系统级沙箱'));
  assert.ok(!/(^|[。；\n])\s*Zelto 是(操作系统级沙箱|OS 级沙箱)/.test(s));
});

test('SECURITY.md 沙箱表述与非 OS 沙箱文档一致', () => {
  const sec = read('SECURITY.md');
  const doc = read('docs/security/non-os-sandbox.md');
  assert.ok(sec.includes('This is not an OS sandbox.'));
  assert.ok(doc.includes('This is not an OS sandbox.'));
  assert.ok(sec.includes('不是操作系统级沙箱'));
  assert.ok(doc.includes('不是操作系统级沙箱'));
});

test('沙箱声明与 README 首屏原文一致且不声称 OS 级沙箱', () => {
  const readme = read('README.md');
  const m = readme.match(/This is not an OS sandbox\./);
  assert.ok(m, 'README 首屏应含 sandbox 原句');
  const phrase = m[0];
  assert.ok(read('docs/security/non-os-sandbox.md').includes(phrase));
  assert.ok(read('SECURITY.md').includes(phrase));
  for (const f of ['docs/security/non-os-sandbox.md', 'SECURITY.md']) {
    assert.doesNotMatch(read(f), /具备 OS 级隔离|提供操作系统级隔离|OS 级沙箱保证/);
  }
});
