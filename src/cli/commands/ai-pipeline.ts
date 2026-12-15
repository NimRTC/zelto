// AI pipeline commands: require, design, plan, version

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  describeGuardKinds,
  designGuard,
  loadWholeGraphGuard,
} from '../../core/arch/guard-wiring.js';
import {
  type AttributedDeviation,
  attributeDeviations,
  type Deviation,
  judgeArchGuard,
} from '../../core/arch/index.js';
import {
  ContractBaselineStore,
  ContractRegistry,
  diffSchemas,
} from '../../core/contracts/index.js';
import { deriveModules } from '../../core/design/derive.js';
import { DesignStore } from '../../core/design/store.js';
import type { DesignDoc } from '../../core/design/types.js';
import { commitExists, git } from '../../core/git/facts.js';
import { computeBoundaryHash } from '../../core/lifecycle/freeze.js';
// ADR-147 决策一：草稿的确认/作废搬进 core —— CLI 与 Web 驾驶舱调同一份。
import { confirmDraft, discardDraft } from '../../core/pending/draft-actions.js';
import { resolveRepoRoot } from '../../core/project/repo-root.js';
import {
  compareRegression,
  hasRegression,
  mergeTapResults,
  parseTapResults,
  RegressionBaselineStore,
  renderRegression,
} from '../../core/regression/index.js';
import { collectCriterionIds, extractCriterionIds } from '../../core/requirements/criteria.js';
import { RequirementStore } from '../../core/requirements/store.js';
import type { RequirementDoc } from '../../core/requirements/types.js';
import { RevisionStore } from '../../core/review/index.js';
import type { SliceData } from '../../core/slice/store.js';
import { SliceStore } from '../../core/slice/store.js';
import { evaluateFreezeTrace } from '../../core/spec/trace-extract.js';
import type { NewVersionSlice } from '../../core/version/create.js';
import { VersionStore } from '../../core/version/store.js';
import type { VersionPlan } from '../../core/version/types.js';
import { generateDesign, refineDesign } from '../../llm/generators/design.js';
import { generateRequirements, refineRequirements } from '../../llm/generators/requirements.js';
import { generateSlicePlan, generateVersion } from '../../llm/generators/slice-plan.js';
import { getDefaultFormatter } from '../output-formatter.js';
import {
  type BatchRecord,
  type BatchSliceStatus,
  makeBatchId,
  patchBatchRecord,
  saveBatchRecord,
} from './batch-record.js';
import { batchLogPath, spawnBatchSupervisor } from './batch-supervisor.js';
import { designFacts, planFacts, requirementFacts, showDraft } from './draft-review.js';
import { buildExecutionPlan, printExecutionPlan } from './execution-plan.js';
import { branchExists, isMergedIntoHead, isMergedIntoRef } from './merge-executor.js';
import { executeSlicesByPhase, printParallelSummary } from './parallel-executor.js';
import { resolveWriteSet } from './run-support.js';
import {
  createLlmFromConfig,
  events,
  hashSpecFile,
  loadConfig,
  register,
  SLICES_DIR,
  validateVersionLabelArg,
  worktreeManager,
  ZELTO_DIR,
} from './shared.js';
import { createSpecDraft } from './slice-spec.js';
import {
  branchOfVersion,
  detectCrossVersionConflictsFor,
  formatCrossVersionConflicts,
  prepareVersionWorkspace,
} from './version-runtime.js';

// ─── 版本级验收 ──────────────────────────────────────────────────────────────

/**
 * 版本级事件在事件流里的归属键。
 *
 * 事件流是按切片分目录的（`.zelto/events/<slice>/events.jsonl`），
 * 版本不是切片，但版本级动作同样要留痕（C4）——所以用 `version-<label>` 当键，
 * 不与任何切片 id 冲突。
 */
function versionEventKey(versionLabel: string): string {
  return `version-${versionLabel}`;
}

/** 主仓工作树根（版本工作目录的上层仓库），用于读共享的 git 事实 */
function mainRepoRootForWorktrees(): string {
  try {
    const out = execFileSync('git', ['worktree', 'list', '--porcelain'], {
      encoding: 'utf-8',
      timeout: 30_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const first = out.split('\n').find((l) => l.startsWith('worktree '));
    if (first) return first.slice('worktree '.length).trim();
  } catch {
    // 不是 git 仓库 / git 不可用 → 退回 cwd
  }
  return process.cwd();
}

interface PinnedAnchor {
  versionTip: string;
  trunkTip: string;
  /** 锚点从哪来（写进事件，事后审计才说得清） */
  source: 'pinned-event' | 'computed-now';
  /** 主干分支名（computed-now 时有意义） */
  trunkRef: string | null;
}

/**
 * 取归因锚点：先找**已钉住的**，找不到才现算。
 *
 * 为什么必须钉住（ADR-173 §2.3）：`merge-base` 与 `^main` 都随时间移动 ——
 * 版本一旦并入主干，`merge-base` 就塌到版本 tip 自己，区间变空，
 * 于是**所有偏离都被判成 inherited**（等于把门拆了）。
 * 所以上次验收时算出的 `{versionTip, trunkTip}` 写进事件，这次重跑优先用它。
 *
 * 现算的情况下，`trunkTip` 必须是一个**提交 id**（不是分支名）：
 * 分支名是移动的 ref，下次就变了。
 */
async function resolveAttributionAnchor(
  versionLabel: string,
  versionBranch: string,
  mainRoot: string,
): Promise<PinnedAnchor | null> {
  const versionRes = git(['rev-parse', '--verify', `${versionBranch}^{commit}`], mainRoot);
  if (!versionRes.ok) return null;
  const versionTip = versionRes.stdout.trim();

  // 1. 已钉住：version.accepted / version.delivered 里记过 {versionTip, trunkTip}
  let pinnedTrunkTip: string | null = null;
  try {
    const past = await events.read(versionEventKey(versionLabel));
    // 从后往前看：最近一次的记录最接近本次交付。
    for (let i = past.length - 1; i >= 0; i--) {
      const e = past[i];
      if (e.type !== 'version.accepted' && e.type !== 'version.delivered') continue;
      const a = e.payload.archAttribution as
        | { trunkTip?: unknown; versionTip?: unknown }
        | undefined;
      if (!a || typeof a.trunkTip !== 'string') continue;
      // 找到 trunk tip 是有效提交的一条就停
      if (commitExists(a.trunkTip, mainRoot)) {
        pinnedTrunkTip = a.trunkTip;
        break;
      }
    }
  } catch {
    pinnedTrunkTip = null;
  }
  if (pinnedTrunkTip) {
    return { versionTip, trunkTip: pinnedTrunkTip, source: 'pinned-event', trunkRef: null };
  }

  // 2. 现算：主干分支名 → 当时的提交 id
  const headRes = git(['rev-parse', '--abbrev-ref', 'HEAD'], mainRoot);
  const trunkRef = headRes.ok ? headRes.stdout.trim() : 'main';
  const tipRes = git(['rev-parse', '--verify', `${trunkRef}^{commit}`], mainRoot);
  if (!tipRes.ok) return null;
  return { versionTip, trunkTip: tipRes.stdout.trim(), source: 'computed-now', trunkRef };
}

/**
 * 版本工作目录/主仓里有没有未提交的改动（ADR-173 §2.3 的前提）。
 *
 * 归因比较的是两个**提交**。若产生偏离的文件在工作树里还有未提交改动，
 * 「这个提交没改过它」不等于「这个版本没改过它」—— 此时判 inherited 是错的。
 * 有脏文件就退回 own（fail closed）。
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

const ATTRIBUTION_KIND_LABEL: Record<string, string> = {
  missing_dependency: '缺失依赖',
  undeclared_dependency: '未声明依赖',
  ambiguous_module: '模块归属歧义',
  unmapped_file: '文件无归属',
  unknown_module: '未知模块',
  cycle: '依赖成环',
  conditional_dependency: '条件依赖',
  layer_peer_dependency: '同层互依',
  unverifiable_dependency: '依赖不可验证',
  empty_module: '空模块',
};

/** 偏离的稳定身份：同一条偏离在两次数组里键相同（用于把 inherited 的挑出去） */
function deviationKey(d: Deviation): string {
  return `${d.kind}\0${d.from}\0${d.to}\0${[...d.evidenceFiles].sort().join(',')}`;
}

/** 按 kind 汇总 inherited 的偏离，给人看的一行一条（ADR-173 §2.4） */
function describeInherited(items: AttributedDeviation[], anchor: PinnedAnchor | null): string[] {
  const counts = new Map<string, number>();
  for (const it of items) {
    if (it.origin !== 'inherited') continue;
    counts.set(it.deviation.kind, (counts.get(it.deviation.kind) ?? 0) + 1);
  }
  const anchorText = anchor
    ? `锚点 ${anchor.versionTip.slice(0, 8)} ^${anchor.trunkTip.slice(0, 8)}`
    : '无锚点';
  return [...counts.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(
      ([kind, n]) =>
        `${ATTRIBUTION_KIND_LABEL[kind] ?? kind}×${n}  主干带来的（${anchorText}），本版本未改动相关文件`,
    );
}

/**
 * 从切片定义里**推导**它关联的需求条目（ZD-005 的遗留）。
 *
 * 追溯链要求每片都能追到需求条目。但切片定义里没有这个字段，
 * 需求条目的正文在已确认的需求文档里 —— 两者之间**从来没有自动通道**。
 * 后果：`zelto spec draft` 给模型的输入里需求部分是空的，
 * 只能写通用套话（实战里把「部署 coturn」写成「实现一个 TURN 服务器」）。
 *
 * 推导规则：
 *   1. 从切片标题里找形如 `N5` / `D3` / `N2-1` 的 token
 *   2. **核实**这些 id 在已确认的需求文档里真的存在 —— 不存在的不填
 *      （填了就是追溯链上挂着一个不存在的出处，比不填更糟）
 *
 * 只取**最新一份已确认**需求（superseded 的不算）。
 *
 * @param sliceDef 计划里的切片定义
 * @returns 关联的需求条目 id（可能为空）
 */
async function deriveSliceRequirements(sliceDef: {
  id: string;
  title: string;
  description?: string;
}): Promise<string[]> {
  const candidates = extractCriterionIds(`${sliceDef.title} ${sliceDef.description ?? ''}`);
  if (candidates.length === 0) return [];

  try {
    const reqStore = new RequirementStore(ZELTO_DIR);
    const all = await reqStore.list();
    const confirmed = all
      .filter((r) => r.status === 'confirmed')
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    for (const summary of confirmed) {
      const doc = await reqStore.read(summary.id);
      const real = collectCriterionIds(doc.spec, doc.acceptanceCriteria);
      const hit = candidates.filter((c) => real.has(c));
      if (hit.length > 0) return hit;
    }
  } catch {
    // 读不到需求文档 → 不填（不编造）
  }
  return [];
}

/**
 * 收集各版本的写集（跨版本冲突检测用，ADR-056 §3.6）。
 *
 * 只收集 **in_progress** 的版本 —— 已交付的版本产物已经在主仓上了，
 * 跟正在跑的版本冲突是「主干前进」的问题，不是「两个版本并行」的问题。
 *
 * 写集来自切片文件（`resolveWriteSet` 会把规格里的写集解析出来并写回）。
 *
 * @param planId 计划 id —— **重新读盘**而不是用内存里的副本。
 *   `updateVersionStatus` 写的是盘，内存副本的 status 还是旧的
 *   （本版本刚被设成 in_progress，内存里还是 planned），
 *   用内存副本会把本版本自己过滤掉。
 */
async function collectVersionWriteSets(
  planId: string,
): Promise<Array<{ version: string; writes: string[] }>> {
  const sliceStore = new SliceStore(SLICES_DIR);
  const versionStore = new VersionStore(ZELTO_DIR);
  const plan = await versionStore.read(planId);
  const result: Array<{ version: string; writes: string[] }> = [];

  for (const version of plan.versions) {
    if (version.status !== 'in_progress') continue;
    const writes = new Set<string>();
    for (const sliceDef of version.slices) {
      const slice = await sliceStore.read(sliceDef.id).catch(() => null);
      if (!slice) continue;
      const resolved = await resolveWriteSet(sliceDef.id, false);
      for (const w of resolved.writes.length > 0 ? resolved.writes : slice.writes) {
        writes.add(w);
      }
    }
    if (writes.size > 0) {
      result.push({ version: version.version, writes: [...writes].sort() });
    }
  }

  return result;
}

/**
 * 草稿（需求 / 设计 / 版本计划）的事件归属键。
 *
 * 草稿不是切片，但草稿的每一次改动同样要留痕（C4）——
 * 「这一版规划是谁改的、改了什么」必须能查。
 */
function draftEventKey(kind: string, id: string): string {
  return `draft-${kind}-${id}`;
}

/**
 * 从命令行参数里取 `--reason "<说明>"` 的值（ADR-146 决策四）。
 *
 * 为什么理由**可选**：不强制人写字。但**给了就一定存** ——
 * 给了不存等于没给。
 *
 * 为什么不用 `args.slice(2).join(' ')` 那样「剩下的都是理由」：
 * 那样的话 `--reason` 后面跟任何 flag 都会被当成理由文本。
 * 显式取 `--reason` 的下一个参数更精确。
 */
function extractReasonArg(args: string[]): string | null {
  const idx = args.indexOf('--reason');
  if (idx === -1) return null;
  const value = args[idx + 1];
  if (!value || value.startsWith('--')) return null;
  return value;
}

/**
 * 版本级验收：在主仓跑项目自己的门禁命令。
 *
 * 判据是「合入主干之后的整体能不能过验收」，所以：
 * - 跑在主仓（cwd = 当前项目根），跑的是真实的主干代码
 * - 命令取自 `.zelto/config.yaml` 的 `gate.commands` —— 项目自己的验收口径
 * - 超时按 `gate.timeoutSec`，超时算失败
 *
 * 判定是确定性的：不调模型、不触网（C3）。
 */
async function runVersionAcceptance(
  _versionLabel: string,
  commands: Array<{ name: string; run: string; timeoutSec?: number }>,
  timeoutSec: number,
  codeRoot: string = process.cwd(),
): Promise<{
  passed: boolean;
  results: Array<{ name: string; passed: boolean; code: number | null; output: string }>;
}> {
  const { exec } = await import('node:child_process');
  const results: Array<{ name: string; passed: boolean; code: number | null; output: string }> = [];

  for (const cmd of commands) {
    process.stdout.write(`  ▸ ${cmd.name}: ${cmd.run}\n`);
    // 命令级 timeoutSec 优先（config.yaml 里 test 给了 1200s）；丢弃它会用全局
    // 120s 把全量测试误杀——direct run 时全量约 650s/exit 0，版本验收却必红，
    // 这正是 2026-12-15 实测到的行为（与 gate executor 同一处教训）。
    const effectiveTimeoutSec = cmd.timeoutSec ?? timeoutSec;
    const outcome = await new Promise<{ code: number | null; output: string }>((resolve) => {
      exec(
        cmd.run,
        {
          cwd: codeRoot,
          timeout: effectiveTimeoutSec * 1000,
          maxBuffer: 10 * 1024 * 1024,
          windowsHide: true,
        },
        (err, stdout, stderr) => {
          const code = err
            ? typeof (err as { code?: unknown }).code === 'number'
              ? (err as { code: number }).code
              : 1
            : 0;
          resolve({ code, output: `${stdout ?? ''}${stderr ?? ''}` });
        },
      );
    });
    results.push({
      name: cmd.name,
      passed: outcome.code === 0,
      code: outcome.code,
      output: outcome.output,
    });
  }

  const passed = results.every((r) => r.passed);
  for (const r of results) {
    const icon = r.passed ? '✅' : '❌';
    process.stdout.write(`    ${icon} ${r.name}（exit ${r.code ?? 'signal'}）\n`);
    if (!r.passed) {
      const tail = r.output
        .split('\n')
        .filter((l) => l.trim())
        .slice(-8);
      for (const line of tail) {
        process.stdout.write(`       ${line.slice(0, 200)}\n`);
      }
    }
  }

  return { passed, results };
}

/**
 * 契约演进检查（ADR-036）：当前契约 vs 人工确认过的基线。
 *
 * 没有基线时不判 —— 「还没确认过基线」不是「没有问题」，
 * 但它也不该拦住一个从没用过这个功能的项目（老项目无感）。
 *
 * 判据是纯计算：读文件、算差集。不调模型、不触网（C3）。
 */
async function runContractEvolutionCheck(codeRoot: string = process.cwd()): Promise<{
  hasBaseline: boolean;
  breaking: number;
  details: string[];
}> {
  const store = new ContractBaselineStore(ZELTO_DIR);
  const baseline = await store.read();
  if (!baseline) return { hasBaseline: false, breaking: 0, details: [] };

  const dir = join(codeRoot, 'contracts', 'schemas');
  if (!existsSync(dir)) return { hasBaseline: true, breaking: 0, details: [] };

  const registry = new ContractRegistry(dir);
  const schemas = await registry.loadAll();
  const current: Record<string, Record<string, unknown>> = {};
  for (const contract of schemas) current[contract.name] = contract.schema;

  const names = new Set([...Object.keys(baseline.contracts), ...Object.keys(current)]);
  const details: string[] = [];
  let breaking = 0;

  for (const name of [...names].sort()) {
    const changes = diffSchemas(baseline.contracts[name] ?? null, current[name] ?? {});
    for (const change of changes) {
      if (!change.breaking) continue;
      breaking += 1;
      const label = change.direction === 'writer' ? '写入方破坏' : '读取方破坏';
      details.push(`${name}  ${change.path}  [${label}]  ${change.message}`);
    }
  }

  return { hasBaseline: true, breaking, details };
}

/**
 * 找「上一个已交付且有回归基线」的版本。
 *
 * 找不到就没有可比对象 —— 第一个版本没有上版本，回归无从谈起。
 */
function findPreviousDeliveredVersion(
  plan: VersionPlan,
  currentVersion: string,
  store: RegressionBaselineStore,
): string | null {
  for (let i = plan.versions.length - 1; i >= 0; i -= 1) {
    const candidate = plan.versions[i];
    if (candidate.version === currentVersion) continue;
    if (candidate.status !== 'delivered' && candidate.status !== 'integrated') continue;
    if (!store.exists(plan.id, candidate.version)) continue;
    return candidate.version;
  }
  return null;
}

// ─── require ─────────────────────────────────────────────────────────────────

register('require', async (args) => {
  const subcmd = args[0];
  const f = getDefaultFormatter();

  if (!subcmd) {
    f.error('USAGE', 'Usage: zelto require <description>');
    f.out('       zelto require list');
    f.out('       zelto require show <id>   摘要 + 决策点 + 差异');
    f.out('       zelto require confirm <id>');
    f.out('       zelto require discard <id> [--reason "<说明>"]');
    f.out('       zelto require refine <id> <feedback>');
    return 1;
  }

  if (subcmd === 'list') {
    const reqStore = new RequirementStore(ZELTO_DIR);
    const list = await reqStore.list();
    if (list.length === 0) {
      f.out('No requirements found.');
      return 0;
    }
    f.data(list.map((r) => ({ id: r.id, status: r.status, title: r.title })));
    return 0;
  }

  if (subcmd === 'show') {
    const id = args[1];
    if (!id || id.startsWith('--')) {
      f.error('USAGE', 'Usage: zelto require show <id> [--diff] [--no-diff] [--full]');
      return 1;
    }
    return showDraft('requirement', id, {
      diff: !args.includes('--no-diff'),
      full: args.includes('--full'),
    });
  }

  if (subcmd === 'confirm') {
    const id = args[1];
    if (!id || id.startsWith('--')) {
      f.error('USAGE', 'Usage: zelto require confirm <id>');
      return 1;
    }
    // ADR-147 决策一：草稿处置搬进 core —— CLI 与 Web 驾驶舱调同一份。
    // 复制一份就可能漏掉「discarded 是终态」这条守卫（ADR-146 决策二）。
    const outcome = await confirmDraft(
      { zeltoDir: ZELTO_DIR, events },
      'require',
      id,
      extractReasonArg(args),
    );
    if (!outcome.ok) {
      f.error(
        outcome.kindOfFailure === 'not_found' ? 'NOT_FOUND' : 'INVALID_STATE',
        outcome.reason,
      );
      return 1;
    }
    f.success(`Requirement "${id}" confirmed.`);
    return 0;
  }

  // ADR-146 决策四：作废草稿 —— 「这条需求不需要再实现了」。
  //
  // 为什么要这条路（而不是直接确认）：确认的语义是
  // 「这是人批准的出处，下面的代码都该能追溯到这里」。
  // 而已实现的活下面**什么都没有** —— 确认它会造出
  // 「已批准但无下游」的假批准（追溯链里有一条指向空的边）。
  if (subcmd === 'discard') {
    const id = args[1];
    if (!id || id.startsWith('--')) {
      f.error('USAGE', 'Usage: zelto require discard <id> [--reason "<说明>"]');
      return 1;
    }
    const reason = extractReasonArg(args);
    // ADR-147 决策一：草稿处置搬进 core —— CLI 与 Web 驾驶舱调同一份。
    const outcome = await discardDraft({ zeltoDir: ZELTO_DIR, events }, 'require', id, reason);
    if (!outcome.ok) {
      f.error(
        outcome.kindOfFailure === 'not_found' ? 'NOT_FOUND' : 'INVALID_STATE',
        outcome.reason,
      );
      return 1;
    }
    f.success(`Requirement "${id}" discarded.`);
    if (reason) f.out(`   Reason: ${reason}`);
    return 0;
  }

  if (subcmd === 'refine') {
    const id = args[1];
    const feedback = args.slice(2).join(' ');
    if (!id || id.startsWith('--') || !feedback) {
      f.error('USAGE', 'Usage: zelto require refine <id> <feedback text>');
      return 1;
    }
    const reqStore = new RequirementStore(ZELTO_DIR);
    if (!(await reqStore.exists(id))) {
      f.error('NOT_FOUND', `Requirement "${id}" not found.`);
      return 1;
    }
    const doc = await reqStore.read(id);
    if (doc.status !== 'draft') {
      f.error(
        'INVALID_STATE',
        `Requirement "${id}" is already ${doc.status}. Can only refine draft requirements.`,
      );
      return 1;
    }

    const llm = createLlmFromConfig('ai-pipeline', 'cli');
    if (!llm) {
      f.error(
        'LLM_NOT_CONFIGURED',
        'LLM not configured. Set ZELTO_LLM_API_KEY (or add llm.apiKey to .zelto/config.yaml).',
      );
      return 1;
    }

    f.out(`Refining requirement "${id}" with feedback...`);

    // 覆盖前先留一份快照 —— 之后 `show --diff` 才有得可对（G-5）
    const revisions = new RevisionStore(ZELTO_DIR);
    await revisions.snapshot('requirement', id, requirementFacts(doc));

    const result = await refineRequirements(llm, doc.spec, feedback);

    doc.title = result.title;
    doc.spec = result.spec;
    doc.acceptanceCriteria = result.acceptanceCriteria;
    await reqStore.save(doc);

    await events.append(draftEventKey('requirement', id), 'draft.revised', 'zelto', {
      kind: 'requirement',
      id,
      title: doc.title,
      feedback,
    });

    f.success(`Requirement "${id}" updated.`);
    f.out(`   Title: ${result.title}`);
    f.out(`\nAcceptance Criteria:`);
    f.data(result.acceptanceCriteria);
    f.out(`Review the change: zelto require show ${id} --diff`);
    f.out(`Run again: zelto require refine ${id} <more feedback>`);
    f.out(`Or confirm: zelto require confirm ${id}`);
    return 0;
  }

  // zelto require <description> — generate requirement from text
  const text = args.join(' ');
  if (!text) {
    f.error('USAGE', 'Usage: zelto require <description>');
    return 1;
  }

  const llm = createLlmFromConfig('ai-pipeline', 'cli');
  if (!llm) {
    f.error(
      'LLM_NOT_CONFIGURED',
      'LLM not configured. Set ZELTO_LLM_API_KEY (or add llm.apiKey to .zelto/config.yaml).',
    );
    return 1;
  }

  f.out('Generating requirement document...');
  const result = await generateRequirements(llm, text, '');

  const id = `req-${Date.now()}`;
  const doc: RequirementDoc = {
    id,
    title: result.title,
    spec: result.spec,
    userInput: text,
    acceptanceCriteria: result.acceptanceCriteria,
    status: 'draft',
    supersedes: null,
    createdAt: new Date().toISOString(),
    confirmedAt: null,
    // ADR-146 决策四：新草稿一律从「未作废」开始。
    discardReason: null,
    discardedAt: null,
  };

  const reqStore = new RequirementStore(ZELTO_DIR);
  await reqStore.save(doc);

  await events.append(draftEventKey('requirement', id), 'draft.created', 'zelto', {
    kind: 'requirement',
    id,
    title: doc.title,
  });

  f.success(`Requirement created: ${id}`);
  f.out(`   Title: ${result.title}`);
  f.out(`\nAcceptance Criteria:`);
  f.data(result.acceptanceCriteria);
  f.out(`Review it: zelto require show ${id}`);
  f.out(`Run: zelto require confirm ${id}`);
  return 0;
});

// ─── design ──────────────────────────────────────────────────────────────────

register('design', async (args) => {
  const subcmd = args[0];
  const f = getDefaultFormatter();

  if (!subcmd) {
    f.error('USAGE', 'Usage: zelto design <req-id>');
    f.out('       zelto design list');
    f.out('       zelto design show <id>   摘要 + 决策点 + 差异');
    f.out('       zelto design confirm <id>');
    f.out('       zelto design discard <id> [--reason "<说明>"]');
    f.out('       zelto design refine <id> <feedback>');
    f.out(
      '       zelto design patch <id> --module <name> --path <glob>   修正已确认设计的模块字段',
    );
    return 1;
  }

  if (subcmd === 'list') {
    const designStore = new DesignStore(ZELTO_DIR);
    const list = await designStore.list();
    if (list.length === 0) {
      f.out('No designs found.');
      return 0;
    }
    f.data(
      list.map((d) => ({
        id: d.id,
        status: d.status,
        reqId: d.requirementId,
        title: d.title,
        modules: d.moduleCount,
      })),
    );
    return 0;
  }

  if (subcmd === 'show') {
    const id = args[1];
    if (!id || id.startsWith('--')) {
      f.error('USAGE', 'Usage: zelto design show <id> [--diff] [--no-diff] [--full]');
      return 1;
    }
    return showDraft('design', id, {
      diff: !args.includes('--no-diff'),
      full: args.includes('--full'),
    });
  }

  if (subcmd === 'confirm') {
    const id = args[1];
    if (!id || id.startsWith('--')) {
      f.error('USAGE', 'Usage: zelto design confirm <id>');
      return 1;
    }
    // ADR-147 决策一：草稿处置搬进 core —— CLI 与 Web 驾驶舱调同一份。
    const outcome = await confirmDraft(
      { zeltoDir: ZELTO_DIR, events },
      'design',
      id,
      extractReasonArg(args),
    );
    if (!outcome.ok) {
      f.error(
        outcome.kindOfFailure === 'not_found' ? 'NOT_FOUND' : 'INVALID_STATE',
        outcome.reason,
      );
      return 1;
    }
    f.success(`Design "${id}" confirmed.`);
    return 0;
  }

  // ADR-146 决策四：作废设计草稿（与 requirement 对称 —— 决策四说三类对称）。
  if (subcmd === 'discard') {
    const id = args[1];
    if (!id || id.startsWith('--')) {
      f.error('USAGE', 'Usage: zelto design discard <id> [--reason "<说明>"]');
      return 1;
    }
    const reason = extractReasonArg(args);
    // ADR-147 决策一：草稿处置搬进 core —— CLI 与 Web 驾驶舱调同一份。
    const outcome = await discardDraft({ zeltoDir: ZELTO_DIR, events }, 'design', id, reason);
    if (!outcome.ok) {
      f.error(
        outcome.kindOfFailure === 'not_found' ? 'NOT_FOUND' : 'INVALID_STATE',
        outcome.reason,
      );
      return 1;
    }
    f.success(`Design "${id}" discarded.`);
    if (reason) f.out(`   Reason: ${reason}`);
    return 0;
  }

  if (subcmd === 'refine') {
    const id = args[1];
    const feedback = args.slice(2).join(' ');
    if (!id || id.startsWith('--') || !feedback) {
      f.error('USAGE', 'Usage: zelto design refine <id> <feedback text>');
      return 1;
    }
    const designStore = new DesignStore(ZELTO_DIR);
    if (!(await designStore.exists(id))) {
      f.error('NOT_FOUND', `Design "${id}" not found.`);
      return 1;
    }
    const doc = await designStore.read(id);
    if (doc.status !== 'draft') {
      f.error(
        'INVALID_STATE',
        `Design "${id}" is already ${doc.status}. Can only refine draft designs.`,
      );
      return 1;
    }

    const llm = createLlmFromConfig('ai-pipeline', 'cli');
    if (!llm) {
      f.error(
        'LLM_NOT_CONFIGURED',
        'LLM not configured. Set ZELTO_LLM_API_KEY (or add llm.apiKey to .zelto/config.yaml).',
      );
      return 1;
    }

    f.out(`Refining design "${id}" with feedback...`);

    // 覆盖前先留一份快照 —— 之后 `show --diff` 才有得可对（G-5）
    const revisions = new RevisionStore(ZELTO_DIR);
    await revisions.snapshot('design', id, designFacts(doc));

    const result = await refineDesign(llm, doc.body, feedback);

    doc.title = result.title;
    doc.body = result.body;
    // 存的 modules 只是快照：判定时一律从正文重新推导（core/design/derive.ts）
    doc.modules = deriveModules({ body: result.body, modules: result.modules });
    await designStore.save(doc);

    await events.append(draftEventKey('design', id), 'draft.revised', 'zelto', {
      kind: 'design',
      id,
      title: doc.title,
      feedback,
    });

    f.success(`Design "${id}" updated.`);
    f.out(`   Title: ${result.title}`);
    f.out(`\nModules:`);
    f.data(
      result.modules.map((m) => ({
        name: m.name,
        description: m.description,
        files: m.filePatterns.length > 0 ? m.filePatterns.join(', ') : '(none)',
        deps: m.dependencies.length > 0 ? m.dependencies.join(', ') : '(none)',
      })),
    );
    f.out(`Review the change: zelto design show ${id} --diff`);
    f.out(`Run again: zelto design refine ${id} <more feedback>`);
    f.out(`Or confirm: zelto design confirm ${id}`);
    return 0;
  }

  if (subcmd === 'patch') {
    // 确定性修正（不经 LLM）—— ADR-063
    const { designPatch } = await import('./design-patch.js');
    return designPatch(args.slice(1));
  }

  // zelto design <req-id>
  const reqId = subcmd;
  if (!reqId || reqId.startsWith('--')) {
    f.error(
      'USAGE',
      'Usage: zelto design <req-id> | zelto design list | zelto design confirm <id>',
    );
    return 1;
  }

  const reqStore = new RequirementStore(ZELTO_DIR);
  if (!(await reqStore.exists(reqId))) {
    f.error('NOT_FOUND', `Requirement "${reqId}" not found.`);
    return 1;
  }
  const req = await reqStore.read(reqId);
  if (req.status !== 'confirmed') {
    f.error(
      'INVALID_STATE',
      `Requirement "${reqId}" is not confirmed. Run "zelto require confirm ${reqId}" first.`,
    );
    return 1;
  }

  const llm = createLlmFromConfig('ai-pipeline', 'cli');
  if (!llm) {
    f.error(
      'LLM_NOT_CONFIGURED',
      'LLM not configured. Set ZELTO_LLM_API_KEY (or add llm.apiKey to .zelto/config.yaml).',
    );
    return 1;
  }

  f.out('Generating design document...');
  // 先扫一遍真实仓库 —— 模型看见目录才会把模块路径写对（nimrtc v1.4 演练的教训）
  const { scanProject } = await import('../../core/project/scanner.js');
  const { summarizeProjectStructure, renderStructureSection } = await import(
    '../../llm/project-context.js'
  );
  let projectStructure: string | undefined;
  try {
    const map = scanProject(process.cwd());
    projectStructure = renderStructureSection(summarizeProjectStructure(map));
  } catch {
    // 扫描失败不阻断设计生成 —— 只是少了上下文，设计会退回旧行为
    projectStructure = undefined;
  }
  const result = await generateDesign(llm, req.spec, '', projectStructure);

  const id = `dsg-${Date.now()}`;
  const doc: DesignDoc = {
    id,
    requirementId: reqId,
    title: result.title,
    body: result.body,
    // 存的 modules 只是快照：判定时一律从正文重新推导（core/design/derive.ts）
    modules: deriveModules({ body: result.body, modules: result.modules }),
    status: 'draft',
    supersedes: null,
    createdAt: new Date().toISOString(),
    confirmedAt: null,
    // ADR-146 决策四：新草稿一律从「未作废」开始。
    discardReason: null,
    discardedAt: null,
  };

  const designStore = new DesignStore(ZELTO_DIR);
  await designStore.save(doc);

  await events.append(draftEventKey('design', id), 'draft.created', 'zelto', {
    kind: 'design',
    id,
    title: doc.title,
    requirementId: reqId,
  });

  f.success(`Design created: ${id}`);
  f.out(`   Title: ${result.title}`);
  f.out(`\nModules:`);
  f.data(
    result.modules.map((m) => ({
      name: m.name,
      description: m.description,
      files: m.filePatterns.length > 0 ? m.filePatterns.join(', ') : '(none)',
      deps: m.dependencies.length > 0 ? m.dependencies.join(', ') : '(none)',
    })),
  );
  f.out(`Run: zelto design confirm ${id}`);
  f.out(`Review it: zelto design show ${id}`);
  return 0;
});

// ─── plan version（确定性建版本，不经 LLM）──────────────────────────────────

/** 把 `--slice` 后面的选项切成一个个切片段（与 plan-patch 同一套解析法）。 */
function parseNewVersionSlices(args: string[]): NewVersionSlice[] {
  const out: NewVersionSlice[] = [];
  let current: NewVersionSlice | null = null;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const value = (n: number): string | undefined => {
      const v = args[n + 1];
      return v === undefined || v.startsWith('--') ? undefined : v;
    };
    if (arg === '--slice') {
      const id = value(i);
      if (!id) continue;
      // 未给标题时用 id 本身 —— 不编造标题（标题是给人看的，编了等于猜）
      current = { id, title: id, module: '未指定模块', writes: [] };
      out.push(current);
      i++;
      continue;
    }
    if (!current) continue;
    if (arg === '--slice-title') {
      const v = value(i);
      if (v) {
        current.title = v;
        i++;
      }
      continue;
    }
    if (arg === '--slice-module') {
      const v = value(i);
      if (v) {
        current.module = v;
        i++;
      }
      continue;
    }
    if (arg === '--slice-spec') {
      const v = value(i);
      if (v) {
        current.specPath = v;
        i++;
      }
      continue;
    }
    if (arg === '--write') {
      const v = value(i);
      if (v) {
        current.writes.push(
          ...v
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        );
        i++;
      }
    }
  }
  return out;
}

/**
 * `zelto plan version <plan-id> <v> --description <text> [--depends-on <v>...] [--slice <id> ...]`
 *
 * 为什么与 `plan add-version` 并存：`add-version` 走 LLM **生成**一版，
 * 适合「计划里还没有这一版」的探索；本命令的切片清单是**人钉死的**
 * —— 写集从 git 现场核实出来、逐条可核对，不需要模型再创作一遍。
 * 实测 nimrtc v1.4.x 补齐的 13 个项，分波规则由「写哪个文件」决定，
 * 让 LLM 重新生成只会引入漂移。
 *
 * 与 plan-patch 的分工：plan-patch **只改已存在的**切片/字段；
 * 本命令**只加整版**（新版本 + 它的切片清单）。
 *
 * C4：加版本必须留痕 —— 写 `draft.revised` 事件，带每个切片的写集，
 * 事后能一眼看出「这一版的边界是谁、在什么时候、按什么钉下的」。
 */
async function planAddVersionDeterministic(args: string[]): Promise<number> {
  const f = getDefaultFormatter();
  const id = args[0];
  const versionLabel = args[1];
  if (!id || id.startsWith('--') || !versionLabel || versionLabel.startsWith('--')) {
    f.error(
      'USAGE',
      'Usage: zelto plan version <plan-id> <v> --description <text> [--depends-on <v>] [--slice <id> --slice-title <t> --slice-module <m> --write <p>...] [--slices-file <json>]',
    );
    return 1;
  }

  const optionValues = (name: string): string[] => {
    const values: string[] = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] !== name) continue;
      const next = args[i + 1];
      if (next === undefined || next.startsWith('--')) continue;
      values.push(next);
    }
    return values;
  };
  const description = optionValues('--description').join(' ').trim();
  if (!description) {
    f.error('USAGE', '缺 --description（这一版做什么、为什么这样分波）。');
    return 1;
  }

  const versionStore = new VersionStore(ZELTO_DIR);
  if (!(await versionStore.exists(id))) {
    f.error('NOT_FOUND', `Version plan "${id}" not found.`);
    return 1;
  }
  const plan = await versionStore.read(id);
  if (plan.status !== 'confirmed') {
    f.error(
      'INVALID_STATE',
      `计划 "${id}" 还是 ${plan.status} —— 先 zelto plan confirm ${id}，或用 zelto plan patch 改草稿。`,
    );
    return 1;
  }

  // 自用脚本要传的切片列表动辄十几条 —— 参数一长，调用方的参数转义/换行
  // 都可能悄悄弄丢一段（实测：`--slice` 全丢 → 一路报「空版本」）。
  // 给一个文件入口：JSON 数组，与 `--slice` 同形；给了就不再读命令行里的切片参数。
  let slices = parseNewVersionSlices(args);
  const slicesFile = optionValues('--slices-file')[0];
  if (slicesFile) {
    try {
      const parsed = JSON.parse(readFileSync(slicesFile, 'utf-8')) as unknown;
      if (!Array.isArray(parsed)) throw new Error('顶层必须是 JSON 数组');
      slices = parsed.map((raw) => {
        const s = raw as {
          id?: unknown;
          title?: unknown;
          module?: unknown;
          writes?: unknown;
          specPath?: unknown;
        };
        if (typeof s.id !== 'string' || !s.id) throw new Error('每一项都要有字符串 id');
        return {
          id: s.id,
          title: typeof s.title === 'string' ? s.title : s.id,
          module: typeof s.module === 'string' ? s.module : '未指定模块',
          writes: Array.isArray(s.writes) ? s.writes.map(String) : [],
          ...(typeof s.specPath === 'string' ? { specPath: s.specPath } : {}),
        };
      });
    } catch (err) {
      f.error('INVALID', `--slices-file 读不动：${(err as Error).message}`);
      return 1;
    }
  }

  const { createVersion } = await import('../../core/version/create.js');
  const {
    plan: next,
    version,
    problems,
  } = createVersion(plan, {
    version: versionLabel,
    dependsOn: optionValues('--depends-on')
      .flatMap((v) => v.split(','))
      .map((s) => s.trim())
      .filter(Boolean),
    description,
    slices,
  });

  if (!version) {
    f.error('INVALID', `不能把版本 "${versionLabel}" 加进计划 "${id}"：`);
    for (const p of problems) f.out(`   - ${p.message}`);
    return 1;
  }

  // ADR-082：原子写入 + 写完读回验证
  await versionStore.save(next);

  // C4：留痕 —— 这一版是谁、什么时候、按什么切片清单钉下来的
  await events.append(draftEventKey('plan', id), 'draft.revised', 'zelto', {
    kind: 'plan',
    id,
    title: next.title,
    addedVersion: version.version,
    dependsOn: version.dependsOn,
    slices: version.slices.map((s) => ({ id: s.id, writes: s.writes, specPath: s.specPath })),
  });

  f.success(`版本 ${version.version} 已加入计划 "${id}"（${version.slices.length} 片）`);
  f.out(`   依赖：${version.dependsOn.join(', ') || '（无）'}`);
  for (const s of version.slices) {
    f.out(`   - ${s.id}  ${s.title}`);
    f.out(`     写集：${s.writes.join(', ')}`);
  }
  f.out('下一步：给每片确认规格，再启动：');
  for (const s of version.slices)
    f.out(`   zelto spec draft ${s.id}   →   zelto spec confirm ${s.id}`);
  f.out(`   zelto version start ${version.version} --plan ${id}`);
  return 0;
}

// ─── plan ────────────────────────────────────────────────────────────────────

register('plan', async (args) => {
  const subcmd = args[0];
  const f = getDefaultFormatter();

  if (!subcmd) {
    f.error('USAGE', 'Usage: zelto plan <design-id>');
    f.out('       zelto plan list');
    f.out('       zelto plan show <id>   摘要 + 决策点 + 差异');
    f.out('       zelto plan confirm <id>');
    f.out('       zelto plan discard <id> [--reason "<说明>"]');
    f.out('       zelto plan add-version <id> <description>');
    f.out(
      '       zelto plan version <id> <v> --description <text> [--depends-on <v>] [--slice <id>...]',
    );
    f.out(
      '       zelto plan patch <id> --version <v> [--add-slice <id> | --remove-slice <id> | --slice <id> --write <p>...]',
    );
    f.out('       zelto plan check-writesets <id>   写集对账（ADR-128）');
    return 1;
  }

  if (subcmd === 'version') {
    return planAddVersionDeterministic(args.slice(1));
  }

  if (subcmd === 'list') {
    const versionStore = new VersionStore(ZELTO_DIR);
    const list = await versionStore.list();
    if (list.length === 0) {
      f.out('No plans found.');
      return 0;
    }
    f.data(
      list.map((p) => ({ id: p.id, status: p.status, title: p.title, versions: p.versionCount })),
    );
    return 0;
  }

  if (subcmd === 'show') {
    const id = args[1];
    if (!id || id.startsWith('--')) {
      f.error('USAGE', 'Usage: zelto plan show <id> [--diff] [--no-diff] [--full]');
      return 1;
    }
    return showDraft('plan', id, {
      diff: !args.includes('--no-diff'),
      full: args.includes('--full'),
    });
  }

  if (subcmd === 'confirm') {
    const id = args[1];
    if (!id || id.startsWith('--')) {
      f.error('USAGE', 'Usage: zelto plan confirm <id>');
      return 1;
    }
    // ADR-147 决策一：草稿处置搬进 core —— CLI 与 Web 驾驶舱调同一份。
    //
    // 标识符校验（版本 label / 切片 id 能不能当路径用）也一并搬了进去 ——
    // 网页确认不该绕过那条守卫（否则非法 label 会落进路径）。
    const outcome = await confirmDraft(
      { zeltoDir: ZELTO_DIR, events },
      'plan',
      id,
      extractReasonArg(args),
    );
    if (!outcome.ok) {
      f.error(
        outcome.kindOfFailure === 'not_found' ? 'NOT_FOUND' : 'INVALID_STATE',
        outcome.reason,
      );
      return 1;
    }
    const versionStore = new VersionStore(ZELTO_DIR);
    const plan = await versionStore.read(id);

    // 计划确认**不代填规格**（ADR-034）。
    // 工具自动写的规格会物化成本片的需求追溯，于是「追溯合格」变成
    // zelto 替人批准的需求（ADR-032 §4 方案四）。规格由人确认的草稿产生：
    //   zelto spec draft <slice-id>   → 生成草稿 + 验收测试骨架
    //   zelto spec confirm <slice-id> → 人确认后写进正式规格
    const plannedSlices = plan.versions.flatMap((v) => v.slices.map((s) => s.id));

    f.success(`Plan "${id}" confirmed.`);
    for (const v of plan.versions) {
      f.out(`   ${v.version}: ${v.slices.length} slices — ${v.description}`);
    }
    f.out('下一步：给每一片生成规格草稿并由你确认：');
    for (const sliceId of plannedSlices) {
      f.out(`   zelto spec draft ${sliceId}   →   zelto spec confirm ${sliceId}`);
    }
    f.out('确认完再跑 zelto version start —— 没有确认过的规格不会被冻结。');
    return 0;
  }

  // ADR-146 决策四：作废计划草稿（与 requirement / design 对称）。
  if (subcmd === 'discard') {
    const id = args[1];
    if (!id || id.startsWith('--')) {
      f.error('USAGE', 'Usage: zelto plan discard <id> [--reason "<说明>"]');
      return 1;
    }
    const reason = extractReasonArg(args);
    // ADR-147 决策一：草稿处置搬进 core —— CLI 与 Web 驾驶舱调同一份。
    const outcome = await discardDraft({ zeltoDir: ZELTO_DIR, events }, 'plan', id, reason);
    if (!outcome.ok) {
      f.error(
        outcome.kindOfFailure === 'not_found' ? 'NOT_FOUND' : 'INVALID_STATE',
        outcome.reason,
      );
      return 1;
    }
    f.success(`Plan "${id}" discarded.`);
    if (reason) f.out(`   Reason: ${reason}`);
    return 0;
  }

  if (subcmd === 'patch') {
    const { planPatch } = await import('./plan-patch.js');
    return planPatch(args.slice(1));
  }

  // ADR-128：写集对账（计划里的写集 ↔ 合并提交实际改了什么）
  if (subcmd === 'check-writesets') {
    const { planCheckWriteSets } = await import('./plan-check-writesets.js');
    return planCheckWriteSets(args.slice(1));
  }

  if (subcmd === 'add-version') {
    const id = args[1];
    const description = args.slice(2).join(' ');
    if (!id || id.startsWith('--') || !description) {
      f.error('USAGE', 'Usage: zelto plan add-version <plan-id> <version description>');
      return 1;
    }

    const versionStore = new VersionStore(ZELTO_DIR);
    if (!(await versionStore.exists(id))) {
      f.error('NOT_FOUND', `Plan "${id}" not found.`);
      return 1;
    }
    const plan = await versionStore.read(id);

    const designStore = new DesignStore(ZELTO_DIR);
    let designBody = '';
    try {
      const design = await designStore.read(plan.designId);
      designBody = design.body;
    } catch {
      f.error(
        'NOT_FOUND',
        `Design "${plan.designId}" not found. Cannot generate version without design context.`,
      );
      return 1;
    }

    const llm = createLlmFromConfig('ai-pipeline', 'cli');
    if (!llm) {
      f.error(
        'LLM_NOT_CONFIGURED',
        'LLM not configured. Set ZELTO_LLM_API_KEY (or add llm.apiKey to .zelto/config.yaml).',
      );
      return 1;
    }

    f.out(`Generating new version for plan "${id}"...`);

    // 覆盖前先留一份快照 —— 之后 `show --diff` 才有得可对（G-5）
    const revisions = new RevisionStore(ZELTO_DIR);
    await revisions.snapshot('plan', id, planFacts(plan));

    const newVersion = await generateVersion(llm, designBody, plan.versions, description);

    if (plan.versions.some((v) => v.version === newVersion.version)) {
      f.error('DUPLICATE', `Version "${newVersion.version}" already exists in plan "${id}".`);
      return 1;
    }

    plan.versions.push(newVersion);
    await versionStore.save(plan);

    await events.append(draftEventKey('plan', id), 'draft.revised', 'zelto', {
      kind: 'plan',
      id,
      title: plan.title,
      addedVersion: newVersion.version,
    });

    f.success(`Version ${newVersion.version} added to plan "${id}":`);
    f.out(`   Description: ${newVersion.description}`);
    f.out(`   Depends on: ${newVersion.dependsOn.join(', ') || '(none)'}`);
    f.out(`   Slices:`);
    f.data(newVersion.slices.map((s) => ({ id: s.id, title: s.title, module: s.module })));
    f.out(`Review the change: zelto plan show ${id} --diff`);
    f.out(`Run "zelto plan confirm ${id}" to lock the updated plan.`);
    return 0;
  }

  // zelto plan <design-id>
  const designId = subcmd;
  if (!designId || designId.startsWith('--')) {
    f.error(
      'USAGE',
      'Usage: zelto plan <design-id> | zelto plan list | zelto plan confirm <id> | zelto plan add-version <id> <desc> | zelto plan version <id> <v> --description <text> --slice <id> ...',
    );
    return 1;
  }

  const designStore = new DesignStore(ZELTO_DIR);
  if (!(await designStore.exists(designId))) {
    f.error('NOT_FOUND', `Design "${designId}" not found.`);
    return 1;
  }
  const design = await designStore.read(designId);
  if (design.status !== 'confirmed') {
    f.error(
      'INVALID_STATE',
      `Design "${designId}" is not confirmed. Run "zelto design confirm ${designId}" first.`,
    );
    return 1;
  }

  const llm = createLlmFromConfig('ai-pipeline', 'cli');
  if (!llm) {
    f.error(
      'LLM_NOT_CONFIGURED',
      'LLM not configured. Set ZELTO_LLM_API_KEY (or add llm.apiKey to .zelto/config.yaml).',
    );
    return 1;
  }

  f.out('Generating version plan...');
  // 模块声明从正文推导（正文是真源），存的 modules 只是缓存
  const result = await generateSlicePlan(llm, design.body, deriveModules(design), '');

  const id = `plan-${Date.now()}`;
  const plan: VersionPlan = {
    id,
    designId,
    title: result.title,
    versions: result.versions,
    status: 'draft',
    createdAt: new Date().toISOString(),
    confirmedAt: null,
    // ADR-146 决策四：新草稿一律从「未作废」开始。
    discardReason: null,
    discardedAt: null,
  };

  const versionStore = new VersionStore(ZELTO_DIR);
  await versionStore.save(plan);

  await events.append(draftEventKey('plan', id), 'draft.created', 'zelto', {
    kind: 'plan',
    id,
    title: plan.title,
    versions: plan.versions.map((v) => v.version),
  });

  f.success(`Plan created: ${id}`);
  f.out(`   Title: ${result.title}`);
  for (const v of result.versions) {
    f.out(`\n  ${v.version}: ${v.description}`);
    f.out(`    Status: ${v.status}`);
    f.data(v.slices.map((s) => `- ${s.id}: ${s.title}`));
  }
  f.out(`Run: zelto plan confirm ${id}`);
  return 0;
});

// ─── version ─────────────────────────────────────────────────────────────────

/**
 * 这个版本**实际**做完没有（D-57）。
 *
 * 病灶（实测 nimrtc-zelto v3，2026-11-18）：
 *   合并时把「切片分支不存在」当「已合入」→ 一片都没跑的版本被判成 integrated。
 *   `version status` 照着计划显示「✅ integrated」→ 人以为这版做完了，
 *   实际有一片还冻着、一次都没跑。
 *
 * 判据：**每一片的切片状态都得是 completed**。
 * 读不出来（文件不在 / 坏了）→ 当作没做完 —— 「不知道」不等于「做完了」。
 *
 * @returns 实际状态；返回 null = 计划记的没错，按计划显示。
 */
export async function realVersionState(
  version: VersionPlan['versions'][number],
  _plan: VersionPlan,
): Promise<'planned' | 'in_progress' | 'integrated' | 'delivered' | null> {
  if (version.status !== 'integrated' && version.status !== 'delivered') {
    // 只在计划说「做完了」的时候才需要复核。
    return null;
  }
  const store = new SliceStore(SLICES_DIR);
  for (const s of version.slices) {
    let state: string | undefined;
    try {
      const slice: SliceData = await store.read(s.id);
      state = slice.state;
    } catch {
      return 'in_progress';
    }
    if (state !== 'completed') return 'in_progress';
  }
  return null;
}

register('version', async (args) => {
  const subcmd = args[0];
  const f = getDefaultFormatter();

  // zelto version ship —— 版本分支合入主干（ADR-056 §3.5）
  //
  // 独立显式动作：不与签字绑定，不自动合并。
  if (subcmd === 'ship') {
    const { handleVersionShip } = await import('./version-ship.js');
    return handleVersionShip(args, f);
  }

  // zelto version cleanup —— 清理版本工作目录（分支与 tag 保留）
  if (subcmd === 'cleanup') {
    const { handleVersionCleanup } = await import('./version-ship.js');
    return handleVersionCleanup(args, f);
  }

  // zelto version adopt —— 给老版本补建版本分支（ADR-056 迁移）
  //
  // 老项目升级后版本已在跑（in_progress）但版本分支从不存在 →
  // 没有这一步就永远 ship 不了。
  if (subcmd === 'adopt') {
    const { handleVersionAdopt } = await import('./version-adopt.js');
    return handleVersionAdopt(args, f);
  }

  // zelto version status
  if (!subcmd || subcmd === 'status') {
    const versionStore = new VersionStore(ZELTO_DIR);
    const plans = await versionStore.list();
    if (plans.length === 0) {
      f.out('No version plans found.');
      return 0;
    }
    for (const p of plans) {
      const plan = await versionStore.read(p.id);
      const vIcons: Record<string, string> = {
        planned: '⏳',
        in_progress: '🔄',
        integrated: '✅',
        delivered: '🚀',
      };
      f.out(`Plan: ${p.id} (${p.status})`);
      f.out(`  Title: ${plan.title}`);
      for (const v of plan.versions) {
        // D-57：显示的是**事实**，不是计划里存的那个词。
        //
        // 病灶（实测 nimrtc-zelto v3，2026-11-18）：
        //   合并时把「分支不存在」当「已合入」→ 一片都没做的版本被判成 integrated。
        //   `version status` 老老实实显示「✅ integrated」——
        //   人看到的是「这版做完了」，实际有一片还冻着、一次都没跑。
        //
        // 所以这里重新核一遍：标 integrated/delivered 之前，
        // 先确认这一版的切片**真的都走到 completed**。
        // 对不上就如实显示「实际没做完」，而不是跟着计划说谎。
        const realState = await realVersionState(v, plan);
        const shown = realState ?? v.status;
        const icon = vIcons[shown] ?? '⏳';
        const slices = v.slices.map((s) => s.id).join(', ');
        const note = realState && realState !== v.status ? ` （计划记的是 ${v.status}）` : '';
        f.out(`  ${icon} ${v.version}: ${shown} — [${slices}]${note}`);
      }
      const nextVersion = plan.versions.find((v) => v.status === 'planned');
      if (nextVersion) {
        const depsReady = nextVersion.dependsOn.every((dep) => {
          const dv = plan.versions.find((v) => v.version === dep);
          return dv && (dv.status === 'integrated' || dv.status === 'delivered');
        });
        if (depsReady) {
          f.out(`  👉 Next: zelto version start ${nextVersion.version} --plan ${plan.id}`);
        } else {
          const blockedBy = nextVersion.dependsOn.filter((dep) => {
            const dv = plan.versions.find((v) => v.version === dep);
            return !dv || (dv.status !== 'integrated' && dv.status !== 'delivered');
          });
          f.out(`  ⏳ Next: ${nextVersion.version} (waiting for: ${blockedBy.join(', ')})`);
        }
      }
    }
    return 0;
  }

  // zelto version deliver
  if (subcmd === 'deliver') {
    const versionLabel = args[1];
    if (!versionLabel || versionLabel.startsWith('--')) {
      f.error('USAGE', 'Usage: zelto version deliver <version-label> [--plan <plan-id>]');
      return 1;
    }
    if (!validateVersionLabelArg(versionLabel, f)) return 1;

    const planIdx = args.indexOf('--plan');
    const planId = planIdx >= 0 ? args[planIdx + 1] : null;

    const versionStore = new VersionStore(ZELTO_DIR);
    let targetPlan: VersionPlan | null = null;

    if (planId) {
      if (!(await versionStore.exists(planId))) {
        f.error('NOT_FOUND', `Plan "${planId}" not found.`);
        return 1;
      }
      targetPlan = await versionStore.read(planId);
    } else {
      const plans = await versionStore.list();
      const confirmed = plans.filter((p) => p.status === 'confirmed');
      if (confirmed.length === 0) {
        f.error('NOT_FOUND', 'No confirmed plans found. Confirm a plan first.');
        return 1;
      }
      targetPlan = await versionStore.read(confirmed[0].id);
    }

    const version = targetPlan.versions.find((v) => v.version === versionLabel);
    if (!version) {
      f.error('NOT_FOUND', `Version "${versionLabel}" not found in plan "${targetPlan.id}".`);
      return 1;
    }

    if (version.status !== 'in_progress' && version.status !== 'integrated') {
      f.error(
        'INVALID_STATE',
        `Version "${versionLabel}" is ${version.status}. Must be "in_progress" to deliver.`,
      );
      return 1;
    }

    // ── 第一步：前置条件 —— 切片都已完成，且产物已合入版本分支 ──────
    // 「合入」由显式的 zelto merge 完成（ADR-018），zelto 不自己合。
    // 这里只检查这件事是否真的发生了——分支没进版本分支，版本就不可交付。
    //
    // ADR-056 §3.4：判据从「合入主干」改成「合入版本分支」。
    // 版本分支存在 → 按版本分支判；不存在（老项目）→ 按主干判（向后兼容）。
    f.out(`── 版本级验收：${versionLabel} ──`);

    const versionBranch = branchOfVersion(version);
    const manager = worktreeManager();
    const hasVersionBranch = manager.isGitRepo() && branchExists(versionBranch, process.cwd());
    const versionWorktreeExists = manager.versionExists(versionLabel);

    // 验收在哪个目录跑：版本工作目录（有这个目录时）；否则主仓（老项目）
    const codeRoot = versionWorktreeExists ? manager.versionPathFor(versionLabel) : process.cwd();

    const sliceStore = new SliceStore(SLICES_DIR);
    const problems: string[] = [];
    // 被放弃的切片不阻塞版本交付，但要显式列出来 —— 不能静默吞掉
    // 「这个版本少了哪几片」。这与 report-analyzer 对版本进度的
    // 口径一致（completed || abandoned 算已了结）。
    const abandonedSlices: string[] = [];

    for (const s of version.slices) {
      const data = await sliceStore.read(s.id).catch(() => null);
      if (!data) {
        problems.push(`${s.id}：切片不存在`);
        continue;
      }
      if (data.state === 'abandoned') {
        abandonedSlices.push(s.id);
        continue;
      }
      if (data.state !== 'completed') {
        problems.push(`${s.id}：状态是 ${data.state}，还没到「已完成」`);
      }
      const branch = `slice/${s.id}`;
      if (!branchExists(branch, process.cwd())) continue;

      if (hasVersionBranch) {
        // 判「合入版本分支」—— 不是合入主干
        if (!isMergedIntoRef(branch, `refs/heads/${versionBranch}`, process.cwd())) {
          problems.push(`${s.id}：分支 ${branch} 还没合入 ${versionBranch}`);
        }
      } else if (!isMergedIntoHead(branch, process.cwd())) {
        problems.push(`${s.id}：分支 ${branch} 还没合入主干`);
      }
    }

    if (abandonedSlices.length > 0) {
      f.out(`   ⚠️ 本版本有 ${abandonedSlices.length} 个切片被放弃（不阻塞交付）：`);
      for (const id of abandonedSlices) f.out(`      - ${id}`);
    }

    if (problems.length > 0) {
      f.out('');
      f.out('❌ 验收前置条件不满足：');
      for (const p of problems) f.out(`   - ${p}`);
      f.out('');
      f.out('👉 先签字，再显式合并：zelto sign <slice-id> --approve  然后  zelto merge <slice-id>');
      return 1;
    }

    if (hasVersionBranch) {
      f.out(
        `   验收目录：${versionWorktreeExists ? manager.versionRelativePathFor(versionLabel) : '主仓（版本工作目录不存在）'}`,
      );
    }

    // ── 第二步：架构护栏（整图结论作为交付门，ADR-027 Q2）────────
    // 判据是「这个版本的整体架构偏离」，扫**版本工作目录**、读主仓的设计与 policy。
    // ADR-056 §3.4：验收对象从「主干代码」改成「这个版本的代码状态」。
    // 无确认设计时跳过（老项目无感）；ask 只提示不拦，deny 才拦。
    //
    // ADR-173：先**归因**再判定。版本分支的树上混着「本版本写的」与
    // 「追主干合进来的」两种东西；不归因的判定会把主干历史算到版本头上
    // （实测 ZD-065：nimrtc-v14 v6 被五天前的主干成环拦住）。
    // inherited 的偏离**不拦**，但**必须可见**（打印 + 写进事件）。
    const archGuard = await loadWholeGraphGuard({
      designRoot: process.cwd(),
      scanRoot: codeRoot,
    });
    /** 本次交付的归因证据（写进 version.accepted / version.delivered 的 payload） */
    let archAttributionPayload: Record<string, unknown> | null = null;
    if (archGuard) {
      // 版本级看的是「本设计的模块范围」之外还是之内（ADR-073 §3.2）——
      // 设计之外的仓库文件不属于这份设计的账。
      const designVerdict = designGuard(archGuard);

      // ── 归因 ──
      const mainRoot = mainRepoRootForWorktrees();
      const anchor = hasVersionBranch
        ? await resolveAttributionAnchor(versionLabel, versionBranch, mainRoot)
        : null;
      const designRelPath = join(ZELTO_DIR, 'design', `${archGuard.designId}.json`).replace(
        /\\/g,
        '/',
      );
      const designFile = existsSync(join(process.cwd(), designRelPath)) ? designRelPath : null;
      const attribution = attributeDeviations(
        designVerdict.deviations,
        anchor ? { versionTip: anchor.versionTip, trunkTip: anchor.trunkTip } : null,
        mainRoot,
        { designFile, dirtyPaths: worktreeDirtyPaths(codeRoot) },
      );
      // 锚点/证据本身也要能复盘：这次用的哪两个提交、从哪来的。
      archAttributionPayload = {
        versionTip: anchor?.versionTip ?? null,
        trunkTip: anchor?.trunkTip ?? null,
        anchorSource: anchor?.source ?? 'none',
        trunkRef: anchor?.trunkRef ?? null,
        designFile,
        inherited: attribution.inherited.length,
        own: attribution.items.length - attribution.inherited.length,
        undeterminable: attribution.undeterminable,
      };

      // ── 判定：own 的走原来的定级；inherited 的移出去（不拦）──
      // 用「行号集合」而不是对象引用去重：attribution 返回的是同一批对象，
      // 但按身份比较在类型上也不稳（Deviation 是结构类型）。
      const inheritedKeys = new Set(attribution.inherited.map((d) => deviationKey(d)));
      const ownDeviations = designVerdict.deviations.filter(
        (d) => !inheritedKeys.has(deviationKey(d)),
      );
      const ownVerdict = judgeArchGuard(
        { ...archGuard.report, deviations: ownDeviations },
        archGuard.guardRules,
      );

      if (ownVerdict.blocked) {
        f.out('');
        f.out(`❌ 版本 ${versionLabel} 的架构护栏未通过 —— 状态保持 in_progress`);
        f.out(`   ${describeGuardKinds(ownVerdict, 'blocked')}—— 本版本引入`);
        f.out(`   设计：${archGuard.designId}「${archGuard.designTitle}」`);
        f.out('');
        f.out(
          '👉 修好偏离，或改 policy.yaml 的 arch 段后重新验收：zelto version deliver ' +
            versionLabel,
        );
        return 1;
      }

      // inherited 的必须可见（ADR-150 决策三 / ADR-173 §2.4）
      if (attribution.inherited.length > 0) {
        f.out('');
        f.out('ℹ️  以下偏离来自主干（不算这个版本的账）：');
        for (const line of describeInherited(attribution.items, anchor)) f.out(`   ${line}`);
        f.out('   它们不进拦截结论，但记在事件里（事后可审计）。');
      }

      const pending = ownVerdict.perKind.filter((k) => k.needsConfirm && k.count > 0);
      if (pending.length > 0) {
        f.out('');
        f.out(`⚠️  架构护栏待确认（不拦）：${describeGuardKinds(ownVerdict, 'pending')}`);
      }
    }

    // ── 第二步之二：契约演进检查（ADR-036）────────────────────────
    // 契约改坏了，别的程序读不懂 —— 这件事在「版本交付」这一层最该被拦住：
    // 交付是版本对外生效的边界，契约破坏留到交付之后才发现，代价已经出去了。
    // 没有基线时不判（老项目无感）；有基线且检出破坏 → 阻断交付。
    const contractCheck = await runContractEvolutionCheck(codeRoot);
    if (contractCheck.breaking > 0) {
      f.out('');
      f.out(`❌ 版本 ${versionLabel} 的契约演进检查未通过 —— 状态保持 in_progress`);
      for (const line of contractCheck.details) f.out(`   ${line}`);
      f.out('');
      f.out('👉 确认这次契约变化可以接受后更新基线：zelto contract baseline');
      f.out(`   然后重新验收：zelto version deliver ${versionLabel}`);
      return 1;
    }

    // ── 第三步：版本级验收 —— 在版本工作目录跑项目自己的门禁命令 ────
    // 判据是「这个版本的整体能不能过验收」，所以跑在版本工作目录、跑这个版本的代码。
    const cfg = loadConfig();
    const acceptance = await runVersionAcceptance(
      versionLabel,
      cfg.gate.commands,
      cfg.gate.timeoutSec,
      codeRoot,
    );

    if (!acceptance.passed) {
      f.out('');
      f.out(`❌ 版本 ${versionLabel} 的版本级验收未通过 —— 状态保持 in_progress`);
      for (const r of acceptance.results) {
        if (!r.passed) f.out(`   - ${r.name}（exit ${r.code ?? 'signal'}）`);
      }
      f.out('');
      f.out(`👉 修好之后重新验收：zelto version deliver ${versionLabel}`);
      return 1;
    }

    // ── 第三步之二：跨版本回归基线（ADR-036）──────────────────────
    // 版本级验收只给一个「过 / 不过」，看不出「上个版本验证过的东西，
    // 这个版本还在不在」。这里把用例状态记下来，与上一个已交付版本对比：
    // 用例消失、退化成空壳、或直接失败 —— 都是回归。
    const regressionStore = new RegressionBaselineStore(ZELTO_DIR);
    const tapResults = mergeTapResults(acceptance.results.map((r) => parseTapResults(r.output)));

    if (!tapResults.known) {
      f.out('');
      f.out('ℹ️  验收输出里读不出 TAP 用例列表 —— 本次不记录回归基线（不猜别的运行器格式）');
    } else {
      const previousVersion = findPreviousDeliveredVersion(
        targetPlan,
        versionLabel,
        regressionStore,
      );

      if (previousVersion) {
        const previousBaseline = await regressionStore.read(targetPlan.id, previousVersion);
        const report = compareRegression(
          previousBaseline?.tests ?? [],
          tapResults.tests,
          previousVersion,
          versionLabel,
        );

        if (hasRegression(report)) {
          await events.append(
            versionEventKey(versionLabel),
            'version.regression_detected',
            'zelto',
            {
              version: versionLabel,
              previousVersion,
              regressed: report.regressed.length,
              degraded: report.degraded.length,
              missing: report.missing.length,
              fixed: report.fixed.length,
            },
          );

          if (!args.includes('--accept-regression')) {
            f.out('');
            f.out(
              `❌ 版本 ${versionLabel} 相对版本 ${previousVersion} 有回归 —— 状态保持 in_progress`,
            );
            f.out(renderRegression(report));
            f.out('');
            f.out(
              '👉 修好回归，或显式接受这次回归：zelto version deliver ' +
                versionLabel +
                ' --accept-regression',
            );
            return 1;
          }

          f.out('');
          f.out('⚠️  已显式接受本次回归：');
          f.out(renderRegression(report));
          await events.append(
            versionEventKey(versionLabel),
            'version.regression_detected',
            'zelto',
            {
              version: versionLabel,
              previousVersion,
              regressed: report.regressed.length,
              degraded: report.degraded.length,
              missing: report.missing.length,
              fixed: report.fixed.length,
              accepted: true,
            },
          );
        }
      }

      await regressionStore.write({
        format: 1,
        planId: targetPlan.id,
        version: versionLabel,
        capturedAt: new Date().toISOString(),
        source: 'version-acceptance',
        tests: tapResults.tests,
      });
      await events.append(versionEventKey(versionLabel), 'version.regression_recorded', 'zelto', {
        version: versionLabel,
        tests: tapResults.tests.length,
      });
    }

    await events.append(versionEventKey(versionLabel), 'version.accepted', 'zelto', {
      version: versionLabel,
      commands: acceptance.results.map((r) => ({ name: r.name, passed: r.passed })),
      slices: version.slices.map((s) => s.id),
      // ADR-173：把这次归因用的锚点与结论记下来。
      // 锚点写进事件是为了**下次重跑用同一个钉值**（主干 ref 会移动）。
      ...(archAttributionPayload ? { archAttribution: archAttributionPayload } : {}),
    });

    // 版本状态 → integrated
    //
    // **只到 integrated，不到 delivered**（ADR-056 §3.5）：
    // `delivered` 的含义是「这个版本已经进了主干」——
    // 只有 `zelto version ship` 合入主干之后才能给。
    // `version deliver` 到此为止：切片已进版本分支、版本级验收已通过。
    //
    // 之前这里一路设到 delivered，等于「验收一过就宣布交付」——
    // 但版本分支还没进主干，主干上根本没有这个版本。
    // 那会让 `version status` 报出假的交付状态。
    await versionStore.updateVersionStatus(targetPlan.id, versionLabel, 'integrated');

    f.out('');
    f.out(`✅ 版本 ${versionLabel} 验收通过（状态：integrated）`);
    f.out(`   ${version.description}`);
    f.out(`   切片：${version.slices.map((s) => s.id).join(', ')}`);
    f.out('   版本分支已包含本版本全部切片产物，但**还没进主干**。');
    f.out('   合入主干（显式动作，不与签字绑定）：');
    f.out(`     zelto version ship ${versionLabel}`);

    const nextVersion = targetPlan.versions.find((v) => v.status === 'planned');
    if (nextVersion) {
      const depsReady = nextVersion.dependsOn.every((dep) => {
        const dv = targetPlan?.versions.find((v) => v.version === dep);
        return dv && (dv.status === 'integrated' || dv.status === 'delivered');
      });
      if (depsReady) {
        f.out(`\n👉 下一步：zelto version start ${nextVersion.version} [--plan ${targetPlan.id}]`);
      }
    }
    return 0;
  }

  // zelto version start
  if (subcmd === 'start') {
    const versionLabel = args[1];
    if (!versionLabel || versionLabel.startsWith('--')) {
      f.error(
        'USAGE',
        'Usage: zelto version start <version-label> [--plan <plan-id>] [--retry-failed]',
      );
      return 1;
    }
    if (!validateVersionLabelArg(versionLabel, f)) return 1;

    if (args.includes('--auto')) {
      f.error(
        'INVALID_ARGS',
        'zelto version start --auto 已移除：签字必须由人行使（AGENTS.md 禁区：一键批准 / 自动合并）。',
      );
      f.out('   请逐个签字：zelto sign <slice-id> --approve');
      return 1;
    }

    const isRetry = args.includes('--retry-failed');
    const planIdx = args.indexOf('--plan');
    const planId = planIdx >= 0 ? args[planIdx + 1] : null;

    const versionStore = new VersionStore(ZELTO_DIR);
    let targetPlan: VersionPlan | null = null;

    if (planId) {
      if (!(await versionStore.exists(planId))) {
        f.error('NOT_FOUND', `Plan "${planId}" not found.`);
        return 1;
      }
      targetPlan = await versionStore.read(planId);
    } else {
      const plans = await versionStore.list();
      const confirmed = plans.filter((p) => p.status === 'confirmed');
      if (confirmed.length === 0) {
        f.error('NOT_FOUND', 'No confirmed plans found. Confirm a plan first.');
        return 1;
      }
      targetPlan = await versionStore.read(confirmed[0].id);
    }

    const version = targetPlan.versions.find((v) => v.version === versionLabel);
    if (!version) {
      f.error('NOT_FOUND', `Version "${versionLabel}" not found in plan "${targetPlan.id}".`);
      return 1;
    }

    if (version.status !== 'planned') {
      if (!isRetry || version.status !== 'in_progress') {
        f.error('INVALID_STATE', `Version "${versionLabel}" is already ${version.status}.`);
        return 1;
      }
      f.out(`  ℹ️  Version "${versionLabel}" is in_progress — retrying failed slices`);
    }

    for (const dep of version.dependsOn) {
      const depVersion = targetPlan.versions.find((v) => v.version === dep);
      if (depVersion && depVersion.status !== 'integrated' && depVersion.status !== 'delivered') {
        f.error(
          'BLOCKED',
          `Dependency ${dep} is not yet integrated (status: ${depVersion.status}).`,
        );
        return 1;
      }
    }

    f.out(`Starting version ${versionLabel} (${version.description})`);
    f.out(`Slices: ${version.slices.map((s) => s.id).join(', ')}`);

    // ── Phase 0: 版本工作目录（ADR-056）─────────────────────────────
    //
    // 版本分支 `version/<label>` + 集成目录 `.zelto/version-worktrees/<label>/`。
    // 这个版本里的切片从这里出发，产物也合回这里 —— 不碰主仓。
    //
    // 基点（D1-A + D2-A）：
    // - 有前置版本 → 从前置版本的分支 tip（否则 dependsOn 是假的依赖）
    // - 版本计划钉了基点 → 从钉死的那个提交（凭空接一条非主干的分支时用）
    // - 都没有 → 从主干 HEAD
    // - 第一次确定后**钉死**进版本计划，之后不重算（基点可复现）
    const versionBranch = branchOfVersion(version);
    let versionBaseCommit: string | null = version.baseCommit ?? null;
    let versionBaseSource = '版本计划里已钉死的基点';

    // 计划已钉基点 → 不重算；但工作目录可能还没建（钉了基点之后才第一次 start），
    // 所以仍然走 prepareVersionWorkspace —— 它以钉死的基点建分支，不会退回主干。
    if (!version.baseCommit || !worktreeManager().versionExists(versionLabel)) {
      const manager = worktreeManager();
      if (manager.isGitRepo()) {
        const workspace = await prepareVersionWorkspace(version, targetPlan, {
          repoRoot: process.cwd(),
          manager,
        });
        if (workspace.error) {
          f.error('BLOCKED', workspace.error);
          return 1;
        }
        versionBaseCommit = workspace.baseCommit;
        versionBaseSource = workspace.baseSource;
        if (workspace.dependencyNote) f.out(`  ${workspace.dependencyNote}`);
        f.out(`  📂 版本分支 ${versionBranch}（基点：${versionBaseSource}）`);
        f.out(`     工作目录 ${manager.versionRelativePathFor(versionLabel)}`);

        // 基点钉死进版本计划 —— 之后重跑不再重算（ADR-056 D1-A）
        version.baseCommit = versionBaseCommit;
        await versionStore.save(targetPlan);
        await events.append(versionEventKey(versionLabel), 'worktree.created', 'zelto', {
          sliceId: versionLabel,
          path: manager.versionRelativePathFor(versionLabel),
          branch: versionBranch,
          baseCommit: versionBaseCommit,
          kind: 'version',
        });
      } else {
        f.out('  ℹ️  不在 git 仓库中 —— 版本分支不可用，切片将在当前目录执行');
      }
    } else {
      f.out(`  📂 版本分支 ${versionBranch}（基点已钉死：${versionBaseCommit}；工作目录已存在）`);
    }

    await versionStore.updateVersionStatus(targetPlan.id, versionLabel, 'in_progress');

    const sliceStore = new SliceStore(SLICES_DIR);

    // ── Phase 1: 准备切片（建切片文件 → 写规格 → 冻结）──────────────
    f.out('\n── Phase 1: Prepare slices ──');
    const prepared: string[] = [];
    const pendingConfirm: string[] = [];

    for (const sliceDef of version.slices) {
      const existing = await sliceStore.read(sliceDef.id).catch(() => null);

      if (existing && existing.state === 'completed') {
        f.out(`  ✅ "${sliceDef.id}" 已完成 —— 跳过`);
        continue;
      }

      if (
        existing &&
        existing.state !== 'draft' &&
        existing.state !== 'clarifying' &&
        existing.state !== 'frozen'
      ) {
        f.error(
          'INVALID_STATE',
          `"${sliceDef.id}" 处于 ${existing.state}，不能直接开跑。先处理它（zelto resume / zelto abandon）。`,
        );
        return 1;
      }

      if (!existing) {
        const created = sliceStore.create(sliceDef.id, sliceDef.title, { writes: sliceDef.writes });
        await sliceStore.write(created);
        f.out(`  ✅ "${sliceDef.id}" 已创建`);
      }

      const sliceData = await sliceStore.read(sliceDef.id);

      // 需求追溯的自动关联（ZD-005 的遗留）
      //
      // 病灶：切片的 `trace.requirements` 一直是**空的** ——
      // 需求条目的正文在已确认的需求文档里，但从没被连到切片上。
      // 于是 `zelto spec draft` 给模型的输入里需求部分是空的，
      // 只能写通用套话（实战里把「部署 coturn」写成「实现一个 TURN 服务器」）。
      //
      // 这里从切片标题里提取形如 `N5` / `D3` 的条目 id，
      // 并**核实它在已确认的需求文档里真的存在** —— 不存在的不填
      // （填了就是追溯链上挂着一个不存在的出处）。
      if (sliceData.trace.requirements.length === 0) {
        const derived = await deriveSliceRequirements(sliceDef);
        if (derived.length > 0) {
          sliceData.trace.requirements = derived;
          await sliceStore.write(sliceData);
          f.out(`  🔗 "${sliceDef.id}" 关联需求条目：${derived.join(', ')}`);
        }
      }

      // 规格写到切片自己的路径 —— worktree 复制的是这一份
      const specPath = sliceData.spec.path;
      let specContent = '';
      try {
        specContent = readFileSync(specPath, 'utf-8');
      } catch {
        // 正式规格不存在 → 生成**草稿**，等人确认（ADR-034）。
        // 这一片不冻结：追溯的出处必须是人确认过的规格，而不是工具刚写的东西。
        const draft = await createSpecDraft(sliceDef.id);
        f.out(
          `  📝 "${sliceDef.id}" 还没有确认过的规格 —— 已生成草稿：${draft?.path ?? '(生成失败)'}`,
        );
        pendingConfirm.push(sliceDef.id);
        continue;
      }
      const specDir = dirname(specPath);
      if (!existsSync(specDir)) mkdirSync(specDir, { recursive: true });
      writeFileSync(specPath, specContent, 'utf-8');

      // 计划里指定的规格路径也同步一份 —— 那是给人看的版本
      if (sliceDef.specPath && sliceDef.specPath !== specPath) {
        const planSpecDir = dirname(sliceDef.specPath);
        if (!existsSync(planSpecDir)) mkdirSync(planSpecDir, { recursive: true });
        writeFileSync(sliceDef.specPath, specContent, 'utf-8');
      }

      // 冻结：规格哈希 + 时间戳 + 事件 —— 与 `zelto freeze` 同一套判据
      if (sliceData.state !== 'frozen') {
        // 追溯准入闸门（ADR-032 §3.1）：需求追溯为空 → 不许冻结。
        // 规格里的「验收标准」会物化成本片的需求追溯（人批准的出处）。
        const gate = evaluateFreezeTrace(sliceData, specContent);
        if (gate.requirements.length !== sliceData.trace.requirements.length) {
          sliceData.trace.requirements = gate.requirements;
          await sliceStore.write(sliceData);
        }
        if (gate.blocking.length > 0) {
          f.error(
            'BLOCKED',
            `"${sliceDef.id}" 追溯不合格，拒绝冻结：${gate.blocking.map((v) => v.message).join('；')}`,
          );
          return 1;
        }

        const specHash = hashSpecFile(specPath);
        // ADR-162 决策 1：钉不住就不许冻结 —— 不写假哈希（见 `core/lifecycle/freeze.ts`）。
        if (!specHash) {
          f.error('BLOCKED', `规格文件读不到，拒绝冻结：${specPath}`);
          return 1;
        }
        sliceData.spec.frozenHash = specHash;
        sliceData.spec.frozenAt = new Date().toISOString();
        sliceData.spec.boundaryHash = computeBoundaryHash(sliceData, resolveRepoRoot());
        await sliceStore.write(sliceData);
        await sliceStore.transit(sliceDef.id, 'FREEZE');
        await events.append(sliceDef.id, 'spec.frozen', 'cli', {
          sliceId: sliceDef.id,
          frozenHash: sliceData.spec.frozenHash,
          boundaryHash: sliceData.spec.boundaryHash,
          frozenAt: sliceData.spec.frozenAt,
        });
        f.out(`  ❄️  "${sliceDef.id}" 已冻结`);
      } else {
        f.out(`  ❄️  "${sliceDef.id}" 已经是冻结状态`);
      }

      prepared.push(sliceDef.id);
    }

    // 有片还没拿到「人确认过的规格」→ 这一轮不开跑。
    // 追溯的出处必须是人批准的规格；工具刚生成的草稿不算（ADR-034 / ADR-032 §4）。
    if (pendingConfirm.length > 0) {
      f.out('');
      f.error(
        'BLOCKED',
        `${pendingConfirm.length} 个切片还没有确认过的规格，本轮不启动执行：${pendingConfirm.join('、')}`,
      );
      f.out('   审阅草稿（.zelto/drafts/specs/）并确认后重跑：');
      for (const id of pendingConfirm) {
        f.out(`     zelto spec confirm ${id}`);
      }
      return 1;
    }

    // ── 跨版本冲突检测（ADR-056 §3.6 / D5-B）─────────────────────
    //
    // 两个版本是两个批次 —— 跨批次的冲突没人比。这里把本版本的写集
    // 与其它 in_progress 版本比一比。
    //
    // **提示但不阻断**（D5-B）：跨版本判定是启发式的 —— 它挡得住
    // 「两个版本都改 types.ts」，挡不住「一个版本改了语义、另一个按旧语义写」。
    // 拿启发式判定硬阻断会误伤，与 ADR-019 把「整批 abort」改成
    // 「降级为串行」是同一个思路。
    //
    // 另给 `--strict` 让想硬拦的人用。
    //
    // 位置：Phase 1 之后、Phase 2 之前 —— 「没有待执行切片」的早退也在
    // 它后面，这样重跑一个已跑完的版本时冲突仍然会被报出来。
    const crossConflicts = await detectCrossVersionConflictsFor(
      versionLabel,
      await collectVersionWriteSets(targetPlan.id),
    );
    if (crossConflicts.length > 0) {
      const lines = formatCrossVersionConflicts(crossConflicts);
      f.out('');
      for (const line of lines) f.out(`  ${line}`);

      if (args.includes('--strict')) {
        f.error('BLOCKED', '检出跨版本冲突，--strict 模式下中止。');
        await events.append(versionEventKey(versionLabel), 'artifact.conflict_detected', 'zelto', {
          version: versionLabel,
          conflicts: crossConflicts,
          strict: true,
        });
        return 1;
      }

      await events.append(versionEventKey(versionLabel), 'artifact.conflict_detected', 'zelto', {
        version: versionLabel,
        conflicts: crossConflicts,
        strict: false,
      });
      f.out('');
      f.out('  ℹ️  继续执行（跨版本冲突默认只提示）。要硬拦加 --strict。');
    }

    if (prepared.length === 0) {
      f.out('');
      f.out(`ℹ️  版本 ${versionLabel} 没有待执行的切片（全部已完成）`);
      return 0;
    }

    // ── Phase 2: 排阶段 + 并行执行 ─────────────────────────────────
    // 与 `zelto run --parallel` 走同一条路径：每个切片一份隔离 worktree、
    // 一份写集预约守卫、一次门禁②、一次签名请求（ADR-012 / ADR-014）。
    //
    // 阶段怎么排（G-1 + G-2）：
    //   - 依赖分层：规格「前置切片」章节里的依赖，阶段之间串行
    //   - 写集降级：同阶段写集撞了自动拆成两个阶段，不整批 abort
    f.out('\n── Phase 2: Execute agents (phased, isolated) ──');
    const cfg = loadConfig();

    const plan = await buildExecutionPlan(prepared, args);

    if (plan.cycle) {
      await events.append(`version-${versionLabel}`, 'coord.cycle_detected', 'zelto', {
        version: versionLabel,
        cycle: plan.cycle,
        slices: prepared,
      });
      f.error('BLOCKED', `依赖成环：${plan.cycle.join(' → ')}`);
      f.out('   环里的切片没法排先后 —— 先解开依赖，再跑 version start。');
      return 1;
    }

    printExecutionPlan(plan);

    // ── 批次 detach（ADR-174 §3.1）──────────────────────────────────
    // 与 `run --parallel` 同一个判据与同一份批次记录。
    const versionDetach =
      args.includes('--detach') ||
      (!args.includes('--foreground') && !args.includes('--json') && Boolean(process.stdout.isTTY));
    const versionEvent = versionEventKey(versionLabel);

    if (versionDetach) {
      const startedAt = new Date().toISOString();
      const batchId = makeBatchId(versionEvent, startedAt);
      const allIds = plan.phases.flat();
      const record: BatchRecord = {
        batchId,
        eventKey: versionEvent,
        source: 'version-start',
        version: versionLabel,
        phases: plan.phases.map((slices, index) => ({ index, slices, status: 'pending' })),
        slices: Object.fromEntries(allIds.map((id) => [id, 'pending' as BatchSliceStatus])),
        params: { ids: prepared, agentName: cfg.agent.command },
        status: 'running',
        startedAt,
        updatedAt: startedAt,
        supervisorLog: batchLogPath(process.cwd(), batchId),
      };
      saveBatchRecord(record);

      const launch = await spawnBatchSupervisor({ projectRoot: process.cwd(), batchId });
      if (!launch.ok) {
        f.error('BLOCKED', `无法拉起批次监督进程，这一批没有在后台跑：${launch.reason}`);
        f.out(`   请改用前台运行： zelto version start ${versionLabel} --foreground`);
        patchBatchRecord(batchId, {
          status: 'aborted',
          reason: `无法拉起批次监督进程: ${launch.reason}`,
          endedAt: new Date().toISOString(),
        });
        return 1;
      }
      patchBatchRecord(batchId, { supervisorPid: launch.pid });
      f.out('');
      f.out(`✅ 版本 ${versionLabel} 已在后台跑（batch: ${batchId}，主管 pid ${launch.pid}）`);
      f.out(`   进度：zelto batches ${batchId}`);
      f.out(`   续跑：zelto resume --batch ${batchId}（中断之后）`);
      return 0;
    }

    const result = await executeSlicesByPhase({
      ids: prepared,
      phases: plan.phases,
      agentName: cfg.agent.command,
      title: `版本 ${versionLabel}`,
      eventKey: versionEvent,
      affinity: plan.affinity,
      affinityPrevious: plan.affinityPrevious,
      baseCommitOverride: versionBaseCommit,
    });
    if (result.aborted) {
      f.error('BLOCKED', `并行执行未开始：${result.abortReason}`);
      return 1;
    }

    // ── Phase 3: 结果 ───────────────────────────────────────────────
    f.out('\n── Phase 3: 结果 ──');
    printParallelSummary(result);

    if (!result.ok) {
      f.out('');
      f.out(`❌ 版本 ${versionLabel} 未全部通过 —— 状态保持 in_progress`);
      for (const o of result.outcomes) {
        if (o.status !== 'completed') f.out(`   - ${o.id}: ${o.status}`);
      }
      f.out('');
      f.out(`👉 处理完之后重跑：zelto version start ${versionLabel} --retry-failed`);
      return 1;
    }

    f.out('');
    f.out(`✅ 版本 ${versionLabel} 的切片全部通过门禁 —— 等人签字`);
    f.out('   先签字（签字只改状态，不碰主干）：');
    for (const o of result.outcomes) {
      f.out(`     zelto sign ${o.id} --approve`);
    }
    f.out('   再显式合入主干：zelto merge');
    f.out(`   全部合入之后：zelto version deliver ${versionLabel}`);

    return 0;
  }

  f.error(
    'USAGE',
    'Usage: zelto version status | zelto version start <ver> [--plan <id>] | ' +
      'zelto version deliver <ver> [--plan <id>] | zelto version adopt <ver> [--plan <id>] | ' +
      'zelto version ship <ver> [--plan <id>] | zelto version cleanup <ver>',
  );
  return 1;
});
