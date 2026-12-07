import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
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
