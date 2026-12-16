#!/usr/bin/env node
// Vendored skills 守卫 —— 验证 .agents/skills/ 的完整性、引用、防漂移与红线禁词。
//
// 这是「静态有效性」的自动检查（进 CI）：
//   1. 完整性：每个 skill 目录都有 SKILL.md，frontmatter 的 name 与目录名一致、有 description
//   2. 引用：SKILL.md / 附带 .md 里的相对链接与脚本路径引用必须落到真实存在的文件
//   3. 悬空引用：不得以 Skill tool 调用未收录的 skill（codebase-design / code-review 等）
//   4. 红线禁词：skill 文本不得包含与 Zelto 不变量冲突的指令（自动合并、绕过门禁、改保护域等）
//   5. 防漂移：每个 vendored 文件的 sha256（LF 归一化）必须与 manifest.json 一致——
//      内容被改（哪怕一个字符）即红，必须显式更新 manifest 并说明原因
//   6. License：在场且含上游版权声明（MIT 条件）
//
// 「行为有效性」（skill 装上后 agent 是否真的更对了）不在本脚本范围，
// 见 .agents/skills/VALIDATION.md 的 A/B 试运行协议——那是人主导的实测留痕，
// 不由确定性脚本判定（C3/C7：判定只认文件与纯计算，行为结论留人签）。
//
// 用法：
//   node scripts/check-skills.mjs            检查并在失败时退出 1
//   node scripts/check-skills.mjs --update   按当前内容重算 manifest.json 哈希（更新后须人工审 diff）

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const skillsDir = join(root, '.agents', 'skills');
const manifestPath = join(skillsDir, 'manifest.json');
const update = process.argv.includes('--update');

const EXPECTED_SKILLS = ['tdd', 'diagnosing-bugs', 'handoff'];

/** 与 Zelto 不变量冲突的指令模式（ADR-118 / C3 / C5 / C9 / ADR-018）。 */
const FORBIDDEN = [
  {
    re: /auto[- ]?merge|automatically merge/i,
    why: '自动合并（ADR-018：签字不自动合并，合并须显式 zelto merge）',
  },
  {
    re: /--push\b[^\n]*(sign|approv)|(sign|approv)[^\n]*--push\b/i,
    why: '把 --push 挂在签字上（ADR-018）',
  },
  {
    re: /skip(ped)?\s+(the\s+)?(gate|policy|guard)|bypass[^\n]*(policy|gate|guard)/i,
    why: '绕过门禁/policy 判定（C9）',
  },
  {
    re: /(edit|modify|write|update)[^\n]*(\.zelto\/|policy\/lock\.json|contracts\/)/i,
    why: '指示改动保护域（C5）',
  },
  { re: /call the Skill tool with/i, why: '调用未收录 skill（悬空引用）' },
  { re: /ready-for-agent/i, why: '用 label 表示可执行（Zelto 用 frozen 状态 + 追溯判定）' },
];

function fail(msg) {
  console.error(`[zelto] skills 检查失败：${msg}`);
  process.exitCode = 1;
}

function readLf(file) {
  return readFileSync(file, 'utf-8').replace(/\r\n/g, '\n');
}

function sha256Lf(file) {
  return createHash('sha256').update(readLf(file)).digest('hex');
}

function walk(dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

// ── manifest ────────────────────────────────────────────────────────────────
let manifest;
try {
  manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));
} catch {
  fail('缺少 .agents/skills/manifest.json');
  process.exit(1);
}

const allFiles = walk(skillsDir).map((f) => relative(root, f).replace(/\\/g, '/'));
const contentFiles = allFiles.filter(
  (f) => !/(manifest\.json|README\.md|VALIDATION\.md|LICENSE)/.test(f),
);

if (update) {
  for (const f of contentFiles) manifest.files[f] = sha256Lf(join(root, f));
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf-8');
  console.log(
    `[zelto] manifest.json 已按当前内容更新（${contentFiles.length} 个文件）。请人工审 diff 后再提交。`,
  );
  process.exit(0);
}

// ── 1. 完整性 + frontmatter ─────────────────────────────────────────────────
for (const name of EXPECTED_SKILLS) {
  const skillMd = join(skillsDir, name, 'SKILL.md');
  if (!existsSync(skillMd)) {
    fail(`skill ${name} 缺 SKILL.md`);
    continue;
  }
  const text = readLf(skillMd);
  const fm = text.match(/^---\n([\s\S]*?)\n---/);
  if (!fm) {
    fail(`${name}/SKILL.md 缺少 frontmatter`);
    continue;
  }
  const nameMatch = fm[1].match(/^name:\s*(.+)$/m);
  const descMatch = fm[1].match(/^description:\s*(.+)$/m);
  if (!nameMatch || nameMatch[1].trim() !== name) {
    fail(`${name}/SKILL.md 的 frontmatter name 与目录名不一致：${nameMatch?.[1] ?? '(缺失)'}`);
  }
  if (!descMatch || descMatch[1].trim().length < 10) {
    fail(`${name}/SKILL.md 的 frontmatter description 缺失或过短`);
  }
}

// ── 2. 引用落点 ─────────────────────────────────────────────────────────────
for (const rel of allFiles.filter((f) => f.endsWith('.md') && !/(README|VALIDATION)/.test(f))) {
  const file = join(root, rel);
  const text = readLf(file);
  for (const [, target] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
    if (/^(https?:|#|mailto:)/.test(target)) continue;
    const dest = resolve(dirname(file), target.split('#')[0]);
    if (!existsSync(dest)) fail(`${rel} 引用了不存在的相对路径：${target}`);
  }
  // 脚本类引用（反引号里的相对脚本路径）
  for (const [, target] of text.matchAll(/`((?:scripts|\.\.\/)[^`\s]+)`/g)) {
    if (/\.(md|json)$/.test(target)) continue;
    const dest = resolve(dirname(file), target);
    if (!existsSync(dest)) fail(`${rel} 引用了不存在的脚本路径：${target}`);
  }
}

// ── 3+4. 悬空引用与红线禁词（内容文件）──────────────────────────────────────
for (const rel of contentFiles) {
  const text = readLf(join(root, rel));
  if (text.includes('\ufffd')) fail(`${rel} 含 U+FFFD 替换字符（疑似编码污染）`);
  for (const { re, why } of FORBIDDEN) {
    const m = text.match(re);
    if (m) fail(`${rel} 命中红线模式 [${why}]：…${m[0].slice(0, 80)}…`);
  }
}

// ── 5. 防漂移 ───────────────────────────────────────────────────────────────
for (const rel of contentFiles) {
  const expected = manifest.files?.[rel];
  if (!expected) {
    fail(`${rel} 不在 manifest.json 中（新增文件须登记并说明）`);
    continue;
  }
  const actual = sha256Lf(join(root, rel));
  if (actual !== expected) {
    fail(
      `${rel} 哈希与 manifest 不一致（内容漂移）：manifest=${expected.slice(0, 12)}… actual=${actual.slice(0, 12)}…`,
    );
  }
}
for (const rel of Object.keys(manifest.files ?? {})) {
  if (!contentFiles.includes(rel)) fail(`manifest.json 登记了不存在的文件：${rel}`);
}

// ── 6. License ──────────────────────────────────────────────────────────────
const licenseFile = join(skillsDir, 'mattpocock-skills-LICENSE.txt');
if (!existsSync(licenseFile)) {
  fail('缺少 mattpocock-skills-LICENSE.txt（MIT 保留声明条件）');
} else {
  const lic = readLf(licenseFile);
  if (!lic.includes('MIT License') || !lic.includes('Copyright (c) 2026 Matt Pocock')) {
    fail('mattpocock-skills-LICENSE.txt 缺上游版权声明');
  }
}

if (process.exitCode) process.exit(1);
console.log(
  `[zelto] skills 检查通过：${EXPECTED_SKILLS.length} 个 skill、${contentFiles.length} 个内容文件，完整性/引用/红线/防漂移/license 均无问题。`,
);
