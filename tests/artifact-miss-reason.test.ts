// 产物证据的「查不到原因」（Fix 2）—— 回归测试
//
// ── 这在修什么 ────────────────────────────────────────────────────────────
//
// 驾驶舱上三片 v8 切片的产物证据一律显示「⚠ 分支上查不到」。
// 但这三个「查不到」是**三种不同的事**，扁平成一个 false 就把人引向
// 错误的行动：
//
// | 原因 | 事实 | 人该做什么 |
// |---|---|---|
// | `not-merged-yet` | 还没合并，产物确实不在分支上 | **什么都不用做** |
// | `branch-missing` | 所属版本分支根本不存在 | 要**先建分支** |
// | `misplaced` | 产物在别的分支上（归属错位） | 要**查归属** |
//
// 把常态报成告警，会让人以为出了问题；把真病混在常态里，就一直没人管。
//
// ── 判据没变 ──────────────────────────────────────────────────────────────
//
// 产物证据仍然是「该切片 id 有没有以 `Refs-Slice:` trailer 出现在
// 所属分支的历史里」。这个修复**只加一个「为什么没查到」的判据**，
// 不改「有没有查到」这个判据本身。

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  type ArtifactEvidenceProbe,
  annotateArtifactEvidence,
  annotateArtifactEvidenceSync,
} from '../src/core/project/artifact-evidence.js';

/** 一个可控的假探针 —— 只回答调用方问的问题。 */
function probeWith(input: {
  own: Map<string, { hash: string; subject: string }> | null;
  anc?: Map<string, { hash: string; subject: string }> | null;
  branchExists?: boolean | null;
}): ArtifactEvidenceProbe {
  return {
    async findSliceCommits() {
      return input.own;
    },
    async findSliceCommitsOnAncestors() {
      return input.anc === undefined ? new Map() : input.anc;
    },
    async branchExists() {
      return input.branchExists === undefined ? null : input.branchExists;
    },
  };
}

describe('产物证据：查不到时说清原因（Fix 2）', () => {
  it('有产物时，missReason 为 null', async () => {
    const own = new Map([['s1', { hash: 'abc12345', subject: 'feat: s1' }]]);
    const rows = await annotateArtifactEvidence(
      '/repo',
      'version/v1',
      [{ id: 's1' }],
      probeWith({ own }),
    );
    assert.equal(rows[0].onBranch, true);
    assert.equal(rows[0].missReason, null);
  });

  it('分支在、这一片还没合并 → not-merged-yet（正常推进，不用管）', async () => {
    const rows = await annotateArtifactEvidence(
      '/repo',
      'version/v1',
      [{ id: 's1' }],
      probeWith({ own: new Map(), anc: new Map(), branchExists: true }),
    );
    assert.equal(rows[0].onBranch, false);
    assert.equal(rows[0].missReason, 'not-merged-yet');
  });

  it('所属版本分支不存在 → branch-missing（要先建分支）', async () => {
    const rows = await annotateArtifactEvidence(
      '/repo',
      'version/v9',
      [{ id: 's1' }],
      probeWith({ own: new Map(), anc: new Map(), branchExists: false }),
    );
    assert.equal(rows[0].onBranch, false);
    assert.equal(rows[0].missReason, 'branch-missing');
  });

  it('产物在祖先分支上 → missReason 为 null（那是「随祖先并入」，不是「查不到」）', async () => {
    const anc = new Map([['s1', { hash: 'def67890', subject: 'feat: s1' }]]);
    const rows = await annotateArtifactEvidence(
      '/repo',
      'version/v2',
      [{ id: 's1' }],
      probeWith({ own: new Map(), anc, branchExists: true }),
    );
    assert.equal(rows[0].onBranch, false);
    assert.equal(rows[0].ancestorOnBranch, true);
    assert.equal(rows[0].missReason, null);
  });

  it('拿不到证据 → unknown（说「未知」，不说「没有」）', async () => {
    const rows = await annotateArtifactEvidence(
      '/repo',
      'version/v1',
      [{ id: 's1' }],
      probeWith({ own: null, anc: null, branchExists: null }),
    );
    assert.equal(rows[0].onBranch, null);
    assert.equal(rows[0].missReason, 'unknown');
  });

  it('分支在但祖先证据拿不到 → unknown（连祖先都查不了，不知道）', async () => {
    const rows = await annotateArtifactEvidence(
      '/repo',
      'version/v1',
      [{ id: 's1' }],
      probeWith({ own: new Map(), anc: null, branchExists: true }),
    );
    assert.equal(rows[0].onBranch, false);
    assert.equal(rows[0].missReason, 'unknown');
  });

  it('探针没实现 branchExists 时 → 退回 unknown（不猜）', async () => {
    const probe: ArtifactEvidenceProbe = {
      async findSliceCommits() {
        return new Map();
      },
      async findSliceCommitsOnAncestors() {
        return new Map();
      },
    };
    const rows = await annotateArtifactEvidence('/repo', 'version/v1', [{ id: 's1' }], probe);
    assert.equal(rows[0].missReason, 'unknown');
  });

  it('同步版给出同样的原因（CLI 与 Web 同一口径）', () => {
    const rows = annotateArtifactEvidenceSync([{ id: 's1' }], new Map(), new Map(), false);
    assert.equal(rows[0].missReason, 'branch-missing');

    const rows2 = annotateArtifactEvidenceSync([{ id: 's1' }], new Map(), new Map(), true);
    assert.equal(rows2[0].missReason, 'not-merged-yet');

    const rows3 = annotateArtifactEvidenceSync([{ id: 's1' }], null);
    assert.equal(rows3[0].missReason, 'unknown');
  });

  it('一批切片里原因可以各不相同（不是整批一个结论）', async () => {
    const own = new Map([['hit', { hash: 'aaa11111', subject: 'feat: hit' }]]);
    const anc = new Map([['anc', { hash: 'bbb22222', subject: 'feat: anc' }]]);
    const rows = await annotateArtifactEvidence(
      '/repo',
      'version/v1',
      [{ id: 'hit' }, { id: 'anc' }, { id: 'pending' }],
      probeWith({ own, anc, branchExists: true }),
    );
    assert.equal(rows[0].missReason, null); // hit
    assert.equal(rows[1].missReason, null); // anc（在祖先上）
    assert.equal(rows[2].missReason, 'not-merged-yet'); // pending
  });
});
