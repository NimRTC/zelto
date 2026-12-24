// evolve-daily-loop 验收（ADR-187 §6 标准 2/3/4/5）
//
// AC1 计划器纯计算：planDaily 按 id 确定性排序、上限 3、已完成 sign_requested 不重复推进
// AC2 规格漂移不执行：mismatch → skip，并产出 skippedDrift
// AC3 硬停点：isForbiddenEvolveEvent 禁 evolve/owner-cli 的 sign.approved/merge.completed/version.integrated
// AC4 契约：5 个 evolve 事件类型在 EVENT_TYPES
// AC5 批准锚点：approveCandidate 哈希匹配才落 approved.json，篡改后报漂移
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..', '..');
function findRepoRoot(start) {
  let dir = start;
  for (let i = 0; i < 8; i++) {
    if (fs.existsSync(path.join(dir, 'dist-test', 'src'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return start;
}
const REPO = findRepoRoot(ROOT);

function loadCore() {
  const p = path.join(REPO, 'dist-test', 'src', 'core', 'evolve', 'index.js');
  assert.ok(fs.existsSync(p), 'dist-test 必须已构建（先 pnpm build / pnpm test）');
  return require(p);
}
function loadEvents() {
  return require(path.join(REPO, 'dist-test', 'src', 'core', 'events', 'stream.js'));
}

function entry(id, specHash = 'sha256:aaa') {
  return {
    id,
    specPath: `specs/slices/${id}.md`,
    specHash,
    writes: [`src/${id}.ts`],
    approvedAt: '2026-12-24T00:00:00.000Z',
    approvedBy: 'owner-cli',
    via: 'cli',
  };
}
function emptyProgress(date, ids) {
  return {
    date,
    status: 'finished',
    planned: ids,
    slices: Object.fromEntries(ids.map((id) => [id, { id, specHash: 'sha256:aaa', steps: [] }])),
    skipped: [],
    signRequested: 0,
    gateFailed: 0,
  };
}

test('AC1 planDaily 确定性排序、上限 3、已完成不重复推进', () => {
  const { planDaily, DAILY_MAX_SLICES } = loadCore();
  assert.equal(DAILY_MAX_SLICES, 3);
  const entries = ['s-c', 's-a', 's-d', 's-b'].map((id) => entry(id));
  const plan = planDaily('20261224', entries, [], emptyProgress('20261224', []), {});
  assert.deepEqual(
    plan.items.map((i) => i.entry.id),
    ['s-a', 's-b', 's-c', 's-d'],
  );

  const done = entry('done');
  const progress = emptyProgress('20261224', ['done']);
  progress.slices.done.steps = ['create', 'check', 'freeze', 'run', 'gate', 'sign_requested'];
  const plan2 = planDaily('20261224', [done], [], progress, { done: { state: 'completed' } });
  assert.equal(plan2.items[0].nextStep, 'done');
});

test('AC2 规格漂移与冻结哈希不一致均 skip', () => {
  const { planDaily } = loadCore();
  const entries = [entry('s1'), entry('s2')];
  const plan = planDaily(
    '20261224',
    entries,
    [{ id: 's1' }],
    emptyProgress('20261224', ['s1', 's2']),
    {
      s2: { state: 'frozen', specHash: 'sha256:bbb' },
    },
  );
  assert.equal(plan.items[0].nextStep, 'skip');
  assert.equal(plan.items[1].nextStep, 'skip');
  assert.deepEqual(plan.skippedDrift, ['s1']);
});

test('AC3 硬停点禁止 evolve/owner-cli 自动签字合并', () => {
  const { isForbiddenEvolveEvent } = loadCore();
  for (const actor of ['evolve', 'owner-cli']) {
    for (const type of ['sign.approved', 'merge.completed', 'version.integrated']) {
      assert.equal(isForbiddenEvolveEvent(actor, type), true, `${actor}/${type} 必须禁止`);
    }
    assert.equal(isForbiddenEvolveEvent(actor, 'sign.requested'), false);
  }
  assert.equal(isForbiddenEvolveEvent('human', 'sign.approved'), false);
});

test('AC4 五个 evolve 事件类型在 EVENT_TYPES', () => {
  const { EVENT_TYPES } = loadEvents();
  for (const t of [
    'evolve.scanned',
    'evolve.candidate_approved',
    'evolve.spec_drift',
    'evolve.run_planned',
    'evolve.run_finished',
  ]) {
    assert.ok(EVENT_TYPES.includes(t), `缺少事件类型 ${t}`);
  }
});

test('AC5 批准必须绑 specHash，篡改后报漂移且不进 valid', () => {
  const { approveCandidate, checkApprovedSpecHashes, readApproved, sha256Hex } = loadCore();
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'zelto-acc-evolve-'));
  try {
    const root = path.join(base, 'repo');
    const evolveDir = path.join(root, '.zelto', 'evolve');
    fs.mkdirSync(path.join(root, 'specs', 'slices'), { recursive: true });
    const specPath = 'specs/slices/s1.md';
    fs.writeFileSync(path.join(root, specPath), '# Slice: s1\n');
    const hash = `sha256:${sha256Hex('# Slice: s1\n')}`;

    const bad = approveCandidate({
      repoRoot: root,
      evolveDir,
      id: 's1',
      specPath,
      specHash: 'sha256:deadbeef',
      writes: [],
      approvedBy: 'owner-cli',
      via: 'cli',
    });
    assert.equal(bad.ok, false);

    const ok = approveCandidate({
      repoRoot: root,
      evolveDir,
      id: 's1',
      specPath,
      specHash: hash,
      writes: ['src/a.ts'],
      approvedBy: 'owner-cli',
      via: 'cli',
    });
    assert.equal(ok.ok, true);
    assert.equal(readApproved(evolveDir).entries.length, 1);

    fs.writeFileSync(path.join(root, specPath), 'v2 — 偷偷改规格');
    const { valid, mismatches } = checkApprovedSpecHashes(root, readApproved(evolveDir).entries);
    assert.equal(valid.length, 0);
    assert.equal(mismatches.length, 1);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
