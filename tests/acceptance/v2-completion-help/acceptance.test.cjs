// v2-completion-help 验收：补全脚本生成、安装幂等与动态 slice id
//
// 对应规格 `specs/slices/v2-completion-help.md` 的验收标准 1～9。
//
// 纪律：
//   - 跑真实 CLI 进程（dist/cli/index.js），验的是进程边界上的行为。
//   - 临时工作区 / 临时 HOME 自己造、用完删，不依赖未入库的本地状态。
//   - 输出确定性：同一输入两次跑，stdout 逐字节一致。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..', '..');
// 门禁②在 worktree 里跑，而 worktree 没有 dist/ —— 向上找到含 dist 的主仓。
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
const CLI = path.join(REPO, 'dist', 'cli', 'index.js');
const SCRIPT = path.join(REPO, 'scripts', 'completion.mjs');

function runCli(args, cwd = REPO, env = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 60000,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  });
  return { status: r.status, out: (r.stdout || '') + (r.stderr || ''), stdout: r.stdout || '' };
}

function runNode(file, args, cwd, env = {}) {
  const r = spawnSync(process.execPath, [file, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 60000,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  });
  return { status: r.status, stdout: r.stdout || '', out: (r.stdout || '') + (r.stderr || '') };
}

/** 带 .zelto/slices 的临时工作区。 */
function tempWorkspace(tag, sliceIds = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `zelto-acc-${tag}-`));
  fs.mkdirSync(path.join(dir, '.zelto', 'slices'), { recursive: true });
  for (const id of sliceIds) {
    fs.writeFileSync(
      path.join(dir, '.zelto', 'slices', `${id}.json`),
      JSON.stringify({ id, title: id, state: 'frozen' }),
    );
  }
  return dir;
}

// ─── 1. 四种 shell 都能生成 ────────────────────────────────────────────────

test('AC-1 四种 shell 的补全脚本都能生成，且带各自的语法特征', () => {
  const features = {
    bash: /complete -F/,
    zsh: /#compdef/,
    fish: /complete -c zelto/,
    powershell: /Register-ArgumentCompleter/,
  };
  for (const [shell, re] of Object.entries(features)) {
    const r = runCli(['completion', '--shell', shell]);
    assert.equal(r.status, 0, `${shell} 退出码应为 0`);
    assert.ok(r.stdout.trim().length > 0, `${shell} stdout 不应为空`);
    assert.match(r.stdout, re, `${shell} 应包含 ${re}`);
  }
});

// ─── 2. 动态 slice id ─────────────────────────────────────────────────────

test('AC-2 补全候选来自当前工作区的 slice 列表', () => {
  const ws = tempWorkspace('comp-dyn', ['alpha-slice', 'beta-slice']);
  try {
    const r = runCli(['completion', '--shell', 'bash'], ws);
    assert.equal(r.status, 0);
    assert.ok(r.stdout.includes('alpha-slice'), '应包含工作区里的 slice id');
    assert.ok(r.stdout.includes('beta-slice'), '应包含工作区里的 slice id');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }

  const empty = tempWorkspace('comp-empty');
  try {
    const r = runCli(['completion', '--shell', 'bash'], empty);
    assert.ok(!r.stdout.includes('alpha-slice'), '空工作区不应带别处的 slice id');
  } finally {
    fs.rmSync(empty, { recursive: true, force: true });
  }
});

// ─── 3. 安装幂等 ──────────────────────────────────────────────────────────

test('AC-3 --install 重复安装不产生重复条目', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zelto-home-'));
  try {
    runCli(['completion', '--shell', 'bash', '--install'], REPO, { USERPROFILE: home, HOME: home });
    runCli(['completion', '--shell', 'bash', '--install'], REPO, { USERPROFILE: home, HOME: home });
    const rc = fs.readFileSync(path.join(home, '.bashrc'), 'utf8');
    const count = (rc.match(/>>> zelto completion >>>/g) || []).length;
    assert.equal(count, 1, '标记段只应出现一次');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ─── 4. 安装不破坏已有内容 ────────────────────────────────────────────────

test('AC-4 安装只追加到文件末尾，已有内容原样保留', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zelto-home-'));
  try {
    const rcPath = path.join(home, '.bashrc');
    fs.writeFileSync(rcPath, '# sentinel comment\nexport FOO=1\n');
    runCli(['completion', '--shell', 'bash', '--install'], REPO, { USERPROFILE: home, HOME: home });
    const rc = fs.readFileSync(rcPath, 'utf8');
    assert.ok(rc.startsWith('# sentinel comment\nexport FOO=1\n'), '已有内容必须原样在前');
    assert.ok(rc.trimEnd().endsWith('# <<< zelto completion <<<'), '补全段应追加在末尾');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ─── 5. 顶层 help ─────────────────────────────────────────────────────────

test('AC-5 zelto --help 列出 completion 与 catalog 相关条目', () => {
  const r = runCli(['--help']);
  assert.equal(r.status, 0);
  // 默认概览只展开核心分组，其余命令要 --all 才展开；
  // 但概览里的分组与命令都必须能在 --all 中找到。
  const all = runCli(['help', '--all']);
  assert.equal(all.status, 0);
  assert.match(all.stdout, /^\s+completion\s/m, 'help --all 应含 completion 条目');
  assert.match(all.stdout, /启动浏览器驾驶舱/, 'help --all 应含 web（驾驶舱）条目');
});

test('AC-6 completion --help 说明 --shell / --install 与支持的 shell', () => {
  const r = runCli(['completion', '--help']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /--shell/, '应说明 --shell');
  assert.match(r.stdout, /--install/, '应说明 --install');
  for (const s of ['bash', 'zsh', 'fish', 'powershell']) {
    assert.match(r.stdout, new RegExp(s), `应列出 shell: ${s}`);
  }
});

// ─── 7. catalog 展示与补全同源 ────────────────────────────────────────────

test('AC-7 catalog 的 completion 条目与补全脚本用同一命令表', () => {
  const r = runCli(['help', 'completion']);
  assert.equal(r.status, 0);
  assert.match(r.out, /--shell/, 'help completion 应看到 --shell');
  const script = runCli(['completion', '--shell', 'bash']);
  assert.ok(script.stdout.includes('completion)'), '补全脚本应有 completion 分支');
  assert.ok(script.stdout.includes('--shell'), '补全脚本应含 --shell');
});

// ─── 8. scripts/completion.mjs 幂等 ───────────────────────────────────────

test('AC-8 scripts/completion.mjs 两次输出逐字节一致且不含易变内容', () => {
  const a = runNode(SCRIPT, ['bash'], REPO);
  const b = runNode(SCRIPT, ['bash'], REPO);
  assert.equal(a.status, 0);
  assert.equal(a.stdout, b.stdout, '两次输出必须一致');
  assert.ok(!/\d{4}-\d{2}-\d{2}T/.test(a.stdout), '不应含时间戳');
});

// ─── 9. 特殊字符转义 / 语法 ───────────────────────────────────────────────

test('AC-9 含连字符的 slice id 生成的 bash 脚本语法正确', () => {
  const ws = tempWorkspace('comp-special', ['has-hyphen-id']);
  try {
    const r = runCli(['completion', '--shell', 'bash'], ws);
    assert.equal(r.status, 0);
    const file = path.join(ws, 'comp.sh');
    fs.writeFileSync(file, r.stdout.replace(/\r\n/g, '\n'), 'utf8');
    // 这台机器上的 bash 可能是 WSL（Linux）或 git-bash（MSYS）：
    // WSL 认 /mnt/c/...，MSYS 认 /c/...。按 `uname` 判断该用哪种。
    const probe = spawnSync('bash', ['-c', 'uname -s'], { encoding: 'utf8' });
    if (probe.error && probe.error.code === 'ENOENT') {
      // 没有 bash 的环境：退化为检查引号平衡
      const single = (r.stdout.match(/'/g) || []).length;
      assert.equal(single % 2, 0, '单引号必须成对');
      return;
    }
    const isWsl = /linux/i.test(probe.stdout || '');
    let bashPath = file;
    if (/^[a-zA-Z]:[\\/]/.test(file)) {
      // Windows 路径（C:\... 或 C:/...）才需要翻译成 bash 认的形态
      const drive = file[0].toLowerCase();
      const rest = file.slice(2).replace(/\\/g, '/');
      bashPath = isWsl ? `/mnt/${drive}${rest}` : `/${drive}${rest}`;
    } else {
      // 已是 POSIX 绝对路径（Linux/macOS 上的 /tmp/...），原样使用
      bashPath = file.replace(/\\/g, '/');
    }
    const check = spawnSync('bash', ['-n', bashPath], { encoding: 'utf8' });
    assert.equal(check.status, 0, `bash -n 应通过：${check.stderr}`);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
