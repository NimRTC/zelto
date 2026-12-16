const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const ROOT = process.cwd();
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

function codeFencesLabeled(md) {
  const fences = [...md.matchAll(/^```(\S*)$/gm)].map((m) => m[1]);
  // closing fences have empty lang; opening fences must be labeled
  let inBlock = false;
  for (const m of md.matchAll(/^```(\S*)$/gm)) {
    if (!inBlock) assert.ok(m[1], '代码块缺少语言标签');
    inBlock = !inBlock;
  }
  assert.equal(inBlock, false, '代码块未闭合');
  return fences;
}

function internalLinksOk(mdFile) {
  const md = read(mdFile);
  const base = path.dirname(path.join(ROOT, mdFile));
  for (const m of md.matchAll(/\]\(([^)]+)\)/g)) {
    const href = m[1];
    if (/^(https?:|#|mailto:)/.test(href)) continue;
    const target = href.split('#')[0];
    if (!target) continue;
    const abs = path.resolve(base, decodeURIComponent(target));
    assert.ok(fs.existsSync(abs), `${mdFile} 死链: ${href}`);
  }
}

test('README 中英文增加发布后快速开始章节并链到上手文档', () => {
  for (const f of ['README.md', 'README.zh-CN.md']) {
    const t = read(f);
    assert.match(t, /快速开始（发布后视角）|Quick start \(post-publish\)/, `${f} 缺发布后快速开始`);
    assert.match(t, /从 npm 安装|install.*from npm|published.*npm/i, `${f} 缺发布后 npm 安装说明`);
    assert.ok(t.includes('docs/onboarding/five-minute-tutorial.md'), `${f} 缺 5 分钟教程入口`);
    assert.ok(t.includes('docs/migration/0.6.0-to-0.8.0.md'), `${f} 缺迁移入口`);
  }
});

test('新增上手与迁移文档齐备且含前置元信息', () => {
  for (const f of [
    'docs/onboarding/quickstart.md',
    'docs/onboarding/five-minute-tutorial.md',
    'docs/onboarding/takeover.md',
    'docs/onboarding/policy-pack-tutorial.md',
    'docs/migration/0.6.0-to-0.8.0.md',
  ]) {
    const t = read(f);
    assert.match(t, /^# /m, `${f} 缺标题`);
    assert.match(t, /版本：0\.8\.0/, `${f} 缺版本号元信息`);
    assert.match(t, /适用范围/, `${f} 缺适用范围元信息`);
    codeFencesLabeled(t);
  }
});

test('5分钟教程覆盖安装初始化策略运行查看结果五步', () => {
  const t = read('docs/onboarding/five-minute-tutorial.md');
  for (const kw of ['安装', '初始化', '策略', '运行', '查看结果'])
    assert.ok(t.includes(kw), `缺 ${kw}`);
  for (const cmd of [
    'zelto init',
    'zelto create',
    'zelto check',
    'zelto freeze',
    'zelto gate',
    'zelto merge',
  ]) {
    assert.ok(t.includes(cmd), `缺命令 ${cmd}`);
  }
});

test('接管指南覆盖配置识别与策略冲突处置', () => {
  const t = read('docs/onboarding/takeover.md');
  for (const kw of ['.zelto/config.yaml', 'policy lock --update', '保护域', 'default deny'])
    assert.ok(t.includes(kw), `缺 ${kw}`);
});

test('迁移笔记与变更记录对应且不编造', () => {
  const mig = read('docs/migration/0.6.0-to-0.8.0.md');
  const cl = read('CHANGELOG.md');
  assert.ok(cl.includes('## [0.6.0]'), 'CHANGELOG 缺 0.6.0 段');
  assert.ok(cl.includes('## [Unreleased]'), 'CHANGELOG 缺 Unreleased 段');
  for (const kw of ['ADR-144', 'ADR-156', 'ADR-175', 'release-status.json']) {
    assert.ok(mig.includes(kw) && cl.includes(kw), `迁移条目 ${kw} 须在变更记录中有出处`);
  }
  assert.doesNotMatch(mig, /0\.7\.0|0\.7\.x 发布于/, '不得编造 0.7 版本段');
});

test('policy-pack 教程命令与内置包真实一致', () => {
  const t = read('docs/onboarding/policy-pack-tutorial.md');
  for (const kw of [
    'zelto policy-pack list',
    'zelto policy-pack show',
    'zelto policy-pack apply',
    'tdd',
    'security',
    'release',
  ]) {
    assert.ok(t.includes(kw), `缺 ${kw}`);
  }
});

test('新增文档内部链接全部有效', () => {
  for (const f of [
    'README.md',
    'README.zh-CN.md',
    'docs/onboarding/quickstart.md',
    'docs/onboarding/five-minute-tutorial.md',
    'docs/onboarding/takeover.md',
    'docs/onboarding/policy-pack-tutorial.md',
    'docs/migration/0.6.0-to-0.8.0.md',
  ])
    internalLinksOk(f);
});

test('文档不与安全边界相悖且命令名真实', () => {
  const files = [
    'docs/onboarding/quickstart.md',
    'docs/onboarding/five-minute-tutorial.md',
    'docs/onboarding/takeover.md',
    'docs/onboarding/policy-pack-tutorial.md',
    'docs/migration/0.6.0-to-0.8.0.md',
  ];
  for (const f of files) {
    const t = read(f);
    assert.doesNotMatch(
      t,
      /提供 OS 沙箱|作为 OS 沙箱|OS 级沙箱(?!.*不是)/,
      `${f} 不得宣称 OS 沙箱`,
    );
    assert.doesNotMatch(t, /自动(执行 )?合并到主干|签字后自动合并/, `${f} 不得宣称自动合并`);
  }
  assert.match(read('docs/onboarding/takeover.md'), /不是 OS 沙箱/, '接管指南须声明非 OS 沙箱');
});
