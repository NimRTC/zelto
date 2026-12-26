// ADR-187 D6 / C1 回归：崩溃后重跑不得被误判为「今日已完成」
// 以及本次 Review 收口的三个 P3：清单路径可配置且缺失显式标注、路径越界按解析后判、
// approve 不再误杀合法名字里的 `..`。

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  type ApprovedEntry,
  approveCandidate,
  type DailyProgress,
  isDailyComplete,
  isSpecPathInsideRoot,
  planDaily,
  readDailyProgress,
  scanEvolveCandidates,
} from '../src/core/evolve/index.js';

function entry(id: string, specHash = 'sha256:aaa'): ApprovedEntry {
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

function progress(date: string, ids: string[], status: DailyProgress['status']): DailyProgress {
  return {
    date,
    status,
    planned: ids,
    slices: Object.fromEntries(ids.map((id) => [id, { id, specHash: 'sha256:aaa', steps: [] }])),
    skipped: [],
    signRequested: 0,
    gateFailed: 0,
  };
}

describe('ADR-187 D6 崩溃恢复：当日完成判据', () => {
  it('status=finished 但切片没走到 sign_requested → 不算完成（旧实现的误判点）', () => {
    const p = progress('20261226', ['s1', 's2'], 'finished');
    p.slices.s1.steps = ['create', 'check', 'freeze', 'run', 'gate', 'sign_requested'];
    p.slices.s2.steps = ['create', 'check'];
    assert.equal(isDailyComplete(p), false, '半截进度必须继续跑');
  });

  it('status=not_implemented（执行中崩溃的中间态）→ 不算完成', () => {
    const p = progress('20261226', ['s1'], 'not_implemented');
    assert.equal(isDailyComplete(p), false);
  });

  it('status=finished 且每个计划切片都停在 sign_requested → 幂等短路', () => {
    const p = progress('20261226', ['s1', 's2'], 'finished');
    const steps: DailyProgress['slices'][string]['steps'] = [
      'create',
      'check',
      'freeze',
      'run',
      'gate',
      'sign_requested',
    ];
    p.slices.s1.steps = [...steps];
    p.slices.s2.steps = [...steps];
    assert.equal(isDailyComplete(p), true);
  });

  it('没有进度文件 → 不算完成', () => {
    assert.equal(isDailyComplete(null), false);
  });

  it('盘上遗留的 finished 半截文件被读出后判定为未完成，且规划继续推进未完成切片', () => {
    const base = mkdtempSync(join(tmpdir(), 'zelto-resume-'));
    try {
      const file = join(base, 'daily-20261226.json');
      // 模拟旧实现在执行前就写 finished、随后崩溃留下的文件
      const crashed = progress('20261226', ['s1', 's2'], 'finished');
      crashed.slices.s1.steps = ['create', 'check', 'freeze', 'run', 'gate', 'sign_requested'];
      crashed.slices.s2.steps = ['create'];
      writeFileSync(file, `${JSON.stringify(crashed, null, 2)}\n`, 'utf-8');

      const loaded = readDailyProgress(file);
      assert.equal(loaded?.status, 'finished');
      assert.equal(isDailyComplete(loaded), false, '磁盘上的 finished 不足以证明跑完');

      const plan = planDaily('20261226', [entry('s1'), entry('s2')], [], loaded, {
        s1: { state: 'completed' },
        s2: { state: 'draft' },
      });
      assert.equal(plan.items[0].nextStep, 'done', '已停 sign.requested 的不重复推进');
      assert.equal(plan.items[1].nextStep, 'check', '半截切片从文件状态继续');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('ADR-187 approved：规格路径越界按解析结果判定', () => {
  const root = '/tmp/zelto-fixture-root';

  it('仓库内相对路径放行（含合法名字里的 ..）', () => {
    assert.equal(isSpecPathInsideRoot(root, 'specs/slices/s1.md'), true);
    assert.equal(isSpecPathInsideRoot(root, 'specs/../specs/slices/s1.md'), true);
    assert.equal(isSpecPathInsideRoot(root, 'specs/foo..bar.md'), true);
  });

  it('越出仓库根的路径拒绝', () => {
    assert.equal(isSpecPathInsideRoot(root, '../outside.md'), false);
    assert.equal(isSpecPathInsideRoot(root, 'specs/../../outside.md'), false);
    assert.equal(isSpecPathInsideRoot(root, '/etc/passwd'), false);
    assert.equal(isSpecPathInsideRoot(root, ''), false);
  });

  it('approveCandidate 对越界路径拒绝、对 foo..bar 这类合法名字不误杀', () => {
    const base = mkdtempSync(join(tmpdir(), 'zelto-approve-'));
    try {
      const repo = join(base, 'repo');
      const evolveDir = join(repo, '.zelto', 'evolve');
      mkdirSync(join(repo, 'specs'), { recursive: true });
      writeFileSync(join(repo, 'specs', 'foo..bar.md'), '# Slice: foo..bar\n', 'utf-8');
      writeFileSync(join(base, 'outside.md'), '# outside\n', 'utf-8');

      const traversal = approveCandidate({
        repoRoot: repo,
        evolveDir,
        id: 'bad',
        specPath: '../outside.md',
        specHash: 'sha256:whatever',
        writes: [],
        approvedBy: 'owner-cli',
        via: 'cli',
      });
      assert.equal(traversal.ok, false);
      assert.match(traversal.ok === false ? traversal.reason : '', /越出仓库根/);

      const legit = approveCandidate({
        repoRoot: repo,
        evolveDir,
        id: 'ok',
        specPath: 'specs/foo..bar.md',
        specHash: 'sha256:mismatch',
        writes: [],
        approvedBy: 'owner-cli',
        via: 'cli',
      });
      // 名字合法 → 越过路径校验，进入哈希比对（此处故意给错哈希）
      assert.equal(legit.ok, false);
      assert.equal(legit.ok === false && /越出仓库根/.test(legit.reason), false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('ADR-187 scan：纸面清单缺失显式标注', () => {
  it('缺失清单登记 present=false，且不影响 backlogDigest 的确定性', () => {
    const base = mkdtempSync(join(tmpdir(), 'zelto-scan-'));
    try {
      const repo = join(base, 'repo');
      mkdirSync(repo, { recursive: true });
      const present = join(repo, 'docs', 'checklist.md');
      mkdirSync(join(repo, 'docs'), { recursive: true });
      writeFileSync(present, '- [ ] 补一条韧性测试\n- [ ] 收口 P2\n', 'utf-8');
      const missing = join(repo, 'zelto-review', 'orbit-对照-该抄清单.md');

      const withMissing = scanEvolveCandidates({
        repoRoot: repo,
        eventsDir: join(repo, '.zelto', 'events'),
        checklistPaths: [present, missing],
      });
      assert.equal(withMissing.checklists.length, 2);
      assert.deepEqual(withMissing.checklists[0], {
        path: present,
        present: true,
        candidates: 2,
      });
      assert.deepEqual(withMissing.checklists[1], {
        path: missing,
        present: false,
        candidates: 0,
      });

      const withoutMissing = scanEvolveCandidates({
        repoRoot: repo,
        eventsDir: join(repo, '.zelto', 'events'),
        checklistPaths: [present],
      });
      assert.equal(
        withMissing.backlogDigest,
        withoutMissing.backlogDigest,
        '缺失清单不产生候选，digest 只由候选项决定',
      );
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
