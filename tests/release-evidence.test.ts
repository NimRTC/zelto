// 发布证据的纯计算部分（core/release）
//
// 这组用例守的是「证据真的有判别力」：
// 同一份输出必须得到同一 digest（可比），任何一处变化都必须改变 digest（不可糊弄）。
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  type ArtifactFile,
  digestArtifacts,
  digestRuns,
  digestStage,
  digestStages,
  type ReleaseEvidence,
  type StageRun,
  sha256Hex,
  verifyReleaseEvidence,
  withEvidence,
} from '../src/core/release/index.js';

const run = (key: string, status = 0, stdout = 'ok\n', stderr = ''): StageRun => ({
  key,
  status,
  stdout,
  stderr,
});

describe('release evidence — sha256Hex', () => {
  it('空串与已知向量', () => {
    assert.equal(sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    assert.equal(
      sha256Hex('abc'),
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('同样的输入永远同一个摘要', () => {
    assert.equal(sha256Hex('zelto'), sha256Hex('zelto'));
  });
});

describe('release evidence — 段落摘要', () => {
  it('status 变了 → 总摘要变（成败本身就是证据，不只是输出）', () => {
    const pass = digestStage(run('gate', 0, 'same output\n'));
    const fail = digestStage(run('gate', 1, 'same output\n'));
    // 输出一字不差 → outputHash 相同
    assert.equal(pass.outputHash, fail.outputHash);
    // 但成败不同 → 总摘要有判别力
    assert.notEqual(digestStages([pass]), digestStages([fail]));
  });

  it('输出变了 → 摘要变', () => {
    const a = digestStage(run('gate', 0, 'v1\n'));
    const b = digestStage(run('gate', 0, 'v2\n'));
    assert.notEqual(a.outputHash, b.outputHash);
  });

  it('stderr 与 stdout 分开记（同一段话出现在哪一路都算不同证据）', () => {
    const a = digestStage(run('gate', 0, 'msg\n', ''));
    const b = digestStage(run('gate', 0, '', 'msg\n'));
    assert.notEqual(a.outputHash, b.outputHash);
  });

  it('outputBytes 记的是 UTF-8 字节数，不是字符数', () => {
    const s = digestStage(run('gate', 0, '中文\n'));
    assert.equal(s.outputBytes, Buffer.byteLength('中文\n\n---stderr---\n', 'utf-8'));
  });
});

describe('release evidence — 总摘要', () => {
  it('与收集顺序无关（排序后再算）', () => {
    const a = digestStage(run('a', 0, 'A'));
    const b = digestStage(run('b', 0, 'B'));
    assert.equal(digestStages([a, b]), digestStages([b, a]));
  });

  it('少一段 → 摘要变（不能靠「删掉失败的那段」蒙混）', () => {
    const a = digestStage(run('a'));
    const b = digestStage(run('b'));
    assert.notEqual(digestStages([a, b]), digestStages([a]));
  });

  it('digestRuns 与 digestStages(各段摘要) 一致', () => {
    const runs = [run('x', 0, '1'), run('y', 1, '2', 'err')];
    const { digest, stages } = digestRuns(runs);
    assert.equal(digest, digestStages(stages));
    assert.equal(stages.length, 2);
  });

  it('同一组输入两次跑得到同一结论（确定性）', () => {
    const runs = [run('a', 0, 'out'), run('b', 0, 'out2')];
    assert.equal(digestRuns(runs).digest, digestRuns(runs).digest);
  });
});

describe('release evidence — 产物清单哈希', () => {
  const f = (path: string, content: string): ArtifactFile => ({
    path,
    content: Buffer.from(content, 'utf-8'),
  });

  it('与文件顺序无关', () => {
    const a = digestArtifacts([f('dist/a.js', 'A'), f('dist/b.js', 'B')]);
    const b = digestArtifacts([f('dist/b.js', 'B'), f('dist/a.js', 'A')]);
    assert.equal(a.digest, b.digest);
    assert.equal(a.files, 2);
  });

  it('内容变了 → 摘要变', () => {
    const a = digestArtifacts([f('dist/a.js', 'A')]);
    const b = digestArtifacts([f('dist/a.js', 'B')]);
    assert.notEqual(a.digest, b.digest);
  });

  it('路径变了 → 摘要变（不能靠改名换位置）', () => {
    const a = digestArtifacts([f('dist/a.js', 'A')]);
    const b = digestArtifacts([f('dist/b.js', 'A')]);
    assert.notEqual(a.digest, b.digest);
  });

  it('反斜杠路径与正斜杠等价（Windows 与 POSIX 清单可对照）', () => {
    const a = digestArtifacts([f('dist\\a.js', 'A')]);
    const b = digestArtifacts([f('dist/a.js', 'A')]);
    assert.equal(a.digest, b.digest);
  });

  it('空产物集也有确定的摘要', () => {
    const empty = digestArtifacts([]);
    assert.equal(empty.files, 0);
    assert.equal(empty.digest, sha256Hex(''));
  });
});

describe('release evidence — 并入发布清单', () => {
  const evidence: ReleaseEvidence = {
    commit: 'abc123',
    tree: 'def456',
    clean: true,
    digest: 'd1',
    stages: [],
    recordedAt: '2026-12-17T00:00:00.000Z',
  };

  it('保留原有字段并加上 evidence', () => {
    const status = { published: true, npmVersion: '0.8.0' };
    const merged = withEvidence(status, evidence);
    assert.equal(merged.published, true);
    assert.equal(merged.npmVersion, '0.8.0');
    assert.deepEqual(merged.evidence, evidence);
  });

  it('不改入参（纯函数）', () => {
    const status: Record<string, unknown> = { published: true };
    withEvidence(status, evidence);
    assert.deepEqual(status, { published: true });
  });

  it('覆盖旧的 evidence（清单是当前状态，历史在 git 里）', () => {
    const old = withEvidence({}, { ...evidence, digest: 'old' });
    const next = withEvidence(old, evidence);
    assert.equal(next.evidence.digest, 'd1');
  });
});

// ── 校验：证据管不管得住发布 ────────────────────────────────────────────
//
// 这组守的是「证据不是摆设」：生成得出来、但发布时没人看，等于没有证据。
describe('release evidence — 发布前校验', () => {
  const HEAD = 'c'.repeat(40);
  const EVIDENCE_COMMIT = 'a'.repeat(40);

  const goodEvidence = (over: Partial<ReleaseEvidence> = {}): ReleaseEvidence => ({
    commit: EVIDENCE_COMMIT,
    tree: 'b'.repeat(40),
    clean: true,
    digest: 'd1',
    stages: [
      { key: 'tag-namespace', status: 0, outputHash: 'h1', outputBytes: 1 },
      { key: 'acceptance', status: 0, outputHash: 'h2', outputBytes: 2 },
    ],
    recordedAt: '2026-12-17T00:00:00.000Z',
    ...over,
  });

  const status = (e: unknown) => ({ published: false, npmVersion: null, evidence: e });

  it('证据齐全、自证据以来只动了清单 → 通过', () => {
    const r = verifyReleaseEvidence({
      status: status(goodEvidence()),
      headCommit: HEAD,
      changedSinceEvidence: ['release-status.json'],
      dirtyPaths: [],
    });
    assert.equal(r.ok, true, r.problems.join('；'));
    // 证据 commit 永远落后一个提交（它自己被提交的那次）—— 要说出来，但不拦。
    assert.ok(r.warnings.some((w) => w.includes('只差发布清单')));
  });

  it('没有证据 → 拒绝发布（fail closed）', () => {
    const r = verifyReleaseEvidence({
      status: { published: false },
      headCommit: HEAD,
      changedSinceEvidence: [],
      dirtyPaths: [],
    });
    assert.equal(r.ok, false);
    assert.ok(r.problems.some((p) => p.includes('evidence')));
  });

  it('证据与 HEAD 脱节（之后又改了代码）→ 拒绝发布', () => {
    const r = verifyReleaseEvidence({
      status: status(goodEvidence()),
      headCommit: HEAD,
      changedSinceEvidence: ['release-status.json', 'src/core/sched/merge.ts'],
      dirtyPaths: [],
    });
    assert.equal(r.ok, false);
    assert.ok(r.problems.some((p) => p.includes('脱节')));

    // 反过来：只差清单 → 不拦（上面第一条已经断言）。
  });

  it('证据的 commit 不在当前历史里（算不出差异）→ 拒绝发布', () => {
    const r = verifyReleaseEvidence({
      status: status(goodEvidence()),
      headCommit: HEAD,
      changedSinceEvidence: null,
      dirtyPaths: [],
    });
    assert.equal(r.ok, false);
    assert.ok(r.problems.some((p) => p.includes('无法确认')));
  });

  it('有失败的门禁段 → 拒绝发布', () => {
    const r = verifyReleaseEvidence({
      status: status(
        goodEvidence({
          stages: [{ key: 'acceptance', status: 1, outputHash: 'h', outputBytes: 1 }],
        }),
      ),
      headCommit: HEAD,
      changedSinceEvidence: ['release-status.json'],
      dirtyPaths: [],
    });
    assert.equal(r.ok, false);
    assert.ok(r.problems.some((p) => p.includes('未通过的门禁段')));
  });

  it('stages 为空 → 拒绝发布（证明不了门禁跑过）', () => {
    const r = verifyReleaseEvidence({
      status: status(goodEvidence({ stages: [] })),
      headCommit: HEAD,
      changedSinceEvidence: ['release-status.json'],
      dirtyPaths: [],
    });
    assert.equal(r.ok, false);
    assert.ok(r.problems.some((p) => p.includes('stages 为空')));
  });

  it('证据记录时工作树不干净 → 拒绝发布', () => {
    const r = verifyReleaseEvidence({
      status: status(goodEvidence({ clean: false })),
      headCommit: HEAD,
      changedSinceEvidence: ['release-status.json'],
      dirtyPaths: [],
    });
    assert.equal(r.ok, false);
    assert.ok(r.problems.some((p) => p.includes('不干净')));
  });

  it('现在工作树里有别的未提交改动 → 拒绝发布（清单本身除外）', () => {
    const dirty = verifyReleaseEvidence({
      status: status(goodEvidence()),
      headCommit: HEAD,
      changedSinceEvidence: ['release-status.json'],
      dirtyPaths: ['src/cli/commands/release-evidence.ts'],
    });
    assert.equal(dirty.ok, false);
    assert.ok(dirty.problems.some((p) => p.includes('未提交改动')));

    // 清单自己脏是正常的（证据正落在它里面）。
    const onlyManifest = verifyReleaseEvidence({
      status: status(goodEvidence()),
      headCommit: HEAD,
      changedSinceEvidence: ['release-status.json'],
      dirtyPaths: ['release-status.json'],
    });
    assert.equal(onlyManifest.ok, true, onlyManifest.problems.join('；'));
  });

  it('证据 commit 就是 HEAD → 不警告（没有落后的那次提交）', () => {
    const r = verifyReleaseEvidence({
      status: status(goodEvidence({ commit: HEAD })),
      headCommit: HEAD,
      changedSinceEvidence: [],
      dirtyPaths: [],
    });
    assert.equal(r.ok, true, r.problems.join('；'));
    assert.equal(r.warnings.filter((w) => w.includes('只差发布清单')).length, 0);
  });
});
