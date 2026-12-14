// 验收测试 —— 切片 v1-slice-state：切片状态机与规格快照
//
// 规格里没有编号验收标准（AC-xx），验收口径来自「目的」：
//
//   目的 —— 管理切片生命周期状态（frozen/active 等），拉闸后让切片回到
//           frozen；切片开始时对规格做快照，执行完成后与实际提交的规格对比，
//           差异写入 `spec.diff` 事件并提醒人工复核；对外提供 slice id 列表
//           供补全与展示使用。
//
// 全部用例都是真断言（无 todo / skip）。被测的模块：
//   - `src/core/slice/**`（状态机、拉闸回退用的 RUN_FINISH 转移、slice id 列表）
//   - `src/core/spec-snapshot/**`（快照捕获、执行后对比、spec.diff 事件）
//
// 状态机 / 快照是 core 纯函数，直接 require() 编译产物（dist-test/ 优先，
// dist/ 兜底）；「拉闸后回到 frozen」用一条真实 CLI 进程（dist/cli/index.js）
// 验证端到端。临时目录用 mkdtemp（自带随机后缀，多进程并发不互踩）。
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

// ─── 定位仓库根（dist/cli/index.js 所在处）───────────────────────────────────
function findRepoRoot(start) {
  let dir = start;
  for (let i = 0; i < 8; i++) {
    if (fs.existsSync(path.join(dir, 'dist', 'cli', 'index.js'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return start;
}
const ROOT = findRepoRoot(path.resolve(__dirname, '..', '..', '..'));
const CLI_SCRIPT = path.join(ROOT, 'dist', 'cli', 'index.js');

// ─── 编译产物定位：dist-test/（pnpm test 重建）优先，dist/（pnpm build）兜底 ──
function resolveModule(relDistTest, relDist) {
  const candidates = [path.join(ROOT, 'dist-test', relDistTest), path.join(ROOT, 'dist', relDist)];
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) {
    throw new Error(
      `找不到编译产物（dist-test/ 或 dist/）—— 请先运行 pnpm test 或 pnpm build：${candidates.join(', ')}`,
    );
  }
  return found;
}

const { transitionSlice, SLICE_TRANSITIONS, isTerminalState } = require(
  resolveModule('src/core/slice/state.js', 'core/slice/state.js'),
);
const { SliceStore } = require(resolveModule('src/core/slice/store.js', 'core/slice/store.js'));
const { EventStream } = require(
  resolveModule('src/core/events/stream.js', 'core/events/stream.js'),
);
const {
  applySpecDiff,
  captureSpecSnapshot,
  compareSpecSnapshot,
  diffLines,
  SPEC_DIFF_EVENT,
} = require(resolveModule('src/core/spec-snapshot/index.js', 'core/spec-snapshot/index.js'));

// ─── 沙箱目录 ────────────────────────────────────────────────────────────────
const BASE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'zelto-v1-slice-state-acc-'));
const SLICES_DIR = path.join(BASE_DIR, '.zelto', 'slices');
const EVENTS_DIR = path.join(BASE_DIR, '.zelto', 'events');
const SPECS_DIR = path.join(BASE_DIR, 'specs', 'slices');

function specPath(id) {
  return path.join(SPECS_DIR, `${id}.md`);
}

function writeSpec(id, content) {
  fs.mkdirSync(path.dirname(specPath(id)), { recursive: true });
  fs.writeFileSync(specPath(id), content, 'utf-8');
}

function readSlice(id) {
  return JSON.parse(fs.readFileSync(path.join(SLICES_DIR, `${id}.json`), 'utf-8'));
}

function readEvents(id) {
  const eventsFile = path.join(EVENTS_DIR, id, 'events.jsonl');
  if (!fs.existsSync(eventsFile)) return [];
  return fs
    .readFileSync(eventsFile, 'utf-8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

// ─── 跑真实 CLI（cwd = 沙箱根）─────────────────────────────────────────────
function zelto(...args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_SCRIPT, ...args], {
      cwd: BASE_DIR,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('close', (code) => resolve({ stdout, stderr, code: code ?? 1 }));
    child.on('error', reject);
  });
}

// ─── git 辅助（写集边界断言用，ADR-075）──────────────────────────────────
function gitOut(args) {
  const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  return (r.stdout || '').split(/\r?\n/).filter(Boolean);
}

function gitLsFiles() {
  return new Set(gitOut(['ls-files']));
}

// ─── 全局 setup / teardown ─────────────────────────────────────────────────
before(() => {
  fs.mkdirSync(SLICES_DIR, { recursive: true });
  fs.mkdirSync(EVENTS_DIR, { recursive: true });
});

after(() => {
  fs.rmSync(BASE_DIR, { recursive: true, force: true });
});

// ─── 1. 切片生命周期状态机：frozen/active（running）流转、拉闸回退 ──────────
//
// 目的第一条：管理切片生命周期状态。核心是 `transitionSlice` 的确定性转移
// （C3）—— 同一事件同一状态永远得到同一结果。这里把一条完整生命周期
// 和「拉闸回退（running → frozen）」都验到。
test('v1-slice-state: 状态机覆盖完整生命周期，RUN_FINISH 把 running 退回 frozen', () => {
  // 完整生命周期：draft → clarifying → draft → frozen → running → frozen → completed
  assert.equal(transitionSlice('draft', 'CLARIFY_START'), 'clarifying');
  assert.equal(transitionSlice('clarifying', 'CLARIFY_CONVERGED'), 'draft');
  assert.equal(transitionSlice('draft', 'FREEZE'), 'frozen');
  assert.equal(transitionSlice('frozen', 'RUN_START'), 'running');
  assert.equal(transitionSlice('running', 'RUN_FINISH'), 'frozen', '拉闸/跑完回退到 frozen');
  assert.equal(transitionSlice('frozen', 'GATE_PASS'), 'completed');

  // 每一条转移都被状态机登记（SLICE_TRANSITIONS 是真源，不许有未登记的路）
  assert.ok(SLICE_TRANSITIONS.running.RUN_FINISH === 'frozen');
  assert.ok(SLICE_TRANSITIONS.frozen.RUN_START === 'running');
  assert.ok(SLICE_TRANSITIONS.draft.FREEZE === 'frozen');

  // 非法的转移必须抛错 —— 判定确定性（C3），不允许悄悄选一条路
  // （frozen 的 ABANDON 是合法的；挑真正不合法的：frozen 不收澄清事件、clarifying 不收冻结）
  assert.throws(() => transitionSlice('frozen', 'CLARIFY_START'), /Invalid transition/);
  assert.throws(() => transitionSlice('clarifying', 'FREEZE'), /Invalid transition/);

  // 终态判定：completed / abandoned 是终态，frozen/running 不是
  assert.equal(isTerminalState('completed'), true);
  assert.equal(isTerminalState('abandoned'), true);
  assert.equal(isTerminalState('frozen'), false);
  assert.equal(isTerminalState('running'), false);
});

// ─── 2. SliceStore.transit 把状态转移持久化进切片状态文件 ─────────────────
//
// 目的第一条 + C1：状态只在文件里。transit 走状态机并写回 `.zelto/slices/<id>.json`，
// 读出来与转完的状态一致。
test('v1-slice-state: SliceStore.transit 持久化 frozen→running→frozen', async () => {
  const store = new SliceStore(SLICES_DIR);
  const slice = store.create('transit-1', '状态机持久化');
  await store.write(slice);

  await store.transit('transit-1', 'FREEZE');
  assert.equal((await store.read('transit-1')).state, 'frozen');
  assert.equal(readSlice('transit-1').state, 'frozen', '状态必须落盘，不只在内存里');

  await store.transit('transit-1', 'RUN_START');
  assert.equal(readSlice('transit-1').state, 'running', 'active 阶段 = running');

  await store.transit('transit-1', 'RUN_FINISH');
  assert.equal(readSlice('transit-1').state, 'frozen', '拉闸回退后回到 frozen');
});

// ─── 3. 拉闸回退端到端：zelto halt --rollback 让 running 切片退回 frozen ────
//
// 目的第一条：拉闸后让切片回到 frozen。走真实 CLI（dist/cli/index.js）——
// 一个 running 切片（批次已死、没有活进程可终止），`zelto halt --rollback`
// 应把它退回 frozen 并标记 human_halt，让人在 stall / next 里看见它。
test('v1-slice-state: 真实 CLI 拉闸回退让 running 切片退回 frozen', async () => {
  const now = new Date().toISOString();
  const slice = {
    id: 'halt-back-1',
    title: '被拉闸的切片',
    state: 'running',
    spec: {
      path: `specs/slices/halt-back-1.md`,
      frozenHash: 'sha256:test',
      frozenAt: now,
      boundaryHash: null,
      acceptanceDigest: null,
      acceptanceDigestAt: null,
      snapshot: null,
      diff: null,
    },
    acceptance: { dir: `tests/acceptance/halt-back-1/`, oracleSrc: null },
    baseCommit: null,
    drift: { detected: false, reason: null, at: null },
    trace: { requirements: [], contracts: [], tests: [] },
    traceWaiver: null,
    baseline: false,
    writes: [],
    runs: [],
    stall: { class: null, autoResolved: 0, gateRetries: 0 },
    createdAt: now,
    updatedAt: now,
  };
  fs.writeFileSync(path.join(SLICES_DIR, 'halt-back-1.json'), JSON.stringify(slice, null, 2));

  const { stdout, stderr, code } = await zelto(
    'halt',
    '--rollback',
    '--reason',
    'v1-slice-state 拉闸回退验收',
    '--json',
  );
  assert.equal(code, 0, `halt --rollback 应退出 0：${stdout}\n${stderr}`);

  // ① CLI 报告这次回退确实发生（running → frozen）
  const out = JSON.parse(stdout);
  assert.equal(out.rolledBack.length, 1, '应回退一个切片');
  assert.equal(out.rolledBack[0].sliceId, 'halt-back-1');
  assert.equal(out.rolledBack[0].from, 'running');
  assert.equal(out.rolledBack[0].to, 'frozen');
  assert.equal(out.rolledBack[0].reverted, true, 'running 切片必须真的回退');

  // ② 切片状态落盘：退回 frozen + 标记 human_halt（C1：状态只在文件里）
  const after = readSlice('halt-back-1');
  assert.equal(after.state, 'frozen', 'running 切片在拉闸后必须退回 frozen');
  assert.equal(after.stall.class, 'human_halt', '被打断的切片应标记 human_halt');
});

// ─── 4. slice id 列表：对外提供切片 id 供补全与展示 ───────────────────────
//
// 目的最后一条 + C1：列表来自 `.zelto/slices/` 目录本身（状态只在文件里），
// 只收 `.json`，且新落盘的切片立即可见。
test('v1-slice-state: SliceStore.list 列出切片 id 供补全与展示', async () => {
  const store = new SliceStore(SLICES_DIR);
  const ids = ['list-a', 'list-b', 'list-c'];
  for (const id of ids) {
    await store.write(store.create(id, `切片 ${id}`));
  }

  const listed = await store.list();
  for (const id of ids) {
    assert.ok(listed.includes(id), `列表应包含 ${id}`);
  }

  // 非 .json 的杂文件不混进列表（id 列表是「切片 id」的清单，不是目录清单）
  fs.writeFileSync(path.join(SLICES_DIR, 'README.txt'), 'not a slice');
  const after = await store.list();
  assert.ok(!after.includes('README'), '非切片文件不得出现在 id 列表里');
});

// ─── 5. 规格快照：切片开始时捕获内容 + 哈希 + 时刻 ────────────────────────
//
// 目的第二条：切片开始时对规格做快照。快照持久化进切片状态文件，
// 内容哈希与 frozenHash 同一形态（sha256:<hex>）。
test('v1-slice-state: captureSpecSnapshot 捕获规格内容并持久化快照', async () => {
  const store = new SliceStore(SLICES_DIR);
  const id = 'snap-1';
  const specContent = `# 切片 ${id}

## 目的
快照验收。

## 范围
- \`src/core/spec-snapshot/**\`
`;
  await store.write(store.create(id, '快照捕获'));
  writeSpec(id, specContent);

  const record = await captureSpecSnapshot(store, id, { repoRoot: BASE_DIR, actor: 'acceptance' });
  assert.ok(record, '规格存在时应捕获到快照');

  const persisted = readSlice(id);
  assert.ok(persisted.spec.snapshot, '快照必须持久化进切片状态文件');
  assert.equal(persisted.spec.snapshot.content, specContent, '快照保存完整内容');
  assert.equal(
    persisted.spec.snapshot.hash,
    `sha256:${require('node:crypto').createHash('sha256').update(specContent, 'utf-8').digest('hex')}`,
  );
  assert.ok(
    Number.isFinite(Date.parse(persisted.spec.snapshot.capturedAt)),
    'capturedAt 必须是 ISO 8601',
  );
  assert.equal(persisted.spec.snapshot.capturedBy, 'acceptance');
  assert.equal(persisted.spec.snapshot.path, `specs/slices/${id}.md`);
});

// ─── 6. 执行后对比：规格未变 → unchanged，不需要复核 ──────────────────────
test('v1-slice-state: 规格未变时对比为 unchanged 且不需要复核', async () => {
  const store = new SliceStore(SLICES_DIR);
  const id = 'snap-unchanged';
  const content = '# 没改过的规格\n\n正文不变。';
  await store.write(store.create(id, '未变'));
  writeSpec(id, content);
  await captureSpecSnapshot(store, id, { repoRoot: BASE_DIR });

  const result = await compareSpecSnapshot(store, id, { repoRoot: BASE_DIR });
  assert.equal(result.diff.changed, false);
  assert.equal(result.diff.kind, 'unchanged');
  assert.equal(result.needsReview, false);
  assert.equal(result.diff.oldHash, result.diff.newHash, '哈希一致');
  assert.deepEqual(result.diff.lines, []);
});

// ─── 7. 执行后对比：规格被改 → modified + spec.diff 事件 + 人工复核 ────────
//
// 目的第二条 + 风险 3（最小字段集：slice id、差异内容、时间戳）：
// 执行完成后与实际提交规格对比，差异写入 `spec.diff` 事件并提醒人工复核。
test('v1-slice-state: 规格被改时 applySpecDiff 写 spec.diff 事件并标记复核', async () => {
  const store = new SliceStore(SLICES_DIR);
  const events = new EventStream(EVENTS_DIR);
  const id = 'snap-modified';
  await store.write(store.create(id, '被改'));

  const original = '# 原始规格\n\n- 写集 A\n- 写集 B\n';
  const modified = '# 原始规格\n\n- 写集 A\n- 写集 C\n';
  writeSpec(id, original);
  await captureSpecSnapshot(store, id, { repoRoot: BASE_DIR });

  writeSpec(id, modified);
  const result = await applySpecDiff(store, events, id, {
    repoRoot: BASE_DIR,
    actor: 'acceptance',
  });

  // ① 对比结论：变了、modified、需要人工复核
  assert.equal(result.diff.changed, true);
  assert.equal(result.diff.kind, 'modified');
  assert.equal(result.needsReview, true, '有差异必须提醒人工复核');
  assert.notEqual(result.diff.oldHash, result.diff.newHash, '哈希应随内容改变');

  // ② 差异内容：逐行 diff 里有删有增（写集 B → 写集 C）
  const lines = result.diff.lines;
  assert.ok(
    lines.some((l) => l.type === 'del' && l.text.includes('写集 B')),
    '差异应含被删的行',
  );
  assert.ok(
    lines.some((l) => l.type === 'add' && l.text.includes('写集 C')),
    '差异应含新增的行',
  );

  // ③ 差异持久化进切片状态文件
  const persisted = readSlice(id);
  assert.equal(persisted.spec.diff.kind, 'modified');
  assert.equal(persisted.spec.diff.changed, true);

  // ④ spec.diff 事件已写入事件流（最小字段集：slice id、差异内容、时间戳）
  const eventsForSlice = readEvents(id);
  const specDiffEvents = eventsForSlice.filter((e) => e.type === SPEC_DIFF_EVENT);
  assert.equal(specDiffEvents.length, 1, '应恰有一条 spec.diff 事件');
  const p = specDiffEvents[0].payload;
  assert.equal(p.sliceId, id);
  assert.equal(p.changed, true);
  assert.equal(p.kind, 'modified');
  assert.ok(p.oldHash && p.newHash, '事件载荷应带新旧哈希');
  assert.ok(Array.isArray(p.lines) && p.lines.length > 0, '事件载荷应带差异内容');
  assert.ok(Number.isFinite(Date.parse(p.comparedAt)), '事件载荷应带时间戳');
});

// ─── 8. 执行后对比：规格文件缺失 → missing + 需要复核 ─────────────────────
test('v1-slice-state: 执行后规格文件缺失时对比为 missing 且需要复核', async () => {
  const store = new SliceStore(SLICES_DIR);
  const id = 'snap-missing';
  await store.write(store.create(id, '被删'));
  writeSpec(id, '# 会消失的规格\n');
  await captureSpecSnapshot(store, id, { repoRoot: BASE_DIR });

  fs.rmSync(specPath(id));

  const result = await compareSpecSnapshot(store, id, { repoRoot: BASE_DIR });
  assert.equal(result.diff.changed, true);
  assert.equal(result.diff.kind, 'missing');
  assert.equal(result.needsReview, true, '规格消失必须提醒人工复核');
  assert.equal(result.diff.newHash, null);
});

// ─── 9. 没有快照 → 如实说「无快照」，不误报「需要复核」──────────────────
test('v1-slice-state: 未捕获快照时对比为 no-snapshot，不误报复核', async () => {
  const store = new SliceStore(SLICES_DIR);
  const id = 'snap-none';
  await store.write(store.create(id, '没快照'));
  writeSpec(id, '# 有内容但没留基准\n');

  const result = await compareSpecSnapshot(store, id, { repoRoot: BASE_DIR });
  assert.equal(result.snapshot, null);
  assert.equal(result.diff.kind, 'no-snapshot');
  assert.equal(result.diff.changed, false);
  assert.equal(result.needsReview, false, '没有基准不等于「规格被改」，不得误报复核');
});

// ─── 10. 逐行 diff 是确定性的纯计算（C3）────────────────────────────────
test('v1-slice-state: diffLines 确定且对相同文本返回空差异', () => {
  const a = '第一行\n第二行\n第三行';
  const b = '第一行\n第二行改\n第三行';
  const first = diffLines(a, b);
  const second = diffLines(a, b);
  assert.deepEqual(first, second, '同一输入必须产生同一输出（C3 确定性）');

  assert.ok(first.some((l) => l.type === 'del' && l.text === '第二行'));
  assert.ok(first.some((l) => l.type === 'add' && l.text === '第二行改'));

  assert.deepEqual(diffLines(a, a), [], '相同文本不应产生差异');
  assert.deepEqual(diffLines('', ''), [], '空文本对空文本无差异');
});

// ─── 11. core 依赖方向：spec-snapshot 不 import adapters/（C2/C6）────────
//
// 目的 + 范围里 spec-snapshot 是 core/ 模块 —— 零第三方运行时依赖、不
// import adapters/。静态检查源码，防止依赖方向被悄悄打破。
test('v1-slice-state: src/core/spec-snapshot 不 import adapters/', () => {
  const dir = path.join(ROOT, 'src', 'core', 'spec-snapshot');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.ts'));
  assert.ok(files.length >= 3, `spec-snapshot 下应有多个 .ts 文件，实际 ${files.join(', ')}`);

  for (const file of files) {
    const src = fs.readFileSync(path.join(dir, file), 'utf-8');
    assert.ok(
      !src.includes("from '../adapters/") && !src.includes("from '../../adapters/"),
      `${file} 不得 import adapters/（依赖方向单向向下，C6）`,
    );
  }
});

// ─── 12. 写集边界（ADR-075）──────────────────────────────────────────────
//
// ① 越界检查（历史）：本片改动的文件必须全部落在写集 + zelto 托管物内。
// ② 产物检查（状态）：写集内的交付物必须在树上（squash 合并后依然成立）。
const WRITE_SET = [
  'src/core/slice/',
  'src/core/spec-snapshot/',
  'tests/acceptance/v1-slice-state/',
];
const ALLOWED_PATHS = [...WRITE_SET, 'specs/slices/v1-slice-state.md'];

function isAllowed(rel) {
  const normalized = rel.replace(/\\/g, '/');
  return ALLOWED_PATHS.some((p) => normalized === p || normalized.startsWith(p));
}

test('v1-slice-state: 写集边界 —— 改动都在写集内，交付物都在树上', () => {
  // ── ② 产物检查（状态读）──────────────────────────────────────────────
  // 状态读用「文件在不在」而不是「git diff 有没有」：产物检查不绑历史，
  // 合并策略怎么变都不翻转（ADR-075）。
  const tracked = gitLsFiles();
  for (const deliverable of [
    'src/core/spec-snapshot/index.ts',
    'src/core/spec-snapshot/compare.ts',
    'src/core/spec-snapshot/snapshot.ts',
    'src/core/spec-snapshot/diff.ts',
    'src/core/spec-snapshot/types.ts',
    'tests/acceptance/v1-slice-state/acceptance.test.cjs',
  ]) {
    const onTree = tracked.has(deliverable) || fs.existsSync(path.join(ROOT, deliverable));
    assert.ok(onTree, `写集内交付物 ${deliverable} 必须在树上`);
  }

  // ── ① 越界检查（历史读）：三处并起来判 ────────────────────────────────
  const changed = new Set();

  // 1. 工作区未提交差异
  for (const f of gitOut(['diff', 'HEAD', '--name-only'])) changed.add(f);

  // 2. 本片自己产出的提交 —— 两个判据任一命中即算（trailer 会被 Windows
  //    cmd.exe 吞换行弄丢，所以标题也要认）
  const log = spawnSync('git', ['log', '--format=%H%x00%s%x00%b%x00', 'HEAD'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  const parts = (log.stdout || '').split('\x00');
  for (let i = 0; i + 2 < parts.length; i += 3) {
    const sha = parts[i];
    const subject = parts[i + 1];
    const body = parts[i + 2];
    const own =
      /^feat\(v1-slice-state\):/.test(subject) || /Refs-Slice:\s*v1-slice-state/.test(body);
    if (!own) continue;
    for (const f of gitOut(['diff', '--name-only', `${sha}^`, sha])) changed.add(f);
  }

  // 3. 未跟踪文件
  for (const f of gitOut(['ls-files', '--others', '--exclude-standard'])) changed.add(f);

  const outside = [...changed].filter((f) => !isAllowed(f));
  assert.deepEqual(outside, [], `以下改动越出写集：${outside.join(', ')}`);
});
