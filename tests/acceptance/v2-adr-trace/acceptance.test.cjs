// 验收测试 —— 切片 v2-adr-trace：ADR 追溯回填与自动校验
//
// 对应 specs/slices/v2-adr-trace.md。全部用例是真断言，无 todo / skip——
// 门禁②会识别「没有一条用例真正跑起来」的验收文件并判 failed。
//
// 本文件是 CommonJS（.cjs），直接由 node --test 执行：
//   node --test tests/acceptance/v2-adr-trace/acceptance.test.cjs
//
// 被测产物：
//   - docs/adr/adr-102/103/104*.md  —— 三份 ADR 的「版本追溯」小节
//   - scripts/adr-trace-check.mjs   —— 追溯完整性校验脚本
//   - docs/adr-trace-index.md       —— ADR 索引登记表（追溯状态列）
//
// 写集边界断言遵循 ADR-075：①越界检查读历史（git status），
// ②产物检查读状态（fs 存在性），二者不混绑。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..', '..');

// ─── 写集（与切片规格一致）─────────────────────────────────────────────
const WRITE_SET = [
  'docs/adr/adr-102*.md',
  'docs/adr/adr-103*.md',
  'docs/adr/adr-104*.md',
  'scripts/adr-trace-check.mjs',
  'docs/*.md',
  'tests/acceptance/v2-adr-trace/acceptance.test.cjs',
];

/**
 * 本片**之外**的既有脏状态 —— 不算本片越界。
 *
 * 口径同 v4 的「主仓既有脏状态」：它们出现在 `git status` 里是「别人在干活」，
 * 不是「本片越界」—— 本片自己的改动件件在写集里。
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
const EXEMPT = exemptFor('v2-adr-trace', ROOT);

// ─── 三份 ADR 的期望映射（ADR-102/103/104 ↔ 三批直推 main 的修复）────────
const ADR_FILES = [
  {
    file: 'docs/adr/adr-102-agent-env-placeholder-strip.md',
    num: 'ADR-102',
    hash: 'c6e8aea3dbebe543de6f8d64ecc49b0e4f11165f',
    bodyKws: ['agent', '占位符', '环境'],
    touched: ['shared.ts', 'config/loader.ts'],
  },
  {
    file: 'docs/adr/adr-103-submodule-offline-sync-from-local-objects.md',
    num: 'ADR-103',
    hash: 'e90949c3db9a9024024cb27bf56620bf05990286',
    bodyKws: ['submodule', '子模块', '离线'],
    touched: ['worktree/manager.ts'],
  },
  {
    file: 'docs/adr/adr-104-sign-review-scope-evidence.md',
    num: 'ADR-104',
    hash: 'cf467264e444c7e007a3af4f3d844d5f1075ca58',
    bodyKws: ['sign-review', '作用域', '收窄'],
    touched: ['core/sign-review/evaluate.ts'],
  },
];

const TRACE_FIELDS = ['所属版本号', '关联 ADR 编号', '提交哈希', '验证方式'];

function readAdr(rel) {
  const p = path.join(ROOT, rel);
  assert.ok(fs.existsSync(p), `${rel} 必须存在`);
  return fs.readFileSync(p, 'utf8');
}

/** 取「版本追溯」小节起的文本（本片的追溯小节都放在文档末尾）。 */
function traceSection(text) {
  const idx = text.search(/^#{1,3}\s*版本追溯/m);
  if (idx === -1) return '';
  return text.slice(idx);
}

/** 从追溯小节解析表格行：`| 字段 | 值 |` → { 字段: 值 }。 */
function parseTrace(text) {
  const fields = {};
  for (const line of traceSection(text).split(/\r?\n/)) {
    const m = line.match(/^\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*$/);
    if (m) fields[m[1].trim()] = m[2].trim();
  }
  return fields;
}

// ─── 隔离沙箱：在副本上跑脚本，而不是在真树上 ──────────────────────────
//
// **为什么**（ADR-075 的「读状态不读历史」在验收侧的延伸）：
//
// 本片要验「脚本对**坏**的 ADR 报错」。验法有两条路：
//   ① 直接把真树里的 ADR 改坏 → 验完改回来（原做法）
//   ② 在副本里改坏 → 副本用完就删
//
// ①在**并发**下是不安全的：两个验收进程（另一个并行会话、或同一台机器上
// 的两次 `npm test`）同时跑本套件时，A 正在把 `adr-102` 的版本号改成 `abc`，
// B 读到的就是被改坏的那份 —— 于是 B 的「齐全态」断言假失败，
// 而 A 的 finally 恢复还会把 B 的修改覆盖掉。
//
// 实证（2026-11-28）：并发跑时 `v2-adr-trace` 反复报
// 「三份 ADR 均有「版本追溯」小节…」失败，且 `docs/adr/adr-102-*.md`
// 在工作区里留下 `| 所属版本号 | abc |` 的残留。
//
// ②彻底没有这个问题：沙箱是本进程私有的目录，改坏的是副本，
// 真树一个字都不动 —— 所以「不越界」断言也不会被本片自己弄脏。
//
// 沙箱怎么搭：脚本按**自己所在位置**解析仓库根（`join(dirname(script), '..')`），
// 所以只要在副本里保留 `scripts/adr-trace-check.mjs` 这个相对布局即可。
// 脚本还会跑 `git ls-files`（按版本库判定引用断链），所以副本必须是个 git 仓。
const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'zelto-adr-trace-'));

/** 把真树里脚本要读的东西复制进沙箱（docs/ 与 scripts/），并 init 一个 git 仓。 */
function buildSandbox() {
  fs.cpSync(path.join(ROOT, 'docs'), path.join(SANDBOX, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(SANDBOX, 'scripts'), { recursive: true });
  fs.cpSync(
    path.join(ROOT, 'scripts', 'adr-trace-check.mjs'),
    path.join(SANDBOX, 'scripts', 'adr-trace-check.mjs'),
  );
  // 脚本的引用检查按**版本库**（git ls-files）判定 —— 沙箱必须是 git 仓，
  // 否则 `tracked` 为空，所有 `docs/…adr….md` 引用都会误报断链。
  const g = (args) =>
    spawnSync('git', args, { cwd: SANDBOX, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  g(['init', '-q']);
  g(['config', 'user.email', 'sandbox@example.invalid']);
  g(['config', 'user.name', 'sandbox']);
  g(['add', '-A']);
  return SANDBOX;
}

/** 在沙箱里跑脚本。 */
function runSandboxScript() {
  const script = path.join(SANDBOX, 'scripts', 'adr-trace-check.mjs');
  const r = spawnSync(process.execPath, [script], {
    cwd: SANDBOX,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return { exit: r.status ?? 1, out: (r.stdout || '') + (r.stderr || '') };
}

/**
 * 在**沙箱副本**里临时篡改一份 ADR，跑回调，finally 里恢复原样。
 *
 * 真树不受影响 —— 这是与真树解耦的关键（见上面「隔离沙箱」的说明）。
 */
function withCorruptedAdrInSandbox(rel, transform, fn) {
  const p = path.join(SANDBOX, rel);
  const orig = fs.readFileSync(p, 'utf8');
  const bad = transform(orig);
  assert.notEqual(bad, orig, '篡改变换必须实际改变文件内容');
  fs.writeFileSync(p, bad, 'utf8');
  try {
    fn();
  } finally {
    fs.writeFileSync(p, orig, 'utf8');
  }
}

/**
 * 在**沙箱**的扁平侧造一份与目录版不一致的 ADR-102；fn 跑完后删掉。
 *
 * 真树的扁平侧从不被动过 —— 所以本片不会在工作区留下「影子 ADR」。
 */
function withFlatShadowInSandbox(transform, fn) {
  const flat = path.join(SANDBOX, 'docs', 'adr-102-agent-env-placeholder-strip.md');
  const dirCopy = fs.readFileSync(path.join(SANDBOX, ADR_FILES[0].file), 'utf8');
  fs.writeFileSync(flat, transform(dirCopy), 'utf8');
  try {
    fn();
  } finally {
    fs.rmSync(flat, { force: true });
  }
}

buildSandbox();
test.after(() => {
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

function gitOut(args) {
  const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')} 必须成功`);
  return (r.stdout || '').split(/\r?\n/).filter(Boolean);
}

// ─── ADR 单家检查（ADR-116）：同号两处 / 副本不一致 都要被脚本拦下 ──────────
//
// 本片删掉了扁平侧的 102/103/104（目录版是逐字超集）。假设没有这条检查：
// 再有人手抄一份到扁平侧、少抄一个「版本追溯」小节，追溯脚本照样通过 ——
// 读者打开的是影子。这里用一个临时造出来的「假 ADR-102」验证脚本会报错。
//
// **注意**：造影子 / 改坏 ADR 一律在**沙箱副本**里做（见上面的「隔离沙箱」）——
// 真树一个字都不动，所以本片不会污染工作区，也不会与并发跑的另一个进程互相踩。

test('ADR 单家检查：同号两处存在 + 副本不一致 → 脚本退出非零', () => {
  // 现状（只有目录版）→ 通过
  assert.equal(runSandboxScript().exit, 0);

  // 扁平侧出现影子且缺「版本追溯」小节 → 必须报错
  withFlatShadowInSandbox(
    (t) => t.replace(/\n## 版本追溯[\s\S]*$/, '\n'),
    () => {
      const r = runSandboxScript();
      assert.notEqual(r.exit, 0, `同号两处存在时必须退出非零，输出：${r.out}`);
      assert.ok(/adr-102/i.test(r.out), `必须报告是哪一号重复，输出：${r.out}`);
    },
  );
  assert.equal(runSandboxScript().exit, 0, '删掉影子后必须恢复通过');

  // 扁平侧是完整逐字副本 → 允许（ADR-116 决策二：副本逐字一致即可）
  withFlatShadowInSandbox(
    (t) => t,
    () => {
      assert.equal(runSandboxScript().exit, 0, '逐字副本不应报错');
    },
  );
  assert.equal(runSandboxScript().exit, 0);

  // 断链引用（ADR-116 决策三）：文档里写了不存在的 docs/adr/…md 必须报错
  withCorruptedAdrInSandbox(
    'docs/adr/adr-104-sign-review-scope-evidence.md',
    (t) => `${t}\n\n见 \`docs/adr/adr-999-no-such-decision.md\`。\n`,
    () => {
      const r = runSandboxScript();
      assert.notEqual(r.exit, 0, `断链引用必须退出非零，输出：${r.out}`);
      assert.ok(r.out.includes('adr-999-no-such-decision'), `必须报告断链路径，输出：${r.out}`);
    },
  );
  assert.equal(runSandboxScript().exit, 0);
});

// ─── 写集匹配（glob 语义：* 匹配单层内任意字符，不跨 /）────────────────
function globToRegex(pattern) {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escaped.replace(/\*/g, '[^/]*')}$`);
}
function inWriteSet(p) {
  return WRITE_SET.some((w) => globToRegex(w).test(p));
}
/** 展开 git status 报告的路径；未跟踪目录（尾 /）展开为其下所有文件。 */
function expandChangedPath(p) {
  if (!p.endsWith('/')) return [p];
  const abs = path.join(ROOT, p);
  if (!fs.existsSync(abs)) return [];
  const files = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else files.push(path.relative(ROOT, full).replace(/\\/g, '/'));
    }
  };
  walk(abs);
  return files;
}
function changedPaths() {
  // porcelain 里的重命名行是 `old -> new`；目录名改了、但文件集合没变时
  // 这一步不该把它当成「改动」—— 工作量与「新增 + 删除」等价，判据按新路径算。
  return gitOut(['status', '--porcelain']).map((l) => {
    const raw = l.slice(3).trim();
    const arrow = raw.indexOf(' -> ');
    return arrow === -1 ? raw : raw.slice(arrow + 4);
  });
}

/** 还原 porcelain 的引号 / 八进制转义（中文路径在 core.quotepath 下会被转义）。 */
function decodeGitPath(p) {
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

// ═══ 验收标准 1：三份 ADR 均有「版本追溯」小节，四项字段非空、格式统一 ═══
test('三份 ADR 均有「版本追溯」小节，含所属版本号/关联 ADR 编号/提交哈希/验证方式且非空、格式统一', () => {
  for (const { file, num } of ADR_FILES) {
    const text = readAdr(file);
    assert.ok(traceSection(text).includes('版本追溯'), `${file} 必须有「版本追溯」小节`);
    const fields = parseTrace(text);
    for (const field of TRACE_FIELDS) {
      const value = fields[field];
      assert.ok(value && value.trim().length > 0, `${file} 的「${field}」必须存在且非空`);
    }
    // 格式统一：版本号 vX.Y.Z、ADR 编号 ADR-NNN、哈希 40 位十六进制、验证方式 [..]
    assert.ok(/^v\d+\.\d+\.\d+$/.test(fields.所属版本号), `${file} 版本号必须形如 v0.7.0`);
    assert.equal(fields['关联 ADR 编号'], num, `${file} 关联 ADR 编号必须等于自身编号`);
    assert.ok(/^[0-9a-f]{40}$/.test(fields.提交哈希), `${file} 提交哈希必须是 40 位十六进制`);
    assert.ok(
      fields.验证方式.startsWith('[') && fields.验证方式.includes(']'),
      `${file} 验证方式必须非空且以 [ 开头并包含 ]`,
    );
  }
});

// ═══ 验收标准 2：三条 ADR 分别映射三批修复，哈希指向对应改动 ═══════════
test('ADR-102/103/104 分别对应 agent 占位符剥离/submodule 离线同步/sign-review 作用域证据，哈希可 git show 核对', () => {
  for (const { file, num, hash, bodyKws, touched } of ADR_FILES) {
    const text = readAdr(file);
    const fields = parseTrace(text);
    assert.equal(fields['关联 ADR 编号'], num, `${file} 关联 ADR 编号必须与文件名一致`);
    assert.equal(fields.提交哈希, hash, `${file} 提交哈希必须指向对应修复提交`);
    // 正文描述的是对应修复
    for (const kw of bodyKws) {
      assert.ok(text.includes(kw), `${file} 正文必须提及「${kw}」（描述对应修复内容）`);
    }
    // 哈希指向的改动可抽查：git show --stat 成功且触及对应代码路径
    const r = spawnSync('git', ['show', '--stat', hash], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    assert.equal(r.status, 0, `git show --stat ${hash} 必须成功`);
    const stat = r.stdout || '';
    for (const t of touched) {
      assert.ok(stat.includes(t), `${hash} 的改动必须触及 ${t}`);
    }
  }
});

// ═══ 验收标准 3：脚本可扫描三份 ADR、区分字段齐全/缺失、齐全时退出 0 ════
test('脚本输出每份 ADR 追溯字段状态；全部齐全退出 0，任一缺失退出非零并区分', () => {
  // 齐全态：退出 0，且逐份报告
  const ok = runSandboxScript();
  assert.equal(ok.exit, 0, `全部字段齐全应退出 0，实际退出 ${ok.exit}，输出：${ok.out}`);
  for (const { file } of ADR_FILES) {
    assert.ok(
      ok.out.includes(path.basename(file)) || ok.out.includes(file.replace('docs/adr/', '')),
      `脚本输出必须逐份报告 ${path.basename(file)} 的状态，输出：${ok.out}`,
    );
  }
  assert.ok(
    ok.out.includes('字段齐全') || ok.out.includes('通过'),
    '齐全态输出须有「字段齐全/通过」字样',
  );

  // 缺失态：删掉一份 ADR 的追溯小节 → 非零退出 + 区分出是哪份、缺什么
  withCorruptedAdrInSandbox(
    ADR_FILES[0].file,
    (t) => t.slice(0, t.search(/^## 版本追溯/m)),
    () => {
      const bad = runSandboxScript();
      assert.notEqual(bad.exit, 0, '存在缺失字段时必须退出非零');
      assert.ok(bad.out.includes('adr-102'), `必须报告是哪份 ADR 缺失，输出：${bad.out}`);
      assert.ok(
        bad.out.includes('缺失') || bad.out.includes('缺少'),
        `必须区分「字段缺失」状态，输出：${bad.out}`,
      );
    },
  );

  // 恢复后回到齐全态
  assert.equal(runSandboxScript().exit, 0, '恢复后脚本必须重新通过');
});

// ═══ 验收标准 4：脚本校验版本号/提交哈希/验证方式格式 ══════════════════
test('版本号改为 abc / 哈希非 40 位十六进制 / 验证方式无括号时脚本报错并退出非零', () => {
  // 版本号 → abc
  withCorruptedAdrInSandbox(
    ADR_FILES[0].file,
    (t) => t.replace(/\|\s*v\d+\.\d+\.\d+\s*\|/, '| abc |'),
    () => {
      const r = runSandboxScript();
      assert.notEqual(r.exit, 0, '版本号改为 abc 必须退出非零');
      assert.ok(r.out.includes('abc'), `必须报告版本号错误，输出：${r.out}`);
      assert.ok(/vX\.Y\.Z|格式|不符合/.test(r.out), `必须说明版本号格式错误，输出：${r.out}`);
    },
  );
  // 恢复后通过
  assert.equal(runSandboxScript().exit, 0, '恢复正确版本号后必须通过');

  // 提交哈希 → 非 40 位十六进制
  withCorruptedAdrInSandbox(
    ADR_FILES[1].file,
    (t) => t.replace(/[0-9a-f]{40}/, 'deadbeef'),
    () => {
      const r = runSandboxScript();
      assert.notEqual(r.exit, 0, '哈希改为 deadbeef 必须退出非零');
      assert.ok(r.out.includes('deadbeef'), `必须报告哈希错误，输出：${r.out}`);
      assert.ok(
        /40 位十六进制|十六进制|不符合/.test(r.out),
        `必须说明哈希格式错误，输出：${r.out}`,
      );
    },
  );
  assert.equal(runSandboxScript().exit, 0, '恢复正确哈希后必须通过');

  // 验证方式 → 无方括号
  withCorruptedAdrInSandbox(
    ADR_FILES[2].file,
    (t) => t.replace(/\|\s*\[[^\n]*?\]\s*\|/, '| 人工查阅 |'),
    () => {
      const r = runSandboxScript();
      assert.notEqual(r.exit, 0, '验证方式无方括号必须退出非零');
      assert.ok(/验证方式|\[|]/.test(r.out), `必须报告验证方式错误，输出：${r.out}`);
    },
  );
  assert.equal(runSandboxScript().exit, 0, '恢复正确验证方式后必须通过');
});

// ═══ 验收标准 5：docs/*.md 索引为 ADR-102/103/104 标记「已回填」 ═════════
test('docs 索引登记表中 ADR-102/103/104 均带「已回填」标记，且与脚本通过一致', () => {
  const index = path.join(ROOT, 'docs', 'adr-trace-index.md');
  assert.ok(fs.existsSync(index), 'docs/adr-trace-index.md 必须存在');
  const text = fs.readFileSync(index, 'utf8');
  for (const { num, hash } of ADR_FILES) {
    const row = text.split(/\r?\n/).find((l) => l.includes(num) && l.includes('|'));
    assert.ok(row, `索引必须包含 ${num} 的记录行`);
    assert.ok(row.includes('已回填'), `${num} 行必须标记「已回填」`);
    assert.ok(row.includes(hash), `${num} 行必须带提交哈希`);
  }
  // 标记与脚本输出一致：脚本通过时标记「已回填」
  assert.equal(runSandboxScript().exit, 0, '索引标记「已回填」须与脚本通过一致');
});

// ═══ 验收标准 6：不修改写集之外的任何文件 ══════════════════════════════
test('改动文件严格落在写集内（git status 越界检查 + 产物存在检查）', () => {
  const offenders = [];
  for (const p of changedPaths()) {
    for (const expanded of expandChangedPath(decodeGitPath(p))) {
      if (inWriteSet(expanded)) continue;
      if (EXEMPT.isExempt(expanded)) continue;
      offenders.push(expanded);
    }
  }
  assert.deepEqual(offenders, [], `写集之外存在改动：${offenders.join(', ')}`);

  // 产物存在（状态检查，与合并策略无关）
  for (const { file } of ADR_FILES) {
    assert.ok(fs.existsSync(path.join(ROOT, file)), `${file} 必须在树上存在`);
  }
  assert.ok(
    fs.existsSync(path.join(ROOT, 'scripts', 'adr-trace-check.mjs')),
    '校验脚本必须在树上存在',
  );
  assert.ok(fs.existsSync(path.join(ROOT, 'docs', 'adr-trace-index.md')), '索引文档必须在树上存在');
});
