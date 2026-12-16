// Release ops: clean check, changelog roll, consistency, smoke, gate, status.
// Single Node entry point for cross-platform use; no platform shell syntax.
// Real npm publish is never performed unless --live AND ZELTO_RELEASE_LIVE=1
// AND every preflight check passes.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}
const root = resolve(String(arg('root', repoRoot)));
const statusPath = join(root, 'release-status.json');

function readStatus() {
  return JSON.parse(readFileSync(statusPath, 'utf8'));
}
function writeAtomic(path, content) {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, content, 'utf8');
  renameSync(tmp, path);
}
function initialStatus() {
  return {
    published: false,
    publishedAt: null,
    npmVersion: null,
    publishedCommit: null,
    note: 'pre-release initial state (reset by release-ops)',
  };
}
function pkgVersion() {
  return JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
}
function run(cmd, args, cwd) {
  return spawnSync(cmd, args, { cwd, encoding: 'utf8', shell: false });
}
// Windows npm is npm.cmd shim; spawning it (or bare `npm`) without a shell
// fails (ENOENT / EINVAL on Node >=20). Run npm's JS entry via node instead.
const npmCli = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
function runNpm(args, cwd) {
  if (existsSync(npmCli)) return spawnSync(process.execPath, [npmCli, ...args], { cwd, encoding: 'utf8', shell: false });
  return spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, { cwd, encoding: 'utf8', shell: false });
}
function fail(msg) {
  console.error(`release-ops: ${msg}`);
  process.exit(1);
}

function cmdStatus() {
  const s = readStatus();
  console.log(JSON.stringify(s, null, 2));
  console.log(`published=${s.published} npmVersion=${s.npmVersion ?? '(none)'}`);
}
function cmdReset() {
  writeAtomic(statusPath, `${JSON.stringify(initialStatus(), null, 2)}\n`);
  console.log('release-status reset to pre-release initial state');
}
function cmdCleanCheck() {
  const r = run('git', ['status', '--porcelain'], root);
  if (r.status !== 0) fail(`git status failed: ${r.stderr || r.stdout}`);
  const lines = (r.stdout || '').split(/\r?\n/).filter(Boolean);
  if (lines.length) {
    console.error('working tree is dirty; uncommitted files:');
    for (const l of lines) console.error(`  ${l}`);
    process.exit(1);
  }
  console.log('working tree clean');
}
function cmdRollChangelog() {
  const version = String(arg('version', pkgVersion()));
  const date = String(arg('date', new Date().toISOString().slice(0, 10)));
  const p = join(root, 'CHANGELOG.md');
  const t = readFileSync(p, 'utf8');
  const m = t.match(/^## \[Unreleased\]\s*\n([\s\S]*?)(?=^## \[)/m);
  if (!m) fail('CHANGELOG has no [Unreleased] section followed by a version section');
  const body = m[1].trim();
  const section = `## [${version}] — ${date}\n\n${body}\n\n`;
  const replaced = t.replace(m[0], `## [Unreleased]\n\n${section}`);
  if (!replaced.includes(`## [${version}]`)) fail('roll failed');
  writeFileSync(p, replaced, 'utf8');
  console.log(`rolled Unreleased -> [${version}] (${date}); empty Unreleased rebuilt`);
}
function cmdConsistency() {
  const problems = [];
  const v = pkgVersion();
  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  if (!readme.includes(v)) problems.push(`README.md does not mention version ${v}`);
  const cl = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
  const heads = [...cl.matchAll(/^## \[([^\]]+)\]/gm)]
    .map((x) => x[1])
    .filter((x) => x !== 'Unreleased');
  if (!heads.length || heads[0] !== v) {
    problems.push(`CHANGELOG latest version section is ${heads[0] ?? '(none)'}, expected ${v}`);
  }
  try {
    const s = readStatus();
    if (typeof s.published !== 'boolean') problems.push('release-status.published is not boolean');
    if (s.published && s.npmVersion !== v)
      problems.push(`release-status.npmVersion=${s.npmVersion} != ${v}`);
  } catch (e) {
    problems.push(`release-status.json unparseable: ${e.message}`);
  }
  if (problems.length) {
    for (const p of problems) console.error(`inconsistent: ${p}`);
    process.exit(1);
  }
  console.log(`consistency ok (version ${v})`);
}
function cmdBackfill() {
  const s = readStatus();
  s.published = true;
  s.publishedAt = String(arg('published-at', new Date().toISOString()));
  s.npmVersion = String(arg('version', pkgVersion()));
  s.publishedCommit = String(arg('commit', 'unknown'));
  writeAtomic(statusPath, `${JSON.stringify(s, null, 2)}\n`);
  console.log(
    `backfilled release-status: ${s.npmVersion} @ ${s.publishedAt} (${s.publishedCommit})`,
  );
}
function cli(args, cwd) {
  return run(process.execPath, [join(root, 'dist/cli/index.js'), ...args], cwd);
}
function cmdSmoke() {
  const v = cli(['--version'], root);
  if (v.status !== 0) fail(`cli --version failed: ${v.stderr || v.stdout}`);
  console.log(`smoke --version: ${(v.stdout || '').trim()}`);
  const h = cli(['help'], root);
  if (h.status !== 0) fail(`cli help failed: ${h.stderr || h.stdout}`);
  console.log('smoke help: ok');
  const dir = mkdtempSync(join(tmpdir(), 'zelto-smoke-'));
  try {
    run('git', ['init'], dir);
    const init = cli(['init'], dir);
    if (init.status !== 0) fail(`cli init smoke failed: ${init.stderr || init.stdout}`);
    if (!existsSync(join(dir, 'policy/lock.json'))) fail('init smoke: policy/lock.json missing');
    console.log('smoke init: ok');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(`smoke ok (${process.platform})`);
}
function cmdGate() {
  const live = process.argv.includes('--live');
  console.log('preflight: smoke');
  cmdSmoke();
  console.log('preflight: consistency');
  cmdConsistency();
  console.log('preflight: release-status parseable');
  readStatus();
  console.log('preflight: pack dry-run');
  const dir = mkdtempSync(join(tmpdir(), 'zelto-pack-'));
  try {
    const pack = runNpm(['pack', '--dry-run', '--json'], root);
    if (pack.status !== 0) fail(`npm pack --dry-run failed: ${pack.stderr || pack.stdout}`);
    console.log('pack dry-run: ok');
    console.log('preflight: clean install verify');
    const packed = runNpm(['pack', '--pack-destination', dir], root);
    if (packed.status !== 0) fail(`npm pack failed: ${packed.stderr || packed.stdout}`);
    const installDir = mkdtempSync(join(tmpdir(), 'zelto-install-'));
    try {
      writeFileSync(join(installDir, 'package.json'), '{"name":"probe","version":"1.0.0"}\n');
      const tgz = (() => {
        const names = (packed.stdout || '').split(/\r?\n/).filter((l) => l.endsWith('.tgz'));
        return names.length ? join(dir, names[names.length - 1].trim()) : null;
      })();
      if (!tgz || !existsSync(tgz)) fail(`pack output not found: ${packed.stdout}`);
      const ins = runNpm(['install', tgz, '--no-audit', '--no-fund'], installDir);
      if (ins.status !== 0) fail(`clean install failed: ${ins.stderr || ins.stdout}`);
      const ver = run(
        process.execPath,
        [join(installDir, 'node_modules/zelto/dist/cli/index.js'), '--version'],
        installDir,
      );
      if (ver.status !== 0) fail(`installed cli --version failed: ${ver.stderr || ver.stdout}`);
      console.log(`clean install: ok (${(ver.stdout || '').trim()})`);
    } finally {
      rmSync(installDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  if (!live) {
    console.log('gate passed (dry-run only; refusing real publish without --live)');
    return;
  }
  if (process.env.ZELTO_RELEASE_LIVE !== '1') fail('--live requires ZELTO_RELEASE_LIVE=1');
  console.log('gate passed; live publish would run: npm publish --provenance --access public');
  const pub = runNpm(['publish', '--provenance', '--access', 'public'], root);
  if (pub.status !== 0) fail(`npm publish failed: ${pub.stderr || pub.stdout}`);
  const c = run('git', ['rev-parse', 'HEAD'], root);
  cmdBackfillCommit((c.stdout || '').trim());
}
function cmdBackfillCommit(commit) {
  const s = readStatus();
  s.published = true;
  s.publishedAt = new Date().toISOString();
  s.npmVersion = pkgVersion();
  s.publishedCommit = commit || 'unknown';
  writeAtomic(statusPath, `${JSON.stringify(s, null, 2)}\n`);
}
function cmdPublishGuard() {
  if (!process.argv.includes('--live') || process.env.ZELTO_RELEASE_LIVE !== '1') {
    fail(
      'real publish refused: requires --live and ZELTO_RELEASE_LIVE=1 (and gate first: use `gate`)',
    );
  }
  cmdGate();
}

const cmd = process.argv[2];
switch (cmd) {
  case 'status':
    cmdStatus();
    break;
  case 'reset':
    cmdReset();
    break;
  case 'clean-check':
    cmdCleanCheck();
    break;
  case 'roll-changelog':
    cmdRollChangelog();
    break;
  case 'check-consistency':
    cmdConsistency();
    break;
  case 'backfill':
    cmdBackfill();
    break;
  case 'smoke':
    cmdSmoke();
    break;
  case 'gate':
    cmdGate();
    break;
  case 'publish':
    cmdPublishGuard();
    break;
  default:
    console.error(
      'usage: release-ops.mjs <status|reset|clean-check|roll-changelog|check-consistency|backfill|smoke|gate|publish> [--root <dir>] [--version <v>] [--date <yyyy-mm-dd>] [--live]',
    );
    process.exit(2);
}
