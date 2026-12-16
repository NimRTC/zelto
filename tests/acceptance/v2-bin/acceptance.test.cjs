// 验收测试 —— slice: v2-bin
//
// 规格：specs/slices/v2-bin.md（6 条验收标准，顺序一致）
//
// 本片验的是 `bin/zelto.sh` 这个 shell 启动入口的**进程边界行为**：
//   - 按脚本位置定位 `dist/cli/index.js`（与 cwd 无关）
//   - `"$@"` 原样透传、退出码原样返回、不追加任何输出
//   - git 索引里的可执行位（Windows 文件系统不保留执行位，以索引模式为判据）
//
// 跑的是真实产物：`dist/cli/index.js` + `bin/zelto.sh`。
// 改完 src/ 或 bin/ 必须先 npm run build。

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// ─── 仓库定位 ────────────────────────────────────────────────────────────────

const ROOT = path.resolve(__dirname, '..', '..', '..');

function findRepoRoot(start) {
  let dir = start;
  for (let i = 0; i < 8; i++) {
    if (fs.existsSync(path.join(dir, 'dist', 'cli', 'index.js'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return start;
}

const REPO = findRepoRoot(ROOT);
const SCRIPT = path.join(REPO, 'bin', 'zelto.sh');
const CLI = path.join(REPO, 'dist', 'cli', 'index.js');

// ─── 运行环境探测 ────────────────────────────────────────────────────────────
//
// 脚本是 Bash，Windows 上可能是 Git Bash（MSYS）或 WSL：
//   - MSYS：node 是 Windows 进程，路径要 Windows 形态（pwd -W）；
//   - WSL：node 是 Linux 进程，只认 /mnt/... 形态。
// 测试要按**同一种**路径形态调用脚本，否则测的就不是脚本而是测试自己。

function detectBash() {
  const probe = spawnSync('bash', ['-c', 'uname -r; command -v node'], { encoding: 'utf8' });
  if (probe.error || probe.status !== 0) return null;
  const [release = '', nodePath = ''] = (probe.stdout || '').split(/\r?\n/);
  if (!nodePath.trim()) return null; // 有 bash 但里面没有 node → 跑不了脚本
  return { wsl: /microsoft|wsl/i.test(release) };
}

const BASH = detectBash();

/** 把本机路径转成 bash 里可用的形态（WSL 需要 /mnt/<盘符>/...）。 */
function toBashPath(p) {
  const abs = path.resolve(p).replace(/\\/g, '/');
  if (!BASH?.wsl) return abs;
  const m = abs.match(/^([A-Za-z]):\/(.*)$/);
  return m ? `/mnt/${m[1].toLowerCase()}/${m[2]}` : abs;
}

const norm = (s) => (s || '').replace(/\r\n/g, '\n');

// ─── 两路运行（经脚本 / 直跑 CLI），按参数记忆化 ─────────────────────────────
//
// AC2/AC3/AC4 用的是同一组参数，重复拉起进程只是浪费（WSL 里每次 ~6s）。

const runs = new Map();

function direct(args, cwd = REPO) {
  const key = `direct|${cwd}|${JSON.stringify(args)}`;
  if (!runs.has(key)) {
    runs.set(
      key,
      spawnSync(process.execPath, [CLI, ...args], {
        cwd,
        encoding: 'utf8',
        timeout: 120000,
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    );
  }
  return runs.get(key);
}

function viaScript(args, { cwd = REPO, scriptArg = toBashPath(SCRIPT) } = {}) {
  const key = `via|${cwd}|${scriptArg}|${JSON.stringify(args)}`;
  if (!runs.has(key)) {
    runs.set(
      key,
      spawnSync('bash', [scriptArg, ...args], {
        cwd,
        encoding: 'utf8',
        timeout: 120000,
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    );
  }
  return runs.get(key);
}

/** 在仓库同一文件系统上建临时目录并清理（相对路径调用需要同一盘符）。 */
function withTempDir(fn) {
  const repoRoot = path.parse(REPO).root;
  let base = os.tmpdir();
  for (const candidate of [os.tmpdir(), path.dirname(REPO), repoRoot]) {
    if (path.parse(path.resolve(candidate)).root.toLowerCase() === repoRoot.toLowerCase()) {
      base = candidate;
      break;
    }
  }
  // macOS: /var 是 /private/var 的符号链接；若 base 仍是未解析的 /var/...，
  // path.relative(tmp, SCRIPT) 算出的上溯路径在内核按物理路径解析时会
  // 落到 /private/Users/... 而非 /Users/...（127 No such file）。
  const realBase = fs.existsSync(base) ? fs.realpathSync(base) : base;
  const dir = fs.mkdtempSync(path.join(realBase, 'zelto-v2-bin-'));
  try {
    return fn(dir);
  } finally {
    // 清理是尽力而为：Windows 上刚退出的子进程可能还短暂占着句柄（EPERM）。
    // 断言已经跑完，清理失败不该把绿灯翻红。
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      /* 留给系统的临时目录回收 */
    }
  }
}

/** 运行期验收的前置条件：有 bash、bash 里有 node、dist 已构建。 */
function requireRuntime(t) {
  if (!BASH) {
    t.skip('本机没有可用的 bash（或 bash 里没有 node）—— 运行期验收无法执行');
    return false;
  }
  if (!fs.existsSync(CLI)) {
    t.skip('dist/cli/index.js 不存在 —— 先 npm run build');
    return false;
  }
  return true;
}

// ─── 1. shebang + 按脚本位置定位（与 cwd 无关）──────────────────────────────

test('`bin/zelto.sh` 首行是 Bash shebang，且从任意 cwd 以绝对/相对路径调用都定位到同一入口', (t) => {
  const firstLine = fs.readFileSync(SCRIPT, 'utf8').split(/\r?\n/)[0];
  assert.match(firstLine, /^#!(\/usr\/bin\/env bash|\/bin\/bash)$/, '首行必须是 Bash shebang');

  if (!requireRuntime(t)) return;

  const expected = direct(['--help']);
  assert.equal(expected.status, 0);

  withTempDir((tmp) => {
    const rel = path.relative(tmp, SCRIPT).replace(/\\/g, '/');
    for (const [label, scriptArg] of [
      ['绝对路径', toBashPath(SCRIPT)],
      ['相对路径', rel],
    ]) {
      const r = viaScript(['--help'], { cwd: tmp, scriptArg });
      assert.equal(
        r.status,
        0,
        `${label}调用必须退出 0（stderr: ${norm(r.stderr).slice(0, 300)}）`,
      );
      assert.equal(
        norm(r.stdout),
        norm(expected.stdout),
        `${label}调用（cwd=${tmp}）的输出必须与仓库根直跑一致`,
      );
      assert.ok(norm(r.stdout).includes('Usage:'), '输出至少含用法首行');
    }
  });
});

// ─── 2. 参数原样透传 ─────────────────────────────────────────────────────────

test('`bin/zelto.sh` 原样透传全部参数：`--help`、空参数组、`doctor --help` 两路退出码与 stdout 相等', (t) => {
  if (!requireRuntime(t)) return;
  for (const args of [[], ['--help'], ['doctor', '--help']]) {
    const a = viaScript(args);
    const b = direct(args);
    assert.equal(a.status, b.status, `${JSON.stringify(args)} 退出码必须相等`);
    assert.equal(norm(a.stdout), norm(b.stdout), `${JSON.stringify(args)} stdout 必须相等`);
  }
});

// ─── 3. 退出码原样返回 ──────────────────────────────────────────────────────

test('`bin/zelto.sh` 原样返回退出码：必然失败的命令两路同为非零，`--help` 两路均为 0', (t) => {
  if (!requireRuntime(t)) return;

  const failing = ['slice', '__no_such_slice_v2_bin__'];
  const directFail = direct(failing);
  assert.notEqual(directFail.status, 0, '先确认这条命令直跑就是非零');
  const viaFail = viaScript(failing);
  assert.equal(viaFail.status, directFail.status, '失败命令两路退出码必须相等');
  assert.notEqual(viaFail.status, 0, '失败命令经脚本也必须非零');

  const directHelp = direct(['--help']);
  const viaHelp = viaScript(['--help']);
  assert.equal(directHelp.status, 0);
  assert.equal(viaHelp.status, 0, '--help 经脚本必须退出 0');
});

// ─── 4. 不追加额外输出 ──────────────────────────────────────────────────────

test('`bin/zelto.sh` 不追加额外输出：同一组参数两路 stdout 与 stderr 逐字相等（归一化行尾）', (t) => {
  if (!requireRuntime(t)) return;
  for (const args of [[], ['--help'], ['doctor', '--help']]) {
    const a = viaScript(args);
    const b = direct(args);
    assert.equal(norm(a.stdout), norm(b.stdout), `${JSON.stringify(args)} stdout 必须零差异`);
    assert.equal(norm(a.stderr), norm(b.stderr), `${JSON.stringify(args)} stderr 必须零差异`);
  }
});

// ─── 5. git 索引中的可执行位 ────────────────────────────────────────────────

test('`bin/zelto.sh` 在 git 索引中记录为可执行文件（模式 100755）', () => {
  const r = spawnSync('git', ['ls-files', '-s', '--', 'bin/zelto.sh'], {
    cwd: REPO,
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, 'git ls-files 必须可执行');
  const line = (r.stdout || '').trim();
  assert.ok(line.length > 0, 'bin/zelto.sh 必须已被 git 跟踪');
  const mode = line.split(/\s+/)[0];
  assert.equal(mode, '100755', `git 索引里的模式必须是 100755，实际是 ${mode}`);
});

// ─── 6. 变更只落在写集内（状态读，ADR-075）─────────────────────────────────

test('本片写集内产物到位：`bin/zelto.sh` 存在、转发 `"$@"`、按脚本位置推导入口、无横幅输出', () => {
  assert.ok(fs.existsSync(SCRIPT), 'bin/zelto.sh 必须在盘上');
  const text = fs.readFileSync(SCRIPT, 'utf8');

  assert.ok(text.includes('"$@"'), '必须以 "$@" 原样转发参数');
  assert.match(text, /dirname "\$1"/, '必须从脚本自身位置推导目录（$0/$1）');
  assert.ok(text.includes('dist/cli/index.js'), '必须指向构建产物 dist/cli/index.js');

  // 只检查真正会执行的代码行：注释里的文字不算输出。
  const codeLines = text.split(/\r?\n/).filter((l) => !/^\s*#/.test(l));
  const banner = codeLines.filter((l) => /(^|[;&|]\s*)(echo|printf)\b/.test(l));
  assert.deepEqual(banner, [], `脚本自身不许向 stdout/stderr 打印内容：${banner.join(' | ')}`);
});
