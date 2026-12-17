// 归档「已落地切片」的批准记录 —— `.zelto/locks/` 只增不减的那一半
//
// 病灶：一片签完、合完之后，它的 `sign-<sliceId>-<ts>.json` 永远留着且永远
// 是 `approved`。待合并判据是「approved + 未合入」双证，所以它们**不出错**，
// 但目录只增不减，真正的待办淹在历史里（实测 115 条 approved，70 条早已落地）。
//
// 这里锁住三件事：
//   1. 判据是「产物已落地」，不是「签字旧了」；
//   2. 还没合的**绝不**归档（那会让一片等着合的切片更难被处理）；
//   3. 只挪不删（ADR-021：签字记录是证据）。

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { applyArchive, planArchive } from '../src/cli/commands/sign-archive.js';

const TEST_DIR = join(tmpdir(), `zelto-sign-archive-${Date.now()}`);
const LOCKS = join(TEST_DIR, '.zelto', 'locks');

function git(...args: string[]): string {
  return execFileSync('git', args, {
    cwd: TEST_DIR,
    encoding: 'utf-8',
    timeout: 20_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function writeSign(sliceId: string, status = 'approved'): Promise<string> {
  const id = `sign-${sliceId}-1`;
  await writeFile(
    join(LOCKS, `${id}.json`),
    JSON.stringify(
      {
        id,
        sliceId,
        requestedAt: new Date().toISOString(),
        requestedBy: 'zelto',
        status,
        decidedAt: null,
        decidedBy: null,
        comment: null,
      },
      null,
      2,
    ),
    'utf-8',
  );
  return id;
}

describe('sign --archive 的归档判据', () => {
  before(async () => {
    await mkdir(LOCKS, { recursive: true });
    await mkdir(join(TEST_DIR, 'src'), { recursive: true });
    await writeFile(join(TEST_DIR, 'src', 'a.ts'), 'export const a = 1;\n', 'utf-8');
    // `.zelto/` 是运行状态，不进 git（C1：状态在文件里，不在版本库里）。
    // 不忽略的话切分支会把 locks 文件一起带走/删掉，测试就成了测 git。
    await writeFile(join(TEST_DIR, '.gitignore'), '.zelto/\n', 'utf-8');
    git('init', '-b', 'main');
    git('config', 'user.email', 'test@zelto.local');
    git('config', 'user.name', 'zelto test');
    git('add', '-A');
    git('commit', '-m', 'init');
  });

  after(async () => {
    await rm(TEST_DIR, { recursive: true, force: true });
  });

  const base = {
    locksDir: LOCKS,
    repoRoot: TEST_DIR,
    sliceStateOf: () => 'completed',
  };

  it('分支已合入 HEAD → 归档', async () => {
    await writeSign('landed');
    git('branch', 'slice/landed');
    const plan = planArchive({ ...base, branchFor: (id) => `slice/${id}` });
    assert.ok(
      plan.archive.some((e) => e.sliceId === 'landed'),
      '已合入的切片应当进归档',
    );
  });

  it('分支还在且未合入 → 留着，并说明原因', async () => {
    await writeSign('waiting');
    git('checkout', '-b', 'slice/waiting');
    await writeFile(join(TEST_DIR, 'src', 'b.ts'), 'export const b = 2;\n', 'utf-8');
    git('add', '-A');
    git('commit', '-m', 'work on waiting');
    git('checkout', 'main');

    const plan = planArchive({ ...base, branchFor: (id) => `slice/${id}` });
    assert.ok(
      !plan.archive.some((e) => e.sliceId === 'waiting'),
      '还没合的切片绝不能归档 —— 那会让它更难被处理',
    );
    const kept = plan.keep.find((e) => e.sliceId === 'waiting');
    assert.ok(kept, '要留在 keep 里');
    assert.match(kept.reason, /还等着合/, `原因要说清楚，实际：${kept.reason}`);
  });

  it('分支不存在（合并后清理过）→ 归档', async () => {
    await writeSign('cleaned');
    const plan = planArchive({ ...base, branchFor: (id) => `slice/${id}` });
    assert.ok(plan.archive.some((e) => e.sliceId === 'cleaned'));
  });

  it('切片状态文件不在 → 不作为判据（仍按产物是否落地判）', async () => {
    await writeSign('unknown-slice');
    const plan = planArchive({
      ...base,
      sliceStateOf: () => null,
      branchFor: (id) => `slice/${id}`,
    });
    // 分支不存在（branchFor 给的 slice/unknown-slice 在仓库里没有）
    // → 按「产物已落地」归档；缺状态文件不是留着的理由。
    assert.ok(
      plan.archive.some((e) => e.sliceId === 'unknown-slice'),
      '缺状态文件不该让记录永远留着',
    );
  });

  it('pending / rejected 的请求不参与归档', async () => {
    await writeSign('pending-one', 'pending');
    await writeSign('rejected-one', 'rejected');
    const plan = planArchive({ ...base, branchFor: (id) => `slice/${id}` });
    const all = [...plan.archive, ...plan.keep].map((e) => e.sliceId);
    assert.ok(!all.includes('pending-one'), 'pending 不该被动');
    assert.ok(!all.includes('rejected-one'), 'rejected 不该被动');
  });

  it('applyArchive 只挪不删：原处消失、归档处内容一字不差', async () => {
    await writeSign('moved');
    const plan = planArchive({ ...base, branchFor: (id) => `slice/${id}` });
    const entry = plan.archive.find((e) => e.sliceId === 'moved');
    assert.ok(entry);

    const before = await readFile(join(LOCKS, entry.file), 'utf-8');
    const moved = await applyArchive(LOCKS, [entry]);
    assert.equal(moved.length, 1);

    assert.equal(existsSync(join(LOCKS, entry.file)), false, '原处应当没有这个文件了');
    const after = await readFile(join(LOCKS, 'archive', entry.file), 'utf-8');
    assert.equal(after, before, '内容必须一字不差（只挪不删，ADR-021）');
  });
});
