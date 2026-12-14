// 验收测试 —— 切片 v4-cold-start-adr（specs/slices/v4-cold-start-adr.md）
//
// 本片产出 `docs/adr/adr-169-cold-start-acceleration.md`（冷启动提速 ADR 提案），
// 验收标准 7 条全部落在该文档的内容与结构上：
//   标准1 —— 文件存在、为有效 Markdown、标题为「冷启动提速 ADR」或等价表述
//   标准2 —— 含标准 ADR 段落「背景、决策、后果 / 权衡」，三段齐全且内容非空
//   标准3 —— 明确给出候选方案与推荐结论（含理由）
//   标准4 —— 明确「引入」/「不引入」结论及关键权衡依据（性能 / 资源占用 / 运维复杂度）
//   标准5 —— 明确驻留边界；不引入时说明替代方案为何无需驻留
//   标准6 —— 状态标记「Proposed（提议）」并声明「未经 ADR 决策不得实施」
//   标准7 —— 设「与 C1 的一致性检查」小节，逐条对照、无冲突或显式标注潜在冲突
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const ADR = path.join(ROOT, 'docs', 'adr', 'adr-169-cold-start-acceleration.md');

/** 读 ADR 文档（不存在时返回 null，由各用例给出具体失败信息）。 */
function readAdr() {
  if (!fs.existsSync(ADR)) return null;
  return fs.readFileSync(ADR, 'utf8');
}

/**
 * 取某个小节标题之后、到下一个标题之前的正文；标题不存在返回 null。
 * 标题行须为 `##`/`###` 等 Markdown 小标题（排除正文里的普通文字）。
 */
function sectionBody(text, titleRe) {
  const lines = text.split(/\r?\n/);
  let start = -1;
  let level = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const t = lines[i].trim();
    const m = t.match(/^(#{2,6})\s/);
    if (!m) continue;
    if (titleRe.test(t.replace(/^#{2,6}\s+/, ''))) {
      start = i;
      level = m[1].length;
      break;
    }
  }
  if (start < 0) return null;
  const body = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const t = lines[i].trim();
    const m = t.match(/^(#{1,6})\s/);
    if (m && m[1].length <= level) break;
    if (t) body.push(t);
  }
  return body.length > 0 ? body.join('\n') : null;
}

// ─── 验收标准 1：文件存在、为有效 Markdown、标题正确 ─────────────────────────

test('验收标准 1：ADR 文档存在、为有效 Markdown、标题为「冷启动提速 ADR」或等价表述', () => {
  const text = readAdr();
  assert.ok(text !== null, `ADR 文档必须存在：${ADR}`);
  const lines = text.split(/\r?\n/);
  assert.ok(/^#\s/.test(lines[0] || ''), '文档必须以一级标题开头（有效 Markdown 的标题结构）');
  assert.ok(text.includes('## '), '文档须含小标题（有效 Markdown 的小节结构）');
  assert.ok(
    lines[0].includes('冷启动提速 ADR'),
    `标题必须为「冷启动提速 ADR」或等价表述，实际首行：${lines[0]}`,
  );
});

// ─── 验收标准 2：三个标准段落齐全且内容非空 ─────────────────────────────────

test('验收标准 2：ADR 含标准段落「背景、决策、后果 / 权衡」且内容非空', () => {
  const text = readAdr();
  assert.ok(text !== null, `ADR 文档必须存在：${ADR}`);
  const sections = [
    ['背景', /^背景$/],
    ['决策', /^决策$/],
    ['后果 / 权衡', /^后果\s*\/\s*权衡$/],
  ];
  for (const [name, re] of sections) {
    const body = sectionBody(text, re);
    assert.ok(body !== null, `段落「${name}」必须存在且为小标题`);
    assert.ok(body.length > 0, `段落「${name}」正文不得为空`);
  }
});

// ─── 验收标准 3：候选方案 + 推荐结论及理由 ──────────────────────────────────

test('验收标准 3：ADR 含候选方案描述并明确给出推荐选项及理由', () => {
  const text = readAdr();
  assert.ok(text !== null, `ADR 文档必须存在：${ADR}`);
  assert.ok(/候选方案/.test(text), '文档须有候选方案小节');
  const candidates = text.split(/\r?\n/).filter((l) => /^###\s+方案/.test(l.trim()));
  assert.ok(candidates.length >= 1, '文档须至少包含一个候选方案描述');
  assert.ok(/推荐结论|推荐：|推荐 /.test(text), '文档须明确写出推荐选项');
  assert.ok(/理由|原因|因为/.test(text), '文档须写出推荐的理由');
});

// ─── 验收标准 4：明确「引入」/「不引入」结论 + 关键权衡依据 ─────────────────

test('验收标准 4：ADR 明确「引入」或「不引入」结论并列出关键权衡依据', () => {
  const text = readAdr();
  assert.ok(text !== null, `ADR 文档必须存在：${ADR}`);
  assert.ok(
    /不引入常驻 git 管道进程|引入常驻 git 管道进程/.test(text),
    '文档须明确写出「引入」或「不引入」的结论',
  );
  assert.ok(/不引入/.test(text), '本 ADR 的结论为「不引入」');
  for (const base of ['性能', '资源占用', '运维复杂度']) {
    assert.ok(text.includes(base), `文档须列出关键权衡依据「${base}」`);
  }
});

// ─── 验收标准 5：驻留边界（按结论分支核对） ─────────────────────────────────

test('验收标准 5：ADR 明确驻留边界（不引入时说明替代方案为何无需驻留）', () => {
  const text = readAdr();
  assert.ok(text !== null, `ADR 文档必须存在：${ADR}`);
  const introduce = /推荐结论[^\n]*引入常驻/.test(text);
  if (introduce) {
    const body = sectionBody(text, /^驻留边界/) ?? text;
    for (const kw of ['生命周期', '触发', '退出', '资源上限']) {
      assert.ok(body.includes(kw), `结论为引入时驻留边界须含「${kw}」`);
    }
  } else {
    assert.ok(/不引入/.test(text), '文档须明确「不引入」结论');
    const body = sectionBody(text, /^驻留边界/) ?? text;
    assert.ok(
      /无需驻留|无需常驻|不需要.*存活|不存在可驻留/.test(body),
      '不引入时文档须说明替代方案为何无需驻留',
    );
  }
});

// ─── 验收标准 6：状态标记 + 前置条件 ────────────────────────────────────────

test('验收标准 6：ADR 状态标记为「Proposed（提议）」并声明「未经 ADR 决策不得实施」', () => {
  const text = readAdr();
  assert.ok(text !== null, `ADR 文档必须存在：${ADR}`);
  assert.ok(/Proposed/.test(text), '文档状态字段须含「Proposed」');
  assert.ok(/提议/.test(text), '文档状态字段须含「提议」');
  assert.ok(
    /未经 ADR 决策不得实施|未经决策不得实施/.test(text),
    '文档须声明「未经 ADR 决策不得实施」',
  );
});

// ─── 验收标准 7：与 C1 的一致性检查 ─────────────────────────────────────────

test('验收标准 7：ADR 设「与 C1 的一致性检查」小节，逐条对照且无冲突或显式标注', () => {
  const text = readAdr();
  assert.ok(text !== null, `ADR 文档必须存在：${ADR}`);
  const body = sectionBody(text, /^与 C1 的一致性检查/);
  assert.ok(body !== null, '文档须设「与 C1 的一致性检查」小节');
  for (const clause of ['无数据库', '无内存状态', '无常驻 daemon', '崩溃可恢复', '事后可审计']) {
    assert.ok(body.includes(clause), `一致性检查须逐条对照 C1 条款「${clause}」`);
  }
  assert.ok(/无冲突|不冲突/.test(body), '一致性检查须给出「无冲突」结论，或显式标注潜在冲突');
  assert.ok(/不引入/.test(text), '推荐结论（不引入）下推荐方案与 C1 无冲突');
});

// ─── 门禁②验真：不得残留占位调用 ──────────────────────────────────────

test('验收文件无 todo 占位（门禁②验真）', () => {
  const src = fs.readFileSync(__filename, 'utf8');
  const bad = src.split('\n').filter((l) => /^\s*test\s*\.\s*todo\s*\(/.test(l));
  assert.deepEqual(bad, [], '验收文件不得残留占位调用');
});
