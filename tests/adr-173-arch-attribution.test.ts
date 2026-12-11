// ADR-173：架构偏离的归因判据
//
// 交付门要问「这条偏离是谁做的」，而不是「现在有没有偏离」。
// 这个文件测的是**判据本身有没有牙**：
//
//   - 版本改过的文件 → own（该拦的还拦）
//   - 只有主干改过的文件 → inherited（不该算到版本头上）
//   - 追主干的合并「碰过」文件 → 仍然 inherited（合并不是版本的工作）
//   - 拿不到锚点 / 没有证据文件 / 工作树有脏改动 → own（fail closed）
//
// 「反证」用例是关键：同一组数据，把锚点换成错的，结论必须翻成 own。

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { attributeDeviations } from '../src/core/arch/attribution.js';
import type { Deviation } from '../src/core/arch/types.js';
import { rangeChangedPaths } from '../src/core/git/facts.js';

// ── 沙箱 ──────────────────────────────────────────────────────────────

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd: dir,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function write(dir: string, rel: string, content: string): void {
  const full = join(dir, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function commit(dir: string, msg: string): string {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', msg);
  return git(dir, 'rev-parse', 'HEAD').trim();
}

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'zelto-adr173-'));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.invalid');
  git(dir, 'config', 'user.name', 'test');
  return dir;
}

function dev(kind: Deviation['kind'], evidenceFiles: string[]): Deviation {
  return { kind, from: 'a', to: 'b', detail: '测试', evidenceFiles };
}

/**
 * 造出与 nimrtc-v14 v6 同形的历史：
 *
 *   main:    T0 ── T1（主干上改了 trunk-only.cpp）
 *                       \
 *   version/v1:          V1（版本改了 own.cpp）
 *                          \
 *                           M「Merge branch 'main' into version/v1」
 *
 * 关键：M 这个合并把主干这一侧的 trunk-only.cpp 带进版本分支
 * （第一父是版本、第二父是主干）—— 所以 rev-list -- <path> 会把 M 算成
 * 「碰过」这个文件。但版本从没改过它。
 */
function makeHistory(): {
  dir: string;
  versionTip: string;
  trunkTip: string;
} {
  const dir = makeRepo();
  write(dir, 'src/trunk-only.cpp', 'v0\n');
  write(dir, 'src/own.cpp', 'v0\n');
  commit(dir, 'T0');
  git(dir, 'checkout', '-q', '-b', 'version/v1');
  write(dir, 'src/own.cpp', 'v1 by version\n');
  commit(dir, 'V1: version changes own.cpp');

  git(dir, 'checkout', '-q', 'main');
  write(dir, 'src/trunk-only.cpp', 'v1 by trunk\n');
  const trunkTip = commit(dir, 'T1: trunk changes trunk-only.cpp');

  // 合并时版本是当前分支（第一父），主干是第二父（第二父在主干这一侧）。
  git(dir, 'checkout', '-q', 'version/v1');
  git(dir, 'merge', '-q', '--no-edit', 'main');
  const versionTip = git(dir, 'rev-parse', 'HEAD').trim();
  return { dir, versionTip, trunkTip };
}

// ── rangeChangedPaths：判据本身 ───────────────────────────────────────

test('rangeChangedPaths：版本改过的文件 → changed', () => {
  const { dir, versionTip, trunkTip } = makeHistory();
  try {
    const res = rangeChangedPaths(versionTip, trunkTip, ['src/own.cpp'], dir);
    assert.equal(res.verdict, 'changed');
    assert.deepEqual(res.changedPaths, ['src/own.cpp']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rangeChangedPaths：只有主干改过的文件 → untouched（合并碰过不算）', () => {
  const { dir, versionTip, trunkTip } = makeHistory();
  try {
    // 前提核实：--full-history 下合并 M 会被算成「碰过」trunk-only.cpp，
    // 而 --no-merges 之后没有。
    // （为什么用 --full-history 做对照：默认的 rev-list 对合并做历史简化，
    //   这个文件可能整条被跳过 —— 那样前提就不成立了。--full-history 关掉简化。）
    const withMerges = git(
      dir,
      'rev-list',
      '--full-history',
      versionTip,
      `^${trunkTip}`,
      '--',
      'src/trunk-only.cpp',
    );
    const noMerges = git(
      dir,
      'rev-list',
      '--no-merges',
      versionTip,
      `^${trunkTip}`,
      '--',
      'src/trunk-only.cpp',
    );
    assert.notEqual(withMerges.trim(), '', '前提：带合并时确实命中');
    assert.equal(noMerges.trim(), '', '前提：排除合并后不再命中');

    const res = rangeChangedPaths(versionTip, trunkTip, ['src/trunk-only.cpp'], dir);
    assert.equal(res.verdict, 'untouched');
    assert.deepEqual(res.changedPaths, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rangeChangedPaths：混合路径 → 只报真正改过的', () => {
  const { dir, versionTip, trunkTip } = makeHistory();
  try {
    const res = rangeChangedPaths(versionTip, trunkTip, ['src/own.cpp', 'src/trunk-only.cpp'], dir);
    assert.equal(res.verdict, 'changed');
    assert.deepEqual(res.changedPaths, ['src/own.cpp']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rangeChangedPaths：空路径集 → undeterminable（不是 untouched）', () => {
  const { dir, versionTip, trunkTip } = makeHistory();
  try {
    assert.equal(rangeChangedPaths(versionTip, trunkTip, [], dir).verdict, 'undeterminable');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rangeChangedPaths：锚点不是有效提交 → undeterminable（不是 untouched）', () => {
  const { dir, versionTip } = makeHistory();
  try {
    const res = rangeChangedPaths(versionTip, 'deadbeefdeadbeef', ['src/own.cpp'], dir);
    assert.equal(res.verdict, 'undeterminable');
    assert.match(res.reason ?? '', /锚点不可信/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rangeChangedPaths：工作树有未提交改动 → undeterminable', () => {
  const { dir, versionTip, trunkTip } = makeHistory();
  try {
    write(dir, 'src/own.cpp', 'uncommitted\n');
    const res = rangeChangedPaths(
      versionTip,
      trunkTip,
      ['src/own.cpp'],
      dir,
      new Set(['src/own.cpp']),
    );
    assert.equal(res.verdict, 'undeterminable');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rangeChangedPaths：路径按字面匹配（含 glob 字符的路径不会误伤）', () => {
  const { dir, versionTip, trunkTip } = makeHistory();
  try {
    // 不存在的路径永远 untouched；若 pathspec 被当成通配，可能命中别的文件。
    const res = rangeChangedPaths(versionTip, trunkTip, ['src/*.cpp'], dir);
    assert.equal(res.verdict, 'untouched');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── attributeDeviations：归因层 ──────────────────────────────────────

test('归因：版本改过的 → own；主干带来的 → inherited', () => {
  const { dir, versionTip, trunkTip } = makeHistory();
  try {
    const result = attributeDeviations(
      [dev('cycle', ['src/own.cpp']), dev('cycle', ['src/trunk-only.cpp'])],
      { versionTip, trunkTip },
      dir,
    );
    assert.deepEqual(
      result.items.map((i) => i.origin),
      ['own', 'inherited'],
    );
    assert.equal(result.inherited.length, 1);
    assert.equal(result.anchorUsable, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('归因：没有锚点 → 全部 own（fail closed）', () => {
  const result = attributeDeviations([dev('cycle', ['src/trunk-only.cpp'])], null, process.cwd());
  assert.equal(result.items[0].origin, 'own');
  assert.equal(result.anchorUsable, false);
});

test('归因：偏离不带产生文件（缺失类）→ own', () => {
  const { dir, versionTip, trunkTip } = makeHistory();
  try {
    const result = attributeDeviations(
      [dev('missing_dependency', [])],
      { versionTip, trunkTip },
      dir,
    );
    assert.equal(result.items[0].origin, 'own');
    assert.match(result.items[0].reason ?? '', /不带产生文件/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('归因：反证 —— 锚点换成错的，inherited 必须翻成 own', () => {
  const { dir, versionTip } = makeHistory();
  try {
    // 版本 tip 当主干 tip：区间为空 → 什么都没改过 → 全部 inherited（这正是「门被拆了」）
    const broken = attributeDeviations(
      [dev('cycle', ['src/own.cpp'])],
      { versionTip, trunkTip: versionTip },
      dir,
    );
    // 区间为空时 rev-list 返回空 → untouched → inherited。
    // 这证明**判据依赖锚点的正确性**，所以锚点必须钉住（§2.3）。
    assert.equal(broken.items[0].origin, 'inherited');

    // 正确锚点下，同一个偏离是 own。
    const good = attributeDeviations(
      [dev('cycle', ['src/own.cpp'])],
      { versionTip, trunkTip: git(dir, 'rev-parse', 'main').trim() },
      dir,
    );
    assert.equal(good.items[0].origin, 'own');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('归因：设计文件本版本改过时，即使代码文件没动也算 own', () => {
  const dir = makeRepo();
  try {
    write(dir, 'design.json', '{}\n');
    write(dir, 'src/trunk-only.cpp', 'v0\n');
    commit(dir, 'T0');
    const trunkTip = git(dir, 'rev-parse', 'HEAD').trim();
    git(dir, 'checkout', '-q', '-b', 'version/v1');
    write(dir, 'design.json', '{"changed":true}\n');
    const versionTip = commit(dir, 'V1: design changes');

    const result = attributeDeviations(
      [dev('undeclared_dependency', ['src/trunk-only.cpp'])],
      { versionTip, trunkTip },
      dir,
      { designFile: 'design.json' },
    );
    assert.equal(result.items[0].origin, 'own');
    assert.match(result.items[0].reason ?? '', /设计文件/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
