// ADR-166 · tag 名要在**创建的地方**校验
//
// 病灶（实测主干 b3f5211，2026-12-09）：
//   `planVersionTagName()` 只拼字符串，不判断结果合不合法；
//   `zelto version ship`（真正创建 tag 的地方）从不校验；
//   于是工具能为 `plan-prj-1792663328329` 这类计划打出一个
//   `scripts/tag-namespace.mjs` 判定非法的 tag，
//   而下一次 `build.mjs --release` 读全量 git tag，当场自锁。
//
// 这一组用例守四件事：
//   1. `checkVersionTagName` 对四种形态判定正确；
//   2. **等价性** —— 内核判定与脚本判定必须同结论
//      （两份正则必然并存：脚本要能独立跑，不能 import dist/）；
//   3. `version ship` 在源头拒绝非法名字（含 dry-run）；
//   4. `plan patch --tag` 也拒绝 —— 那是造出非法 tag 的第二条路。

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { checkVersionTagName, planVersionTagName } from '../src/core/version/branch.js';

// 编译后本文件在 `dist-test/tests/` —— 往上两级才是仓库根
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const TAG_SCRIPT = join(ROOT, 'scripts', 'tag-namespace.mjs');
const CLI = join(ROOT, 'dist', 'cli', 'index.js');

/** 跑 tag-namespace.mjs 校验一条 tag，返回退出码。 */
function scriptAccepts(tag: string): boolean {
  const res = spawnSync(process.execPath, [TAG_SCRIPT, tag], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  return res.status === 0;
}

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8' });
}

// ── 1. 四种形态 ─────────────────────────────────────────────────────────────

describe('ADR-166 决策一：checkVersionTagName 的判据', () => {
  it('版本锚点 plan-<13 位数字>/v<n> 合法', () => {
    for (const tag of [
      'plan-1795507341754/v1',
      'plan-1730563200000/v3',
      'plan-1000000000000/v10',
    ]) {
      const r = checkVersionTagName(tag);
      assert.equal(r.valid, true, `${tag} 应合法，实际：${r.reason}`);
      assert.equal(r.reason, null);
    }
  });

  it('发布锚点 v<major.minor.patch> 合法', () => {
    for (const tag of ['v0.6.0', 'v1.2.3', 'v10.0.0']) {
      const r = checkVersionTagName(tag);
      assert.equal(r.valid, true, `${tag} 应合法，实际：${r.reason}`);
    }
  });

  it('planId 不是 13 位数字 → 非法，且理由说**是哪个 id 不对**', () => {
    // 仓库里真有这种 id（`plan-prj-*` 基线计划）。
    const r = checkVersionTagName('plan-prj-1792663328329/v1');
    assert.equal(r.valid, false);
    assert.ok(
      r.reason?.includes('prj-1792663328329'),
      `理由应指出具体是哪个 planId 不合规，实际：${r.reason}`,
    );
    assert.ok(r.reason?.includes('13 位数字'), `理由应说明规则，实际：${r.reason}`);
  });

  it('裸 tag 与旧形态 → 非法', () => {
    for (const tag of ['v1', 'v2', 'vx', 'plan-0.7.1/v3', 'plan-abc/v1']) {
      const r = checkVersionTagName(tag);
      assert.equal(r.valid, false, `${tag} 应非法`);
      assert.ok(r.reason, `${tag} 被拒时应给出理由`);
    }
  });

  it('空字符串与空白 → 非法（fail closed）', () => {
    for (const tag of ['', '   ', '\t']) {
      assert.equal(
        checkVersionTagName(tag).valid,
        false,
        `"${tag}" 必须非法 —— 判不出来就是不合格，不是「放行」`,
      );
    }
  });
});

// ── 2. 等价性：内核判定 ⟺ 脚本判定 ───────────────────────────────────────────

describe('ADR-166 决策四：内核判定与 tag-namespace.mjs 必须同结论', () => {
  it('一组正反例逐条对照（两处任一处放宽就会红）', () => {
    const cases = [
      // 合法
      'plan-1795507341754/v1',
      'plan-1795507341754/v3',
      'v0.3.0',
      'v0.6.0',
      // 非法 —— 每一条都对应过真实病灶
      'plan-0.7.1/v3', // ADR-110 取代的旧形态（仓库里曾有）
      'plan-prj-1792663328329/v1', // 计划 id 不是 13 位数字（仓库里真有）
      'plan-1/v1', // 计划 id 太短（测试夹具里常见的形态）
      'v1', // 裸 tag
      'v2',
      'vx', // 非 semver 的裸 tag
      'plan-123/v1', // 12 位
      'plan-17955073417540/v1', // 14 位
      'plan-abc/v1', // 非数字
    ];

    for (const tag of cases) {
      const kernel = checkVersionTagName(tag).valid;
      const script = scriptAccepts(tag);
      assert.equal(
        kernel,
        script,
        `"${tag}" 的判定不一致：内核=${kernel}，脚本=${script}\n` +
          '两处判定必须同结论 —— 一处放宽而另一处没放宽，' +
          '就是「工具造出自己拒绝的东西」这个病本身。',
      );
    }
  });

  it('派生出的名字恒为合法形态（13 位数字的 plan id）', () => {
    for (const label of ['v1', 'v2', 'v3', '1', '10']) {
      const tag = planVersionTagName('plan-1795507341754', label);
      assert.equal(checkVersionTagName(tag).valid, true, `派生 ${tag} 应合法`);
      assert.equal(scriptAccepts(tag), true, `派生 ${tag} 应被脚本接受`);
    }
  });

  it('派生出的名字**可能**非法 —— 这正是要拦的（reald-world 形状）', () => {
    // 不校验就会打出一条非法 tag。断言「派生结果确实非法」，
    // 是在钉住「为什么必须先校验」这个前提。
    const tag = planVersionTagName('plan-prj-1792663328329', 'v1');
    assert.equal(
      checkVersionTagName(tag).valid,
      false,
      '派生函数本身不该负责合法性 —— 它只拼字符串。' +
        '合法性由 checkVersionTagName 判，调用方必须先判后打。',
    );
  });
});

// ── 3/4. 两个创建点 ─────────────────────────────────────────────────────────

/** 造一个最小可用项目：一个 confirmed 计划 + 一个已完成的切片 + 版本分支。 */
function makeProject(
  dir: string,
  opts: { planId: string; pinnedTag?: string; versionLabel?: string },
): void {
  // 版本 label 必须是**数字段**才能派生合法 tag（ADR-110 的 `/v<n>`）。
  // 夹具默认用 `vx`（非数字）来测「拒绝」路径；
  // 测「合法路径」的用例要显式传 `v9` 这种数字 label。
  const label = opts.versionLabel ?? 'vx';
  mkdirSync(dir, { recursive: true });
  git(['init', '-q', '-b', 'main'], dir);
  git(['config', 'user.email', 'test@zelto.local'], dir);
  git(['config', 'user.name', 'zelto test'], dir);
  writeFileSync(join(dir, 'keep.txt'), 'keep\n', 'utf-8');
  git(['add', '-A'], dir);
  git(['commit', '-q', '-m', 'init'], dir);
  const baseCommit = git(['rev-parse', 'HEAD'], dir).trim();

  git(['checkout', '-q', '-b', `version/${label}`], dir);
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'feature.txt'), 'feature\n', 'utf-8');
  git(['add', '-A'], dir);
  git(['commit', '-q', '-m', 'version work'], dir);
  git(['checkout', '-q', 'main'], dir);

  mkdirSync(join(dir, '.zelto', 'slices'), { recursive: true });
  mkdirSync(join(dir, '.zelto', 'versions'), { recursive: true });

  const version: Record<string, unknown> = {
    version: label,
    dependsOn: [],
    description: '测试版本',
    slices: [{ id: 'vx-slice', title: '片', module: 'm', writes: [] }],
    integrationTestDir: `tests/integration/${label}`,
    status: 'integrated',
    branch: `version/${label}`,
    baseCommit,
  };
  if (opts.pinnedTag !== undefined) version.tag = opts.pinnedTag;

  writeFileSync(
    join(dir, '.zelto', 'versions', `${opts.planId}.json`),
    JSON.stringify(
      {
        id: opts.planId,
        title: '测试计划',
        status: 'confirmed',
        createdAt: '2026-01-01T00:00:00.000Z',
        versions: [version],
      },
      null,
      2,
    ),
    'utf-8',
  );

  writeFileSync(
    join(dir, '.zelto', 'slices', 'vx-slice.json'),
    JSON.stringify(
      {
        id: 'vx-slice',
        title: '片',
        state: 'completed',
        spec: { path: 'specs/slices/vx-slice.md', frozenHash: null, frozenAt: null },
        acceptance: { dir: 'tests/acceptance/vx-slice/', oracleSrc: null },
        baseCommit: null,
        drift: { detected: false, reason: null, at: null },
        trace: { requirements: [], contracts: [], tests: [] },
        traceWaiver: null,
        baseline: false,
        writes: [],
        runs: [],
        clarifyRounds: 0,
        stall: { class: null, autoResolved: 0, gateRetries: 0 },
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      null,
      2,
    ),
    'utf-8',
  );
}

function runCli(cwd: string, args: string[]): { stdout: string; stderr: string; code: number } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf-8' });
  return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', code: r.status ?? -1 };
}

describe('ADR-166 决策二：version ship 在源头拒绝非法 tag 名', () => {
  let dir: string;
  let repo: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'zelto-adr166-'));
    repo = join(dir, 'repo');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  it('派生出的名字非法（plan id 不是 13 位）→ ship 非零退出，且不打 tag', () => {
    // label 用数字段 `v9` —— 这样**唯一**不合规的维度就是计划 id，
    // 用例才测得到「plan id 形态」这一条，而不是顺带测到「label 非数字」。
    makeProject(repo, { planId: 'plan-prj-1792663328329', versionLabel: 'v9' });

    const res = runCli(repo, ['version', 'ship', 'v9']);
    assert.notEqual(res.code, 0, `应当拒绝：${res.stdout}\n${res.stderr}`);

    const combined = res.stdout + res.stderr;
    assert.ok(
      combined.includes('INVALID_TAG_NAME'),
      `错误码应是 INVALID_TAG_NAME，实际输出：${combined}`,
    );
    assert.ok(combined.includes('plan-prj-1792663328329'), '错误信息应指出**会是哪个**名字');
    assert.ok(combined.includes('13 位数字'), `错误信息应说清是哪条规则，实际：${combined}`);
    assert.ok(
      combined.includes('--no-tag') || combined.includes('plan patch'),
      '错误信息应给出修法',
    );

    // 关键：git 里**不该**留下任何 tag（拒绝发生在创建之前）
    const tags = git(['tag', '-l'], repo).trim();
    assert.equal(tags, '', `被拒绝时不该留下 tag，实际：${tags}`);
  });

  it('人显式钉的 tag 非法（旧形态 plan-0.7.1/v3）→ ship 拒绝', () => {
    makeProject(repo, {
      planId: 'plan-1795507341754',
      pinnedTag: 'plan-0.7.1/v3',
      versionLabel: 'v9',
    });

    const res = runCli(repo, ['version', 'ship', 'v9']);
    assert.notEqual(res.code, 0, `应当拒绝：${res.stdout}\n${res.stderr}`);
    const combined = res.stdout + res.stderr;
    assert.ok(combined.includes('INVALID_TAG_NAME'));
    assert.ok(combined.includes('plan-0.7.1/v3'), `错误信息应指出钉的那个名字，实际：${combined}`);
    assert.equal(git(['tag', '-l'], repo).trim(), '', '不该留下 tag');
  });

  it('--dry-run 也走同一条校验（不因为只是预演就放行）', () => {
    makeProject(repo, { planId: 'plan-prj-1792663328329', versionLabel: 'v9' });

    const res = runCli(repo, ['version', 'ship', 'v9', '--dry-run']);
    assert.notEqual(res.code, 0, `dry-run 也应拒绝：${res.stdout}\n${res.stderr}`);
    assert.ok((res.stdout + res.stderr).includes('INVALID_TAG_NAME'));
  });

  it('--no-tag 时不校验名字（人明说不打 tag）', () => {
    // 计划 id 非法 + 不打 tag → 名字不参与任何事实，不该拦。
    makeProject(repo, { planId: 'plan-prj-1792663328329', versionLabel: 'v9' });

    const res = runCli(repo, ['version', 'ship', 'v9', '--no-tag']);
    assert.equal(
      res.code,
      0,
      `--no-tag 应当放行（名字不参与任何事实）：${res.stdout}\n${res.stderr}`,
    );
    assert.equal(git(['tag', '-l'], repo).trim(), '', '--no-tag 不打 tag');
  });

  it('合法计划 id + 合法派生名 → 行为不变（照常打 tag）', () => {
    // label 用 `v9`（数字段）—— 派生出来的 `plan-1795507341754/v9`
    // 才是 ADR-110 的合法形态。这条用例测的是「合法路径行为不变」。
    makeProject(repo, { planId: 'plan-1795507341754', versionLabel: 'v9' });

    const res = runCli(repo, ['version', 'ship', 'v9']);
    assert.equal(res.code, 0, `应成功：${res.stdout}\n${res.stderr}`);

    const tags = git(['tag', '-l'], repo).trim().split('\n').filter(Boolean);
    assert.deepEqual(
      tags,
      ['plan-1795507341754/v9'],
      `应打出派生名 plan-1795507341754/v9，实际：${tags.join(', ')}`,
    );
    // 打出来的名字自己也必须过校验 —— 闭环。
    assert.equal(checkVersionTagName(tags[0]).valid, true);
  });
});

describe('ADR-166 决策二：plan patch --tag 拒绝非法名字且不写盘', () => {
  let dir: string;
  let repo: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'zelto-adr166-patch-'));
    repo = join(dir, 'repo');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  it('钉一个旧形态 → 非零退出，计划文件未被改动', () => {
    makeProject(repo, { planId: 'plan-1795507341754', versionLabel: 'v9' });
    const planPath = join(repo, '.zelto', 'versions', 'plan-1795507341754.json');
    const before = readFileSync(planPath, 'utf-8');

    const res = runCli(repo, [
      'plan',
      'patch',
      'plan-1795507341754',
      '--version',
      'v9',
      '--tag',
      'plan-0.7.1/v3',
      '--yes',
    ]);

    assert.notEqual(res.code, 0, `应当拒绝：${res.stdout}\n${res.stderr}`);
    assert.ok((res.stdout + res.stderr).includes('INVALID_TAG_NAME'));

    // 拒绝发生在写盘之前 —— 文件必须字节不变（C4：没发生就不记）
    const after = readFileSync(planPath, 'utf-8');
    assert.equal(after, before, '被拒绝的修正不该改动计划文件');
  });

  it('钉一个合法名字 → 成功写入', () => {
    makeProject(repo, { planId: 'plan-1795507341754', versionLabel: 'v9' });

    const res = runCli(repo, [
      'plan',
      'patch',
      'plan-1795507341754',
      '--version',
      'v9',
      '--tag',
      'plan-1730563200000/v9',
      '--yes',
    ]);
    assert.equal(res.code, 0, `应成功：${res.stdout}\n${res.stderr}`);

    const plan = JSON.parse(
      readFileSync(join(repo, '.zelto', 'versions', 'plan-1795507341754.json'), 'utf-8'),
    ) as { versions: Array<{ version: string; tag?: string }> };
    assert.equal(plan.versions.find((v) => v.version === 'v9')?.tag, 'plan-1730563200000/v9');
  });

  it('--tag none 仍然允许（清掉记录不是钉名字）', () => {
    makeProject(repo, {
      planId: 'plan-1795507341754',
      pinnedTag: 'plan-1730563200000/v1',
      versionLabel: 'v9',
    });

    const res = runCli(repo, [
      'plan',
      'patch',
      'plan-1795507341754',
      '--version',
      'v9',
      '--tag',
      'none',
      '--yes',
    ]);
    assert.equal(res.code, 0, `--tag none 应放行：${res.stdout}\n${res.stderr}`);
  });
});
