// Guard: `pnpm lint` must FAIL on bad code.
//
// Why this file exists: the repo once depended on `biome@0.3.3` — an
// unrelated npm package ("a simple way to manage environment variables on a
// per-project basis") that happens to ship a `biome` bin. That bin exits 0 on
// anything, so `pnpm lint` was green forever and `biome.json` was never
// executed. Every "npm run lint 通过" claim in the ADRs was vacuous.
//
// This test pins the *toolchain*, not the code style: it asserts that the
// `biome` binary the repo actually invokes is the real linter.
//
//判据（three checks, all must hold）:
//   1. `biome --version` reports a 2.x version (the real @biomejs/biome).
//   2. The installed package's `name` is `@biomejs/biome`.
//   3. Running the linter on a deliberately-broken file exits NON-zero.
//
// A regression to any look-alike package fails #2 or #3 immediately.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const _ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function findRepoRoot(from: string): string {
  let dir = from;
  for (let i = 0; i < 10; i++) {
    if (existsSync(join(dir, 'package.json')) && existsSync(join(dir, 'biome.json'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`找不到仓库根（从 ${from} 向上没碰到 package.json + biome.json）`);
}

const REPO = findRepoRoot(dirname(fileURLToPath(import.meta.url)));

/** 跑仓库里实际装着的 biome 可执行文件。 */
function runBiome(args: string[], cwd = REPO): { status: number; stdout: string; stderr: string } {
  // 直接跑 `node_modules/@biomejs/biome/bin/biome`（JS 入口）——
  // 不走 .cmd、不开 shell：既避开 Windows 的 shell 拼接，
  // 也避开 DEP0190（shell: true 会把参数原样拼接，有注入面）。
  const entry = join(REPO, 'node_modules', '@biomejs', 'biome', 'bin', 'biome');
  const result = spawnSync(process.execPath, [entry, ...args], {
    cwd,
    encoding: 'utf-8',
  });
  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

describe('lint 工具链是真的（ZD-063 之后的第 N 次假绿事故防线）', () => {
  it('装的是 @biomejs/biome，不是同名冒牌货', () => {
    const pkgPath = join(REPO, 'node_modules', '@biomejs', 'biome', 'package.json');
    assert.ok(
      existsSync(pkgPath),
      'node_modules/@biomejs/biome 不存在 —— 依赖装错了（或者是那个管环境变量的同名包）',
    );
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'));
    assert.equal(pkg.name, '@biomejs/biome');
  });

  it('package.json 声明的是 @biomejs/biome', () => {
    const pkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf-8'));
    const dev = pkg.devDependencies ?? {};
    assert.ok(dev['@biomejs/biome'], 'package.json 的 devDependencies 里没有 @biomejs/biome');
    // 那个冒牌包不该再出现 —— 它会劫持 `biome` 这个 bin 名。
    assert.equal(
      dev.biome,
      undefined,
      'devDependencies 里还有 `biome` —— 那是同名冒牌包，会劫持 `biome` 命令',
    );
  });

  it('biome --version 报的是 2.x', () => {
    const version = runBiome(['--version']);
    assert.equal(version.status, 0, `biome --version 退出码 ${version.status}`);
    // 真的 Biome 输出 `Version: 2.5.15`；冒牌包输出的是自己的版本号/用法文本。
    assert.match(
      version.stdout,
      /\b2\.\d+\.\d+/,
      `biome --version 输出不像真的 Biome：${version.stdout.trim()}`,
    );
  });

  it('对故意写坏的代码，biome 必须退出非零（假绿防线）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'zelto-biome-guard-'));
    try {
      // 一个真正违反规则的目录：未使用的 import + 未使用的变量。
      const badFile = join(dir, 'bad.ts');
      writeFileSync(
        badFile,
        'import { readFileSync } from "node:fs";\nconst unusedThing = 1;\n',
        'utf-8',
      );

      const result = runBiome(['lint', badFile]);
      assert.notEqual(
        result.status,
        0,
        'biome 对写坏的代码退出 0 —— lint 又是假绿！\n' +
          `stdout: ${result.stdout}\nstderr: ${result.stderr}`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lint 脚本真的调用了 biome（本仓的 lint: 入口存在且可执行）', () => {
    const pkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf-8'));
    const lint = pkg.scripts?.lint;
    assert.ok(lint, 'package.json 没有 lint 脚本');
    assert.match(lint, /biome/, `lint 脚本没有调用 biome：${lint}`);
    // 冒牌包也会匹配 "biome"，所以真正要钉的是**执行的二进制**：
    // 上面第一条测试已经钉住了 package name，这里补一条「能跑通」。
    const result = runBiome(['check', 'src/']);
    assert.equal(
      result.status,
      0,
      `biome check src/ 退出码 ${result.status} —— 仓库自身的 lint 不过\n${result.stdout}`,
    );
  });

  it('execFileSync 不会因为路径里的空格炸掉（Windows 常见坑）', () => {
    // 只是确认工具可用 —— 不改仓库任何文件。
    const out = execFileSync(process.execPath, ['-e', 'process.stdout.write("ok")'], {
      encoding: 'utf-8',
    });
    assert.equal(out, 'ok');
  });
});
