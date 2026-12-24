// ADR-187：每日自进化闭环的契约与判定测试
// C2/C3: core/evolve 纯计算、无模型、无网络；C7: 批准必须绑 specHash 与显式通道

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { EVENT_TYPES } from '../src/core/events/stream.js';
import {
  approveCandidate,
  checkApprovedSpecHashes,
  readApproved,
  scanEvolveCandidates,
  sha256Hex,
  stableStringify,
} from '../src/core/evolve/index.js';

const TMP = mkdtempSync(join(tmpdir(), 'zelto-evolve-187-'));
after(() => rmSync(TMP, { recursive: true, force: true }));

describe('ADR-187 事件契约', () => {
  it('5 个 evolve 事件类型在 EVENT_TYPES 中', () => {
    for (const t of [
      'evolve.scanned',
      'evolve.candidate_approved',
      'evolve.spec_drift',
      'evolve.run_planned',
      'evolve.run_finished',
    ]) {
      assert.ok((EVENT_TYPES as readonly string[]).includes(t), `缺少事件类型 ${t}`);
    }
  });
});

describe('core/evolve/scan 确定性', () => {
  it('同一输入逐字节同输出，digest 稳定', () => {
    const eventsDir = join(TMP, 'events');
    mkdirSync(join(eventsDir, 'slice-a'), { recursive: true });
    writeFileSync(
      join(eventsDir, 'slice-a', 'events.jsonl'),
      `${[
        JSON.stringify({
          slice: 'slice-a',
          runSeq: 1,
          type: 'stall.classified',
          payload: { kind: 'permission_prompt' },
        }),
        JSON.stringify({
          slice: 'slice-a',
          runSeq: 2,
          type: 'gate.result',
          payload: { passed: false, failedTests: ['t1'] },
        }),
      ].join('\n')}\n`,
    );
    const input = { repoRoot: TMP, eventsDir, scannedAt: '2026-12-24T00:00:00.000Z' };
    const a = scanEvolveCandidates(input);
    const b = scanEvolveCandidates(input);
    assert.equal(stableStringify(a), stableStringify(b));
    assert.equal(a.candidates.length, 2);
    assert.ok(a.candidates.every((c) => c.evidence.length > 0 && c.digest.length === 64));
    assert.ok(a.sources.includes('stall'));
    assert.ok(a.sources.includes('gate_failure'));
  });

  it('读取 debrief 草稿与纸面清单 unchecked 项', () => {
    const debriefsDir = join(TMP, 'debriefs');
    const checklistsDir = join(TMP, 'checklists.md');
    mkdirSync(debriefsDir, { recursive: true });
    writeFileSync(
      join(debriefsDir, 'draft.json'),
      JSON.stringify({
        insights: [{ title: '门禁慢', evidence: ['gate.executed x16'], sliceId: 's1' }],
      }),
    );
    writeFileSync(checklistsDir, '- [ ] 修签字锚点\n| P1 | 三条假绿 |\n');
    const res = scanEvolveCandidates({
      repoRoot: TMP,
      eventsDir: join(TMP, 'no-such-events'),
      debriefsDir,
      checklistPaths: [checklistsDir],
      scannedAt: '2026-12-24T00:00:00.000Z',
    });
    const titles = res.candidates.map((c) => c.title);
    assert.ok(titles.includes('门禁慢'));
    assert.ok(titles.some((t) => t.includes('修签字锚点')));
    assert.ok(titles.some((t) => t.includes('三条假绿')));
  });
});

describe('core/evolve/approved 批准与漂移', () => {
  it('哈希匹配才批准，拒绝无来源 human 与 acting session', () => {
    const root = join(TMP, 'repo');
    const evolveDir = join(root, '.zelto', 'evolve');
    mkdirSync(join(root, 'specs', 'slices'), { recursive: true });
    const specPath = 'specs/slices/s1.md';
    const full = join(root, specPath);
    writeFileSync(full, '# Slice: s1\n');
    const hash = `sha256:${sha256Hex('# Slice: s1\n')}`;

    const bad = approveCandidate({
      repoRoot: root,
      evolveDir,
      id: 's1',
      specPath,
      specHash: 'sha256:deadbeef',
      writes: ['src/a.ts'],
      approvedBy: 'owner-cli',
      via: 'cli',
    });
    assert.equal(bad.ok, false);

    const human = approveCandidate({
      repoRoot: root,
      evolveDir,
      id: 's1',
      specPath,
      specHash: hash,
      writes: [],
      approvedBy: 'human',
      via: 'cli',
    });
    assert.equal(human.ok, false);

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
    assert.ok(existsSync(join(evolveDir, 'approved.json')));
  });

  it('批准后规格内容改变 → checkApprovedSpecHashes 报漂移', () => {
    const root = join(TMP, 'repo2');
    const evolveDir = join(root, '.zelto', 'evolve');
    mkdirSync(join(root, 'specs', 'slices'), { recursive: true });
    const specPath = 'specs/slices/s2.md';
    const full = join(root, specPath);
    writeFileSync(full, 'v1');
    const ok = approveCandidate({
      repoRoot: root,
      evolveDir,
      id: 's2',
      specPath,
      specHash: `sha256:${sha256Hex('v1')}`,
      writes: [],
      approvedBy: 'owner-cli',
      via: 'cli',
    });
    assert.equal(ok.ok, true);
    writeFileSync(full, 'v2 — 偷偷改规格');
    const { valid, mismatches } = checkApprovedSpecHashes(root, readApproved(evolveDir).entries);
    assert.equal(valid.length, 0);
    assert.equal(mismatches.length, 1);
    assert.equal(mismatches[0].entry.id, 's2');
  });
});
