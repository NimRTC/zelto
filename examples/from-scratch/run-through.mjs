// From-scratch walkthrough: runs the deterministic front half of the flow
// (init -> create -> check guidance) against the real built CLI in a temp dir.
// It deliberately stops before `run` (which needs a real executor/agent).
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const cli = resolve(here, '../../dist/cli/index.js');
if (!existsSync(cli)) {
  console.error(`未找到构建产物：${cli}（请先在仓库根目录执行 pnpm build）`);
  process.exit(1);
}

const dir = mkdtempSync(join(tmpdir(), 'zelto-from-scratch-'));
console.log(`临时项目目录：${dir}`);

function run(args, allowFail = false) {
  const r = spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: 'utf8' });
  console.log(`$ zelto ${args.join(' ')}`);
  if (r.stdout) console.log(r.stdout.trim());
  if (r.stderr) console.error(r.stderr.trim());
  if (r.status !== 0 && !allowFail) process.exit(r.status ?? 1);
  return r.status;
}

run(['init']);
run(['create', 'hello-slice', '--title', 'add greeting output', '--writes', 'src/greeting.txt']);
console.log('后续步骤（需要真实执行器时再运行）：');
for (const step of [
  'zelto check hello-slice',
  'zelto freeze hello-slice',
  'zelto run hello-slice   # 或先 zelto run hello-slice --dry-run',
  'zelto gate hello-slice',
  'zelto sign hello-slice --approve',
  'zelto merge hello-slice',
]) {
  console.log(`  ${step}`);
}
console.log('走查完成（init/create 已真实执行；完整命令链见 examples/from-scratch/README.md）。');
