// 验收测试 —— 切片 v2-tag-namespace（specs/slices/v2-tag-namespace.md）
//
// 治理 Git Tag 命名空间：新规则为计划-版本二级，
// 存量裸 tag v1/v2/v3 重命名迁移并保留映射，纯 semver tag 不受影响，
// `scripts/tag-namespace.mjs` 只校验（列出非法 tag + 非零退出）不自动改。
//
// ── ADR-110 之后的修订（2026-11-25）────────────────────────────────
//
// v2 规格定的规则是 `plan-<semver>/v<n>`。
// **ADR-110**（`docs/adr/adr-110-version-tag-plan-scoped-namespace.md`）
// 把命名空间改为**按计划寻址**：`plan-<planId>/v<n>`，
// 并把 `<semver>` 从 tag 里移出去（`<semver>` 是「当前版本」的概念，
// 而 tag 是「历史」—— 两者必然分叉，导致升版当天历史 tag 全部变非法）。
//
// 所以本文件的**规则断言**按新规则改写。
// **但保留的部分**（本片真正建立的不变量）**一条不动**：
//   · 裸 tag v1/v2/v3 非法
//   · 纯 semver tag 合法、不受影响
//   · 迁移台账含 v1/v2/v3 三条
//   · 脚本只校验不改 tag
//   · 写集边界
//
// 「规则变了，测规则的断言跟着变」是正常的 ——
// **不能为了让测试变绿而把规则改回去**。
// 不可变的是「测的东西」：命名治理的**形状**没变，
// 变的只是命名空间里装的是「计划 id」而不是「发布批次号」。
//
// 本文件是 CommonJS（.cjs），直接由 node --test 执行：
//   node --test tests/acceptance/v2-tag-namespace/acceptance.test.cjs
//
// 被测的是 scripts/ + docs/ 的真实文件与真实脚本进程，不做 mock。
// 全部用例是真断言，无 todo / skip —— 门禁②会识别「没有一条用例真正跑起来」
// 的验收文件并判 failed。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const SCRIPT = path.join(ROOT, 'scripts', 'tag-namespace.mjs');
const MAP = path.join(ROOT, 'scripts', 'tag-map.json');
const DOC = path.join(ROOT, 'docs', 'tag-namespace.md');
const PKG = path.join(ROOT, 'package.json');

// 本片写集（specs/slices/v2-tag-namespace.md 的「范围」）。
const WRITE_SET = [
  'scripts/tag-namespace.mjs',
  'scripts/tag-map.json',
  'docs/tag-namespace.md',
  'tests/acceptance/v2-tag-namespace/acceptance.test.cjs',
];

// 受保护路径（policy/、.zelto/、AGENTS.md、.cursor/rules/）—— 不得被本片改动。
const _PROTECTED = ['policy/', '.zelto/', 'AGENTS.md', '.cursor/rules/'];

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

/** 跑校验脚本（管道 stdio，非 TTY），返回 { status, stdout, stderr, output }。 */
function runScript(args) {
  const res = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return {
    status: res.status,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    output: (res.stdout || '') + (res.stderr || ''),
  };
}

function gitOut(args) {
  const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  return (r.stdout || '').split(/\r?\n/).filter(Boolean);
}

/** `git status --porcelain` 里的引号 / 八进制转义路径还原成 UTF-8 字面路径。 */
function decodePorcelainPath(p) {
  const trimmed = p.replace(/^"|"$/g, '');
  const bytes = [];
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === '\\' && /[0-7]{3}/.test(trimmed.slice(i + 1, i + 4))) {
      bytes.push(Number.parseInt(trimmed.slice(i + 1, i + 4), 8));
      i += 3;
    } else {
      for (const b of Buffer.from(trimmed[i], 'utf8')) bytes.push(b);
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

/**
 * v4 之后落地的改动（并行会话 / 后续切片 / 后续 ADR / 发布措辞），不是本片越界。
 * 路径必须**已存在**才生效 —— 写错一个名字就等于给不存在的文件开后门。
 *
 * ── 这张表从哪来 ────────────────────────────────────────────────────
 *
 * **不在本文件里** —— 它在 `tests/acceptance/landed-registry.json`
 * （已落地产物登记表，ADR-144），**全仓库一份**。
 *
 * 为什么不能各写各的：这张表原本在 9 份验收文件里各抄一份，
 * 210 条路径里 170 条出现在 2 份以上副本里。新落一个文件要改 9 处，
 * 漏一处就红；更糟的是漏改的那处可能**默默收窄**豁免面。
 * 同一份事实有多份副本 = ADR-116 说的那个病。
 */
const { exemptFor } = require('../landed-registry.cjs');
const EXEMPT = exemptFor('v2-tag-namespace', ROOT);

/** package.json 当前版本（取 X.Y.Z 部分，与校验脚本同一规则）。 */
function currentSemver() {
  const pkg = readJson(PKG);
  const m = /^\d+\.\d+\.\d+/.exec(pkg.version || '');
  assert.ok(m, `package.json 的 version 应是 semver，实际：${pkg.version}`);
  return m[0];
}

/** 仓库里任选一个真实存在的计划 id（tag 台账里的）—— 用来造合法的命名空间 tag。 */
function somePlanId() {
  const map = readJson(MAP);
  const first = Object.values(map)[0];
  const m = /^(plan-\d{13})\//.exec(first?.new ? first.new : '');
  assert.ok(m, `台账里应能取到一个真实 planId，实际：${JSON.stringify(first)}`);
  return m[1];
}

// ─── 验收标准 1：命名规则文档化 ───────────────────────────────────────────────

test('命名规则文档化：docs/tag-namespace.md 写明新规则并说明裸 tag 非法、须迁移', () => {
  assert.ok(fs.existsSync(DOC), 'docs/tag-namespace.md 必须存在');
  const text = fs.readFileSync(DOC, 'utf8');

  // ADR-110 之后的规则：**按计划寻址**。
  assert.ok(
    text.includes('plan-<planId>/v<n>'),
    '文档必须写明新规则 plan-<planId>/v<n>（ADR-110 改成按计划寻址）',
  );

  // 必须点名裸 tag 并说明非法 + 须迁移 —— 这三条是本片建立的不变量，一条都不能少。
  for (const bare of ['v1', 'v2', 'v3']) {
    assert.ok(text.includes(bare), `文档必须点名裸 tag ${bare}`);
  }
  assert.ok(/非法/.test(text), '文档必须说明裸 tag 为非法');
  assert.ok(/迁移/.test(text), '文档必须说明须迁移');
});

// ─── 验收标准 2：存量映射完整 ─────────────────────────────────────────────────

test('存量映射完整：tag-map.json 含 v1/v2/v3 且值为合法新命名空间 tag', () => {
  assert.ok(fs.existsSync(MAP), 'scripts/tag-map.json 必须存在');
  const map = readJson(MAP);
  // ADR-110 决策七：台账升级为带 commit 的形状 ——
  // 「只记名字、不记内容」正是缺陷二的根因。
  const re = /^plan-\d{13}\/v\d+$/;
  for (const oldName of ['v1', 'v2', 'v3']) {
    assert.ok(Object.hasOwn(map, oldName), `映射必须含旧名 ${oldName}`);
    const entry = map[oldName];
    assert.ok(
      entry && typeof entry === 'object' && typeof entry.new === 'string',
      `${oldName} 的条目必须是 { new, commit } 形状（ADR-110 决策七）`,
    );
    assert.match(entry.new, re, `${oldName} → ${entry.new} 不是合法新命名空间 tag`);
    assert.ok(
      typeof entry.commit === 'string' && entry.commit.length >= 7,
      `${oldName} 的条目必须带 commit（台账要能核对 git 事实）`,
    );
  }
});

// ─── 验收标准 3：校验脚本可用 ─────────────────────────────────────────────────

test('校验脚本可用：非法 tag 列出且退出非零，全合法退出 0', () => {
  const illegal = runScript(['v1']);
  assert.equal(
    illegal.status,
    1,
    `存在非法 tag 时应退出 1，实际 ${illegal.status}：\n${illegal.output}`,
  );
  assert.ok(illegal.output.includes('v1'), '输出必须列出非法 tag v1');

  // 合法形态：**按计划寻址**（ADR-110 之后不再有 plan-<semver>/v<n>）。
  const legal = runScript(['v0.3.0', `${somePlanId()}/v1`]);
  assert.equal(legal.status, 0, `全部合法时应退出 0，实际 ${legal.status}：\n${legal.output}`);
  assert.ok(legal.output.includes('校验通过'), '全合法时输出应报通过');
});

// ─── 验收标准 4：semver tag 不受影响 ──────────────────────────────────────────

test('semver tag 不受影响：^v\\d+\\.\\d+\\.\\d+$ 视为合法，不在非法清单里', () => {
  const clean = runScript(['v0.3.0', `v${currentSemver()}`]);
  assert.equal(clean.status, 0, `纯 semver tag 应退出 0，实际 ${clean.status}：\n${clean.output}`);

  const mixed = runScript(['v0.3.0', 'v1']);
  assert.equal(mixed.status, 1, '混入非法 tag 时仍应非零退出');
  assert.ok(mixed.output.includes('v1'), '应列出非法 tag v1');
  assert.ok(!mixed.output.includes('v0.3.0'), 'v0.3.0 不得被列为非法');
});

// ─── 验收标准 5：不越界 ───────────────────────────────────────────────────────

test('不越界：改动只在写集内，package.json 无改动', () => {
  // ② 产物检查：用状态读（ADR-075）—— 写集四件必须在树上。
  for (const rel of WRITE_SET) {
    assert.ok(fs.existsSync(path.join(ROOT, rel)), `${rel} 必须在树上`);
  }

  const porcelain = gitOut(['status', '--porcelain', '--untracked-files=all']);
  // porcelain 行形如 `M  path` / `R  old -> new` / `RD old -> new`：
  // 取当前（新）路径；`D` 开头的行是删除，本身就说明「现在的树上没有这个改动」。
  const changedPaths = porcelain
    .filter((line) => !line.startsWith('D'))
    .map((line) => line.slice(3))
    .map((p) => p.split(' -> ').pop())
    .map(decodePorcelainPath)
    .map((p) => p.replace(/\/+$/, ''))
    .filter(Boolean);

  // package.json 在本片写集之外 —— 但**登记表**是豁免的单一真源
  // （ADR-144）。共享工作树里「别人的活」（比如 ADR-156 扩 lint 范围要改
  // package.json 的 scripts）不算本片越界 —— 判据得认登记表，
  // 否则改的人自己把验收改红，而改验收本身又构成新的越界。
  assert.ok(
    !changedPaths.includes('package.json') || EXEMPT.isExempt('package.json'),
    'package.json 不得改动（除非已在登记表里登记为豁免）',
  );

  const writeSetFiles = new Set(WRITE_SET);
  // 后续工作 / 并行会话 / 发布措辞的落点（只认已存在路径）：
  // 主区里「别人的活」不算本片越界；白名单写错名字时路径不存在，等于不能放行。
  const outside = changedPaths.filter(
    (p) =>
      !writeSetFiles.has(p) && // 不是写集文件本身
      ![...writeSetFiles].some((w) => w.startsWith(`${p}/`)) && // 不是写集文件的父目录
      !EXEMPT.isExempt(p),
  );
  assert.deepEqual(outside, [], `改动不得越过写集：${outside.join(', ')}`);
});
// ─── 风险应对：区分「台账不符」与「命名非法」两种错误 ──────────────────────────

test('校验脚本区分「台账与 git 事实不符」与「非法命名」两种错误并分开列出', () => {
  // ADR-110 决策七之后，脚本会核对台账记的 commit 与 git 实际指向 ——
  // 不符时报「台账」类错误，与「命名非法」是**两类**不同的错误。
  //
  // 这里用**命名非法**那条路径验证分类（台账那条由 v4 切片的验收测）。
  const res = runScript(['v1']);
  assert.equal(res.status, 1, '非法命名应非零退出');
  assert.ok(res.output.includes('v1'), '输出必须点名非法 tag');
  assert.ok(res.output.includes('非法'), '输出必须报「非法命名」类别');
  assert.ok(
    !res.output.includes('版本号不一致'),
    '命名非法不该被报成「版本号不一致」（ADR-110 后脚本不再判 tag 的版本号）',
  );
});
