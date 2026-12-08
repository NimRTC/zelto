// ZD-077：「事件记的 target 与算出的落点不等」时，祖先关系兜底被 `continue` 跳过
//
// 病灶（实测 nimrtc-zelto `r2r5r6r7-plan-status-flip`，2026-12-04）：
//
//   驾驶舱的「待合并」列表里挂着一片 `r2r5r6r7-plan-status-flip`，
//   UI 写着「已签字，等着合进目标」。
//
//   **但这片早就合过了。** 它的 `merge.completed` 事件写明：
//
//     target: version/v7
//     mode: merged
//     mergeCommit: 75ea719f
//
//   而 `75ea719f` **是 `main` 的祖先**。zelto 自己的 CLI dry-run 也这么说：
//
//     noopSlices: ["r2r5r6r7-plan-status-flip"]
//     ℹ️ r2r5r6r7-plan-status-flip: 无 slice 分支，但产物已在 main — 走空操作合并
//
//   **同一件事，CLI 说是「空操作合并」（= 已经在 main 上了），
//   驾驶舱说是「等着合进目标」。** 两边对不上。
//
// ── 根因 ──────────────────────────────────────────────────────
//
// `alreadyLandedIn()` 原来写成：
//
//   for (const h of history) {
//     if (h.target !== undefined) {
//       if (h.target === label) return true;
//       continue;                          // ← 这里
//     }
//     if (h.mergeCommit) { …祖先关系… }   // ← 被跳过了
//   }
//
// 这片**没被登记进任何版本计划** → 归属解析落到第 4 级兜底「合入主干」
// → 算出的 `eventLabel` 是 `'main'`，而事件记的是 `'version/v7'` → 不等
// → `continue` → **祖先关系兜底永远没机会跑**。
//
// 这不是偶然：D-74 的设计**明确承认**「事件记的 target」与「算出的落点」
// 必然不等（合进 `version/v1` 的片，后来这一版 ship 进了主干）。
// 而祖先关系是**唯一**能跨这个不等成立的判据 ——
// `continue` 恰好让它永远跑不到。
//
// ── 修法 ──────────────────────────────────────────────────────
//
// 三条判据并列成「或」关系，而不是让 `continue` 把它们串成「短路」。
//
// ── 本文件钉住 ─────────────────────────────────────────────────
//
//   1. **祖先兜底不被跳过**（最关键）：事件记 `target: 'version/v1'`，
//      而 `eventLabel` 算成 `'main'`，且 `mergeCommit` 是 `HEAD` 的祖先
//      → 断言它**不再**是待合并候选
//   2. 反向测试：`mergeCommit` **不是**目标 ref 的祖先 → 仍要合
//      （兜底不能变成「什么都认」）
//   3. D-74 场景专项：合进 `version/v1`、后来这一版 ship 进主干
//      → 不出现待办候选

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

const TEST_DIR = join(tmpdir(), `zelto-zd077-${Date.now()}`);
const CLI_SCRIPT = join(process.cwd(), 'dist', 'cli', 'index.js');

function git(...args: string[]): string {
  return execFileSync('git', args, {
    cwd: TEST_DIR,
    encoding: 'utf-8',
    timeout: 20_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function runCommand(...args: string[]): Promise<{ stdout: string; code: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [CLI_SCRIPT, ...args], {
      cwd: TEST_DIR,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    child.stdout.on('data', (c: Buffer) => {
      stdout += c.toString();
    });
    child.on('close', (code) => resolve({ stdout, code: code ?? 1 }));
    child.on('error', reject);
  });
}

async function writeSlice(id: string, writes: string[]): Promise<void> {
  const now = new Date().toISOString();
  await writeFile(
    join(TEST_DIR, '.zelto', 'slices', `${id}.json`),
    JSON.stringify(
      {
        id,
        title: `Slice ${id}`,
        state: 'completed',
        spec: { path: `specs/slices/${id}.md`, frozenHash: 'hash', frozenAt: now },
        acceptance: { dir: `tests/acceptance/${id}/`, oracleSrc: null },
        baseCommit: null,
        drift: { detected: false, reason: null, at: null },
        trace: { requirements: [], contracts: [], tests: [] },
        traceWaiver: null,
        baseline: false,
        writes,
        runs: [],
        stall: { class: null, autoResolved: 0, gateRetries: 0 },
        createdAt: now,
        updatedAt: now,
      },
      null,
      2,
    ),
    'utf-8',
  );
}

async function writeApprovedSign(sliceId: string): Promise<void> {
  const now = new Date().toISOString();
  const req = {
    id: `sign-${sliceId}`,
    sliceId,
    requestedAt: now,
    requestedBy: 'human',
    status: 'approved',
    decidedAt: now,
    decidedBy: 'human',
    comment: null,
  };
  await writeFile(
    join(TEST_DIR, '.zelto', 'locks', `${req.id}.json`),
    JSON.stringify(req, null, 2),
    'utf-8',
  );
}

/** 塞一条 `merge.completed` 事件（模拟「历史上合过」）。 */
async function writeMergeCompleted(
  sliceId: string,
  payload: { target?: string; mode?: string; mergeCommit?: string },
): Promise<void> {
  const dir = join(TEST_DIR, '.zelto', 'events', sliceId);
  await mkdir(dir, { recursive: true });
  const event = {
    ts: new Date().toISOString(),
    runSeq: 1,
    slice: sliceId,
    run: null,
    type: 'merge.completed',
    actor: 'zelto',
    payload: {
      sliceId,
      slices: [sliceId],
      strategy: 'sequential_ff',
      phases: 1,
      mode: 'merged',
      ...payload,
    },
  };
  await writeFile(join(dir, 'events.jsonl'), `${JSON.stringify(event)}\n`, 'utf-8');
}

/** 造一个版本计划（决定切片的归属 → 决定它的落点）。 */
async function writeVersionPlan(
  versions: Array<{ version: string; slices: string[]; status?: string }>,
): Promise<void> {
  const plan = {
    id: 'plan-zd077',
    designId: 'dsg-zd077',
    title: 'ZD-077 plan',
    versions: versions.map((v) => ({
      version: v.version,
      dependsOn: [],
      description: `version ${v.version}`,
      slices: v.slices.map((id) => ({
        id,
        module: 'test',
        title: `Slice ${id}`,
        writes: [],
        specPath: `specs/slices/${id}.md`,
        state: 'draft',
      })),
      status: v.status ?? 'in_progress',
    })),
    status: 'confirmed',
    createdAt: new Date().toISOString(),
    confirmedAt: new Date().toISOString(),
  };
  await writeFile(
    join(TEST_DIR, '.zelto', 'versions', 'plan-zd077.json'),
    JSON.stringify(plan, null, 2),
    'utf-8',
  );
}

before(async () => {
  await mkdir(join(TEST_DIR, '.zelto', 'slices'), { recursive: true });
  await mkdir(join(TEST_DIR, '.zelto', 'events'), { recursive: true });
  await mkdir(join(TEST_DIR, '.zelto', 'locks'), { recursive: true });
  await mkdir(join(TEST_DIR, '.zelto', 'versions'), { recursive: true });
  await mkdir(join(TEST_DIR, 'specs', 'slices'), { recursive: true });
  await mkdir(join(TEST_DIR, 'policy'), { recursive: true });
  await mkdir(join(TEST_DIR, 'src'), { recursive: true });

  await writeFile(join(TEST_DIR, 'src', 'artifact.ts'), 'export const d = 1;\n', 'utf-8');
  await writeFile(join(TEST_DIR, '.gitignore'), '.zelto/\n', 'utf-8');

  git('init', '-b', 'main');
  git('config', 'user.email', 'test@zelto.local');
  git('config', 'user.name', 'zelto test');
  git('add', '-A');
  git('commit', '-m', 'init with artifact');
});

after(async () => {
  await rm(TEST_DIR, { recursive: true, force: true });
});

describe('ZD-077: 祖先关系兜底不被 `continue` 跳过', () => {
  it('事件记的 target ≠ 算出的落点，但 mergeCommit 是 HEAD 的祖先 → 不再是待合并', async () => {
    // 复刻 nimrtc-zelto 的现场：
    //   - 这片**没有**登记进任何版本计划 → 归属解析落到「合入主干」
    //     → 算出的 eventLabel 是 `main`
    //   - 事件记的 target 是 `version/v7` → 与 `main` **不等**
    //   - mergeCommit 是 `main` 的祖先（这一版后来 ship 进了主干）
    //
    // 修之前：`continue` 跳过祖先兜底 → 判成「没合过」→ 制造假待办。
    const sliceId = 'zd077-ancestor-fallback';
    await writeSlice(sliceId, ['src/artifact.ts']);
    await writeApprovedSign(sliceId);

    // mergeCommit = 当前 HEAD（它是 main 的祖先）
    const head = git('rev-parse', 'HEAD').trim();
    await writeMergeCompleted(sliceId, {
      target: 'version/v7',
      mode: 'merged',
      mergeCommit: head,
    });

    const { stdout } = await runCommand('merge', '--dry-run');
    assert.ok(
      !stdout.includes(sliceId),
      `祖先关系兜底必须生效 —— 已合的切片不该被列为待合并，实际输出：${stdout}`,
    );
  });

  it('反向：mergeCommit **不是**目标 ref 的祖先 → 仍然要合（兜底不能变成「什么都认」）', async () => {
    const sliceId = 'zd077-not-ancestor';
    await writeSlice(sliceId, ['src/artifact.ts']);
    await writeApprovedSign(sliceId);

    // 一个不在任何分支历史上的 commit（孤儿）
    git('checkout', '-q', '-b', 'orphan-branch');
    await writeFile(join(TEST_DIR, 'src', 'orphan.ts'), 'export const o = 1;\n', 'utf-8');
    git('add', '-A');
    git('commit', '-q', '-m', 'orphan commit');
    const orphan = git('rev-parse', 'HEAD').trim();
    git('checkout', '-q', 'main');
    git('branch', '-q', '-D', 'orphan-branch');

    await writeMergeCompleted(sliceId, {
      target: 'version/v7',
      mode: 'merged',
      mergeCommit: orphan,
    });

    const { stdout } = await runCommand('merge', '--dry-run');
    assert.ok(
      stdout.includes(sliceId),
      `mergeCommit 不是目标 ref 的祖先 → 仍要合，实际输出：${stdout}`,
    );
  });

  it('D-74 场景专项：合进 version/v1、后来这一版 ship 进主干 → 不出现待办', async () => {
    // 这一版状态是 `delivered` → 落点算成主干（`eventLabel` = `version/v1`，
    // 但落点 ref 是 HEAD）。事件记的 target 是 `version/v1` → **相等**，
    // 所以这条走的是判据一。列在这里是为了守住 D-74 的原有契约。
    const sliceId = 'zd077-d74-delivered';
    await writeVersionPlan([
      { version: 'v1', slices: ['zd077-d74-delivered'], status: 'delivered' },
    ]);
    await writeSlice(sliceId, ['src/artifact.ts']);
    await writeApprovedSign(sliceId);
    await writeMergeCompleted(sliceId, { target: 'version/v1', mode: 'merged' });

    const { stdout } = await runCommand('merge', '--dry-run');
    assert.ok(
      !stdout.includes(sliceId),
      `已交付且已合过的切片不该被列为待合并，实际输出：${stdout}`,
    );
  });

  it('从没合过的切片仍然被列为待合并（不能误伤）', async () => {
    const sliceId = 'zd077-never-merged';
    await writeSlice(sliceId, ['src/artifact.ts']);
    await writeApprovedSign(sliceId);

    const { stdout } = await runCommand('merge', '--dry-run');
    assert.ok(stdout.includes(sliceId), `从没合过的切片应当被列为待合并，实际输出：${stdout}`);
  });
});
