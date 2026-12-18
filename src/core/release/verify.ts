// 发布证据的**校验**：发布前确认证据仍然描述着「即将发出去的那个树」
//
// ── 病灶 ──────────────────────────────────────────────────────────────
//
// `zelto release-evidence` 能生成证据，`release-status.json` 里也真的存着它，
// 但**没有任何发布环节读它**。于是证据只是「一份写下来的文件」：
//
//   门禁在 commit A 上跑过、证据写着 A；
//   之后又合了 10 个提交，发布发生在 commit B 上；
//   release-status.json 里的 evidence.commit 还写着 A —— 没人发现。
//
// 「采集了证据」与「证据管住了发布」是两件事。缺了后者的证据，
// 事后读起来**像是**发布被验证过，实际上没有 —— 这比没有证据更坏。
//
// ── 为什么不能要求 evidence.commit === HEAD ───────────────────────────
//
// 证据唯一的存放处是 `release-status.json`，而它是**受版本控制的文件**：
// 证据记录 commit C，写进清单、提交 → 产生 commit C+1。
// 于是 `evidence.commit` 永远比 HEAD 落后一个提交 —— 严格的相等判据
// 会让每次发布都必然失败，人就只能去关掉它（门禁一关就不再打开）。
//
// 所以判据是**「自证据以来只动了清单本身」**：
//
//   git diff --name-only <evidence.commit> HEAD  ⊆  { release-status.json }
//
// 差集为空 ⇒ 代码与门禁跑过的那棵树一致，证据仍然代表这次发布。
// 差了任何别的文件 ⇒ 证据已脱节，拒发。
//
// ── 判据（每条对应一种「证据不再代表这次发布」）──────────────────
//
//   1. 证据存在且形状完整       —— 没有证据就不许发（fail closed）
//   2. 自证据以来只改了清单     —— 否则证据描述的是别的树
//   3. 各段门禁 status 全为 0   —— 有失败段就不许发
//   4. 证据记录时工作树干净     —— 「commit + 未提交改动」不是 commit 的证据
//   5. 现在工作树里除了清单本身没有别的改动
//
// C2: 只用 Node 内置的类型与纯计算（本模块不调 git、不读文件）
// C3: 纯计算 —— 输入由调用方读好后传进来
// C1: 证据本身落在文件里（release-status.json）

import type { ReleaseEvidence } from './evidence.js';

export interface ReleaseEvidenceCheckInput {
  /** `release-status.json` 解析后的内容（形状未知，由本模块校验） */
  status: unknown;
  /** `git rev-parse HEAD` 的结果 */
  headCommit: string;
  /**
   * 从 `evidence.commit` 到 HEAD 之间改动的路径（正斜杠）。
   *
   * `null` = 算不出来（证据的 commit 不在当前历史里 / git 不可用）——
   * 那意味着**无法确认**证据描述的是不是这次要发的代码，按 fail closed 处理。
   */
  changedSinceEvidence: string[] | null;
  /**
   * 工作树里已改动的路径（git status 的路径，正斜杠）。
   * 空数组 = 干净。
   */
  dirtyPaths: string[];
  /** 发布清单自身的路径（默认 `release-status.json`） */
  manifestPath?: string;
  /**
   * 允许随证据一起落盘的路径（默认只有发布清单）。
   * 判据 2 与判据 5 都用它 —— 「证据落盘」是合法的改动，别的不合法。
   */
  allowedChangedPaths?: string[];
}

export interface ReleaseEvidenceCheckResult {
  ok: boolean;
  /** 阻断发布的问题（ok 为 false 时非空） */
  problems: string[];
  /** 不阻断、但人该知道的（例如证据的时间戳、证据落后一个提交） */
  warnings: string[];
  /** 解析出来的证据（形状不完整时为 null） */
  evidence: ReleaseEvidence | null;
}

const DEFAULT_MANIFEST = 'release-status.json';

/** 是不是一个像样的证据对象（逐字段判，不信任清单里的任何东西）。 */
function asEvidence(raw: unknown): ReleaseEvidence | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const e = raw as Record<string, unknown>;
  if (typeof e.commit !== 'string' || !e.commit) return null;
  if (typeof e.digest !== 'string' || !e.digest) return null;
  if (!Array.isArray(e.stages)) return null;
  return raw as ReleaseEvidence;
}

/** 路径归一：统一正斜杠、去掉前导 `./`。 */
function norm(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * 校验发布证据是否仍然代表当前 HEAD。
 *
 * 纯函数：不读文件、不调 git —— 这样每种失败态都能在单测里确定地造出来。
 */
export function verifyReleaseEvidence(
  input: ReleaseEvidenceCheckInput,
): ReleaseEvidenceCheckResult {
  const manifestPath = norm(input.manifestPath ?? DEFAULT_MANIFEST);
  const allowed = new Set([manifestPath, ...(input.allowedChangedPaths ?? []).map(norm)]);
  const problems: string[] = [];
  const warnings: string[] = [];

  const status =
    typeof input.status === 'object' && input.status !== null
      ? (input.status as Record<string, unknown>)
      : null;
  if (!status) {
    return {
      ok: false,
      problems: [`发布清单 ${manifestPath} 读不出对象 —— 没有可校验的证据`],
      warnings,
      evidence: null,
    };
  }

  const evidence = asEvidence(status.evidence);
  if (!evidence) {
    return {
      ok: false,
      problems: [
        '发布清单里没有可用的 evidence（缺 commit / digest / stages）—— ' +
          '先跑 `zelto release-evidence --apply` 生成证据，再发布',
      ],
      warnings,
      evidence: null,
    };
  }

  // ── 1. 与代码绑定：证据之后只许动清单本身 ──
  if (evidence.commit !== input.headCommit) {
    if (input.changedSinceEvidence === null) {
      problems.push(
        `发布证据绑定的 commit ${evidence.commit.slice(0, 12)} 不在当前历史里 ` +
          `（HEAD ${input.headCommit.slice(0, 12)}）—— 无法确认它描述的是这次要发的代码。` +
          '重跑 `zelto release-evidence --apply`。',
      );
    } else {
      const changed = input.changedSinceEvidence.map(norm).filter((p) => !allowed.has(p));
      if (changed.length > 0) {
        const shown = changed.slice(0, 10);
        const more = changed.length > shown.length ? ` …（共 ${changed.length} 个）` : '';
        problems.push(
          `发布证据已与 HEAD 脱节：证据绑定 ${evidence.commit.slice(0, 12)}，` +
            `此后又改了 ${shown.join('、')}${more} —— 证据不代表这次要发的代码。` +
            '重跑 `zelto release-evidence --apply`。',
        );
      } else {
        warnings.push(
          `证据绑定的是 ${evidence.commit.slice(0, 12)}，与 HEAD 之间只差发布清单本身` +
            '（证据落盘的那一次提交）',
        );
      }
    }
  }

  // ── 2. 各段门禁的结论 ──
  if (evidence.stages.length === 0) {
    problems.push('发布证据里没有任何门禁段（stages 为空）—— 它证明不了门禁跑过');
  }
  const failed = evidence.stages.filter((s) => s.status !== 0);
  if (failed.length > 0) {
    problems.push(
      `发布证据里有未通过的门禁段：${failed.map((s) => `${s.key}(${s.status})`).join('、')}`,
    );
  }

  // ── 3. 证据记录时的树必须是干净的 ──
  if (evidence.clean !== true) {
    problems.push(
      '发布证据记录时工作树不干净 —— 它描述的是「commit + 未提交改动」，不是这个 commit',
    );
  }

  // ── 4. 现在也只允许发布清单本身被改动 ──
  const unexpected = input.dirtyPaths.map(norm).filter((p) => !allowed.has(p));
  if (unexpected.length > 0) {
    const shown = unexpected.slice(0, 10);
    const more = unexpected.length > shown.length ? ` …（共 ${unexpected.length} 个）` : '';
    problems.push(
      `工作树里有未提交改动（${shown.join('、')}${more}）—— ` +
        'HEAD 之外还有代码没进提交，证据不代表它',
    );
  }

  if (typeof evidence.recordedAt === 'string' && evidence.recordedAt) {
    warnings.push(`证据生成于 ${evidence.recordedAt}`);
  }

  return { ok: problems.length === 0, problems, warnings, evidence };
}
