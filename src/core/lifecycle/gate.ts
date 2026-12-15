// 门禁编排（ADR-086）
//
// 与 freeze 编排同一个理由：**判据在 core，编排序列要下沉**，
// 让 CLI 与 Web 调同一份（C3 —— 判定不许分叉）。
//
// 门禁判定本身住在 `core/gate/executor.ts` 的 `GateExecutor` ——
// 本模块负责整条序列：
//   1. 状态检查（必须 frozen）
//   2. 架构护栏（切片级，只看与本片写集相关的偏离）
//   3. 拼 GateConfig（读 config → 取本片专属命令 → 拼重试策略）
//   4. 调 GateExecutor.execute()
//   5. 通过 → GATE_PASS 状态转换 + 发签字请求
//
// **第 5 步为什么在 core**：
// 「门禁过了就发签字请求」是门禁语义的一部分，不是呈现。
// 如果它在 CLI 层，Web 端跑完门禁就拿不到签字请求 ——
// 人得再切回终端跑一次门禁才能推进，那驾驶舱就还是半个。
//
// C3: 判定确定性 —— 门禁跑的是命令（确定性执行），不调模型、不触网。
// C2: 零第三方依赖、不 import adapters/。

import { rm } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import {
  checkSliceGateGuard,
  describeGuardDeviations,
  describeGuardKinds,
} from '../arch/guard-wiring.js';
import { attributeDeviations, type Deviation, judgeArchGuard } from '../arch/index.js';
import type { EventEnvelope } from '../events/index.js';
import {
  GATE_NARROWING_MANIFEST_PREFIX,
  narrowCommandsToFailedTestsByFile,
  resolveCtestManifestPlacement,
  sanitizeForFilename,
  writeCtestManifestFile,
} from '../gate/diagnostics.js';
import { aggregateFailedTests, GateExecutor } from '../gate/executor.js';
import { resolveScope } from '../gate/scope.js';
import { SignManager } from '../gate/sign.js';
import type { GateCommand, GateConfig } from '../gate/types.js';
import { detectSliceType } from '../gate/types.js';
import { git } from '../git/facts.js';
import { pathMatches } from '../pathspec/index.js';
import { computeAcceptanceDigest, computeBoundaryHash, hashSpecFile } from './freeze.js';
import { attributeSpecDrift, describeSpecDrift } from './spec-drift-attribution.js';
import type { LifecycleContext, LifecycleOutcome } from './types.js';
import { fail, ok } from './types.js';

/**
 * 冻结基线校验（ADR-092 / ADR-086）。
 *
 * 门禁验的是「冻结时的那份规格 + 边界」。冻结后偷改规格文件、
 * 或改 `writes` / `spec.gateCommands`，再跑 gate 必须当场拦下 ——
 * 否则跑的是另一份东西，门禁绿了也是假的。
 *
 * 与 `zelto check` 同口径：
 *   - `frozenHash` 只在有值时比；规格文件读不出来 = 漂移（报「不存在」）；
 *   - `boundaryHash` 只在有值时比（老切片没有这个字段 → 跳过，向后兼容）。
 *
 * 确定性：只读文件 + 纯计算，不调模型、不触网（C3）。
 *
 * **导出（v3-run-preflight-guard）**：起跑前预检（`runPreflight`）与门禁
 * 直接 import 同一份实现 —— 同一函数、同一措辞来源，不复制判定（R2 / AC-04）。
 */
export function checkFrozenBaseline(
  slice: {
    writes: string[];
    spec: {
      path?: string | null;
      frozenHash?: string | null;
      frozenAt?: string | null;
      boundaryHash?: string | null;
      acceptanceDigest?: string | null;
      gateCommands?: Array<{ name: string; run: string }>;
    };
    acceptance?: { dir?: string | null } | null;
  },
  root: string,
): string[] {
  const issues: string[] = [];

  if (slice.spec.frozenHash && slice.spec.path) {
    // 规格路径在切片里存的是相对路径（`specs/slices/x.md`）。
    // 解析基准必须是调用方的 repoRoot —— Web 端 cwd 不是项目根，
    // 直接用 `hashSpecFile(specPath)` 会读错文件（或读不到）。
    const specPath = isAbsolute(slice.spec.path) ? slice.spec.path : join(root, slice.spec.path);
    const current = hashSpecFile(specPath);
    if (current === null) {
      issues.push(`规格文件不存在：${slice.spec.path}`);
    } else if (current !== slice.spec.frozenHash) {
      // ADR-162 决策 5：门禁的措辞**不许断言未经证实的原因**。
      //
      // 原来写的是「规格在冻结后被修改」—— 但「哈希对不上」**只**说明
      // 「今天的内容 ≠ 冻结时钉的内容」，它**没**说：
      //   - 是**谁**改的？改了什么？
      //   - 甚至：**有没有人改过**？（基线本身可能是假的 —— 见 ADR-162 §3）
      //
      // 门禁是**拦人的**动作 —— 它说的话会被当成事实。
      // 断言一个没查过的原因，等于让排查从第一步就走错方向
      // （真去查「谁改了规格」，而真相是「基线从没钉住」）。
      //
      // 所以这里只说**查得到的事实**：哈希对不上 + 归因结果。
      const evidence = attributeSpecDrift(slice.spec.path, slice.spec.frozenAt ?? null, root);
      issues.push(
        `规格内容与冻结基线不一致（当前 ${current.slice(0, 12)}… ≠ 冻结 ${slice.spec.frozenHash.slice(0, 12)}…）—— ${describeSpecDrift(evidence)}`,
      );
    }
  }

  if (slice.spec.boundaryHash) {
    const current = computeBoundaryHash(slice, root);
    if (current !== slice.spec.boundaryHash) {
      // ADR-159：验收内容**不在**这个摘要里了 —— 它由 `acceptanceDigest`
      // 单独承载（基准点与计算点对齐，否则每一片都报假漂移）。
      issues.push('门禁边界在冻结后被修改（写集或 spec.gateCommands 变了）');
    }
  }

  // ADR-159：验收目录内容摘要 —— 冻结时物化，今天重算。
  //
  // 「验收标准被事后放宽」是追溯链上的真断口（ADR-153 §2），所以这里
  // 仍然要挡。改的只是**承载它的字段**：从 boundaryHash 里拆出来，
  // 单独物化 —— 这样「冻结时目录为空、校验时有内容」不会变成结构性假漂移。
  //
  // 老切片没有这个字段 → 跳过（向后兼容，与 boundaryHash 同口径）。
  if (slice.spec.acceptanceDigest) {
    const current = computeAcceptanceDigest(slice, root);
    if (current !== slice.spec.acceptanceDigest) {
      issues.push('验收测试内容在冻结后被修改（验收标准被放宽或删改）');
    }
  }

  return issues;
}

/** 偏离的稳定身份：同一条偏离在两次数组里键相同（用于把 inherited 的挑出去） */
function deviationKey(d: Deviation): string {
  return `${d.kind}\0${d.from}\0${d.to}\0${[...d.evidenceFiles].sort().join(',')}`;
}

/**
 * 工作树里**有未提交改动**的路径（ADR-173 fail-closed 前提）。
 *
 * 归因比较的是两个提交。产生偏离的文件若还有未提交改动，
 * 「这个提交没改过它」不等于「这个版本没改过它」→ 不能判 inherited。
 */
function worktreeDirtyPaths(root: string): Set<string> {
  const res = git(
    ['-c', 'core.quotePath=false', 'status', '--porcelain', '--untracked-files=all'],
    root,
  );
  const dirty = new Set<string>();
  if (!res.ok) return dirty;
  for (const line of res.stdout.split('\n')) {
    if (line.length < 4) continue;
    const p = line.slice(3).trim().replace(/\\/g, '/');
    if (p) dirty.add(p);
  }
  return dirty;
}

/** 门禁的选项。 */
export interface GateOptions {
  /** 只跑某一条命令（`--only <name>`） */
  only?: string;
  /** 强制重跑次数（`--retry <N>`）—— 覆盖配置里的重试上限 */
  retry?: number;
  /** 只看要跑什么，不真跑（`--dry-run`） */
  dryRun?: boolean;
  /**
   * 只重跑上次失败的用例（`--rerun-failed`，ZD-027）。
   *
   * 病灶：一次小改（5 个文件）要全量跑 2333 个用例，250~400 秒；
   * 改完再跑一遍全量，大部分用例根本没受影响。
   *
   * 实现：读**上一次** `gate.result` 里抽出的失败 CTest 用例名，
   * 把 ctest 命令收窄成 `ctest -R "<失败的用例名正则>"`。
   * 只对本片上一次确实失败过、且能识别出失败用例时生效；
   * 其它情况（没有历史、识别不出、非 ctest 命令）退回全量 ——
   * 宁可慢，也不要漏跑该跑的用例。
   */
  rerunFailed?: boolean;
  /**
   * 强制跑**全量**（`--full`，ADR-097）。
   *
   * 用途：怀疑作用域规则漏了某个模块时，人显式要求「这轮别收窄」。
   */
  full?: boolean;
}

/** 门禁配置 —— 由调用方提供（CLI 与 Web 各自的 config 读法不同）。 */
export interface GateConfigSource {
  /**
   * 项目级门禁命令。
   *
   * 类型是 `GateCommand` 而不是 `{ name; run }` —— **命令级 timeoutSec
   * 必须能活到这里**。写成窄类型时，解析器读出来的 `timeoutSec` 会在
   * 这个边界上被**静默丢掉**（结构类型裁剪），executor 拿到的命令永远
   * 没有自己的超时，只能退回全局 `timeoutSec`。
   *
   * 实测（2026-11-27）：全量测试要 ~650 秒，全局 timeoutSec 是 120
   * → 门禁必红，且没有任何提示说「你的命令级超时被丢了」。
   */
  commands: GateCommand[];
  /** 按切片类型分的命令档 */
  profiles?: Record<string, GateCommand[]>;
  /** 超时（秒） */
  timeoutSec: number;
  /** 重试上限 */
  retryMax: number;
  /** 切片级验收配置 */
  acceptance?: GateConfig['acceptance'];
  /** 子模块预检 */
  submoduleCheck?: boolean;
  /**
   * 门禁作用域配置（ADR-097）—— 按写集收窄「跑哪些用例」。
   *
   * 没配 = 跑全量（老行为，零变化）。
   */
  scope?: GateConfig['scope'];
  /**
   * 门禁跑在哪个目录（worktree 路径优先）。
   *
   * 架构护栏扫的就是这个目录 —— 验的是 agent 刚写出来的代码，
   * 不是主干。没给就用项目根。
   */
  gateRoot?: string;
  /**
   * 门禁过了之后**要不要**发签字请求。
   *
   * 为什么这是个开关：CLI 的 `zelto gate` 会发（`GATE_PASS` 转换 + 签字请求），
   * 而 `run` 之后的**自动**门禁（`autoGateAfterRun`）走的是另一条路。
   * 调用方必须明确说，不能由本模块猜。
   */
  requestSign?: boolean;
}

/**
 * 跑门禁②。
 *
 * 与 CLI `zelto gate` **同一份判定、同一份编排**（ADR-086 §1）。
 */
export async function runGate(
  ctx: LifecycleContext,
  sliceId: string,
  config: GateConfigSource,
  options: GateOptions = {},
): Promise<LifecycleOutcome> {
  const { store, events } = ctx;

  const slice = await store.read(sliceId);

  // ── 1. 状态检查 ────────────────────────────────────────────────────
  //
  // 门禁要验的是「冻结基线上的产物」—— 切片不在 frozen，
  // 就没有「基线」可验。强制重跑（--retry N）可以绕过，
  // 因为那是「明知状态不对还要再验一次」的人为决定。
  if (slice.state !== 'frozen' && (options.retry === undefined || options.retry < 0)) {
    return fail(
      `切片 "${sliceId}" 处于 ${slice.state}，门禁要求 frozen`,
      [],
      ['强制重跑请用 retry 选项（zelto gate <id> --retry <N>）'],
    );
  }

  // ── 1b. 冻结基线校验 ───────────────────────────────────────────────
  //
  // 状态是 frozen 不代表内容还是冻结时那份：规格文件可以在磁盘上被改，
  // 写集 / gateCommands 可以直接编辑切片 JSON。两者都会让门禁验错东西。
  // `--retry` 只绕过「状态不对」（明知状态不对还要再验一次的人为决定），
  // **不绕过**基线漂移 —— 那正是要拦的病灶。
  const baselineIssues = checkFrozenBaseline(slice, ctx.repoRoot);
  if (baselineIssues.length > 0) {
    return fail(
      `冻结基线已漂移，门禁拒绝执行：${baselineIssues.join('；')}`,
      [],
      ['把规格 / 写集 / 门禁命令恢复到冻结时的状态，或重新 freeze 后再 gate'],
      { sliceId, passed: false, code: 'frozen_baseline_drift', issues: baselineIssues },
    );
  }

  // ── 2. 选命令 ──────────────────────────────────────────────────────
  //
  // 本片专属命令优先（ADR-051）：不同模块的测试目标名不同，
  // 项目级命令去构建别的模块的目标，既不验本片产物又白等一次构建。
  const sliceCommands = slice.spec?.gateCommands;
  let commands = (
    sliceCommands && sliceCommands.length > 0
      ? sliceCommands
      : selectProfileCommands(config, slice.type ?? detectSliceType(slice.writes))
  ).filter((c) => !options.only || c.name === options.only);

  if (options.only && commands.length === 0) {
    return fail(`没有名为 "${options.only}" 的门禁命令`);
  }

  // ── 2b. 只重跑上次失败的用例（--rerun-failed，ZD-027 / ADR-096）────
  // 读上一次 gate.result 的失败清单；能识别出 CTest 失败用例时，
  // 把 ctest 命令收窄成 `ctest --tests-from-file <清单>`。
  //
  // **为什么用清单文件而不是 `-R` 正则（ADR-096）**：`-R` 的值是命令行里的
  // 正则，而 Windows 上 `cmd` 把 `|` 当**管道符** —— 实测
  // `cmd /c "ctest -R "^(?:A|B)$" ..."` 直接把命令打崩（exit 255）。
  // 用例名是精确串，本来就不需要正则。
  //
  // 没有历史 / 识别不出 / 非 ctest → 一条都不改（退回全量，宁可慢不漏跑）。
  const rerunNotes: string[] = [];
  const manifestsToClean: string[] = [];
  if (options.rerunFailed) {
    const gateRoot = config.gateRoot ?? ctx.repoRoot;
    const narrowed = await narrowToFailedTests(events, sliceId, commands, gateRoot);
    if (narrowed) {
      commands = narrowed.commands;
      manifestsToClean.push(...narrowed.manifestFiles);
      rerunNotes.push(
        `只重跑上次失败的用例（--rerun-failed）：${narrowed.narrowed.size} 条命令收窄，共 ${countAll(narrowed.narrowed)} 个失败用例`,
      );
    } else {
      rerunNotes.push('--rerun-failed 不可用（没有可识别的上次失败用例），已退回全量');
    }
  }

  // ── 2c. 作用域判定（ADR-097）────────────────────────────────────────
  //
  // **干跑也要算作用域** —— 否则干跑显示的命令与真跑跑的不一样，
  // 干跑就失去意义了（人以为看的是真要跑的东西）。
  //
  // 这里只做「判定」，不做「收窄」—— 收窄要在 executor 里做，
  // 因为它要真跑 ctest --show-only 枚举用例、要写清单文件。
  const scopeMatch = resolveScope(slice.writes, config.scope, pathMatches, options.full === true);

  const gateConfig: GateConfig = {
    commands,
    ...(config.profiles ? { profiles: config.profiles } : {}),
    ...(config.acceptance ? { acceptance: config.acceptance } : {}),
    // 门禁作用域（ADR-097）—— 收窄在 executor 里做（那里才有写集、
    // 事件流、清单文件的写权限）。
    ...(config.scope ? { scope: config.scope } : {}),
    // `--full` = 人显式要求跑全量，不做作用域收窄。
    ...(options.full ? { scoped: false } : {}),
    timeoutSec: config.timeoutSec,
    ...(config.submoduleCheck !== undefined ? { submoduleCheck: config.submoduleCheck } : {}),
    retry: {
      max: options.retry !== undefined && options.retry >= 0 ? options.retry : config.retryMax,
      budgetStepUsd: 0.05,
    },
  };

  // ── 3. dry-run：只看要跑什么 ───────────────────────────────────────
  //
  // ── 4. 架构护栏（切片级）──────────────────────────────────────────
  //
  // 设计与策略读主仓（设计不在 worktree 里），源码扫门禁实际跑的目录
  // （worktree 有就验 worktree，没有就验主仓）。
  // 无确认设计时跳过（老项目无感）；ask 只提示不拦，deny 才拦。
  // --dry-run 不拦（只展示命令）；--only 只跑单个命令时不拦（不是完整门禁）。
  const gateRoot = config.gateRoot ?? ctx.repoRoot;

  // 收窄清单文件跑完就删 —— **不管走哪条出口**都要删（不留垃圾）。
  //
  // 用 try/finally 兜住所有出口：dry-run、护栏拦截（blocked）、
  // 护栏待确认、正常跑完 —— 四条路都不能把清单留在工作目录里。
  try {
    if (options.dryRun) {
      return ok('干跑：未执行任何命令', {
        sliceId,
        dryRun: true,
        commands: commands.map((c) => ({
          name: c.name,
          run: c.run,
          ...(c.timeoutSec !== undefined ? { timeoutSec: c.timeoutSec } : {}),
        })),
        timeoutSec: gateConfig.timeoutSec,
        retry: gateConfig.retry.max,
        // 作用域事实（ADR-097）—— 干跑也要说清「这轮会不会收窄」。
        scope: {
          scoped: scopeMatch.source === 'config',
          labels: scopeMatch.labels,
          source: scopeMatch.source,
          reason: scopeMatch.reason,
        },
      });
    }

    if (!options.only) {
      const sliceGuard = await checkSliceGateGuard(slice.writes, {
        designRoot: ctx.repoRoot,
        scanRoot: gateRoot,
      });
      if (sliceGuard) {
        // ADR-173：先归因再判定 —— 主干继承来的偏离不算本片的账。
        // 锚点取**切片分支 tip**与切片基点（`slice.baseCommit`，建分支时钉住的主干位置）。
        // 两者都是提交 id，事后不移动；缺任一个就判 own（fail closed）。
        let inherited = new Set<string>();
        if (slice.baseCommit) {
          const tipRes = git(['rev-parse', '--verify', `slice/${sliceId}^{commit}`], ctx.repoRoot);
          if (tipRes.ok) {
            const attribution = attributeDeviations(
              sliceGuard.relevant,
              { versionTip: tipRes.stdout.trim(), trunkTip: slice.baseCommit },
              ctx.repoRoot,
              { dirtyPaths: worktreeDirtyPaths(gateRoot) },
            );
            inherited = new Set(attribution.inherited.map((d) => deviationKey(d)));
          }
        }
        const ownDeviations = sliceGuard.relevant.filter((d) => !inherited.has(deviationKey(d)));
        const ownVerdict = judgeArchGuard(
          { ...sliceGuard.report, deviations: ownDeviations },
          sliceGuard.guardRules,
        );
        if (ownVerdict.blocked) {
          // ADR-173 归因 + v3-run-preflight-guard AC-06：逐条偏离（from / to / detail）
          // 要写进拦截信息，否则人只能手工翻代码定位是哪条边越界。
          const devLines = describeGuardDeviations(ownDeviations, sliceGuard.designId);
          const summary = `架构护栏拦截：${describeGuardKinds(ownVerdict, 'blocked')} —— 修好或改 policy.yaml 的 arch 段后再跑门禁`;
          return fail(
            devLines.length > 0 ? `${summary}\n${devLines.join('\n')}` : summary,
            devLines,
            [],
            {
              sliceId,
              passed: false,
              code: 'arch_guard_blocked',
              designId: sliceGuard.designId,
              deviations: sliceGuard.relevant.map((d) => ({
                kind: d.kind,
                from: d.from,
                to: d.to,
                detail: d.detail,
              })),
            },
          );
        }
        if (ownVerdict.needsConfirm) {
          // ask 只提示不拦 —— 但**必须说出来**（人有权知道有偏离）。
          return await runGateCommands(ctx, sliceId, gateConfig, gateRoot, [
            `架构护栏待确认（不拦）：${describeGuardKinds(ownVerdict, 'pending')}`,
            ...(inherited.size > 0
              ? [`ℹ️  另有 ${inherited.size} 条偏离来自主干（不算本片的账，已跳过）`]
              : []),
            ...rerunNotes,
          ]);
        }
        if (inherited.size > 0) {
          // 没有 own 的偏离，但有 inherited 的 —— 必须可见，不能静默吞掉。
          rerunNotes.push(`ℹ️  ${inherited.size} 条偏离来自主干（不算本片的账，已跳过）`);
        }
      }
    }

    return await runGateCommands(ctx, sliceId, gateConfig, gateRoot, rerunNotes);
  } finally {
    await cleanupManifests(manifestsToClean, gateRoot);
  }
}

/** 删掉收窄清单文件（跑完就删，不留垃圾）。 */
async function cleanupManifests(files: string[], gateRoot: string): Promise<void> {
  // `files` 里存的是**绝对路径**（清单落点可能是 `--test-dir` 指向的目录）——
  // 所以直接删，不再拼 `gateRoot`。
  await Promise.all(
    files.map((f) => rm(isAbsolute(f) ? f : join(gateRoot, f), { force: true }).catch(() => {})),
  );
}

/**
 * 真正跑门禁命令 —— 并在通过后走完后置动作。
 *
 * 拆出来是因为架构护栏那条路径也要走到这里。
 */
async function runGateCommands(
  ctx: LifecycleContext,
  sliceId: string,
  gateConfig: GateConfig,
  gateRoot: string,
  advisories: string[],
): Promise<LifecycleOutcome> {
  const { store, events, via } = ctx;

  // `GateExecutor.execute()` 自己写 gate.executed / gate.result / gate.retry
  // 三个事件 —— 那是判定的产物，不是「人的决定」，所以 actor 用 zelto。
  //
  // **这里不重复写 `gate.executed`**：`via` 传进 executor，
  // 由它在**同一条**事件上标「从哪儿触发的」。
  //
  // 为什么不能「补写一条」：多一条 `gate.executed` 会让
  // `rework_rate`（gate.retry ÷ gate.executed）直接砍半 ——
  // 门禁跑一次、事件两条，度量从此失真（ADR-086 §6）。
  const executor = new GateExecutor(store, events, gateConfig, gateRoot);
  const report = await executor.execute(sliceId, 'zelto', { via });

  // 作用域说明（ADR-097 决策五）—— 不管过没过都要说。
  //
  // 门禁过了到底意味着什么，取决于这轮跑的是全量还是本片相关的子集。
  // 不说清楚，收窄就成了「悄悄降级的门禁」。
  const scopeAdvisory = report.scope
    ? report.scope.scoped
      ? `门禁按作用域收窄跑了 ${report.scope.testCount ?? '?'} 个用例` +
        `（标签：${report.scope.labels.join('、')}；全量 ${report.scope.totalTestCount ?? '?'} 个）` +
        `—— 门禁过了意味着「本片相关用例全过」，不是「整个项目都好了」`
      : `门禁跑全量（${report.scope.reason}）`
    : '';

  const allAdvisories = scopeAdvisory ? [...advisories, scopeAdvisory] : advisories;

  if (!report.passed) {
    // ADR-180 阶段一：与 gate.result 同一份聚合清单（同一口径，不另算一份）。
    const failedTests = aggregateFailedTests(report.results);
    return fail('门禁未通过', failedCommandDetails(report.results), allAdvisories, {
      sliceId,
      passed: false,
      ...(failedTests.length > 0 ? { failedTests } : {}),
      results: report.results.map((r) => ({
        command: r.command,
        passed: r.passed,
        exitCode: r.exitCode,
        durationMs: r.durationMs,
        stderr: r.stderr ? r.stderr.slice(0, 2000) : null,
        // ZD-027：带上失败用例清单，CLI 与 Web 才呈现得出「哪个用例挂了」
        ...(r.failures && r.failures.length > 0 ? { failures: r.failures } : {}),
        ...(r.reportedFailureCount !== undefined
          ? { reportedFailureCount: r.reportedFailureCount }
          : {}),
        ...(r.runner ? { runner: r.runner } : {}),
      })),
      retryCount: report.retryCount,
      totalDurationMs: report.totalDurationMs,
      acceptance: report.acceptance,
      ...(report.scope ? { scope: report.scope } : {}),
    });
  }

  // ── 5. 通过 → GATE_PASS 转换 + 签字请求 ────────────────────────────
  const facts: Record<string, unknown> = {
    sliceId,
    passed: true,
    results: report.results.map((r) => ({
      command: r.command,
      passed: r.passed,
      exitCode: r.exitCode,
      durationMs: r.durationMs,
    })),
    retryCount: report.retryCount,
    totalDurationMs: report.totalDurationMs,
    acceptance: report.acceptance,
    ...(report.scope ? { scope: report.scope } : {}),
  };

  const post = await applyGatePass(ctx, sliceId);
  if (post) {
    facts.state = post.state;
    facts.signRequestId = post.signRequestId;
  } else {
    // ZD-067：状态转换失败 —— 如实记录，不让事件流说假话。
    //
    // 「门禁过了」与「门禁过了**且**状态转了」是两件事。
    // 转换失败时 `state` / `signRequestId` 整个字段缺失，
    // 事件流里只留下一个「passed: true」的记录 —— 追溯链对不上，
    // 而 CLI 还会照着 `facts.passed` 打印「已转 completed」。
    facts.stateTransition = 'failed';
    facts.stateFrom = await readSliceState(ctx, sliceId);
  }

  return ok('门禁通过', facts, allAdvisories);
}

/**
 * 读切片当前状态（只读，失败返回空串）。
 *
 * ZD-067：状态转换失败时要把「从哪个状态没能转出去」写进事件 ——
 * 人要靠它知道该先 `zelto stall --reap`（running → frozen）还是别的。
 */
async function readSliceState(ctx: LifecycleContext, sliceId: string): Promise<string> {
  try {
    const slice = await ctx.store.read(sliceId);
    return slice.state;
  } catch {
    return '';
  }
}

/**
 * 门禁通过后的状态转换与签字请求。
 *
 * **签字不等于合并**（ADR-018）：这里只发**请求**，
 * 批不批是人的事，而且合并必须显式跑 `zelto merge`。
 *
 * ZD-067：状态转换失败时**不发**签字请求。
 *
 * 为什么：签字请求的前提是「切片已经 `completed`」。
 * 状态卡在 `running` 时发请求，等于告诉人「可以签了」，
 * 而人签完会发现状态对不上（`sign.state_mismatch` 事件）——
 * 两件事在追溯链里打架，根因是这里提前发了请求。
 *
 * 「门禁过了但状态没转」是真实存在的状态（agent 进程中途死亡、
 * 并发改状态），把它说出来比硬转要诚实 —— 但**不能谎报成功**。
 */
async function applyGatePass(
  ctx: LifecycleContext,
  sliceId: string,
): Promise<{ state: string; signRequestId: string } | null> {
  const { store, events, actor, via } = ctx;

  let prevState = '';
  try {
    const slice = await store.read(sliceId);
    prevState = slice.state;
  } catch {
    return null;
  }

  try {
    await store.transit(sliceId, 'GATE_PASS', actor);
    await events.append(sliceId, 'slice.state.changed', actor, {
      sliceId,
      from: prevState,
      to: 'completed',
      event: 'GATE_PASS',
      via,
    });
  } catch {
    // 状态被别处改过 —— 不强改，门禁结果照样算过。
    // 「门禁过了但状态没转」是真实存在的状态（并发），
    // 把它说出来比硬转要诚实。
    //
    // ZD-067：**不发签字请求**（状态还没到 `completed`，签了也是白签），
    // 也不写 `slice.state.changed` 事件（状态确实没变）。
    // 人拿到的是「门禁通过 + 状态没转」这个**事实**，
    // 下一步该做什么由人说 —— 通常是 `zelto stall --reap` 把状态清回 `frozen`。
    return null;
  }

  try {
    const signManager = new SignManager(joinZeltoDir(ctx.repoRoot), events, store);
    // `requestedBy` 固定是 'zelto'，**不是** actor。
    //
    // 为什么：签字请求是**工具在门禁通过后自动发起的**，
    // 不是「人」发起的（人批的是签字本身，不是「发起签字」这件事）。
    // actor 在这里是「谁触发的门禁」（'cli' / 'human'），
    // 把它写进 `requestedBy` 会让「谁要求签字」这个字段变成
    // 「谁点的门禁」—— 语义漂移。
    //
    // 这也是 CLI 原实现的口径（`signManager.request(id, 'zelto')`）——
    // 下沉编排不能顺手改掉这个语义。
    const signReq = await signManager.request(sliceId, 'zelto');
    return { state: 'completed', signRequestId: signReq.id };
  } catch {
    // 签字请求发不出去 —— 门禁结果仍然成立，人可以手动 `zelto sign`。
    return { state: 'completed', signRequestId: '' };
  }
}

/** `.zelto` 目录 —— SignManager 的基目录。 */
function joinZeltoDir(repoRoot: string): string {
  return join(repoRoot, '.zelto');
}

/** 按切片类型查命令档，查不到就用默认命令。 */
function selectProfileCommands(config: GateConfigSource, sliceType: string): GateCommand[] {
  const profile = config.profiles?.[sliceType];
  return profile && profile.length > 0 ? profile : config.commands;
}

/**
 * 把门禁命令收窄成「只跑上次失败的 CTest 用例」（--rerun-failed）。
 *
 * 数据来源：本片事件流里**最近一条** `gate.result` 的失败清单
 * （由 `executor.ts` 的 ZD-027 诊断抽出，存在 `results[].failures`）。
 *
 * 只收窄**与失败命令同名**的 ctest 命令 —— 比如上次 `test` 命令挂了，
 * 就只给 `test` 命令加 `--tests-from-file`，`build` / `lint` 等其它命令原样跑。
 *
 * **清单文件形态（ADR-096）**：过滤条件写成文件（每行一个精确用例名），
 * 命令行只多一个 `--tests-from-file <相对路径>`。
 * 之所以不用 `-R` 正则：Windows 上 `cmd` 把正则里的 `|` 当管道符，
 * 实测会把命令直接打崩（exit 255）。
 *
 * 返回 null 表示「这次不该收窄」：
 * - 没有 `gate.result`，或最近一次其实**通过了**（没有要重跑的失败）；
 * - 抽不出失败用例名（不是 ctest，或上一轮不是诊断版本写的）；
 * - 没有可收窄的 ctest 命令；
 * - 清单文件写不出来。
 *
 * 全是「退到全量」的信号 —— 宁可跑全量，也不能因为收窄逻辑出错而漏验。
 */
async function narrowToFailedTests(
  events: LifecycleContext['events'],
  sliceId: string,
  commands: GateCommand[],
  gateRoot: string,
): Promise<{
  commands: GateCommand[];
  narrowed: Map<string, string[]>;
  manifestFiles: string[];
} | null> {
  let all: EventEnvelope[];
  try {
    all = await events.read(sliceId);
  } catch {
    return null;
  }
  const gateResults = all.filter((e) => e.type === 'gate.result');
  const last = gateResults[gateResults.length - 1];
  if (!last) return null;
  // 最近一次其实过了 → 没有「上次失败的用例」可重跑。
  if (last.payload?.passed !== false) return null;

  const results = (last.payload?.results ?? []) as Array<{
    command?: string;
    passed?: boolean;
    runner?: string;
    failures?: Array<{ test?: string }>;
  }>;

  // 收集**所有**失败命令里的 CTest 失败用例名（通常只有一条 test 命令挂）。
  const failedByName = new Map<string, string[]>();
  for (const r of results) {
    if (r.passed !== false) continue;
    if (r.runner !== 'ctest') continue;
    const names = (r.failures ?? []).map((f) => f.test ?? '').filter((n) => n.trim().length > 0);
    if (names.length > 0 && r.command) {
      failedByName.set(r.command, names);
    }
  }

  if (failedByName.size === 0) return null;

  // 为每条被收窄的命令写一份清单文件（一个文件对应一条命令 ——
  // 每条命令的失败用例集不同）。
  const manifestFiles = new Map<string, string>();
  const writtenFiles: string[] = [];
  let index = 0;
  for (const [commandName, names] of failedByName) {
    const manifestFile = `${GATE_NARROWING_MANIFEST_PREFIX}${sanitizeForFilename(sliceId)}-${index}.txt`;
    index++;
    // 落点必须与 ctest 解析相对路径的基准一致 ——
    // `ctest --test-dir build` 是相对 `build/` 解析 `--tests-from-file` 的，
    // 清单写在门禁工作目录根就找不到（2026-11-25 nimrtc 实测，exit 8）。
    const cmd = commands.find((c) => c.name === commandName);
    const placement = cmd
      ? resolveCtestManifestPlacement(cmd.run, gateRoot, manifestFile)
      : { absolutePath: join(gateRoot, manifestFile), relativeRef: manifestFile };
    const written = await writeCtestManifestFile(placement.absolutePath, `${names.join('\n')}\n`);
    if (!written) {
      // 写不出来就不收窄这一条（退回全量）。
      continue;
    }
    // 引用用 `placement.relativeRef` —— 与落点自洽（真 ctest 与替身都认）。
    manifestFiles.set(commandName, placement.relativeRef);
    writtenFiles.push(placement.absolutePath);
  }

  if (manifestFiles.size === 0) return null;

  // 纯逻辑下沉到 diagnostics（便于单测），这里只负责读事件与调用。
  const result = narrowCommandsToFailedTestsByFile(commands, failedByName, manifestFiles);
  if (!result) {
    // 一条都没收窄成功 → 把已写的清单删掉，退回全量。
    // `writtenFiles` 里存的是**绝对路径**（落点可能是 `--test-dir` 目录）。
    await Promise.all(writtenFiles.map((f) => rm(f, { force: true }).catch(() => {})));
    return null;
  }
  return { ...result, manifestFiles: writtenFiles };
}

/** 数一数所有命令的失败用例总数（给人看的摘要）。 */
function countAll(narrowed: Map<string, string[]>): number {
  let total = 0;
  for (const names of narrowed.values()) total += names.length;
  return total;
}

/** 失败命令的逐条说明 —— 人要看到「哪条命令、什么错」。 */
function failedCommandDetails(
  results: Array<{ command: string; passed: boolean; exitCode: number | null; stderr?: string }>,
): string[] {
  return results
    .filter((r) => !r.passed)
    .map((r) => {
      const detail = r.stderr ? r.stderr.trim().split('\n').slice(-3).join(' / ') : '';
      return detail
        ? `${r.command} 失败（退出码 ${r.exitCode ?? '无'}）：${detail}`
        : `${r.command} 失败（退出码 ${r.exitCode ?? '无'}）`;
    });
}
