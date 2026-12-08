import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { attributeSlice, readBaselineFromEvents } from '../src/core/audit/attribution.js';

// ── 归属判据的守门测试（ADR-160）────────────────────────────────────────
//
// 「改动不得越过写集」这条判据问的是：
//
//     当前工作树里的改动，是**本片**造成的吗？
//
// 旧实现读**共享主区**的 `git status` —— 于是别的会话正在干的活
// 被算成「本片越界」。实测（2026-12-04）：8 份验收套件同时红，
// 而越界清单在两次跑之间**换成了另外两个文件**。
//
// 修法（ADR-160）：判据从「位置」换成「**归属**」——
// 先确定「哪些改动是本片的」，再判写集。
//
// 归属的**唯一精确来源**是 D-29 运行时基线（开工前拍的脏文件快照）。
//
// 本文件守三条线：
//   ① **归属优先** —— 别的会话改的文件不是本片的，不判越界；
//   ② **本片越界仍被拦** —— 判据不能放松到形同虚设；
//   ③ **强度三档不压平** —— 「精确」/「弱」/「判不了」必须能区分开。

/** 向上查找含 `src/core/audit/attribution.ts` 的主仓。 */
function findRepoRoot(start: string): string {
  let dir = start;
  for (let i = 0; i < 10; i++) {
    if (existsSync(join(dir, 'src', 'core', 'audit', 'attribution.ts'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return start;
}

const ROOT = findRepoRoot(dirname(fileURLToPath(import.meta.url)));

/**
 * 造一个带 git 仓的沙箱。
 *
 * 为什么用沙箱而不是真仓：判据要读 `git status` 与 `git log`，
 * 真仓里的一切都在动 —— 测出来的结果不可重复。
 */
function makeSandbox(): string {
  const dir = mkdtempSync(join(tmpdir(), 'zelto-attribution-'));
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'test@example.invalid');
  git(dir, 'config', 'user.name', 'test');
  return dir;
}

/** 在沙箱里跑 git。 */
function git(dir: string, ...args: string[]): void {
  execFileSync('git', args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
}

/** 在沙箱里写文件。 */
function write(dir: string, rel: string, content: string): void {
  const full = join(dir, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

/** 提交沙箱里的全部内容。 */
function commit(dir: string, message: string): void {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', message);
}

/** 读沙箱当前的 HEAD 提交哈希。 */
function secondHead(dir: string): string {
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
}

// ─── ① 归属优先：别的会话改的文件不算本片越界 ──────────────────────────

test('别的会话改的文件（不在写集、不在豁免表）不算本片越界', () => {
  const dir = makeSandbox();
  write(dir, 'src/app.ts', 'export const a = 1;\n');
  commit(dir, 'chore: init');

  // **另一个会话**改了一个不在本片写集里的文件 —— 并发改动
  write(dir, 'docs/other-session.md', '# 别人的活\n');

  // 基线 = 开工前的脏文件快照。此刻只有 `docs/other-session.md` 脏。
  const result = attributeSlice({
    sliceId: 'test-slice',
    writes: ['src/**'],
    repoRoot: dir,
    baselineChanged: ['docs/other-session.md'],
  });

  assert.equal(result.strength, 'exact', '有基线 → 判据强度必须是 exact');
  assert.deepEqual(
    result.violations,
    [],
    `并发改动不该被判成本片越界，实际判出：${result.violations.join(', ')}`,
  );
});

test('基线里的文件即便不在写集也不判越界（预置脏不是本片写的）', () => {
  const dir = makeSandbox();
  write(dir, 'src/app.ts', 'export const a = 1;\n');
  commit(dir, 'chore: init');

  // worktree 建出来时就脏的路径（D-29 预置脏）
  write(dir, 'src/third_party/dirty.ts', 'export const d = 1;\n');

  const result = attributeSlice({
    sliceId: 'test-slice',
    writes: ['src/app.ts'],
    repoRoot: dir,
    baselineChanged: ['src/third_party/dirty.ts'],
  });

  assert.deepEqual(result.violations, []);
});

// ─── ② 本片越界仍被拦 ─────────────────────────────────────────────────

test('本片改了写集外的文件 → 判越界（判据不能放松到形同虚设）', () => {
  const dir = makeSandbox();
  write(dir, 'src/app.ts', 'export const a = 1;\n');
  commit(dir, 'chore: init');

  // 本片越界：改了写集外的文件，且**不在**基线里
  write(dir, 'src/evil.ts', 'export const evil = true;\n');

  const result = attributeSlice({
    sliceId: 'test-slice',
    writes: ['src/app.ts'],
    repoRoot: dir,
    baselineChanged: [],
  });

  assert.equal(result.strength, 'exact');
  assert.ok(
    result.violations.includes('src/evil.ts'),
    `本片越界必须被拦，实际 violations：${JSON.stringify(result.violations)}`,
  );
});

test('写集内的改动不算越界', () => {
  const dir = makeSandbox();
  write(dir, 'src/app.ts', 'export const a = 1;\n');
  commit(dir, 'chore: init');

  write(dir, 'src/app.ts', 'export const a = 2;\n');

  const result = attributeSlice({
    sliceId: 'test-slice',
    writes: ['src/**'],
    repoRoot: dir,
    baselineChanged: [],
  });

  assert.deepEqual(result.violations, []);
});

// ─── ③ 强度三档不压平 ─────────────────────────────────────────────────

test('无基线 + 有豁免表 → strength 是 weak（不是 exact，也不是 unknown）', () => {
  const dir = makeSandbox();
  write(dir, 'src/app.ts', 'export const a = 1;\n');
  commit(dir, 'chore: init');
  write(dir, 'other.md', 'x\n');

  const result = attributeSlice({
    sliceId: 'test-slice',
    writes: ['src/**'],
    repoRoot: dir,
    exemptPaths: ['other.md'],
  });

  assert.equal(result.strength, 'weak', '历史切片（无基线）靠豁免表兜底 → 强度是 weak');
  assert.notEqual(result.strength, 'exact', 'weak 绝不能冒充 exact');
  assert.ok(result.reason && result.reason.length > 0, 'weak 必须带说明');
});

test('无基线 + 无豁免表 → strength 是 unknown，且必须说出来', () => {
  const dir = makeSandbox();
  write(dir, 'src/app.ts', 'export const a = 1;\n');
  commit(dir, 'chore: init');

  const result = attributeSlice({
    sliceId: 'test-slice',
    writes: ['src/**'],
    repoRoot: dir,
  });

  assert.equal(result.strength, 'unknown', '无从兜底 → 判不了');
  assert.ok(result.reason && result.reason.length > 0, '判不了必须带说明');
  assert.ok(
    result.reason.includes('不等于') || result.reason.includes('无法判定'),
    '说明里必须点明「这不等于没问题」',
  );
});

test('unknown / weak / exact 是三个不同的值，不许压平成布尔', () => {
  // 这条测的是**类型契约**本身：三档都出现在结果里，且互不相等。
  const dir = makeSandbox();
  write(dir, 'src/app.ts', 'export const a = 1;\n');
  commit(dir, 'chore: init');

  const exact = attributeSlice({
    sliceId: 's',
    writes: ['src/**'],
    repoRoot: dir,
    baselineChanged: [],
  });
  const weak = attributeSlice({
    sliceId: 's',
    writes: ['src/**'],
    repoRoot: dir,
    exemptPaths: ['x.md'],
  });
  const unknown = attributeSlice({
    sliceId: 's',
    writes: ['src/**'],
    repoRoot: dir,
  });

  const strengths = new Set([exact.strength, weak.strength, unknown.strength]);
  assert.equal(strengths.size, 3, `三档必须互不相同，实际：${[...strengths].join(', ')}`);
});

// ─── ④ 「没量」不许说成「0」（ADR-081 的口径）───────────────────────────
//
// 「说不清归属的提交数」这个字段，此前在**精确档**硬编码成 0 ——
// 而 git 历史**压根没被扫过**（`commitsOfSlice` 在那条路径上到不了）。
//
// 于是报告说的是「有 0 条提交说不清归属」——
// 而真相是「**没量**」。
//
// 「没量」报成「0」= 用一个肯定的语气说了一件没做过的事。
// 人据此以为追溯链没有断节 —— 而它可能断得很厉害。
//
// 与 ADR-081「拿不到证据说『未知』，不说『没有』」同源。

test('精确档的「说不清归属提交数」是**实测值**，不是硬编码的 0', () => {
  const dir = makeSandbox();
  write(dir, 'src/app.ts', 'export const a = 1;\n');
  // 一条**没有任何切片声明**的提交 —— 它就是「说不清归属」的那一条
  commit(dir, 'chore: 没人声明的提交');

  const result = attributeSlice({
    sliceId: 'test-slice',
    writes: ['src/**'],
    repoRoot: dir,
    baselineChanged: [],
  });

  assert.equal(result.strength, 'exact');
  assert.equal(
    result.unattributedCount,
    1,
    `实测应得 1 条「说不清归属」的提交，实际：${result.unattributedCount}`,
  );
  assert.equal(result.unattributedCountKnown, true, '量过了就该说「量过了」');
  assert.equal(result.historyError, null);
});

test('本片声明过的提交**不算**「说不清归属」', () => {
  const dir = makeSandbox();
  write(dir, 'src/app.ts', 'export const a = 1;\n');
  commit(dir, 'feat(slice-x): 本片的提交\n\nRefs-Slice: test-slice');

  const result = attributeSlice({
    sliceId: 'test-slice',
    writes: ['src/**'],
    repoRoot: dir,
    baselineChanged: [],
  });

  assert.equal(result.unattributedCount, 0, '声明过的提交不是「说不清归属」');
  assert.equal(result.unattributedCountKnown, true, '「确实是 0」与「没量」要能区分开');
});

test('git 历史读不到时，「说不清归属提交数」必须说「没量出来」而不是「0」', () => {
  const dir = makeSandbox();
  write(dir, 'src/app.ts', 'export const a = 1;\n');
  commit(dir, 'chore: init');

  // 把 .git 弄坏 —— `git log` 会失败
  rmSync(join(dir, '.git', 'HEAD'), { force: true });

  const result = attributeSlice({
    sliceId: 'test-slice',
    writes: ['src/**'],
    repoRoot: dir,
    baselineChanged: [],
  });

  assert.equal(result.unattributedCountKnown, false, 'git 读失败 → 必须说「没量出来」');
  assert.ok(result.historyError, '读失败的原因必须说出来（不能静默）');
});

// ─── 基线读事件流 ─────────────────────────────────────────────────────

test('从事件流读 reservation.acquired 的 baselineChanged', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zelto-events-'));
  const sliceDir = join(dir, 'my-slice');
  mkdirSync(sliceDir, { recursive: true });

  const lines = [
    JSON.stringify({ type: 'run.started', payload: {} }),
    JSON.stringify({
      type: 'reservation.acquired',
      payload: {
        baselineChanged: ['docs/pre-existing.md', 'src/dirty.ts'],
        worktree: '/tmp/wt/my-slice',
      },
    }),
    JSON.stringify({ type: 'run.finished', payload: {} }),
  ];
  writeFileSync(join(sliceDir, 'events.jsonl'), `${lines.join('\n')}\n`);

  const result = readBaselineFromEvents(dir, 'my-slice');
  assert.ok(result, '必须读出事件流里的基线快照');
  assert.deepEqual(
    result.baselineChanged,
    ['docs/pre-existing.md', 'src/dirty.ts'],
    '必须读出基线路径',
  );
  assert.equal(
    result.worktree,
    '/tmp/wt/my-slice',
    '必须一并读出基线所在的 worktree —— 基线是相对 worktree 拍的',
  );
});

test('事件流里没有基线 → 返回 null（不是空数组）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zelto-events-'));
  const sliceDir = join(dir, 'other-slice');
  mkdirSync(sliceDir, { recursive: true });
  writeFileSync(
    join(sliceDir, 'events.jsonl'),
    `${JSON.stringify({ type: 'run.started', payload: {} })}\n`,
  );

  const baseline = readBaselineFromEvents(dir, 'other-slice');
  assert.equal(
    baseline,
    null,
    'null = 没拍到；[] = 拍到了且干净。两者必须能区分（否则会误判「本片没改任何东西」）',
  );
});

test('切片目录不存在 → 返回 null', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zelto-events-'));
  assert.equal(readBaselineFromEvents(dir, 'never-existed'), null);
});

// ─── 基线与尺子必须同源 ───────────────────────────────────────────────

test('基线在 worktree 拍的，判据就必须审同一个 worktree', () => {
  // 拿主仓的 git status 去减 worktree 的基线 = 拿两把尺子量同一件东西。
  // 实测后果：主仓里别人的改动全被算成本片的越界（31 条假越界）。
  const dir = makeSandbox();
  write(dir, 'src/app.ts', 'export const a = 1;\n');
  commit(dir, 'chore: init');

  // 造一个 worktree：基线在它里面拍
  const wt = mkdtempSync(join(tmpdir(), 'zelto-wt-'));
  git(wt, 'init', '-q');
  git(wt, 'config', 'user.email', 'test@example.invalid');
  git(wt, 'config', 'user.name', 'test');
  write(wt, 'src/app.ts', 'export const a = 1;\n');
  commit(wt, 'chore: init');

  // 主仓里有别人的改动（不该算本片的）
  write(dir, 'docs/other.md', 'x\n');
  // worktree 里本片改了写集外的文件（该判越界）
  write(wt, 'src/evil.ts', 'export const evil = true;\n');

  // 事件流：基线 + worktree 路径
  const eventsDir = mkdtempSync(join(tmpdir(), 'zelto-events-'));
  const sliceDir = join(eventsDir, 'test-slice');
  mkdirSync(sliceDir, { recursive: true });
  writeFileSync(
    join(sliceDir, 'events.jsonl'),
    `${JSON.stringify({
      ts: '2099-01-01T00:00:00.000Z',
      type: 'reservation.acquired',
      payload: { baselineChanged: [], worktree: wt },
    })}\n`,
  );

  const result = attributeSlice({
    sliceId: 'test-slice',
    writes: ['src/app.ts'],
    repoRoot: dir,
    eventsDir,
  });

  assert.equal(result.strength, 'exact');
  assert.deepEqual(
    result.violations,
    ['src/evil.ts'],
    '只应判出 worktree 里本片的越界；主仓里别人的改动不该进来',
  );
});

test('worktree 已被清理 → 不拿主仓去减 worktree 的基线（退弱判据）', () => {
  const dir = makeSandbox();
  write(dir, 'src/app.ts', 'export const a = 1;\n');
  commit(dir, 'chore: init');
  // 主仓里有别人的改动
  write(dir, 'docs/other.md', 'x\n');

  const eventsDir = mkdtempSync(join(tmpdir(), 'zelto-events-'));
  const sliceDir = join(eventsDir, 'test-slice');
  mkdirSync(sliceDir, { recursive: true });
  writeFileSync(
    join(sliceDir, 'events.jsonl'),
    `${JSON.stringify({
      ts: '2026-11-24T15:33:54.972Z',
      type: 'reservation.acquired',
      payload: { baselineChanged: [], worktree: 'C:/nonexistent/wt' },
    })}\n`,
  );

  const result = attributeSlice({
    sliceId: 'test-slice',
    writes: ['src/app.ts'],
    repoRoot: dir,
    eventsDir,
    exemptPaths: ['docs/other.md'],
  });

  assert.equal(result.strength, 'weak', 'worktree 没了 → 基线不可用 → 退弱判据（不是拿主仓硬减）');
  assert.deepEqual(result.violations, []);
});

// ─── HEAD 漂移检测（ADR-160 §2.5.0 前提二）────────────────────────────

test('worktree 的 HEAD 在基线之后被挪过 → 退弱判据（不拿漂移后的状态判精确）', () => {
  // 实测病灶：`v2-tag-namespace` 的 worktree HEAD 被挪到当前主干，
  // 于是「基线之后新出现的改动」里混进主干上后来发生的全部改动 ——
  // 8 条假越界涨成 24 条。
  const wt = makeSandbox();
  write(wt, 'src/app.ts', 'export const a = 1;\n');
  commit(wt, 'chore: init');

  // 基线拍于「很久以前」
  const eventsDir = mkdtempSync(join(tmpdir(), 'zelto-events-'));
  const sliceDir = join(eventsDir, 'test-slice');
  mkdirSync(sliceDir, { recursive: true });
  writeFileSync(
    join(sliceDir, 'events.jsonl'),
    `${JSON.stringify({
      ts: '2020-01-01T00:00:00.000Z',
      type: 'reservation.acquired',
      payload: { baselineChanged: [], worktree: wt },
    })}\n`,
  );

  // worktree 里现在有个改动（模拟 HEAD 挪过来之后混进来的东西）
  write(wt, 'src/other-session.ts', 'export const x = 1;\n');

  const result = attributeSlice({
    sliceId: 'test-slice',
    writes: ['src/app.ts'],
    repoRoot: wt,
    eventsDir,
    exemptPaths: ['src/other-session.ts'],
  });

  assert.equal(result.strength, 'weak', 'HEAD 的提交时刻晚于基线时刻 → 漂移 → 退弱判据');
});

test('HEAD 未漂移（提交时刻早于基线）→ 保持精确档', () => {
  const wt = makeSandbox();
  write(wt, 'src/app.ts', 'export const a = 1;\n');
  commit(wt, 'chore: init');

  const eventsDir = mkdtempSync(join(tmpdir(), 'zelto-events-'));
  const sliceDir = join(eventsDir, 'test-slice');
  mkdirSync(sliceDir, { recursive: true });
  // 基线时刻在**未来** —— HEAD 的提交时刻必然早于它 → 不漂移
  writeFileSync(
    join(sliceDir, 'events.jsonl'),
    `${JSON.stringify({
      ts: '2099-01-01T00:00:00.000Z',
      type: 'reservation.acquired',
      payload: { baselineChanged: [], worktree: wt },
    })}\n`,
  );

  write(wt, 'src/evil.ts', 'export const evil = true;\n');

  const result = attributeSlice({
    sliceId: 'test-slice',
    writes: ['src/app.ts'],
    repoRoot: wt,
    eventsDir,
  });

  assert.equal(result.strength, 'exact', 'HEAD 未漂移 → 精确档');
  assert.deepEqual(result.violations, ['src/evil.ts']);
});

// ─── `baselineHead`：HEAD 漂移判定走**提交哈希**（ADR-160 §9）─────────
//
// 时间戳判据（§9.1）有个**方向性漏判**：
// HEAD 被挪到一条**更早**的提交上时，那条提交的提交时刻早于基线时刻
// → 时间戳判据说「没漂移」→ **错**。
//
// 哈希判据没有这个洞：HEAD 现在指的不是基线拍下时那条，就是漂移。

test('HEAD 被挪到一条**更早**的提交 → 哈希判据能查出（时间戳判据查不出）', () => {
  const wt = makeSandbox();
  write(wt, 'src/app.ts', 'export const a = 1;\n');
  commit(wt, 'chore: first');
  const firstHead = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: wt,
    encoding: 'utf8',
  }).trim();

  // 再来一条提交（提交时刻更晚）
  write(wt, 'src/b.ts', 'export const b = 2;\n');
  commit(wt, 'chore: second');

  const eventsDir = mkdtempSync(join(tmpdir(), 'zelto-events-'));
  const sliceDir = join(eventsDir, 'test-slice');
  mkdirSync(sliceDir, { recursive: true });
  // 基线拍在**两条提交之后**（时刻在将来）——
  // 照时间戳判据，HEAD（第一条提交）时刻早于基线 → 判「没漂移」。
  writeFileSync(
    join(sliceDir, 'events.jsonl'),
    `${JSON.stringify({
      ts: '2099-01-01T00:00:00.000Z',
      type: 'reservation.acquired',
      payload: { baselineChanged: [], worktree: wt, baselineHead: secondHead(wt) },
    })}\n`,
  );

  // 把 HEAD 挪回**更早**的那条提交
  git(wt, 'checkout', '-q', firstHead);

  const result = attributeSlice({
    sliceId: 'test-slice',
    writes: ['src/app.ts'],
    repoRoot: wt,
    eventsDir,
    exemptPaths: ['src/other.ts'],
  });

  assert.equal(
    result.strength,
    'weak',
    'HEAD 挪到了更早的提交 —— 时间戳判据查不出，哈希判据必须查出 → 退弱判据',
  );
});

test('`baselineHead` 与当前 HEAD 一致 → 保持精确档', () => {
  const wt = makeSandbox();
  write(wt, 'src/app.ts', 'export const a = 1;\n');
  commit(wt, 'chore: init');
  const head = secondHead(wt);

  const eventsDir = mkdtempSync(join(tmpdir(), 'zelto-events-'));
  const sliceDir = join(eventsDir, 'test-slice');
  mkdirSync(sliceDir, { recursive: true });
  writeFileSync(
    join(sliceDir, 'events.jsonl'),
    `${JSON.stringify({
      ts: '2099-01-01T00:00:00.000Z',
      type: 'reservation.acquired',
      payload: { baselineChanged: [], worktree: wt, baselineHead: head },
    })}\n`,
  );

  write(wt, 'src/evil.ts', 'export const evil = true;\n');

  const result = attributeSlice({
    sliceId: 'test-slice',
    writes: ['src/app.ts'],
    repoRoot: wt,
    eventsDir,
  });

  assert.equal(result.strength, 'exact', 'HEAD 哈希与基线一致 → 没漂移 → 精确档');
  assert.deepEqual(result.violations, ['src/evil.ts']);
});

test('哈希判据**优先于**时间戳判据（不叠加）', () => {
  // 场景：HEAD 被挪到一条**更早**的提交（哈希判据：漂移），
  // 且基线时刻在**将来**（时间戳判据：不漂移）。
  // 两者结论相反 —— 强判据必须**赢**，
  // 否则「弱判据的漏判被强判据抵消」= 补记白做。
  const wt = makeSandbox();
  write(wt, 'src/app.ts', 'export const a = 1;\n');
  commit(wt, 'chore: first');
  const firstHead = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: wt,
    encoding: 'utf8',
  }).trim();
  write(wt, 'src/b.ts', 'export const b = 2;\n');
  commit(wt, 'chore: second');

  const eventsDir = mkdtempSync(join(tmpdir(), 'zelto-events-'));
  const sliceDir = join(eventsDir, 'test-slice');
  mkdirSync(sliceDir, { recursive: true });
  writeFileSync(
    join(sliceDir, 'events.jsonl'),
    `${JSON.stringify({
      ts: '2099-01-01T00:00:00.000Z',
      type: 'reservation.acquired',
      payload: { baselineChanged: [], worktree: wt, baselineHead: secondHead(wt) },
    })}\n`,
  );

  git(wt, 'checkout', '-q', firstHead);

  const result = attributeSlice({
    sliceId: 'test-slice',
    writes: ['src/app.ts'],
    repoRoot: wt,
    eventsDir,
    exemptPaths: ['src/other.ts'],
  });

  assert.equal(result.strength, 'weak', '强判据（哈希）必须赢过弱判据（时间戳）');
});

test('精确档的措辞**分两种情况**说盲区（不笼统）', () => {
  // 「精确」这个词听起来比实际更可靠 = 本 ADR 要消灭的那类误导。
  // 有/无 `baselineHead` 说的必须是**两句话**。
  const wt = makeSandbox();
  write(wt, 'src/app.ts', 'export const a = 1;\n');
  commit(wt, 'chore: init');
  const head = secondHead(wt);

  const mkEvents = (baselineHead: string | null): string => {
    const eventsDir = mkdtempSync(join(tmpdir(), 'zelto-events-'));
    const sliceDir = join(eventsDir, 'test-slice');
    mkdirSync(sliceDir, { recursive: true });
    writeFileSync(
      join(sliceDir, 'events.jsonl'),
      `${JSON.stringify({
        ts: '2099-01-01T00:00:00.000Z',
        type: 'reservation.acquired',
        payload: { baselineChanged: [], worktree: wt, ...(baselineHead ? { baselineHead } : {}) },
      })}\n`,
    );
    return eventsDir;
  };

  const withHead = attributeSlice({
    sliceId: 'test-slice',
    writes: ['src/app.ts'],
    repoRoot: wt,
    eventsDir: mkEvents(head),
  });
  const withoutHead = attributeSlice({
    sliceId: 'test-slice',
    writes: ['src/app.ts'],
    repoRoot: wt,
    eventsDir: mkEvents(null),
  });

  assert.notEqual(
    withHead.reason,
    withoutHead.reason,
    '有/无基线 HEAD 的盲区说明必须不同 —— 否则「精确」听起来比实际可靠',
  );
  assert.match(withHead.reason ?? '', /哈希|提交哈希/, '有基线 HEAD 时要说清走的是哈希比对');
  assert.match(withoutHead.reason ?? '', /时间戳/, '无基线 HEAD 时要说清退回的是时间戳比对');
});

test('事件里没有 `baselineHead`（历史事件）→ 退回时间戳判据，档位不因补记而变差', () => {
  const wt = makeSandbox();
  write(wt, 'src/app.ts', 'export const a = 1;\n');
  commit(wt, 'chore: init');

  const eventsDir = mkdtempSync(join(tmpdir(), 'zelto-events-'));
  const sliceDir = join(eventsDir, 'test-slice');
  mkdirSync(sliceDir, { recursive: true });
  writeFileSync(
    join(sliceDir, 'events.jsonl'),
    `${JSON.stringify({
      ts: '2099-01-01T00:00:00.000Z',
      type: 'reservation.acquired',
      payload: { baselineChanged: [], worktree: wt },
    })}\n`,
  );

  write(wt, 'src/evil.ts', 'export const evil = true;\n');

  const result = attributeSlice({
    sliceId: 'test-slice',
    writes: ['src/app.ts'],
    repoRoot: wt,
    eventsDir,
  });

  assert.equal(
    result.strength,
    'exact',
    '历史事件没有基线 HEAD → 走原来的时间戳判据（不漂移）→ 档位与补记前一致（不因补记而变差）',
  );
});

test('`readBaselineFromEvents` 读出 `baselineHead`（且只认 40 位十六进制）', () => {
  const eventsDir = mkdtempSync(join(tmpdir(), 'zelto-events-'));
  const sliceDir = join(eventsDir, 'test-slice');
  mkdirSync(sliceDir, { recursive: true });
  const good = 'a'.repeat(40);
  writeFileSync(
    join(sliceDir, 'events.jsonl'),
    `${JSON.stringify({
      ts: '2026-12-08T00:00:00.000Z',
      type: 'reservation.acquired',
      payload: { baselineChanged: ['a.ts'], worktree: 'C:/wt', baselineHead: good },
    })}\n`,
  );

  const read = readBaselineFromEvents(eventsDir, 'test-slice');
  assert.equal(read?.baselineHead, good, '40 位十六进制 → 认');

  // 写成别的形状 → 不认（当成「没有」）
  writeFileSync(
    join(sliceDir, 'events.jsonl'),
    `${JSON.stringify({
      ts: '2026-12-08T00:00:00.000Z',
      type: 'reservation.acquired',
      payload: { baselineChanged: ['a.ts'], worktree: 'C:/wt', baselineHead: 'not-a-hash' },
    })}\n`,
  );
  assert.equal(
    readBaselineFromEvents(eventsDir, 'test-slice')?.baselineHead,
    null,
    '不是 40 位十六进制 → 当成「没记」而不是「记了个怪东西」',
  );
});

// ─── 不变量 ───────────────────────────────────────────────────────────

test('core/audit 不 import adapters/（C2 / C6）', () => {
  const source = readFileSync(join(ROOT, 'src', 'core', 'audit', 'attribution.ts'), 'utf8');
  assert.ok(
    !/from\s+['"].*adapters/.test(source),
    'core/ 不得 import adapters/（依赖单向向下，C6）',
  );
});

test('归属判据是纯读取：不写任何文件', () => {
  const source = readFileSync(join(ROOT, 'src', 'core', 'audit', 'attribution.ts'), 'utf8');
  assert.ok(
    !/\bwriteFileSync\b|\bappendFileSync\b|\bmkdirSync\b|\brmSync\b/.test(source),
    '归属判据只读不写（判定必须无副作用）',
  );
});
