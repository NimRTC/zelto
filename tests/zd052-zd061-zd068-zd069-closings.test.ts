import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  BASELINE_SNAPSHOT_VERSION,
  readBaselineSnapshot,
  writeBaselineSnapshot,
} from '../src/core/audit/baseline-snapshot.js';
import {
  budgetWarningMessage,
  DEFAULT_WARN_THRESHOLD,
  RuntimeBudgetGuard,
} from '../src/core/budget/runtime-guard.js';
import {
  formatDeltaLine,
  isSuspiciousDelta,
  parseNumstat,
  parseNumstatLine,
  pickSuspiciousDeltas,
} from '../src/core/progress/line-delta.js';

// ── 本轮四项收尾的守门测试 ─────────────────────────────────────────────
//
//   ZD-052 · 写集内改动的增删行数（可见度，不是判定）
//   ZD-061 · 测试不得把真实 `process.env` 当被测输入
//   ZD-068 · 预算软阈值（接近上限提前告警）
//   ZD-069 · 准入提示改中文
//   ADR-160 开放问题 5 · 基线快照的第二副本

/** 仓库根（从本文件向上找 `scripts/check-test-env-isolation.mjs`）。 */
const REPO_ROOT = (() => {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 10; i++) {
    if (existsSync(join(dir, 'scripts', 'check-test-env-isolation.mjs'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return dirname(dirname(fileURLToPath(import.meta.url)));
})();

// ══════════════════════════════════════════════════════════════════════
// ZD-052 · 增删行数
// ══════════════════════════════════════════════════════════════════════

test('numstat 一行解析出增删行数', () => {
  const delta = parseNumstatLine('12\t3\tsrc/engine/engine_media.cpp');
  assert.ok(delta);
  assert.equal(delta.path, 'src/engine/engine_media.cpp');
  assert.equal(delta.added, 12);
  assert.equal(delta.deleted, 3);
});

test('二进制文件给「不适用」而不是 0（不知道 ≠ 没有）', () => {
  const delta = parseNumstatLine('-\t-\tassets/logo.png');
  assert.ok(delta);
  assert.equal(delta.added, -1, '二进制不是「加了 0 行」');
  assert.equal(delta.deleted, -1);
});

test('二进制文件不算「可疑改动」（拿它算比例毫无意义）', () => {
  const delta = parseNumstatLine('-\t-\tassets/logo.png');
  assert.ok(delta);
  assert.equal(isSuspiciousDelta(delta), false);
});

test('大削被标成可疑（243 行压成 10 行那种）', () => {
  const delta = parseNumstatLine('10\t233\tsrc/engine/handle_rtcp.cpp');
  assert.ok(delta);
  assert.equal(isSuspiciousDelta(delta), true, '删了 233 行必须被看见');
});

test('小改动不算可疑（新增一个文件不算「大削」）', () => {
  const delta = parseNumstatLine('20\t0\tsrc/new_file.cpp');
  assert.ok(delta);
  assert.equal(isSuspiciousDelta(delta), false);
});

test('净减少很多也算可疑（加 3 行删 60 行）', () => {
  const delta = parseNumstatLine('3\t60\tsrc/x.cpp');
  assert.ok(delta);
  assert.equal(isSuspiciousDelta(delta), true);
});

test('「被削掉一半以上」算可疑（相对量也看）', () => {
  // 一个原本 20 行、现在剩 8 行的文件 → 删掉 60%
  const delta = { path: 'src/small.cpp', added: 0, deleted: 12, totalLines: 8 };
  assert.equal(isSuspiciousDelta(delta), true);
});

test('可疑清单按删除行数排序并限量', () => {
  const deltas = parseNumstat(['1\t5\ta.ts', '2\t100\tb.ts', '3\t50\tc.ts'].join('\n'));
  const picked = pickSuspiciousDeltas(deltas, 2);
  assert.equal(picked.length, 2);
  assert.equal(picked[0].path, 'b.ts', '删得最多的排第一');
  assert.equal(picked[1].path, 'c.ts');
});

test('渲染出来要说清方向（人第一眼要看到「被削了」）', () => {
  const delta = { path: 'src/x.cpp', added: 10, deleted: 233, totalLines: 10 };
  const line = formatDeltaLine(delta);
  assert.match(line, /src\/x\.cpp/);
  assert.match(line, /\+10/);
  assert.match(line, /-233/);
  assert.match(line, /净减少 223 行/);
});

// ══════════════════════════════════════════════════════════════════════
// ZD-061 · 测试环境隔离（脚本级守门）
// ══════════════════════════════════════════════════════════════════════

test('环境隔离检查脚本能抓住「真实 process.env 当输入」', () => {
  const script = join(REPO_ROOT, 'scripts', 'check-test-env-isolation.mjs');
  assert.ok(existsSync(script), '检查脚本必须存在');
});

test('环境隔离检查脚本在干净仓库上通过', () => {
  const out = execFileSync(
    process.execPath,
    [join(REPO_ROOT, 'scripts', 'check-test-env-isolation.mjs')],
    { cwd: REPO_ROOT, encoding: 'utf-8' },
  );
  assert.match(out, /检查通过/);
});

// ══════════════════════════════════════════════════════════════════════
// ZD-068 · 预算软阈值
// ══════════════════════════════════════════════════════════════════════

test('软阈值：达到 80% 时给 warning（不是 ok，也不是 exceeded）', () => {
  const guard = new RuntimeBudgetGuard(10, () => ({ costUsd: 8 }), DEFAULT_WARN_THRESHOLD);
  const verdict = guard.check();
  assert.equal(verdict.status, 'warning');
  if (verdict.status === 'warning') {
    assert.equal(verdict.threshold, 0.8);
    assert.equal(verdict.spentUsd, 8);
  }
});

test('软阈值：超过上限仍然是 exceeded（硬闸门不能让软阈值顶掉）', () => {
  const guard = new RuntimeBudgetGuard(10, () => ({ costUsd: 10 }));
  const verdict = guard.check();
  assert.equal(verdict.status, 'exceeded');
});

test('软阈值：低于阈值是 ok', () => {
  const guard = new RuntimeBudgetGuard(10, () => ({ costUsd: 7.9 }));
  assert.equal(guard.check().status, 'ok');
});

test('软阈值：测不到时是 unknown（不判定，也不告警）', () => {
  const guard = new RuntimeBudgetGuard(10, () => null);
  assert.equal(guard.check().status, 'unknown');
});

test('软阈值比例非法时用默认值（0 与 >1 都夹住）', () => {
  const zero = new RuntimeBudgetGuard(10, () => ({ costUsd: 0 }), 0);
  assert.equal(zero.warnRatio, DEFAULT_WARN_THRESHOLD, '0 会让告警变成「立刻告警」');
  const over = new RuntimeBudgetGuard(10, () => ({ costUsd: 0 }), 1.5);
  assert.equal(over.warnRatio, DEFAULT_WARN_THRESHOLD, '>1 等于关掉');
});

test('软阈值告警语要说清「不是拦截」和「还剩多少」', () => {
  const msg = budgetWarningMessage({
    sliceId: 'demo',
    spentUsd: 8,
    limitUsd: 10,
    threshold: 0.8,
  });
  assert.match(msg, /不是拦截/, '必须说清这不是拦截 —— 否则人以为被停了');
  assert.match(msg, /2\.0000/, '必须说清还剩多少额度');
  assert.match(msg, /硬闸门还在/, '必须说清硬闸门仍然有效');
});

// ══════════════════════════════════════════════════════════════════════
// ZD-069 · 准入提示改中文
// ══════════════════════════════════════════════════════════════════════

test('ZD-069：写集指向保护域时提示是中文（但保留英文短语可 grep）', async () => {
  const { evaluateWriteSet } = await import('../src/core/spec/write-set.js');
  const result = evaluateWriteSet({
    writes: ['policy/policy.yaml'],
    projectRoot: process.cwd(),
  });
  assert.ok(result.issues.length > 0, '写集指向保护域必须被拦');
  const issue = result.issues[0];
  assert.match(issue, /保护域/, '提示必须是中文');
  assert.match(issue, /protected domain/i, '英文短语保留 —— 可 grep、既有断言仍匹配');
});

test('ZD-069：英文短语仍然可被既有断言匹配（不退化）', async () => {
  const { evaluateWriteSet } = await import('../src/core/spec/write-set.js');
  const result = evaluateWriteSet({
    writes: ['policy/lock.json'],
    projectRoot: process.cwd(),
  });
  assert.match(result.issues[0], /protected domain/i);
});

// ══════════════════════════════════════════════════════════════════════
// ADR-160 开放问题 5 · 基线快照的第二副本
// ══════════════════════════════════════════════════════════════════════

test('基线快照：写进去读得回来', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zelto-baseline-snap-'));
  try {
    const artifacts = join(dir, 'artifacts');
    const res = writeBaselineSnapshot(artifacts, {
      sliceId: 'demo',
      baselineChanged: ['a.ts', 'b.ts'],
      baselineHead: 'a'.repeat(40),
      worktree: dir,
      capturedAt: '2026-12-08T00:00:00.000Z',
      version: BASELINE_SNAPSHOT_VERSION,
    });
    assert.equal(res.written, true);

    const read = readBaselineSnapshot(artifacts, 'demo');
    assert.ok(read, '写了就必须读得到');
    assert.deepEqual(read.baselineChanged, ['a.ts', 'b.ts']);
    assert.equal(read.baselineHead, 'a'.repeat(40));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('基线快照：已存在时不覆盖（第一次开工的那份才是判据）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zelto-baseline-snap-'));
  try {
    const artifacts = join(dir, 'artifacts');
    writeBaselineSnapshot(artifacts, {
      sliceId: 'demo',
      baselineChanged: ['first.ts'],
      baselineHead: null,
      worktree: null,
      capturedAt: '2026-12-08T00:00:00.000Z',
      version: BASELINE_SNAPSHOT_VERSION,
    });
    const res = writeBaselineSnapshot(artifacts, {
      sliceId: 'demo',
      baselineChanged: ['retry.ts'],
      baselineHead: null,
      worktree: null,
      capturedAt: '2026-12-08T01:00:00.000Z',
      version: BASELINE_SNAPSHOT_VERSION,
    });
    assert.equal(res.written, false, '重试重拍的基线不能覆盖开工那一份');

    const read = readBaselineSnapshot(artifacts, 'demo');
    assert.deepEqual(read?.baselineChanged, ['first.ts']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('基线快照：读不到时返回 null（不是空数组 —— 两者必须能区分）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zelto-baseline-snap-'));
  try {
    assert.equal(readBaselineSnapshot(join(dir, 'artifacts'), 'nope'), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('基线快照：损坏的文件读成 null（不猜、不用半个文件）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zelto-baseline-snap-'));
  try {
    const artifacts = join(dir, 'artifacts');
    mkdirSync(artifacts, { recursive: true });
    writeFileSync(join(artifacts, 'broken.baseline.json'), '{ 不是 JSON', 'utf-8');
    assert.equal(readBaselineSnapshot(artifacts, 'broken'), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('基线快照：版本不认识时读成 null（别拿老格式硬解）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zelto-baseline-snap-'));
  try {
    const artifacts = join(dir, 'artifacts');
    mkdirSync(artifacts, { recursive: true });
    writeFileSync(
      join(artifacts, 'old.baseline.json'),
      JSON.stringify({ sliceId: 'old', baselineChanged: [], version: 999 }),
      'utf-8',
    );
    assert.equal(readBaselineSnapshot(artifacts, 'old'), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
