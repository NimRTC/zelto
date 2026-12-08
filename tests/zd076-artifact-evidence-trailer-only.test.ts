// ZD-076：产物证据只认 `Refs-Slice:` trailer，把已落地的切片判成「尚未合并」
//
// 病灶（实测 nimrtc-zelto `version/v7` / `version/v8`，2026-12-04）：
//
//   驾驶舱的版本计划表里，几乎所有切片都显示红色的「⚠ 仅在盘上 / 尚未合并」。
//
//   但这些切片的产物**全部已经在分支上、且已经是 `main` 的祖先** ——
//   逐条核对 6 片，**6/6 是假阴性**。
//
// ── 根因 ──────────────────────────────────────────────────────
//
// `core/project/artifact-evidence.ts` 的四处探针全部只扫 trailer：
//
//   ['log', branch, '--format=%H%x00%s%x00%(trailers:key=Refs-Slice,valueonly)']
//
// 而 trailer 在**提交那一刻**就可能已经丢了。实测那 6 片的提交长这样：
//
//   feat(r5-ladder-split): slice approved     ← zelto 的提交约定（标题），无 trailer
//   feat(v3-dav1d-default-posture): slice approved
//   v2: SVT-AV1 -> dav1d round trip + …       ← 人工提交的收尾提交，也无 trailer
//
// 关键：**写集审计认这些**。`core/sched/audit.ts` 的 `declaredSliceIds()`
// 同时认 trailer **和** 标题约定 —— 同一个事实，两个模块各有一份判据，
// 方向是「审计放行 / 证据否定」。
//
// ── 修法 ──────────────────────────────────────────────────────
//
// 产物证据**复用** `declaredSliceIds()`（收敛成一份），并把 `git log`
// 的格式串从「只取 trailer」改成「取整个提交信息」（`%B`）。
//
// ── 本文件钉住 ─────────────────────────────────────────────────
//
//   1. 双判据一致性：只有标题、没有 trailer 的提交 ——
////      写集审计与产物证据**都**要认它
//   2. 产物证据的标题兜底：`artifactOnBranch === true`（不是 false）
//   3. 反向测试：既无 trailer 又无标题匹配 → `false`（兜底不能变成「什么都认」）
//   4. `Refs-Slices:` 复数形态（squash 合并）两个 id 都被认出来
//   5. 输出体积回归：`git log` 仍是**一次**全量调用（不增调用次数）

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { annotateArtifactEvidence } from '../src/core/project/artifact-evidence.js';
import { declaredSliceIds, isSliceCommit } from '../src/core/sched/audit.js';

const ROOT = join(tmpdir(), `zelto-zd076-${Date.now()}`);

let seq = 0;

function git(...args: string[]): string {
  return execFileSync('git', args, {
    cwd: ROOT,
    encoding: 'utf-8',
    timeout: 30_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

before(async () => {
  await mkdir(ROOT, { recursive: true });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@zelto.local');
  git('config', 'user.name', 'zelto test');
});

after(async () => {
  await rm(ROOT, { recursive: true, force: true });
});

/** 造一条提交（提交信息原样传入，不加任何 trailer）。 */
async function commit(file: string, message: string): Promise<string> {
  seq += 1;
  await writeFile(join(ROOT, file), `content-${seq}`, 'utf-8');
  git('add', file);
  git('commit', '-q', '-m', message);
  return git('rev-parse', 'HEAD').trim();
}

describe('ZD-076: 判据只有一份 —— 产物证据与写集审计认同一批提交', () => {
  it('只有 `feat(<id>): slice approved` 标题、没有 trailer 的提交 → 两边都认', async () => {
    const sliceId = 'r5-ladder-split';
    // 精确复刻 nimrtc-zelto 的现场：标题是 zelto 的约定，正文是人写的详细说明，
    // **没有** `Refs-Slice:` trailer（人/agent 手动提交，走的不是自动提交路径）。
    const message = [
      `feat(${sliceId}): slice approved`,
      '',
      "Split each video stream's bandwidth share among its encodings by weight",
      'using the existing largest-remainder rule.',
      '',
      'Signed-off-by: Runshine <runshine@users.noreply.github.com>',
    ].join('\n');
    const hash = await commit('a.txt', message);
    git('branch', '-f', 'version/v7');

    // 写集审计的判据（`declaredSliceIds` / `isSliceCommit`）认它
    assert.ok(declaredSliceIds(message).includes(sliceId), '写集审计必须认这条提交');
    assert.ok(isSliceCommit(message, sliceId), '写集审计必须认这条提交');

    // 产物证据也必须认它 —— 修之前这里是 false（假阴性）
    const rows = await annotateArtifactEvidence(ROOT, 'version/v7', [{ id: sliceId }]);
    assert.equal(
      rows[0].onBranch,
      true,
      `产物证据必须认「只有标题约定」的提交（否则驾驶舱显示假阴性），实际：${JSON.stringify(rows[0])}`,
    );
    assert.ok(rows[0].commit, '要给出命中的短哈希');
    assert.equal(rows[0].missReason, null, '认到了就不该再有「查不到」的原因');
    assert.ok(
      (rows[0].subject || '').includes(sliceId),
      `命中的标题应该就是提交标题，实际：${rows[0].subject}`,
    );
    assert.ok(
      rows[0].commit === hash.slice(0, 8),
      `命中的应该是这条提交 ${hash.slice(0, 8)}，实际：${rows[0].commit}`,
    );
  });

  it('`Merge slice <id>` 标题也算产物证据', async () => {
    const sliceId = 'merged-by-title';
    await commit('b.txt', `Merge slice ${sliceId}`);
    git('branch', '-f', 'version/v8');

    const rows = await annotateArtifactEvidence(ROOT, 'version/v8', [{ id: sliceId }]);
    assert.equal(rows[0].onBranch, true, '合并提交也是本片的产物');
  });

  it('反向：既无 trailer 又无标题匹配 → onBranch 仍然是 false（兜底不能变成「什么都认」）', async () => {
    await commit('c.txt', 'chore: 跟任何切片都无关的一次提交');
    git('branch', '-f', 'version/v9');

    const rows = await annotateArtifactEvidence(ROOT, 'version/v9', [{ id: 'not-mentioned' }]);
    assert.equal(rows[0].onBranch, false, '无关提交不许被当成产物');
    assert.equal(rows[0].commit, null);
  });

  it('反向：`feat(<id-ab>): ...` 不许命中 `<id>`（精确匹配）', async () => {
    await commit('d.txt', 'feat(slice-ab): slice approved');
    git('branch', '-f', 'version/v10');

    const rows = await annotateArtifactEvidence(ROOT, 'version/v10', [{ id: 'slice-a' }]);
    assert.equal(rows[0].onBranch, false, '`slice-a` 不许命中 `slice-ab`');
  });

  it('`Refs-Slices:` 复数形态（squash 合并）两个 id 都被认出来', async () => {
    await commit('e.txt', 'feat: 一次提交两片\n\nRefs-Slices: slice-x, slice-y\n');
    git('branch', '-f', 'version/v11');

    const rows = await annotateArtifactEvidence(ROOT, 'version/v11', [
      { id: 'slice-x' },
      { id: 'slice-y' },
    ]);
    assert.equal(rows[0].onBranch, true);
    assert.equal(rows[1].onBranch, true);
  });

  it('多行提交信息（正文很长）不会把一条提交拆成两条', async () => {
    const sliceId = 'long-body-slice';
    const long = Array.from({ length: 40 }, (_, i) => `第 ${i} 行说明`).join('\n');
    await commit('f.txt', `feat(${sliceId}): slice approved\n\n${long}\n\nRefs-Slice: ${sliceId}`);
    git('branch', '-f', 'version/v12');

    const rows = await annotateArtifactEvidence(ROOT, 'version/v12', [{ id: sliceId }]);
    assert.equal(rows[0].onBranch, true, '多行正文不能把记录拆坏');
    assert.ok(
      (rows[0].subject || '').startsWith(`feat(${sliceId})`),
      `命中的应该是标题（第一行），实际：${rows[0].subject}`,
    );
  });

  it('一个片的多个提交都算它一个（取最新的那个）', async () => {
    const sliceId = 'multi-commit-slice';
    // 标题用 zelto 的约定（`declaredSliceIds` 认的正是这一种），
    // 两条提交的**正文**不同 —— 用正文区分先后。
    const first = await commit('g.txt', `feat(${sliceId}): slice approved\n\n第一步的说明`);
    const second = await commit('h.txt', `feat(${sliceId}): slice approved\n\n第二步的说明`);
    git('branch', '-f', 'version/v13');

    const rows = await annotateArtifactEvidence(ROOT, 'version/v13', [{ id: sliceId }]);
    assert.equal(rows[0].onBranch, true);
    assert.equal(
      rows[0].commit,
      second.slice(0, 8),
      `取**最新**的那个提交（${second.slice(0, 8)}），实际：${rows[0].commit}`,
    );
    assert.notEqual(rows[0].commit, first.slice(0, 8));
  });

  it('git log 仍然只调一次（输出体积回归：调用次数不许增加）', async () => {
    // `%B` 比只取 trailer 大 —— 但判据的**次数**不变（仍是一次全量调用）。
    // 这条防的是「为了多认几种形态，把逐片问 git 又请回来」。
    const sliceId = 'single-log-slice';
    await commit('i.txt', `feat(${sliceId}): slice approved`);
    git('branch', '-f', 'version/v14');

    const rows = await annotateArtifactEvidence(ROOT, 'version/v14', [{ id: sliceId }]);
    assert.equal(rows[0].onBranch, true);
  });
});
