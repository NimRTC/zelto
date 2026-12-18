// release-evidence 命令 —— 把「发布门禁跑过」这件事绑到具体的 commit 与输出上
//
// ── 为什么要有它 ──────────────────────────────────────────────────────
//
// `scripts/build.mjs --release` 已经串好了四段门禁，但它的结论只停在
// 终端输出里。`release-status.json` 里的 published / publishedAt /
// npmVersion 都是人工写的（release-ops backfill 直接赋值）——
// 于是事后没人能回答：门禁跑的是**哪个树**？那份结论**有没有被改过**？
//
// 这个命令把三层证据写进发布清单（形状与理由见 core/release/evidence.ts）：
//   commit  → 跑的是哪个树
//   digest  → 这套结论对应这份输出
//   artifact→ 发出去的字节就是验过的字节（可选，--artifacts）
//
// ⚠️ 它证明的是**一致性**，不是不可伪造：证据与清单同在本机可写。
// 真正的不可伪造要靠 CI 在干净环境里重跑并签名。
//
// ── 为什么默认不写 ────────────────────────────────────────────────────
//
// 与 `zelto sign --archive` 同一纪律（ADR-047 §6）：批量/治理动作默认预览，
// `--apply` 才落盘。预览会打印将要写入的证据，人可以先把 digest 抄下来核对。

import { spawnSync } from 'node:child_process';
import type { Dirent } from 'node:fs';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { atomicWriteText } from '../../core/io/atomic-write.js';
import {
  type ArtifactFile,
  digestArtifacts,
  digestRuns,
  type ReleaseEvidence,
  type StageRun,
  verifyReleaseEvidence,
  withEvidence,
} from '../../core/release/index.js';
import { register } from './shared.js';

/** 与 `scripts/build.mjs` 的 RELEASE_STAGES 同口径（key + 脚本 + 参数）。 */
const RELEASE_STAGES: Array<{ key: string; script: string; args: string[] }> = [
  { key: 'tag-namespace', script: 'scripts/tag-namespace.mjs', args: ['--published-only'] },
  { key: 'version-check', script: 'scripts/version-check.mjs', args: [] },
  { key: 'adr-trace', script: 'scripts/adr-trace-check.mjs', args: [] },
  { key: 'acceptance', script: 'scripts/test.mjs', args: [] },
];

const STATUS_FILE = 'release-status.json';

/** 跑一条 git 命令，返回去掉尾换行的 stdout；失败返回 null。 */
function git(args: string[], cwd: string): string | null {
  const r = spawnSync('git', args, { cwd, encoding: 'utf-8' });
  if (r.status !== 0) return null;
  return (r.stdout ?? '').trim();
}

/**
 * `git status --porcelain` 的输出 → 路径列表。
 *
 * porcelain 每行形如 ` M path` / `?? path` / `R  old -> new`：
 * 前两列是状态码，改名时取箭头后的新路径。
 */
function porcelainPaths(porcelain: string | null): string[] {
  return (porcelain ?? '')
    .split('\n')
    .map((l) => l.trimEnd())
    .filter(Boolean)
    .map((l) => l.slice(3).split(' -> ').pop() ?? '')
    .filter(Boolean);
}

/** 收集发布产物的清单（dist/ 下全部文件）。 */
async function collectArtifacts(root: string): Promise<ArtifactFile[]> {
  const base = join(root, 'dist');
  const out: ArtifactFile[] = [];
  const walk = async (dir: string): Promise<void> => {
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        await walk(full);
      } else if (e.isFile()) {
        out.push({
          path: relative(root, full).split('\\').join('/'),
          content: await readFile(full),
        });
      }
    }
  };
  await walk(base);
  return out;
}

export async function releaseEvidenceCommand(args: string[]): Promise<number> {
  const root = resolve(process.cwd());
  const apply = args.includes('--apply');
  const json = args.includes('--json');
  const withArtifacts = args.includes('--artifacts');
  const skipStages = args.includes('--no-stages');
  // --check：只校验已有证据，不跑门禁、不写文件。发布流水线用它当硬门禁。
  const checkOnly = args.includes('--check');

  const statusPath = join(root, STATUS_FILE);
  if (!existsSync(statusPath)) {
    console.error(
      `找不到发布清单 ${STATUS_FILE} —— 证据要挂在发布状态上，没有它就没有可绑的对象。`,
    );
    return 1;
  }

  // ── ① 这是哪个树 ──
  const commit = git(['rev-parse', 'HEAD'], root);
  if (!commit) {
    console.error('读不到 git HEAD —— 发布证据必须能指名是哪个 commit。');
    return 1;
  }
  const tree = git(['rev-parse', 'HEAD^{tree}'], root) ?? '';
  // 工作树脏时，跑的代码 ≠ commit 的代码 —— 证据必须说清这一点，
  // 否则「绑了 sha」就会给人一个它并不具备的保证。
  const porcelain = git(['status', '--porcelain'], root);
  const clean = porcelain === '';

  if (checkOnly) {
    const raw = await readFile(statusPath, 'utf-8');
    let status: unknown;
    try {
      status = JSON.parse(raw.replace(/^\uFEFF/, ''));
    } catch (e) {
      console.error(`${STATUS_FILE} 不是合法 JSON：${(e as Error).message}`);
      return 1;
    }
    const dirtyPaths = porcelainPaths(porcelain);
    // 从证据的 commit 到 HEAD 改了哪些文件。
    //
    // 算不出来（证据的 commit 不在当前历史里、浅克隆、git 起不来）→ null：
    // 「判不了」必须落在「不能确认」这一侧（fail closed），不许当成「没变」。
    const evidenceCommit =
      typeof status === 'object' && status !== null
        ? (status as { evidence?: { commit?: unknown } }).evidence?.commit
        : undefined;
    let changedSinceEvidence: string[] | null = null;
    if (typeof evidenceCommit === 'string' && evidenceCommit) {
      if (evidenceCommit === commit) {
        changedSinceEvidence = [];
      } else {
        const diff = git(['diff', '--name-only', evidenceCommit, commit], root);
        // 证据 commit 不存在时 git 非零退出 → git() 返回 null → 判不了。
        changedSinceEvidence = diff === null ? null : diff.split('\n').filter(Boolean);
      }
    }
    const result = verifyReleaseEvidence({
      status,
      headCommit: commit,
      changedSinceEvidence,
      dirtyPaths,
      manifestPath: STATUS_FILE,
    });
    if (json) {
      console.log(JSON.stringify(result, null, 2));
    } else if (result.ok) {
      console.log('✅ 发布证据与当前 HEAD 一致 —— 可以发布。');
      for (const w of result.warnings) console.log(`   ℹ️  ${w}`);
    } else {
      console.error('❌ 发布证据不能代表这次发布，拒绝发布：');
      for (const p of result.problems) console.error(`   - ${p}`);
    }
    return result.ok ? 0 : 1;
  }

  // ── ② 各段门禁的结论 ──
  const runs: StageRun[] = [];
  if (!skipStages) {
    for (const stage of RELEASE_STAGES) {
      const scriptPath = join(root, stage.script);
      if (!existsSync(scriptPath)) {
        console.error(`找不到校验脚本 ${stage.script} —— 这一段没法执行，证据不能算完整。`);
        return 1;
      }
      const r = spawnSync(process.execPath, [scriptPath, ...stage.args], {
        cwd: root,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 64 * 1024 * 1024,
      });
      runs.push({
        key: stage.key,
        status: r.status ?? 1,
        stdout: r.stdout ?? '',
        stderr: r.stderr ?? '',
      });
    }
  }
  const { digest, stages } = digestRuns(runs);

  const evidence: ReleaseEvidence = {
    commit,
    tree,
    clean,
    digest,
    stages,
    recordedAt: new Date().toISOString(),
  };

  // ── ③ 产物（可选）──
  const artifactEvidence = withArtifacts ? digestArtifacts(await collectArtifacts(root)) : null;

  const payload = {
    ...evidence,
    ...(artifactEvidence ? { artifact: artifactEvidence } : {}),
  };

  if (json) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    console.log('发布证据（将写入 release-status.json 的 evidence）:');
    console.log(`  commit:   ${commit}`);
    console.log(`  tree:     ${tree || '(读不到)'}`);
    console.log(`  clean:    ${clean ? '是' : '否 —— 工作树有未提交改动，证据不代表这个 commit'}`);
    console.log(`  digest:   ${digest}`);
    for (const s of stages) {
      const mark = s.status === 0 ? '✅' : `❌ (${s.status})`;
      console.log(`    ${mark} ${s.key}  ${s.outputBytes} B  ${s.outputHash.slice(0, 12)}…`);
    }
    if (artifactEvidence) {
      console.log(`  artifact: ${artifactEvidence.files} files  ${artifactEvidence.digest}`);
    } else {
      console.log('  artifact: （未收集 —— 加 --artifacts 才绑产物哈希）');
    }
    if (!clean) {
      console.log('');
      console.log('  ⚠️  工作树不干净：这份证据描述的是「commit + 未提交改动」，不是纯 commit。');
    }
  }

  const failed = stages.filter((s) => s.status !== 0);
  if (failed.length > 0) {
    console.error('');
    console.error(
      `发布门禁没有全过（${failed.map((s) => s.key).join(', ')}）—— 不写入证据。先修好再跑。`,
    );
    return 1;
  }

  if (!apply) {
    if (!json) {
      console.log('');
      console.log('预览模式 —— 没有写入。确认无误后加 --apply 落盘。');
    }
    return 0;
  }

  const raw = await readFile(statusPath, 'utf-8');
  const status = JSON.parse(raw.replace(/^\uFEFF/, '')) as Record<string, unknown>;
  await atomicWriteText(statusPath, `${JSON.stringify(withEvidence(status, evidence), null, 2)}\n`);
  console.log(`已写入 ${STATUS_FILE} 的 evidence 字段。`);
  return 0;
}

register('release-evidence', releaseEvidenceCommand);
