// ADR-159 决策 10：迁移脚本的「验收内容被改过」豁免（提交佐证判据）。
//
// ## 病灶
//
// 「验收内容被人改过」有两种，性质**完全不同**：
//
// - **篡改** —— 有人把验收断言放宽，好让某片通过。
//   这是 ADR-153 §1 要挡的那件事，**永远不能**自动迁移。
// - **合法工程改动** —— 后续 ADR / 重构改了验收套件
//   （ADR-144 把 9 份排除表收敛成一份登记表、ADR-156 收口、ADR-154 扩保护域……）。
//   改动是**被评审过的提交**，不是偷偷摸摸的手改。
//
// 原来的守卫分不开这两者 —— 它只看「内容变没变」，
// 于是合法改动的片永远拒绝迁移，而它们的漂移**用户根本看不到**
// （`zelto check` 对 completed 片报 `passed:true`；gate 只在 frozen 片上跑）。
//
// ## 判据
//
// 放行的条件是**可审计**：验收目录没有未提交改动，
// **且**冻结之后有提交动过它（每个提交都真的改了那个目录下的文件）。
//
// 本文件钉住两条线（**两头都要有牙齿**）：
//   1. 改动**有**提交佐证 → 放行（否则合法的工程改动永远卡住）；
//   2. 改动**没有**提交佐证（= 篡改的形状）→ **拒绝**，
//   　 且理由要说清「改动无出处」。
//
// 只钉住第 1 条的话，「豁免」就变成了「无条件放行」——
// 那正是 ADR-153 §1 要防的后门。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

/** 仓库根 —— 脚本按 `--root` 找 `dist/`，所以编译产物要从这里搬。 */
const REPO = process.cwd();

const DIR = join(
  tmpdir(),
  `zelto-adr159-exempt-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
);

/** 跑 git（失败即抛 —— 不静默吞掉）。 */
function git(args: string[], cwd = DIR): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

/** 造一个切片文件。 */
async function writeSlice(id: string, frozenAt: string, boundaryHash: string): Promise<void> {
  await writeFile(
    join(DIR, '.zelto', 'slices', `${id}.json`),
    JSON.stringify(
      {
        id,
        title: id,
        state: 'completed',
        writes: ['src/a.ts'],
        spec: {
          path: `specs/slices/${id}.md`,
          frozenHash: 'sha256:spec',
          frozenAt,
          boundaryHash,
        },
        acceptance: { dir: `tests/acceptance/${id}/` },
      },
      null,
      2,
    ),
    'utf8',
  );
}

/** 跑迁移脚本（dry-run），返回它的 stdout。 */
async function runMigration(): Promise<string> {
  // 脚本按 `--root` 找 `dist/` —— 把编译产物搬进夹具。
  await mkdir(join(DIR, 'dist'), { recursive: true });
  await cp(join(REPO, 'dist', 'core'), join(DIR, 'dist', 'core'), { recursive: true });

  const script = join(REPO, 'scripts', 'migrate-adr159-boundary.mjs');
  try {
    return execFileSync('node', [script, '--dry-run', '--root', DIR], {
      cwd: DIR,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    // 脚本退出码非 0 时 stdout 仍有诊断内容 —— 那正是我们要看的。
    return String((err as { stdout?: string }).stdout ?? '');
  }
}

describe('ADR-159 · 迁移豁免的提交佐证判据', () => {
  before(async () => {
    await mkdir(join(DIR, '.zelto', 'slices'), { recursive: true });
    await mkdir(join(DIR, '.zelto', 'events'), { recursive: true });
    git(['init', '-q']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'test']);
    git(['config', 'core.autocrlf', 'false']);
    // .gitignore 挡住 dist/ 与 .zelto/ —— 否则它们会混进提交，
    // 让「提交佐证」判据读到无关的文件。
    await writeFile(join(DIR, '.gitignore'), 'dist/\n.zelto/\n', 'utf8');
  });

  after(async () => {
    await rm(DIR, { recursive: true, force: true });
  });

  it('改动**有**提交佐证 → 放行，并记下佐证提交', async () => {
    const id = 'committed-change';
    await mkdir(join(DIR, 'tests', 'acceptance', id), { recursive: true });
    await writeFile(join(DIR, 'tests', 'acceptance', id, 'a.test.cjs'), 'ok\n', 'utf8');

    // 第一次提交 —— 这是「验收套件落地」的基线
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'baseline']);
    const landedAt = git(['log', '-1', '--format=%cI']).trim();

    // 冻结时刻 = 验收套件落地**之前**（真实形状：先冻结，
    // 验收套件在 run 阶段的隔离工作树里写出来，之后才进主库）。
    // 往前挪一秒 —— 免得跟提交时间同秒，判据分不清「之前」还是「之后」。
    await writeSlice(
      id,
      new Date(Date.parse(landedAt) - 1000).toISOString(),
      `sha256:${'a'.repeat(64)}`,
    );

    // 冻结**之后**的合法工程改动 —— 进提交
    await writeFile(join(DIR, 'tests', 'acceptance', id, 'a.test.cjs'), 'ok // updated\n', 'utf8');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'refactor: 验收套件重构']);

    const out = await runMigration();
    // 断言看**豁免清单**而不是「已迁移」—— 两个用例共用一个夹具，
    // 迁移计数是全局的（第二片也会被处理）。
    assert.match(out, /豁免：1/, `有提交佐证就该放行，实际输出：\n${out}`);
    assert.match(out, new RegExp(id));
    assert.match(out, /拒绝迁移（验收内容被改过且无提交佐证）：0/);
  });

  it('改动**没有**提交佐证（篡改的形状）→ **拒绝**，且理由说清「无出处」', async () => {
    const id = 'uncommitted-change';
    await mkdir(join(DIR, 'tests', 'acceptance', id), { recursive: true });
    await writeFile(join(DIR, 'tests', 'acceptance', id, 'a.test.cjs'), 'ok\n', 'utf8');

    git(['add', '-A']);
    git(['commit', '-q', '-m', 'baseline 2']);
    const landedAt = git(['log', '-1', '--format=%cI']).trim();

    await writeSlice(
      id,
      new Date(Date.parse(landedAt) - 1000).toISOString(),
      `sha256:${'b'.repeat(64)}`,
    );

    // 改验收文件但**不提交** —— 这就是篡改的形状：
    // 今天的验收内容不在任何提交里，没人评审过。
    await writeFile(
      join(DIR, 'tests', 'acceptance', id, 'a.test.cjs'),
      '// 断言被放宽\nok\n',
      'utf8',
    );

    const out = await runMigration();
    // 断言看**拒绝计数**而不是「已迁移」—— 两个用例共用一个夹具，
    // 合法的那片也会被迁移掉（已迁移计数是全局的）。
    assert.match(out, /拒绝迁移（验收内容被改过且无提交佐证）：1/);
    assert.match(out, new RegExp(id));
    // 理由必须说清**为什么** —— 只说「不行」等于把人赶走。
    assert.match(out, /未提交改动|改动无出处/);
  });
});
