// 产物证据的「查不到原因」—— **判定收口到一份**（2026-12-08）
//
// ── 这在修什么 ────────────────────────────────────────────────────────────
//
// ADR-126 的 Fix 2 把一个扁平的 `false` 拆成三种可行动的事实：
// `not-merged-yet` / `branch-missing` / `misplaced`。
//
// 但这套判据此前有**两份实现**：
//
// | 位置 | 形状 |
// |---|---|
// | `core/project/artifact-evidence.ts` 的 `missReasonFor` | `(branchPresent, onAncestors)` |
// | `adapters/web/api.ts` 的 `artifactMissReasonFor` | `({artifactOnBranch, artifactOnAncestor, branchPresent, ancKnown})` |
//
// 两份**判据漂移** —— 对 `{artifactOnBranch: null, branchPresent: false}`：
//
//   core → 先判 `branchPresent === false` → `branch-missing`
//   web  → 先判 `artifactOnBranch === null` → `unknown`
//
// 同一个仓库、同一个切片、同一时刻，**两个界面给出两个不同的结论**。
// ADR-126 的纪律「拿不到证据说『未知』，不说『没有』」没错，
// **错的是它有两份副本**，各解释一次。
//
// 本文件钉住：
//   1. 判定**只有一份**（`core` 的 `artifactMissReason`），Web 不再自己判；
//   2. `misplaced` 真的**能产出**了（此前是死分支 —— 类型里有、前端有、
//      但**没有任何一条代码路径**能产生它）；
//   3. `misplaced` 只在**别的版本分支/主干**上找 —— 不含 `slice/*`
//      （切片分支上有产物 = 还没合并，是正常形态，不是错位）。

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import {
  type ArtifactEvidenceProbe,
  annotateArtifactEvidence,
  annotateArtifactEvidenceSync,
  artifactMissReason,
} from '../src/core/project/artifact-evidence.js';

const ROOT = join(tmpdir(), `zelto-artifact-miss-${Date.now()}`);

function git(...args: string[]): string {
  return execFileSync('git', args, {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

let commitSeq = 0;

before(async () => {
  await mkdir(ROOT, { recursive: true });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
});

after(async () => {
  await rm(ROOT, { recursive: true, force: true });
});

/** 造一个带 Refs-Slice trailer 的提交。 */
async function commitWithSlice(file: string, content: string, sliceId: string, message: string) {
  commitSeq += 1;
  await writeFile(join(ROOT, file), `${content}#${Date.now()}-${commitSeq}`, 'utf-8');
  git('add', file);
  git('commit', '-q', '-m', `${message}\n\nRefs-Slice: ${sliceId}\n`);
}

describe('artifactMissReason：判定只有一份', () => {
  it('有产物 → null（不是「查不到」这回事）', () => {
    assert.equal(
      artifactMissReason({
        artifactOnBranch: true,
        artifactOnAncestor: false,
        branchPresent: true,
        ancKnown: true,
      }),
      null,
    );
  });

  it('在祖先分支上 → null（随祖先并入是正常形态）', () => {
    assert.equal(
      artifactMissReason({
        artifactOnBranch: false,
        artifactOnAncestor: true,
        branchPresent: true,
        ancKnown: true,
      }),
      null,
    );
  });

  it('所属版本分支不存在 → branch-missing（**优先于**「拿不到证据」）', () => {
    // 这就是两份实现分叉的那一例 ——
    // core 旧版排前面判 branch-missing，web 旧版排后面判 unknown。
    assert.equal(
      artifactMissReason({
        artifactOnBranch: null,
        artifactOnAncestor: null,
        branchPresent: false,
        ancKnown: false,
      }),
      'branch-missing',
    );
  });

  it('祖先证据拿不到 → unknown（连祖先都查不了）', () => {
    assert.equal(
      artifactMissReason({
        artifactOnBranch: false,
        artifactOnAncestor: false,
        branchPresent: true,
        ancKnown: false,
      }),
      'unknown',
    );
  });

  it('分支存不存在都不知道 → unknown（不敢断言「还没合并」）', () => {
    assert.equal(
      artifactMissReason({
        artifactOnBranch: false,
        artifactOnAncestor: false,
        branchPresent: null,
        ancKnown: true,
      }),
      'unknown',
    );
  });

  it('产物在别的分支上 → misplaced（归属错位，要查）', () => {
    assert.equal(
      artifactMissReason({
        artifactOnBranch: false,
        artifactOnAncestor: false,
        branchPresent: true,
        ancKnown: true,
        onOtherBranch: true,
      }),
      'misplaced',
    );
  });

  it('别的分支**查了但查不到** → unknown（不敢断言「还没合并」）', () => {
    assert.equal(
      artifactMissReason({
        artifactOnBranch: false,
        artifactOnAncestor: false,
        branchPresent: true,
        ancKnown: true,
        onOtherBranch: null,
      }),
      'unknown',
    );
  });

  it('别的分支**压根没查**（undefined）→ not-merged-yet（能力缺失 ≠ 证据缺失）', () => {
    // 这一条是刻意的：没实现这一项探针的调用方不该被降级成 unknown ——
    // 那是「这项没查」，不是「查了拿不到证据」。
    assert.equal(
      artifactMissReason({
        artifactOnBranch: false,
        artifactOnAncestor: false,
        branchPresent: true,
        ancKnown: true,
        onOtherBranch: undefined,
      }),
      'not-merged-yet',
    );
  });

  it('别的分支上也没有 → not-merged-yet（还没合并，正常推进）', () => {
    assert.equal(
      artifactMissReason({
        artifactOnBranch: false,
        artifactOnAncestor: false,
        branchPresent: true,
        ancKnown: true,
        onOtherBranch: false,
      }),
      'not-merged-yet',
    );
  });
});

describe('misplaced：真的能产出（此前是死分支）', () => {
  it('产物在别的版本分支上 → misplaced', async () => {
    // 先切出版本分支 v1（基线），**再**把产物合到 version/v2 ——
    // 这样产物才真的不在 v1 上（在 v2 上，而 v2 不是 v1 的祖先）。
    await commitWithSlice('m0.txt', 'm0', 'slice-base', 'feat(slice-base): v1 基线');
    git('branch', '-f', 'version/v1');
    await commitWithSlice('m1.txt', 'm1', 'slice-misplaced', 'feat(slice-misplaced): 合错版本');
    git('branch', '-f', 'version/v2');

    const rows = await annotateArtifactEvidence(ROOT, 'version/v1', [{ id: 'slice-misplaced' }]);
    assert.equal(rows[0].onBranch, false, '所属分支查不到就说查不到 —— 不替它改归属');
    assert.equal(rows[0].ancestorOnBranch, false);
    assert.equal(
      rows[0].missReason,
      'misplaced',
      `产物明明在 version/v2 上，却没报 misplaced —— 实际：${rows[0].missReason}`,
    );
  });

  it('产物在切片分支上（还没合并）→ **不是** misplaced（正常推进）', async () => {
    // 这是「别把常态说成病」的防线：切片分支上有产物 = 还没合并。
    //
    // 拓扑要小心：提交后**回退主干**，让那个提交只留在 slice/* 分支上 ——
    // 否则它在 main 上，就会被当成「合到主干了」。
    await commitWithSlice('s1.txt', 's1', 'slice-pending', 'feat(slice-pending): 在切片分支上');
    git('branch', '-f', 'slice/slice-pending');
    git('reset', '-q', '--hard', 'HEAD~1');
    await commitWithSlice('s0.txt', 's0', 'slice-base2', 'feat(slice-base2): 基线');
    git('branch', '-f', 'version/v1');

    const rows = await annotateArtifactEvidence(ROOT, 'version/v1', [{ id: 'slice-pending' }]);
    assert.equal(rows[0].missReason, 'not-merged-yet', `实际：${rows[0].missReason}`);
  });

  it('产物在**祖先**版本分支上 → 不是 misplaced（那是正常形态）', async () => {
    await commitWithSlice('a1.txt', 'a1', 'slice-in-v1', 'feat: v1 的片');
    git('branch', '-f', 'version/v1');
    await commitWithSlice('a2.txt', 'a2', 'slice-in-v2', 'feat: v2 的片');
    git('branch', '-f', 'version/v2');

    const [row] = await annotateArtifactEvidence(ROOT, 'version/v2', [{ id: 'slice-in-v1' }]);
    assert.equal(row.ancestorOnBranch, true);
    assert.equal(row.missReason, null);
  });

  it('产物在主干上 → misplaced（合到主干了，不是所属版本分支）', async () => {
    // 先切出版本分支 v1，产物之后才上主干 —— 这样产物不在 v1 上，
    // 而主干又不是 v1 的祖先（main 在 v1 之后继续走了）。
    await commitWithSlice('t0.txt', 't0', 'slice-v1-base', 'feat: v1 基线');
    git('branch', '-f', 'version/v1');
    await commitWithSlice('t1.txt', 't1', 'slice-on-main', 'feat(slice-on-main): 直接合到主干');

    const rows = await annotateArtifactEvidence(ROOT, 'version/v1', [{ id: 'slice-on-main' }]);
    assert.equal(rows[0].missReason, 'misplaced', `实际：${rows[0].missReason}`);
  });
});

describe('探针契约：可选探针缺席时的行为', () => {
  it('探针没实现 findSliceCommitsOnOtherBranches → 仍是 not-merged-yet（不降级成 unknown）', async () => {
    const probe: ArtifactEvidenceProbe = {
      async findSliceCommits() {
        return new Map();
      },
      async findSliceCommitsOnAncestors() {
        return new Map();
      },
      async branchExists() {
        return true;
      },
    };
    const rows = await annotateArtifactEvidence('/repo', 'version/v1', [{ id: 's1' }], probe);
    assert.equal(rows[0].missReason, 'not-merged-yet');
  });

  it('探针「查了但拿不到」→ unknown', async () => {
    const probe: ArtifactEvidenceProbe = {
      async findSliceCommits() {
        return new Map();
      },
      async findSliceCommitsOnAncestors() {
        return new Map();
      },
      async branchExists() {
        return true;
      },
      async findSliceCommitsOnOtherBranches() {
        return null;
      },
    };
    const rows = await annotateArtifactEvidence('/repo', 'version/v1', [{ id: 's1' }], probe);
    assert.equal(rows[0].missReason, 'unknown');
  });
});

describe('同步版：与异步版同一口径', () => {
  it('同步版给出的原因与异步版一致', () => {
    const rows = annotateArtifactEvidenceSync(
      [{ id: 's1' }],
      new Map(),
      new Map(),
      true,
      new Set(),
    );
    assert.equal(rows[0].missReason, 'not-merged-yet');

    const rows2 = annotateArtifactEvidenceSync(
      [{ id: 's1' }],
      new Map(),
      new Map(),
      true,
      new Set(['s1']),
    );
    assert.equal(rows2[0].missReason, 'misplaced');

    const rows3 = annotateArtifactEvidenceSync([{ id: 's1' }], new Map(), new Map(), false);
    assert.equal(rows3[0].missReason, 'branch-missing');
  });
});
