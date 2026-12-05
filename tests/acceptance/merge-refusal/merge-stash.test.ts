// ADR-158 决策五：`zelto merge stash` —— 工作区脏时的一键修
//
// 为什么要这份验收：
//
// 单元测试能测「判据函数返回什么」，但测不了「**真的没把不该动的文件弄丢**」。
//
// 那恰恰是这条命令**最危险的失败模式**：
// 裸 `git stash` 会把 zelto 自己的规格副本（`specs/slices/**`）与
// 运行时状态文件（`.zelto/**`）一起卷进 stash ——
// 那不是「解开卡点」，是**制造新的损坏**（追溯链的出处没了）。
//
// 所以这份验收盯三件事：
//
// 1. **挡路的改动被暂存了**（命令有用）；
// 2. **zelto 自己的文件没被卷进去**（没制造损坏）—— 这条最要紧；
// 3. **未跟踪文件不暂存**（暂存等于把人写的东西从工作区拿走）。
//
// 跑的是**真实 CLI 进程**（`dist/cli/index.js`）+ **真实 git 仓库** ——
// `git stash` 的行为没法在假仓库上测。

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';

const ZELTO_CLI = join(process.cwd(), 'dist', 'cli', 'index.js');
const TEST_DIR = join(tmpdir(), `zelto-accept-stash-${Date.now()}`);
const ZELTO_DIR = join(TEST_DIR, '.zelto');
const SLICES_DIR = join(ZELTO_DIR, 'slices');
const EVENTS_DIR = join(ZELTO_DIR, 'events');
const LOCKS_DIR = join(ZELTO_DIR, 'locks');
const CONFIG_PATH = join(ZELTO_DIR, 'config.yaml');
const SPEC_DIR = join(TEST_DIR, 'specs', 'slices');
const POLICY_DIR = join(TEST_DIR, 'policy');

interface StashJson {
  ok: boolean;
  error: string | null;
  reason?: string;
  stashed?: string[];
  leftUntracked?: string[];
}

function git(...args: string[]): { stdout: string; stderr: string; status: number | null } {
  const result = spawnSync('git', args, {
    cwd: TEST_DIR,
    encoding: 'utf-8',
  });
  return { stdout: result.stdout ?? '', stderr: result.stderr ?? '', status: result.status };
}

/**
 * 跑一条 **必须成功** 的 git 命令。
 *
 * **为什么要有这个**：原先的 `git()` 把退出码返回给调用方，而**没人看**。
 * 于是「`git commit` 失败了」这件事被静默吞掉，后果是工作区还脏着，
 * 而用例把它读成「暂存把不该暂存的文件也暂存了」——
 * **报出来的现象与真正的原因差了十万八千里**。
 *
 * 这类「前提失败伪装成断言失败」的误报，比断言红本身更难查：
 * 红在断言上，人会去查被测代码，而真凶在 setup 里。
 */
function gitOk(...args: string[]): void {
  const r = git(...args);
  if (r.status !== 0) {
    throw new Error(
      `git ${args.join(' ')} 失败（退出码 ${r.status}）—— 用例前提没立住：\n${r.stderr}\n${r.stdout}`,
    );
  }
}

function zeltoJson(...args: string[]): { data: StashJson; status: number | null } {
  const result = spawnSync('node', [ZELTO_CLI, ...args], {
    cwd: TEST_DIR,
    encoding: 'utf-8',
    env: { ...process.env, ZELTO_DIR: TEST_DIR },
  });
  try {
    return { data: JSON.parse(result.stdout) as StashJson, status: result.status };
  } catch {
    throw new Error(
      `命令输出不是合法 JSON（退出码 ${result.status}）：\n${result.stdout}\n${result.stderr}`,
    );
  }
}

/** 造一片（状态文件 + 规格文件）。 */
async function setupSlice(id: string) {
  const slice = {
    id,
    title: `Slice ${id}`,
    state: 'frozen',
    spec: { path: `specs/slices/${id}.md`, frozenHash: `sha256:${id}-hash` },
    frozenAt: new Date().toISOString(),
    acceptance: { dir: `tests/acceptance/${id}/`, oracleSrc: null },
    baseCommit: null,
    drift: { detected: false, reason: null, at: null },
    trace: { requirements: ['REQ-1'], contracts: ['CT-1'], tests: [`tests/${id}.test.ts`] },
    traceWaiver: null,
    writes: ['src/**/*.ts'],
    runs: [],
    stall: { class: null, autoResolved: 0, gateRetries: 0 },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  await writeFile(join(SLICES_DIR, `${id}.json`), JSON.stringify(slice, null, 2), 'utf-8');
  await writeFile(join(SPEC_DIR, `${id}.md`), `# ${id}\n`, 'utf-8');
}

describe('zelto merge stash —— 一键修（ADR-158 决策五）', { concurrency: false }, () => {
  before(async () => {
    await mkdir(SLICES_DIR, { recursive: true });
    await mkdir(EVENTS_DIR, { recursive: true });
    await mkdir(LOCKS_DIR, { recursive: true });
    await mkdir(SPEC_DIR, { recursive: true });
    await mkdir(POLICY_DIR, { recursive: true });
    await mkdir(join(TEST_DIR, 'src'), { recursive: true });
    await writeFile(
      CONFIG_PATH,
      `agent:
  command: npx claude-code
gate:
  commands:
    - name: test
      run: node --test
  timeoutSec: 120
  retry:
    max: 2
`,
      'utf-8',
    );

    // 真实 git 仓库 —— `git stash` 的行为没法在假仓库上测。
    gitOk('init', '-b', 'main');
    gitOk('config', 'user.email', 'test@example.com');
    gitOk('config', 'user.name', 'tester');
    await writeFile(join(TEST_DIR, 'src', 'app.ts'), 'export const a = 1;\n', 'utf-8');
    gitOk('add', '-A');
    gitOk('commit', '-m', 'init');
  });

  after(async () => {
    await rm(TEST_DIR, { recursive: true, force: true });
  });

  /**
   * 每个用例前把工作区**清干净**。
   *
   * **为什么需要**：这个文件里的 6 个用例**共用一个仓库**，
   * 而前面的用例会留下未跟踪文件（`src/new.ts`）、stash 条目、
   * 以及被暂存后 revert 的改动 —— 那些会渗进后面的用例。
   *
   * 后果不是「用例之间互相干扰」这么轻描淡写：
   * 后面的用例会因此**前提不成立**，于是红在一个**与被测代码无关**的断言上。
   * 人会去查被测代码，真凶在 setup —— 这种误报最难查。
   */
  beforeEach(async () => {
    // 未跟踪的先删掉（`git clean` 不动已跟踪文件）。
    //
    // **必须排除 zelto 自己的目录** —— `.zelto/`（运行时状态）与
    // `specs/`（规格副本）都是**未跟踪**的，`git clean -fd` 会连根拔掉。
    // 拔掉之后 `setupSlice` 写切片状态/规格时就 ENOENT 了。
    gitOk('clean', '-fd', '-e', '.zelto/', '-e', 'specs/');
    // 把工作区恢复到最后一次提交
    gitOk('reset', '--hard', 'HEAD');
    // 清掉 stash 条目 —— 它们不影响本次断言，但留着会让「暂存了几条」变模糊
    git('stash', 'clear');

    // 保险：万一前面的 clean 漏了什么，目录得在
    await mkdir(SLICES_DIR, { recursive: true });
    await mkdir(EVENTS_DIR, { recursive: true });
    await mkdir(LOCKS_DIR, { recursive: true });
    await mkdir(SPEC_DIR, { recursive: true });
    await mkdir(POLICY_DIR, { recursive: true });
  });

  /** 把工作区弄脏：改一个受管文件 + 加一个未跟踪文件。 */
  async function dirtyWorktree() {
    await writeFile(join(TEST_DIR, 'src', 'app.ts'), 'export const a = 2;\n', 'utf-8');
    await writeFile(join(TEST_DIR, 'src', 'new.ts'), 'export const b = 1;\n', 'utf-8');
  }

  it('挡路的改动被暂存 —— 命令有用', async () => {
    await setupSlice('adr158-stash-basic');
    await dirtyWorktree();

    const { data, status } = zeltoJson('merge', 'stash', 'adr158-stash-basic', '--json');

    assert.equal(status, 0, `暂存应成功，实际：${JSON.stringify(data)}`);
    assert.equal(data.ok, true);
    assert.ok(
      data.stashed?.some((p) => p.includes('app.ts')),
      `应暂存被改的 app.ts，实际：${JSON.stringify(data.stashed)}`,
    );
  });

  it('**zelto 自己的规格副本不被卷进去** —— 不能制造损坏', async () => {
    // 这条最要紧：暂存掉规格副本 = 追溯链的出处没了。
    // 规格副本是 zelto 自己写的产物，不是「人改的代码」——
    // 合并守卫**豁免**它，一键修也必须**同样豁免**。
    await setupSlice('adr158-stash-spec');
    await dirtyWorktree();

    const { data } = zeltoJson('merge', 'stash', 'adr158-stash-spec', '--json');

    assert.ok(data.stashed, '应有暂存清单');
    for (const p of data.stashed ?? []) {
      assert.ok(
        !p.includes('specs/slices/'),
        `规格副本不该被暂存（那是 zelto 自己的产物，暂存它=制造损坏），实际暂存了：${p}`,
      );
    }
  });

  it('**运行时状态文件不被卷进去** —— 不能制造损坏', async () => {
    // `.zelto/**` 是运行时的账（切片状态、签字请求、事件流）。
    // 暂存掉它们 = 追溯链断在这里。
    await setupSlice('adr158-stash-state');
    await dirtyWorktree();

    const { data } = zeltoJson('merge', 'stash', 'adr158-stash-state', '--json');

    for (const p of data.stashed ?? []) {
      assert.ok(!p.includes('.zelto/'), `运行时状态不该被暂存，实际暂存了：${p}`);
    }
  });

  it('**未跟踪文件不暂存** —— 暂存等于把人写的东西拿走', async () => {
    // `git stash` 默认不管未跟踪文件。要管它得显式 `--include-untracked`，
    // 而那会把人新写的文件从工作区挪走 —— 人会以为文件丢了。
    // 所以这里只**报告**，不动它。
    await setupSlice('adr158-stash-untracked');
    await dirtyWorktree();

    const { data } = zeltoJson('merge', 'stash', 'adr158-stash-untracked', '--json');

    assert.ok(
      data.leftUntracked?.some((p) => p.includes('new.ts')),
      `未跟踪文件应被报告，实际：${JSON.stringify(data.leftUntracked)}`,
    );
    for (const p of data.stashed ?? []) {
      assert.ok(!p.includes('new.ts'), '未跟踪文件不该被暂存');
    }
    // 文件还在工作区里 —— 人没丢东西。
    const stillThere = await readFile(join(TEST_DIR, 'src', 'new.ts'), 'utf-8').catch(() => null);
    assert.ok(stillThere !== null, '未跟踪文件必须还在工作区');
  });

  it('工作区干净时不报错 —— 明确说「没东西可暂存」', async () => {
    await setupSlice('adr158-stash-clean');

    const { data, status } = zeltoJson('merge', 'stash', 'adr158-stash-clean', '--json');

    assert.equal(status, 0);
    assert.equal(data.ok, true);
    assert.deepEqual(data.stashed ?? [], [], '没东西可暂存');
  });

  it('路径里的 glob 字符**按字面匹配** —— 不能误暂存别的文件', async () => {
    // git 的 pathspec **默认是 glob**（`**`、`?`、`[` 都有特殊含义）。
    // 所以 `git stash push -- "f[1].txt"` 会命中 **`f1.txt`** ——
    // 把一个**没挡路**的文件也暂存了。
    //
    // 那不是小毛病：暂存会把人写的改动从工作区拿走。
    // 静默暂存了不该暂存的文件 = 人以为改动还在，实际不在。
    //
    // 所以每个路径要加 `:(literal)`（git 的 pathspec magic，关闭通配）。
    //
    // **注意**：这两个文件必须是**已被 git 跟踪**的 ——
    // 未跟踪文件按设计**不暂存**（只报告），那是另一条规则。
    //
    // 而且 `f1.ts` 必须**是干净的** —— 它是「碰巧同前缀的另一个文件」，
    // 不是挡路的那个。只有它干净，才能验出「有没有被 glob 误伤」。
    await setupSlice('adr158-stash-glob');
    await writeFile(join(TEST_DIR, 'src', 'f[1].ts'), 'export const a = 1;\n', 'utf-8');
    await writeFile(join(TEST_DIR, 'src', 'f1.ts'), 'export const b = 1;\n', 'utf-8');
    git('add', '-A');
    git('commit', '-m', 'add glob-named files');

    // 只改**字面那个** —— `f1.ts` 保持干净。
    await writeFile(join(TEST_DIR, 'src', 'f[1].ts'), 'export const a = 2;\n', 'utf-8');

    const { data } = zeltoJson('merge', 'stash', 'adr158-stash-glob', '--json');

    // 字面文件被暂存
    assert.ok(
      data.stashed?.some((p) => p.includes('f[1].ts')),
      `字面路径应被暂存，实际：${JSON.stringify(data.stashed)}`,
    );
    // 但**不该**误伤 f1.ts（它没挡路）
    assert.ok(
      !data.stashed?.some((p) => p.endsWith('f1.ts')),
      `不该误暂存 f1.ts（glob 误伤），实际：${JSON.stringify(data.stashed)}`,
    );
  });
});
