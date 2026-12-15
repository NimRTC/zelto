// 架构护栏的接线层（ADR-027 / ADR-086）
//
// `core/arch/guard.ts` 是纯判定（C3，不碰文件）；这里是唯一碰文件的地方：
// 找确认设计 → 扫 import 图 → 出报告 → 按 policy.yaml 的 `arch:` 段定级。
// 三处执行点（deliver / batch / gate）都走这里，读法只有一份。
//
// **为什么它在 core 而不是 cli**（ADR-086）：
// 门禁的第一道闸是架构护栏。它住在 CLI 层，就意味着 Web 端跑门禁时
// 要么跳过它（判定分叉），要么再抄一份（判定分叉）。
// 它只读文件、只调 core/arch 的纯函数 —— 所以它能进 core。
//
// C1: 只读文件，不写任何状态（设计、源码、policy 全是读）
// C3: 判定本身在 core/arch，确定性；这里只做 IO 与翻译

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { deriveModules } from '../design/derive.js';
import { pickDefaultDesign } from '../design/selection.js';
import { DesignStore } from '../design/store.js';
import type { DesignDoc } from '../design/types.js';
import { loadArchRules } from '../policy/data-access.js';
import type { BatchIssue } from '../sched/batch.js';
import {
  type ArchitectureReport,
  buildArchitectureReport,
  type Deviation,
  filterDesignScopedDeviations,
  type GuardRule,
  type GuardVerdict,
  judgeArchGuard,
  judgeSliceArchGuard,
  type ModuleSpec,
  scanArchitecture,
} from './index.js';

/** 整图护栏上下文：一次扫描，多处复用（batch 逐片判定时只扫一次图） */
export interface WholeGraphGuard {
  designId: string;
  designTitle: string;
  specs: ModuleSpec[];
  report: ArchitectureReport;
  guard: GuardVerdict;
  guardRules?: GuardRule[];
}

function toModuleSpecs(design: DesignDoc): ModuleSpec[] {
  // 模块声明从正文推导（正文是真源），存的 modules 只是缓存
  return deriveModules(design).map((m) => ({
    name: m.name,
    description: m.description,
    filePatterns: m.filePatterns,
    dependencies: m.dependencies,
    // ADR-151：层要一路带过去 —— 漏了它，环判据就看不到层归属
    ...(m.layer ? { layer: m.layer } : {}),
  }));
}

/**
 * 载入整图护栏上下文。
 *
 * @param designRoot 找 `.zelto/design` 与 `policy/policy.yaml` 的根（默认 cwd）。
 *                   gate 场景下设计与策略永远读主仓，不读 worktree。
 * @param scanRoot   扫源码的根（默认 cwd）。gate 场景下传 worktree 路径，
 *                   验的是 agent 刚写出来的代码，不是主干。
 * @returns 无确认设计时返回 null —— 调用方视为「无护栏可执行」，直接跳过
 *            （老项目无感；`arch check` 那个「找不到设计就报错」是报告命令的
 *            严格语义，门禁路径不沿用）。
 */
export async function loadWholeGraphGuard(options?: {
  designRoot?: string;
  scanRoot?: string;
  /** 显式护栏规则（测试用）；缺省读 designRoot 的 policy/policy.yaml */
  guardRules?: GuardRule[];
}): Promise<WholeGraphGuard | null> {
  const designRoot = options?.designRoot ?? process.cwd();
  const scanRoot = options?.scanRoot ?? process.cwd();

  const zeltoDir = join(designRoot, '.zelto');
  // 别去 list —— list 会顺手建目录，而门禁路径不该在别人的项目里留下痕迹
  // （学 architecture.ts 的 resolveDesign）
  if (!existsSync(join(zeltoDir, 'design'))) return null;
  const store = new DesignStore(zeltoDir);
  const list = await store.list();
  // 与 `zelto arch check` 同一口径：默认挑项目基线设计，
  // 没有基线才退到最新的已确认设计（见 core/design/selection.ts）。
  const picked = pickDefaultDesign(list);
  if (!picked) return null;
  const design = await store.read(picked.id);

  const specs = toModuleSpecs(design);
  const scan = scanArchitecture(scanRoot, specs);
  const report = buildArchitectureReport(specs, scan);
  // 策略读 designRoot（主仓），不读 cwd —— gate 扫 worktree 时 cwd 在 worktree 里，
  // 那里没有 policy.yaml，读 cwd 会静默掉回默认 deny，把 ask/allow 配置丢掉。
  const guardRules = options?.guardRules ?? loadArchRules(designRoot);
  const guard = judgeArchGuard(report, guardRules);

  return { designId: design.id, designTitle: design.title, specs, report, guard, guardRules };
}

/**
 * 按写集算单片护栏结论（batch 准入 / 单片 gate 用）。
 * 无关模块的漂移不拦干净切片 —— 过滤语义见 ADR-027 §3.7。
 */
export function sliceGuardForWrites(
  ctx: WholeGraphGuard,
  writes: string[],
): { verdict: GuardVerdict; relevant: Deviation[] } {
  return judgeSliceArchGuard(ctx.report, ctx.specs, writes, ctx.guardRules);
}

/**
 * 版本级（整图）护栏结论：只看**本设计声明的模块范围**（ADR-073 §3.2）。
 *
 * 整图判据（`ctx.guard`）会把设计之外的仓库文件算成「文件无归属」——
 * 设计只声明了 7 个模块、仓库有 696 个其它文件，人看到的是
 * 「文件无归属×696（deny）」这种既没法修、也不该修的结论。
 *
 * `deviations` 返回的是**裁剪后的全部偏离**（不只是被判的）：
 * ADR-173 的归因要把 inherited 的偏离**分出来单独呈现**，
 * 只给 verdict 就看不到它们了（证据不丢）。
 */
export function designGuard(ctx: WholeGraphGuard): {
  verdict: GuardVerdict;
  relevant: Deviation[];
  deviations: Deviation[];
} {
  const relevant = filterDesignScopedDeviations(ctx.report.deviations, ctx.specs);
  const verdict = judgeArchGuard({ ...ctx.report, deviations: relevant }, ctx.guardRules);
  return { verdict, relevant, deviations: relevant };
}

const GUARD_KIND_LABEL: Record<string, string> = {
  missing_dependency: '缺失依赖',
  undeclared_dependency: '未声明依赖',
  ambiguous_module: '模块归属歧义',
  unmapped_file: '文件无归属',
  unknown_module: '未知模块',
  cycle: '依赖成环',
};

/** `未声明依赖×2（deny）、文件无归属×5（ask）` —— 给人看的一行摘要 */
export function describeGuardKinds(
  verdict: GuardVerdict,
  only: 'blocked' | 'pending' = 'blocked',
): string {
  const list = verdict.perKind.filter((k) =>
    only === 'blocked' ? k.blocked : k.needsConfirm && k.count > 0,
  );
  return list
    .map((k) => `${GUARD_KIND_LABEL[k.kind] ?? k.kind}×${k.count}（${k.action}）`)
    .join('、');
}

/**
 * 按偏离 kind 生成**可执行的修复命令提示**（v3-run-preflight-guard，R3）。
 *
 * 病灶（v3-hook-cache 实战）：架构拦截只说「未声明依赖×1」，不说是哪条边 ——
 * 人只能手工翻代码定位。这里把 from / to 直接拼进 `zelto design patch`
 * 的修复命令，让人拿到就能敲。
 *
 * 只对能给出确定命令的 kind 出提示；其余返回空串（调用方不附修复）。
 */
export function fixHintForDeviation(designId: string, dev: Deviation): string {
  switch (dev.kind) {
    case 'undeclared_dependency':
    case 'missing_dependency':
      return `zelto design patch ${designId} --module ${dev.from} --dep ${dev.to}（声明/修正这条依赖）`;
    case 'unknown_module':
      return `zelto design patch ${designId} --module ${dev.from} --dep ${dev.to}（目标模块在设计里不存在 —— 加进设计或去掉这条依赖）`;
    case 'unmapped_file':
      return `zelto design patch ${designId} --module <归属模块> --path ${dev.to}（把文件归入某个模块）`;
    case 'ambiguous_module':
      return `zelto design patch ${designId} --module <正确模块> --path ${dev.to}（消除模块归属歧义）`;
    case 'cycle':
      return `zelto design patch ${designId} --module ${dev.from} --dep …（拆掉依赖环；同层互依可给模块标 --layer）`;
    default:
      return '';
  }
}

/**
 * 逐条偏离渲染 —— `from → to：detail`，附按 kind 生成的修复命令提示。
 *
 * 与 `describeGuardKinds`（一行计数摘要）互补：计数告诉人「有多少」，
 * 这里告诉人「是哪条边、怎么修」。
 */
export function describeGuardDeviations(deviations: Deviation[], designId: string): string[] {
  return deviations.map((dev) => {
    const fix = fixHintForDeviation(designId, dev);
    const base = `${dev.from} → ${dev.to}：${dev.detail}`;
    return fix ? `${base} —— 修复：${fix}` : base;
  });
}

/**
 * 单片护栏结论 → 准入问题（batch 用）。
 *
 * deny → error（阻断开工）；ask → warning（只提示，不阻断）；
 * 干净 → null。code 固定，调用方与测试可断言。
 */
export function sliceGuardIssue(sliceId: string, verdict: GuardVerdict): BatchIssue | null {
  if (verdict.blocked) {
    return {
      sliceId,
      severity: 'error',
      code: 'arch_guard_blocked',
      message: `架构护栏拦截：${describeGuardKinds(verdict, 'blocked')} —— 修好或改 policy.yaml 的 arch 段后再开工`,
    };
  }
  if (verdict.needsConfirm) {
    return {
      sliceId,
      severity: 'warning',
      code: 'arch_guard_confirm',
      message: `架构护栏待确认：${describeGuardKinds(verdict, 'pending')} —— 只提示，不阻断`,
    };
  }
  return null;
}

/**
 * 单片门禁用的护栏检查（`zelto gate` 与自动门禁共用同一口径）。
 *
 * 无确认设计时返回 null —— 调用方直接跳过（老项目无感）。
 * 有设计时只返回与本片写集相关的结论（整图无关的漂移不拦）。
 */
export interface SliceGateGuard {
  designId: string;
  verdict: GuardVerdict;
  relevant: Deviation[];
  /**
   * 过滤后的完整报告与定级规则（ADR-173）。
   *
   * 归因要把 inherited 的偏离挑出去再重新定级，
   * 需要原始证据（偏离）与判据（policy 的 arch 段）——
   * 只给 verdict 就重算不了。
   */
  report: ArchitectureReport;
  guardRules?: GuardRule[];
}

export async function checkSliceGateGuard(
  writes: string[],
  options?: { designRoot?: string; scanRoot?: string },
): Promise<SliceGateGuard | null> {
  const ctx = await loadWholeGraphGuard(options);
  if (!ctx) return null;
  const { verdict, relevant } = sliceGuardForWrites(ctx, writes);
  return {
    designId: ctx.designId,
    verdict,
    relevant,
    report: { ...ctx.report, deviations: relevant },
    guardRules: ctx.guardRules,
  };
}
