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
import { readFileSync } from 'node:fs';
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

// ── 迁移时刻不许回填成 `frozenAt`（2026-12-08 修）───────────────────────
//
// 迁移脚本此前把 `acceptanceDigestAt` 回填成 `slice.spec.frozenAt` ——
// 也就是**冻结那一刻**。
//
// 但摘要是在**迁移那一刻**算出来的（`computeAcceptanceDigest` 读的是
// **今天**的验收目录内容）。写 `frozenAt` 是在说谎：
//
//   字段语义 = 「这份摘要是什么时候被物化的」。
//   `frozenAt` 回答的是「冻结是什么时候」—— 那是**另一个问题**。
//
// 后果：审计看到「摘要在冻结时刻锚定」，而真相是
// 「摘要在迁移时刻锚定，迁移是**自动**跑的、没有人的确认」——
// 那正是 ADR-159 决策 4 要挡的事（迁移脚本绝不能变成
// 「一个可以重置冻结基线的开关」）。假时刻把它**伪装**成了
// 「冻结时就锚好了」。
//
// 所以：时刻必须是**迁移的真实时刻**，且**晚于**冻结时刻。

describe('ADR-159 · 迁移的摘要时刻是真实时刻，不是 frozenAt', () => {
  const DIR2 = join(
    tmpdir(),
    `zelto-adr159-at-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );

  before(async () => {
    await mkdir(join(DIR2, '.zelto', 'slices'), { recursive: true });
    await mkdir(join(DIR2, '.zelto', 'events'), { recursive: true });
    git(['init', '-q'], DIR2);
    git(['config', 'user.email', 'test@example.com'], DIR2);
    git(['config', 'user.name', 'test'], DIR2);
    git(['config', 'core.autocrlf', 'false'], DIR2);
    await writeFile(join(DIR2, '.gitignore'), 'dist/\n.zelto/\n', 'utf8');
  });

  after(async () => {
    await rm(DIR2, { recursive: true, force: true });
  });

  it('迁移后 acceptanceDigestAt 是**迁移时刻**（不是 frozenAt）', async () => {
    const id = 'timestamp-slice';
    await mkdir(join(DIR2, 'tests', 'acceptance', id), { recursive: true });
    await writeFile(join(DIR2, 'tests', 'acceptance', id, 'a.test.cjs'), 'ok\n', 'utf8');

    git(['add', '-A'], DIR2);
    git(['commit', '-q', '-m', 'baseline'], DIR2);
    const landedAt = git(['log', '-1', '--format=%cI'], DIR2).trim();

    // 冻结时刻 = 2020 年（远早于一切）—— 故意留出巨大差距，
    // 这样「写成了 frozenAt」与「写成了迁移时刻」不可能混淆。
    const frozenAt = '2020-01-01T00:00:00.000Z';
    await writeFile(
      join(DIR2, '.zelto', 'slices', `${id}.json`),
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
            boundaryHash: `sha256:${'c'.repeat(64)}`,
          },
          acceptance: { dir: `tests/acceptance/${id}/` },
        },
        null,
        2,
      ),
      'utf8',
    );

    // 冻结之后的合法工程改动 → 有提交佐证 → 放行
    await writeFile(join(DIR2, 'tests', 'acceptance', id, 'a.test.cjs'), 'ok // updated\n', 'utf8');
    git(['add', '-A'], DIR2);
    git(['commit', '-q', '-m', 'refactor: 验收套件重构'], DIR2);

    // 真跑迁移（**不** dry-run —— dry-run 不写文件）
    await mkdir(join(DIR2, 'dist'), { recursive: true });
    await cp(join(REPO, 'dist', 'core'), join(DIR2, 'dist', 'core'), { recursive: true });
    const script = join(REPO, 'scripts', 'migrate-adr159-boundary.mjs');
    execFileSync('node', [script, '--root', DIR2], {
      cwd: DIR2,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const slice = JSON.parse(
      readFileSync(join(DIR2, '.zelto', 'slices', `${id}.json`), 'utf8'),
    ) as {
      spec: { acceptanceDigestAt: string | null; frozenAt: string };
    };

    assert.ok(slice.spec.acceptanceDigestAt, '摘要时刻必须被物化');
    assert.notEqual(
      slice.spec.acceptanceDigestAt,
      frozenAt,
      '摘要时刻**不许**回填成 frozenAt —— 摘要是迁移时刻算出来的',
    );
    const at = Date.parse(slice.spec.acceptanceDigestAt);
    const landed = Date.parse(landedAt);
    assert.ok(
      at >= landed,
      `摘要时刻必须晚于验收套件落地时刻，实际：${slice.spec.acceptanceDigestAt} vs ${landedAt}`,
    );
  });
});

// ── 退出码：有拒绝片时必须非 0（ADR-159 决策 12，2026-12-08 补）────────
//
// ## 病灶
//
// 迁移脚本此前**无论拒绝多少片都 exit 0** —— 于是：
//
//   「迁移跑过了」  ==  「迁移**全跑过了**」
//
// 在 CI 里长得**一模一样**。
//
// 而拒绝片的验收摘要**仍是旧的**、边界摘要也还是 ADR-153 口径 ——
// 它们**没**被迁。但退出码说「成功」，CI 绿灯，
// 人以为存量处置完了。
//
// ## 为什么退出码是唯一的通道
//
// 迁移脚本本来**不该**自己决定「拒绝片怎么办」——
// 决策 4：迁移脚本绝不能变成「一个可以重置冻结基线的开关」。
// 让人逐片决定是 `reanchor` 还是 `sign --revise`。
//
// **正因为它不决定，就必须把「没决定」说出来** ——
// 而清单已经在 stdout 了，CI 看的却是**退出码**。
//
// 所以：有拒绝片 → 退出码非 0 + stderr 说清「迁移**未完成**」。

describe('ADR-159 · 迁移脚本的退出码（有拒绝片时非 0）', () => {
  const DIR3 = join(
    tmpdir(),
    `zelto-adr159-exit-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );

  /** 跑迁移脚本，返回 { code, stdout, stderr }。 */
  function runMigrationRaw(root: string): { code: number; stdout: string; stderr: string } {
    const script = join(REPO, 'scripts', 'migrate-adr159-boundary.mjs');
    try {
      const stdout = execFileSync('node', [script, '--dry-run', '--root', root], {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { code: 0, stdout, stderr: '' };
    } catch (err) {
      const e = err as { status?: number; stdout?: string; stderr?: string };
      return { code: e.status ?? -1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
    }
  }

  before(async () => {
    await mkdir(join(DIR3, '.zelto', 'slices'), { recursive: true });
    await mkdir(join(DIR3, '.zelto', 'events'), { recursive: true });
    git(['init', '-q'], DIR3);
    git(['config', 'user.email', 'test@example.com'], DIR3);
    git(['config', 'user.name', 'test'], DIR3);
    git(['config', 'core.autocrlf', 'false'], DIR3);
    await writeFile(join(DIR3, '.gitignore'), 'dist/\n.zelto/\n', 'utf8');
  });

  after(async () => {
    await rm(DIR3, { recursive: true, force: true });
  });

  it('有拒绝片 → 退出码非 0，且 stderr 说清「迁移未完成」', async () => {
    const id = 'refused-slice';
    await mkdir(join(DIR3, 'tests', 'acceptance', id), { recursive: true });
    await writeFile(join(DIR3, 'tests', 'acceptance', id, 'a.test.cjs'), 'ok\n', 'utf8');

    git(['add', '-A'], DIR3);
    git(['commit', '-q', '-m', 'baseline'], DIR3);
    const landedAt = git(['log', '-1', '--format=%cI'], DIR3).trim();

    await writeFile(
      join(DIR3, '.zelto', 'slices', `${id}.json`),
      JSON.stringify(
        {
          id,
          title: id,
          state: 'completed',
          writes: ['src/a.ts'],
          spec: {
            path: `specs/slices/${id}.md`,
            frozenHash: 'sha256:spec',
            frozenAt: new Date(Date.parse(landedAt) - 1000).toISOString(),
            boundaryHash: `sha256:${'d'.repeat(64)}`,
          },
          acceptance: { dir: `tests/acceptance/${id}/` },
        },
        null,
        2,
      ),
      'utf8',
    );

    // 改验收文件但**不提交** → 篡改的形状 → 拒绝
    await writeFile(
      join(DIR3, 'tests', 'acceptance', id, 'a.test.cjs'),
      '// 断言被放宽\nok\n',
      'utf8',
    );

    await mkdir(join(DIR3, 'dist'), { recursive: true });
    await cp(join(REPO, 'dist', 'core'), join(DIR3, 'dist', 'core'), { recursive: true });

    const { code, stdout, stderr } = runMigrationRaw(DIR3);

    assert.notEqual(code, 0, '有拒绝片时退出码必须非 0 —— 否则 CI 绿灯 = 人以为存量处置完了');
    assert.match(
      stdout,
      /拒绝迁移（验收内容被改过且无提交佐证）：1/,
      '拒绝清单仍在 stdout（人能抓取）',
    );
    assert.match(stderr, /未完成/, 'stderr 必须说清「迁移**未完成**」—— 只说「不行」等于把人赶走');
    assert.match(stderr, /1 片被拒绝/, 'stderr 必须说清有几片没迁完');
  });

  it('没有拒绝片 → 退出码 0（别把正常迁移也判成失败）', async () => {
    const DIR4 = join(
      tmpdir(),
      `zelto-adr159-exit-ok-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    );
    await mkdir(join(DIR4, '.zelto', 'slices'), { recursive: true });
    await mkdir(join(DIR4, '.zelto', 'events'), { recursive: true });
    git(['init', '-q'], DIR4);
    git(['config', 'user.email', 'test@example.com'], DIR4);
    git(['config', 'user.name', 'test'], DIR4);
    git(['config', 'core.autocrlf', 'false'], DIR4);
    await writeFile(join(DIR4, '.gitignore'), 'dist/\n.zelto/\n', 'utf8');

    const id = 'clean-slice';
    await mkdir(join(DIR4, 'tests', 'acceptance', id), { recursive: true });
    await writeFile(join(DIR4, 'tests', 'acceptance', id, 'a.test.cjs'), 'ok\n', 'utf8');
    git(['add', '-A'], DIR4);
    git(['commit', '-q', '-m', 'baseline'], DIR4);
    const landedAt = git(['log', '-1', '--format=%cI'], DIR4).trim();

    await writeFile(
      join(DIR4, '.zelto', 'slices', `${id}.json`),
      JSON.stringify(
        {
          id,
          title: id,
          state: 'completed',
          writes: ['src/a.ts'],
          spec: {
            path: `specs/slices/${id}.md`,
            frozenHash: 'sha256:spec',
            frozenAt: new Date(Date.parse(landedAt) - 1000).toISOString(),
            boundaryHash: `sha256:${'e'.repeat(64)}`,
          },
          acceptance: { dir: `tests/acceptance/${id}/` },
        },
        null,
        2,
      ),
      'utf8',
    );

    // 冻结之后的合法工程改动 → 有提交佐证 → 放行 → 不该有拒绝片
    await writeFile(join(DIR4, 'tests', 'acceptance', id, 'a.test.cjs'), 'ok // updated\n', 'utf8');
    git(['add', '-A'], DIR4);
    git(['commit', '-q', '-m', 'refactor'], DIR4);

    await mkdir(join(DIR4, 'dist'), { recursive: true });
    await cp(join(REPO, 'dist', 'core'), join(DIR4, 'dist', 'core'), { recursive: true });

    const { code, stdout } = runMigrationRaw(DIR4);

    assert.equal(code, 0, '没有拒绝片 → 退出码 0');
    assert.match(stdout, /拒绝迁移（验收内容被改过且无提交佐证）：0/);

    await rm(DIR4, { recursive: true, force: true });
  });
});
