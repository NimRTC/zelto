// hook 预检的增量缓存（ADR-174 §3.5 / 切片 adr-174-long-project-cost）
//
// 缓存什么：`evaluateRules` 的结果 —— 它只依赖「策略 + 规范化路径 + 操作」，
// 是纯函数。本地命中时跳过重复计算；CI 强制全量（不读缓存）。
//
// 缓存**永远不改变判定结果**：
// - 键 = 策略哈希 + anchor 哈希 + 路径 + 操作 —— 策略或 anchor 一变，键就变，
//   旧条目自然失效，不做手动作废；
// - 只缓存 `evaluateRules`，**不**缓存 `judgeWriteTargets` 的整体结论 ——
//   整体判定还依赖写集预约、切片 id、符号链接解析等**不在键里**的输入，
//   缓存它等于用旧上下文判新请求，会改变判定结果。
//
// 状态只在文件里（C1）：`.zelto/cache/hook/` 下每个键一个 JSON 文件，
// 写入走「临时文件 + rename」，读方永远看不到半截文件。
// 不引入常驻进程 —— hook 每次判定都是独立进程，缓存靠文件跨进程共享。
//
// C3：判定仍是确定性计算 —— 缓存是**已算结果的复用**，不是模型调用、不触网。

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * CI 环境变量清单。
 *
 * 任何一个**存在且非空且不是显式关闭**（`false` / `0`）即视为 CI。
 * 覆盖常见 CI：GitHub Actions / GitLab CI / CircleCI / Travis / Jenkins /
 * Buildkite / Azure Pipelines / TeamCity / AppVeyor / CodeBuild / 通用 `CI`。
 */
const CI_ENV_VARS = [
  'CI',
  'GITHUB_ACTIONS',
  'GITLAB_CI',
  'CIRCLECI',
  'TRAVIS',
  'JENKINS_URL',
  'BUILDKITE',
  'TF_BUILD',
  'TEAMCITY_VERSION',
  'APPVEYOR',
  'CODEBUILD_BUILD_ID',
];

/** 这个进程是否运行在 CI 环境（检测到 CI 环境变量）。 */
export function isCiEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
  for (const name of CI_ENV_VARS) {
    const value = env[name];
    if (value && value !== 'false' && value !== '0') return true;
  }
  return false;
}

export interface RuleEvalVerdict {
  action: 'allow' | 'deny' | 'ask';
  ruleId: string | null;
  basis: string;
  guidance: string | null;
}

/** 缓存目录根 —— `.zelto/cache/hook/`。 */
export function hookCacheRoot(projectRoot: string): string {
  return join(projectRoot, '.zelto', 'cache', 'hook');
}

/**
 * 读策略 anchor（`policy/lock.json` 的 `policy` 字段，C5 外部化锚点）。
 *
 * 读不到（文件缺失 / 解析失败 / 字段不是串）→ `'none'`。
 * 为什么 anchor 也要进键：策略哈希反映 `policy.yaml` 内容，
 * anchor 反映「人对策略的钉住状态」—— 两者任一变都让旧缓存失效
 * （验收标准 1：策略哈希或 anchor 变化时缓存自动失效）。
 */
export function readPolicyAnchor(projectRoot: string): string {
  try {
    const parsed = JSON.parse(readFileSync(join(projectRoot, 'policy', 'lock.json'), 'utf-8')) as {
      policy?: unknown;
    };
    if (typeof parsed.policy === 'string' && parsed.policy) return parsed.policy;
    return 'none';
  } catch {
    return 'none';
  }
}

/**
 * hook 二进制版本 —— 取本模块构建产物文件的**内容哈希**。
 *
 * 以前缓存 key 只含策略/anchor/路径/操作：换了新二进制而策略没变时，
 * 旧二进制的判定会被当成新二进制的命中。把版本放进 key 后，
 * 重编自动失效全部旧条目，无需人手动作废。
 *
 * 为什么是内容哈希而不是 mtime：mtime 不是代码的性质。
 * `touch`、checkout、复制、增量构建都可能改 mtime 而不改代码（白白失效），
 * 反过来保留 mtime 的替换（`touch -r`、解包归档）改了代码却不变 key
 * （旧判定被当成新判定命中）。内容哈希两头都对：代码变才变。
 */
export const HOOK_BINARY_VERSION: string = (() => {
  try {
    return `hook-${createHash('sha256')
      .update(readFileSync(fileURLToPath(import.meta.url)))
      .digest('hex')}`;
  } catch {
    return 'hook-unknown';
  }
})();

function cacheKey(
  policyVersion: string,
  anchorVersion: string,
  path: string,
  operation: string,
  binaryVersion: string = HOOK_BINARY_VERSION,
): string {
  return createHash('sha256')
    .update(`${binaryVersion}\n${policyVersion}\n${anchorVersion}\n${path}\n${operation}`, 'utf-8')
    .digest('hex');
}

/**
 * hook 规则判定的增量缓存实例。
 *
 * 只缓存 `evaluateRules` 的结果（纯函数）。命中与否，结论必须一致
 * —— 键里含策略哈希与 anchor，策略一变必然 miss。
 */
export class HookRuleCache {
  private readonly root: string;
  private readonly policyVersion: string;
  private readonly anchorVersion: string;

  constructor(root: string, policyVersion: string, anchorVersion: string) {
    this.root = root;
    this.policyVersion = policyVersion;
    this.anchorVersion = anchorVersion;
  }

  /** 命中返回缓存的判定；未命中（键变 / 文件读不动）返回 null。 */
  read(path: string, operation: string): RuleEvalVerdict | null {
    const file = join(
      this.root,
      `${cacheKey(this.policyVersion, this.anchorVersion, path, operation)}.json`,
    );
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf-8')) as RuleEvalVerdict;
      if (!parsed || typeof parsed.action !== 'string') return null;
      return parsed;
    } catch {
      return null;
    }
  }

  /** 写缓存。失败不影响判定 —— 只是少一次命中。 */
  write(path: string, operation: string, verdict: RuleEvalVerdict): void {
    try {
      const key = cacheKey(this.policyVersion, this.anchorVersion, path, operation);
      mkdirSync(this.root, { recursive: true });
      const file = join(this.root, `${key}.json`);
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, JSON.stringify(verdict), 'utf-8');
      renameSync(tmp, file);
    } catch {
      // 缓存写失败不阻断判定 —— 下次重算即可
    }
  }
}
