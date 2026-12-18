// precheck.ts —— 本地 hook 预检加速（v3-hook-cache）
//
// 在判定内核（judgeWriteTargets）之外加两层：
//   1. 缓存层：以「判定输入的确定性摘要」为 key，命中直接复用上次结果，
//      不重复计算（R1/R2）；缓存读写都静默退化，绝不因缓存问题放行或拒绝（R6）。
//   2. 并行层：一次预检涉及多个目标文件时，各文件独立判定、并行执行，
//      再按请求顺序聚合（R4）。
// 分档（R5）：`local` 只检查本次改动的文件；`ci` 全量扫描；默认 `ci`。
//
// 判定内核与缓存之间只有「已算出的结果」流动 —— 缓存命中路径返回的
// 与计算路径返回的是同一个判定结果（R3）。
//
// C1：状态只在文件里（.zelto/cache/hook/）；C3：不调模型、不触网。

import { type Dirent, existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteJson, hashContent, hashFileContent } from '../core/io/atomic-write.js';
import { canonicalContainment, createAncestorRealpathCache } from './paths.js';
import {
  judgeWriteTargets,
  type PreToolContext,
  type PreToolVerdict,
  relativizeTarget,
} from './pretool.js';
import { isGitIgnored } from './runtime-artifact.js';

export type PrecheckTier = 'local' | 'ci';

export interface PrecheckStats {
  /** 缓存命中次数（没有重复计算） */
  hits: number;
  /** 未命中次数 */
  misses: number;
  /** 实际执行判定的次数（一次判定 = 一次 judgeWriteTargets 调用） */
  computed: number;
}

export interface PrecheckOptions {
  /** 缓存目录（resolvePrecheckCacheDir(projectRoot) 的结果） */
  cacheDir: string;
  /** 预检档位；未指定时默认 `ci`（R5：默认不得把 CI 降成轻量档） */
  tier?: PrecheckTier;
  /** 多文件并行判定；默认 true（R4） */
  parallel?: boolean;
  /** 是否读/写缓存；默认 true。关闭时纯计算（测试/审计用） */
  useCache?: boolean;
  /** 目标文件内容哈希回调：给 key 补上「相关文件内容」分量（R1）。默认不读内容 */
  contentHash?: (targetRel: string) => string | null;
  /** git 忽略状态回调（判定输入，ZD-080）。默认读真实工作区 */
  isIgnored?: (targetRel: string) => boolean;
  /** canonical 相对路径回调（判定输入，ZD-080）。默认解析真实路径 */
  canonicalRel?: (target: string) => string | null;
  /** 注入的命中/计算计数（AC-01/AC-02 验证用） */
  stats?: PrecheckStats;
}

export function createPrecheckStats(): PrecheckStats {
  return { hits: 0, misses: 0, computed: 0 };
}

// ── 分档（R5） ───────────────────────────────────────────────────────────────

export const PRECHECK_TIER_ENV = 'ZELTO_PRECHECK_TIER';

/** 显式解析档位：`local` → 轻量；任何其它值/未指定 → `ci`（完整档）。 */
export function precheckTier(mode: string | null | undefined): PrecheckTier {
  return mode === 'local' ? 'local' : 'ci';
}

export function precheckTierFromEnv(
  env: Record<string, string | undefined> = process.env,
): PrecheckTier {
  return precheckTier(env[PRECHECK_TIER_ENV]);
}

// ── 缓存目录与 key（R1/R6） ─────────────────────────────────────────────────

export function resolvePrecheckCacheDir(projectRoot: string): string {
  return join(projectRoot, '.zelto', 'cache', 'hook');
}

/**
 * 缓存文件路径：key 形如 `sha256:<hex>`，冒号在 Windows 上不是合法文件名，
 * 落盘时只留 hex 部分（`<hex>.json`）。
 */
export function precheckCachePath(cacheDir: string, key: string): string {
  const hex = key.startsWith('sha256:') ? key.slice('sha256:'.length) : key;
  return join(cacheDir, `${hex}.json`);
}

export interface PrecheckKeyInput {
  policyVersion: string;
  sliceId: string | null;
  writes: string[] | null;
  worktreeRoot: string;
  targetRel: string;
  relatedContentHash: string | null;
  /**
   * git 忽略状态（ADR-167：被忽略 = 运行期产物，跳过写集与兜底 deny）。
   * 它是判定输入，必须进 key —— 否则 `.gitignore` 一改，缓存仍返回旧判定
   * （ZD-080：两个方向都错，其中一支是 fail-open）。
   */
  gitIgnored: boolean;
  /**
   * 目标的 canonical 相对路径（符号链接感知，ADR-134）。
   * 不是「在 worktree 内」的路径时记为 null。它决定越界与保护域判定，
   * 同样是判定输入。
   */
  canonicalRel: string | null;
}

/**
 * 缓存 key = 判定输入规范化后的摘要（R1）。
 *
 * 分量覆盖「会影响判定结果」的全部输入（R2）：策略版本、写集预约、
 * 工作区、目标相对路径、相关文件内容、git 忽略状态、canonical 路径。
 * 复用 core/io 的 hashContent，不另写哈希。
 */
/**
 * hook 二进制版本 —— 本模块文件的**内容哈希**，与 cache.ts 同口径。
 * 以前 key 不含二进制版本：重编后旧判定会被当成新判定命中。
 *
 * 用内容哈希而不是 mtime 的理由见 `hook/cache.ts` 的 `HOOK_BINARY_VERSION`：
 * mtime 会被 `touch` / 复制 / 归档解包改动而与代码无关，也会在内容被替换时保持不变。
 */
export function precheckBinaryVersion(): string {
  try {
    return `precheck-${hashFileContent(fileURLToPath(import.meta.url))}`;
  } catch {
    return 'precheck-unknown';
  }
}

export function buildPrecheckKey(input: PrecheckKeyInput): string {
  return hashContent(
    JSON.stringify({
      // 二进制版本进 key：重编后旧判定缓存自动失效（见 hook/cache.ts 同款处理）。
      binaryVersion: precheckBinaryVersion(),
      policyVersion: input.policyVersion,
      sliceId: input.sliceId,
      writes: input.writes,
      worktreeRoot: input.worktreeRoot,
      targetRel: input.targetRel,
      relatedContentHash: input.relatedContentHash,
      gitIgnored: input.gitIgnored,
      canonicalRel: input.canonicalRel,
    }),
  );
}

/** 读缓存；解析失败、字段缺失、文件不存在一律视为未命中，不抛错（R6）。 */
export function readPrecheckVerdict(cacheDir: string, key: string): PreToolVerdict | null {
  try {
    const file = precheckCachePath(cacheDir, key);
    if (!existsSync(file)) return null;
    const parsed = JSON.parse(readFileSync(file, 'utf-8')) as unknown;
    return isStoredVerdict(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isStoredVerdict(value: unknown): value is PreToolVerdict {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    (record.decision === 'allow' || record.decision === 'deny') &&
    typeof record.reason === 'string' &&
    typeof record.basis === 'string' &&
    (record.ruleId === null || typeof record.ruleId === 'string') &&
    (record.path === null || typeof record.path === 'string') &&
    Array.isArray(record.targets) &&
    record.targets.every((t) => typeof t === 'string')
  );
}

/** 原子写缓存；写入失败静默退化（R6）—— 判定结果不受影响。 */
export async function writePrecheckVerdict(
  cacheDir: string,
  key: string,
  verdict: PreToolVerdict,
): Promise<void> {
  try {
    await atomicWriteJson(precheckCachePath(cacheDir, key), verdict);
  } catch {
    // 缓存不可写 → 下次必然未命中重算，判定仍正确。
  }
}

/**
 * 内容哈希读取器：把「目标文件内容」纳入 key（R1 的「相关文件内容哈希」）。
 * 文件不存在/读不了 → null（不纳入内容分量，key 只依赖其余输入）。
 */
export function createContentHashReader(
  worktreeRoot: string,
): (targetRel: string) => string | null {
  return (targetRel: string): string | null => {
    try {
      return hashFileContent(resolve(worktreeRoot, targetRel));
    } catch {
      return null;
    }
  };
}

// ── 单目标判定 + 缓存 ───────────────────────────────────────────────────────

/**
 * 目标的 canonical 相对路径：判定要用的「真实路径」分量。
 * 解析不到（越界 / 链接不可解）→ null，不抛错。
 */
function defaultCanonicalRel(target: string, worktreeRoot: string): string | null {
  try {
    const outcome = canonicalContainment(target, worktreeRoot, createAncestorRealpathCache());
    return outcome.kind === 'inside' ? outcome.rel : null;
  } catch {
    return null;
  }
}

export function judgeTargetWithCache(
  target: string,
  ctx: PreToolContext,
  opts: PrecheckOptions,
): Promise<PreToolVerdict> {
  const targetRel = relativizeTarget(target, ctx.worktreeRoot) ?? target;
  const key = buildPrecheckKey({
    policyVersion: ctx.policyVersion,
    sliceId: ctx.sliceId,
    writes: ctx.writes,
    worktreeRoot: ctx.worktreeRoot,
    targetRel,
    relatedContentHash: opts.contentHash ? opts.contentHash(targetRel) : null,
    // 判定输入：git 忽略状态与 canonical 路径（ZD-080）。
    gitIgnored: opts.isIgnored
      ? opts.isIgnored(targetRel)
      : isGitIgnored(ctx.worktreeRoot, targetRel),
    canonicalRel: opts.canonicalRel
      ? opts.canonicalRel(target)
      : defaultCanonicalRel(target, ctx.worktreeRoot),
  });

  if (opts.useCache !== false) {
    const cached = readPrecheckVerdict(opts.cacheDir, key);
    if (cached !== null) {
      if (opts.stats) opts.stats.hits += 1;
      return Promise.resolve(cached);
    }
  }

  if (opts.stats) opts.stats.misses += 1;
  const verdict = judgeWriteTargets([target], ctx);
  if (opts.stats) opts.stats.computed += 1;
  return writePrecheckVerdict(opts.cacheDir, key, verdict).then(() => verdict);
}

// ── 聚合（R4） ──────────────────────────────────────────────────────────────

/**
 * 按请求顺序聚合各文件的判定（R4）：任一拒绝 → 整体拒绝，理由按顺序拼接；
 * 全部放行 → 保留第一个判定的理由/basis。输入顺序不变时结果与串行完全一致（AC-06）。
 */
export function aggregatePrecheckVerdicts(verdicts: PreToolVerdict[]): PreToolVerdict {
  const denials = verdicts.filter((v) => v.decision === 'deny');
  if (denials.length > 0) {
    const first = denials[0];
    return {
      decision: 'deny',
      reason: denials.map((d) => d.reason).join('；'),
      basis: first.basis,
      ruleId: first.ruleId,
      path: first.path,
      targets: flattenTargets(verdicts),
    };
  }
  const first = verdicts[0];
  return {
    decision: 'allow',
    reason: first ? first.reason : '没有可判定的写入目标',
    basis: first ? first.basis : 'hook:no-target',
    ruleId: first ? first.ruleId : null,
    path: first ? first.path : null,
    targets: flattenTargets(verdicts),
  };
}

/** 去重且保持请求顺序地收集本次检查过的全部目标（AC-07 断言用）。 */
function flattenTargets(verdicts: PreToolVerdict[]): string[] {
  const seen = new Set<string>();
  const targets: string[] = [];
  for (const verdict of verdicts) {
    for (const target of verdict.targets) {
      if (!seen.has(target)) {
        seen.add(target);
        targets.push(target);
      }
    }
  }
  return targets;
}

// ── 全量扫描（R5 ci 档） ────────────────────────────────────────────────────

/** 全量扫描跳过的根级目录：git 内部目录与 zelto 自身状态目录。 */
const SKIPPED_ROOT_DIRS = new Set(['.git', '.zelto']);

/**
 * 递归收集工作区内全部文件（相对路径、正斜杠、字典序排序）。
 *
 * `.git/` 与 `.zelto/` 不属于 agent 可写内容，跳过：`.zelto/**` 是保护域
 * （agent 写它必然被拒），扫进去只会让完整档恒为「拒绝」，给出错误信号。
 */
export function collectFullScanFiles(worktreeRoot: string): string[] {
  const files: string[] = [];
  const walk = (dir: string, rel: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const relPath = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (rel === '' && SKIPPED_ROOT_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full, relPath);
      else if (entry.isFile()) files.push(relPath);
    }
  };
  walk(worktreeRoot, '');
  return files.sort();
}

// ── 批量预检入口（R4/R5） ───────────────────────────────────────────────────

/**
 * 一次预检多个目标文件：按档位确定检查集合，各文件独立判定，
 * 并行（默认）或串行，最后按请求顺序聚合。
 *
 * 档位（R5）：
 * - `local` → 只检查调用方给出的本次改动文件；
 * - `ci`（默认）→ 全量写集扫描，准确性优先。
 */
export async function precheckTargets(
  targets: string[],
  ctx: PreToolContext,
  opts: PrecheckOptions,
): Promise<PreToolVerdict> {
  const tier = opts.tier ?? 'ci';
  const filesToCheck = tier === 'ci' ? collectFullScanFiles(ctx.worktreeRoot) : targets;
  if (filesToCheck.length === 0) return judgeWriteTargets([], ctx);

  const check = (target: string): Promise<PreToolVerdict> =>
    judgeTargetWithCache(target, ctx, opts);

  let results: PreToolVerdict[];
  if (opts.parallel === false) {
    results = [];
    for (const target of filesToCheck) results.push(await check(target));
  } else {
    results = await Promise.all(filesToCheck.map(check));
  }
  return aggregatePrecheckVerdicts(results);
}
