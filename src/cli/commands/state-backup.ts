// zelto state —— .zelto 状态的备份 / 校验 / 恢复
//
// 为什么需要它：.zelto 是 zelto 的全部状态（C1：状态只在文件里）。
// 换机器、做实验前留底、误删后恢复，都需要一套**可校验**的搬运方式，
// 而不是手工 robocopy 一个目录 —— 手工复制既不保证完整，也无法判断
// 「这份备份是不是完整、有没有被改过」。
//
// 设计口径：
//   - bundle = 数据文件副本 + `manifest.json`（格式版本、排序后的相对路径、
//     每文件 sha256 与字节数、文件总数、总字节数）
//   - **清单里没有时间戳**：同一源目录两次导出得到逐字节相同的清单，
//     备份因此可比较、可去重。
//   - **路径全部是相对路径**：bundle 搬到任何绝对路径下都能独立校验
//     （搬迁后仍可离线验证一致性）。
//   - `verify` 只读；`restore` 先完整校验，校验不过不动目标目录。
//   - `restore` 默认拒绝覆盖已存在的 `.zelto`；覆盖必须显式 `--force`。
//
// C1: 状态只在文件里 —— 本命令只读 / 写文件，没有数据库、没有常驻进程。
// C3: 判定确定 —— 只用 node 内置的 fs / crypto / path，不调模型、不触网。

import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { register, ZELTO_DIR } from './shared.js';

/** 清单文件名（固定，放在 bundle 根目录）。 */
const MANIFEST_FILE = 'manifest.json';

/** 清单格式版本。格式变化时递增。 */
const FORMAT_VERSION = 1;

interface ManifestEntry {
  /** 相对 bundle 根的路径（总是 `/` 分隔，不含绝对路径成分）。 */
  path: string;
  /** 文件内容的 sha256（十六进制）。 */
  sha256: string;
  /** 文件字节数。 */
  bytes: number;
}

interface BackupManifest {
  formatVersion: number;
  /** 按 path 排序的条目。 */
  files: ManifestEntry[];
  fileCount: number;
  totalBytes: number;
}

interface VerifyResult {
  ok: boolean;
  manifest: BackupManifest | null;
  /** 摘要与清单不符的文件。 */
  mismatched: string[];
  /** 清单里有、bundle 里没有的文件。 */
  missing: string[];
  /** bundle 里有、清单里没有的多余文件。 */
  extra: string[];
  /** 清单本身读不出来 / 不合法时的原因。 */
  error: string | null;
}

// ─── 文件遍历与摘要 ─────────────────────────────────────────────────────────

/**
 * 递归列出目录下的全部普通文件（相对路径，`/` 分隔，已排序）。
 *
 * 读目录失败时直接抛出 —— 备份宁可整单失败，也不产出一份
 * 「看起来完整、其实少了一半」的清单。
 */
function listFiles(root: string, rel = ''): string[] {
  const out: string[] = [];
  const entries = readdirSync(rel ? join(root, rel) : root, { withFileTypes: true });
  for (const entry of entries) {
    const relPath = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...listFiles(root, relPath));
    } else if (entry.isFile()) {
      out.push(relPath);
    }
    // 符号链接 / 设备文件不纳入 bundle：备份的是状态文件，不是链接本身。
  }
  return out.sort();
}

/** 文件内容的 sha256（十六进制）。 */
function sha256Of(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

/** 把 `/` 分隔的相对路径还原成当前平台路径。 */
function toNative(root: string, relPath: string): string {
  return join(root, ...relPath.split('/'));
}

/**
 * 清单里的路径是否安全：必须是相对路径，且不含 `..` 段。
 *
 * `restore` 会按清单里的路径往目标目录写文件 —— 一份被篡改的清单
 * 若带 `../../x`，就能把文件写到目标之外。这里在**读清单**时就拒绝。
 */
function isSafeRelativePath(p: string): boolean {
  if (!p || isAbsolute(p)) return false;
  if (/^[a-zA-Z]:/.test(p)) return false;
  if (p.startsWith('/') || p.startsWith('\\')) return false;
  return !p.split('/').some((seg) => seg === '..' || seg === '' || seg === '.');
}

/** 从源目录构造清单（确定性：排序、无时间戳）。 */
function buildManifest(sourceDir: string): BackupManifest {
  const files: ManifestEntry[] = listFiles(sourceDir).map((relPath) => {
    const buf = readFileSync(toNative(sourceDir, relPath));
    return { path: relPath, sha256: sha256Of(buf), bytes: buf.length };
  });
  return {
    formatVersion: FORMAT_VERSION,
    files,
    fileCount: files.length,
    totalBytes: files.reduce((sum, f) => sum + f.bytes, 0),
  };
}

/** 写出清单（固定 2 空格缩进 + 结尾换行 → 逐字节确定）。 */
function writeManifest(bundleDir: string, manifest: BackupManifest): void {
  writeFileSync(join(bundleDir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`, 'utf-8');
}

/** 读清单；不存在或不合法时抛出带人话的错误。 */
function readManifest(bundleDir: string): BackupManifest {
  const manifestPath = join(bundleDir, MANIFEST_FILE);
  if (!existsSync(manifestPath)) {
    throw new Error(`bundle 里没有 ${MANIFEST_FILE}：${bundleDir}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, 'utf-8'));
  } catch (err) {
    throw new Error(`${MANIFEST_FILE} 不是合法 JSON：${err instanceof Error ? err.message : err}`);
  }
  const m = parsed as Partial<BackupManifest>;
  if (
    !m ||
    typeof m !== 'object' ||
    typeof m.formatVersion !== 'number' ||
    !Array.isArray(m.files)
  ) {
    throw new Error(`${MANIFEST_FILE} 结构不合法（缺 formatVersion / files）`);
  }
  for (const entry of m.files) {
    if (
      !entry ||
      typeof entry.path !== 'string' ||
      typeof entry.sha256 !== 'string' ||
      typeof entry.bytes !== 'number'
    ) {
      throw new Error(`${MANIFEST_FILE} 条目结构不合法`);
    }
    if (!isSafeRelativePath(entry.path)) {
      throw new Error(`${MANIFEST_FILE} 含不安全的相对路径：${entry.path}`);
    }
  }
  return m as BackupManifest;
}

/**
 * 校验 bundle：清单 vs 实际文件。
 *
 * 三类不一致分别报告 —— 「被改过」「被删了」「多出来的」
 * 对应的处置完全不同，混成一句「校验失败」人就不知道该查什么。
 */
function verifyBundle(bundleDir: string): VerifyResult {
  let manifest: BackupManifest;
  try {
    manifest = readManifest(bundleDir);
  } catch (err) {
    return {
      ok: false,
      manifest: null,
      mismatched: [],
      missing: [],
      extra: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const expected = new Set(manifest.files.map((f) => f.path));
  const actual = new Set(listFiles(bundleDir).filter((p) => p !== MANIFEST_FILE));

  const mismatched: string[] = [];
  const missing: string[] = [];
  for (const entry of manifest.files) {
    const abs = toNative(bundleDir, entry.path);
    if (!actual.has(entry.path) || !existsSync(abs)) {
      missing.push(entry.path);
      continue;
    }
    const buf = readFileSync(abs);
    if (buf.length !== entry.bytes || sha256Of(buf) !== entry.sha256) {
      mismatched.push(entry.path);
    }
  }
  const extra = [...actual].filter((p) => !expected.has(p)).sort();

  return {
    ok: mismatched.length === 0 && missing.length === 0 && extra.length === 0,
    manifest,
    mismatched,
    missing,
    extra,
    error: null,
  };
}

/** 把校验结果打给人看。 */
function printVerifyResult(result: VerifyResult, bundleDir: string): void {
  if (result.error) {
    console.error(`❌ 校验失败：${result.error}`);
    return;
  }
  if (result.ok) {
    const m = result.manifest;
    console.log(
      `✅ 校验通过：${m?.fileCount ?? 0} 个文件、${m?.totalBytes ?? 0} 字节（${bundleDir}）`,
    );
    return;
  }
  console.error(`❌ 校验失败：${bundleDir}`);
  for (const p of result.mismatched) console.error(`  摘要不匹配: ${p}`);
  for (const p of result.missing) console.error(`  文件缺失:   ${p}`);
  for (const p of result.extra) console.error(`  多余文件:   ${p}`);
}

// ─── 参数解析 ───────────────────────────────────────────────────────────────

/**
 * 解析「带值旗标」。缺值（后面没有 token 或紧跟另一个旗标）算错误。
 */
function flagValue(args: string[], name: string): string | null {
  const idx = args.indexOf(name);
  if (idx < 0) return null;
  const value = args[idx + 1];
  if (value === undefined || value.startsWith('--')) return null;
  return value;
}

/** 拒绝未知旗标 / 多余位置参数（fail closed，避免拼错旗标被静默忽略）。 */
function firstUnknownArg(
  args: string[],
  allowedFlags: string[],
  allowedValues: string[],
): string | null {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (allowedFlags.includes(a)) {
      if (allowedValues.includes(a)) i++; // 跳过旗标的取值
      continue;
    }
    if (a.startsWith('-')) return a;
    // 位置参数：只有当它是某个带值旗标的取值时才是合法的（上面已跳过）。
    return a;
  }
  return null;
}

function printUsage(): void {
  console.log('Usage:');
  console.log('  zelto state backup --out <dir>             导出 .zelto 到备份 bundle');
  console.log('  zelto state verify --from <dir>           只读校验 bundle 清单与文件摘要');
  console.log('  zelto state restore --from <dir> [--force] 校验通过后恢复 bundle 到当前仓 .zelto');
  console.log('');
  console.log('bundle 含数据文件副本与 manifest.json（格式版本、相对路径、每文件 sha256、');
  console.log('文件总数、总字节数；无时间戳，同一源目录两次导出逐字节相同）。');
  console.log('restore 默认拒绝覆盖已存在的 .zelto，--force 显式覆盖。');
}

// ─── 命令实现 ───────────────────────────────────────────────────────────────

/** `zelto state backup --out <dir>` */
function backupCommand(args: string[]): number {
  const unknown = firstUnknownArg(args, ['--out'], ['--out']);
  if (unknown) {
    console.error(`state backup: 未识别的参数 ${unknown}`);
    return 1;
  }
  const out = flagValue(args, '--out');
  if (!out) {
    console.error('state backup: 缺少 --out <dir>');
    return 1;
  }

  const sourceDir = resolve(process.cwd(), ZELTO_DIR);
  if (!existsSync(sourceDir) || !statSync(sourceDir).isDirectory()) {
    console.error(`state backup: 当前目录没有 ${ZELTO_DIR}/ 状态目录（${sourceDir}）`);
    return 1;
  }

  const bundleDir = resolve(process.cwd(), out);
  try {
    // 先读完整个源目录再写任何东西：中途读失败 → 整单失败，
    // 不产出「少了一半却看起来正常」的清单。
    const manifest = buildManifest(sourceDir);

    mkdirSync(bundleDir, { recursive: true });
    for (const entry of manifest.files) {
      const dest = toNative(bundleDir, entry.path);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(toNative(sourceDir, entry.path), dest);
    }
    writeManifest(bundleDir, manifest);

    console.log(
      `✅ 已导出 ${manifest.fileCount} 个文件、${manifest.totalBytes} 字节 → ${bundleDir}`,
    );
    console.log(`   清单: ${MANIFEST_FILE}`);
    return 0;
  } catch (err) {
    console.error(`state backup: 导出失败：${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

/** `zelto state verify --from <dir>`（只读） */
function verifyCommand(args: string[]): number {
  const unknown = firstUnknownArg(args, ['--from'], ['--from']);
  if (unknown) {
    console.error(`state verify: 未识别的参数 ${unknown}`);
    return 1;
  }
  const from = flagValue(args, '--from');
  if (!from) {
    console.error('state verify: 缺少 --from <dir>');
    return 1;
  }
  const bundleDir = resolve(process.cwd(), from);
  if (!existsSync(bundleDir) || !statSync(bundleDir).isDirectory()) {
    console.error(`state verify: bundle 目录不存在：${bundleDir}`);
    return 1;
  }
  const result = verifyBundle(bundleDir);
  printVerifyResult(result, bundleDir);
  return result.ok ? 0 : 1;
}

/** `zelto state restore --from <dir> [--force]` */
function restoreCommand(args: string[]): number {
  const unknown = firstUnknownArg(args, ['--from', '--force'], ['--from']);
  if (unknown) {
    console.error(`state restore: 未识别的参数 ${unknown}`);
    return 1;
  }
  const from = flagValue(args, '--from');
  if (!from) {
    console.error('state restore: 缺少 --from <dir>');
    return 1;
  }
  const force = args.includes('--force');

  const bundleDir = resolve(process.cwd(), from);
  if (!existsSync(bundleDir) || !statSync(bundleDir).isDirectory()) {
    console.error(`state restore: bundle 目录不存在：${bundleDir}`);
    return 1;
  }

  // ① 先完整校验 —— 校验不过绝不碰目标目录（不产生半成品）。
  const result = verifyBundle(bundleDir);
  if (!result.ok) {
    printVerifyResult(result, bundleDir);
    console.error('state restore: 拒绝恢复（校验未通过，目标目录未改动）');
    return 1;
  }
  const manifest = result.manifest as BackupManifest;

  // ② 目标已存在且没有 --force → 拒绝。
  const targetDir = resolve(process.cwd(), ZELTO_DIR);
  const targetExists = existsSync(targetDir);
  if (targetExists && !force) {
    console.error(`state restore: 目标 ${ZELTO_DIR}/ 已存在，拒绝覆盖。`);
    console.error('  确认要覆盖请加 --force（现有内容会被替换）。');
    return 1;
  }

  // ③ 先落到暂存目录，再整体换入目标 —— 复制中途失败时目标保持原样。
  const stagingDir = join(process.cwd(), `.zelto-restore-${process.pid}-${Date.now()}`);
  try {
    for (const entry of manifest.files) {
      const dest = toNative(stagingDir, entry.path);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(toNative(bundleDir, entry.path), dest);
    }

    if (!targetExists) {
      renameSync(stagingDir, targetDir);
    } else {
      // --force：把旧目录挪开，换入新目录，成功后再删旧的；
      // 换入失败则把旧目录挪回去。
      const asideDir = `${targetDir}.replaced-${Date.now()}`;
      renameSync(targetDir, asideDir);
      try {
        renameSync(stagingDir, targetDir);
      } catch (err) {
        renameSync(asideDir, targetDir);
        throw err;
      }
      rmSync(asideDir, { recursive: true, force: true });
    }

    console.log(
      `✅ 已恢复 ${manifest.fileCount} 个文件、${manifest.totalBytes} 字节 → ${targetDir}`,
    );
    return 0;
  } catch (err) {
    rmSync(stagingDir, { recursive: true, force: true });
    console.error(`state restore: 恢复失败：${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

register('state', async (args) => {
  const [sub, ...rest] = args;

  if (sub === '--help' || sub === '-h') {
    printUsage();
    return 0;
  }
  if (!sub) {
    // 缺子命令 = fail closed：不猜「大概是想备份」。
    console.error('state: 缺少子命令（backup / verify / restore）');
    printUsage();
    return 1;
  }

  switch (sub) {
    case 'backup':
      return backupCommand(rest);
    case 'verify':
      return verifyCommand(rest);
    case 'restore':
      return restoreCommand(rest);
    default:
      console.error(`state: 未知子命令 ${sub}（可用：backup / verify / restore）`);
      printUsage();
      return 1;
  }
});
