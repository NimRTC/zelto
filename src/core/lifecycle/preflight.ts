// 起跑前预检（v3-run-preflight-guard，R1–R5）
//
// 病灶（v3-hook-cache 实战）：冻结基线漂移与架构护栏拦截都只在门禁②（gate）
// 判定，而 agent 已经跑完、门禁已经花了数分钟。本模块把这两类判定**前移**到
// 起跑前（`startRun` 之前、切片仍 `frozen` 时失败 —— 无需回滚 running）。
//
// 判定与 gate **同源**（不复制实现，AC-04）：
//   - 漂移判定 = `checkFrozenBaseline`（gate.ts 的同一函数、同一措辞来源）；
//   - 护栏判定 = `checkSliceGateGuard`（与 gate 同一调用）。
//
// 只读文件、纯计算（C3）：不写事件、不改状态 —— 写事件是调用方（CLI）的事。
//
// C2: 零第三方依赖、不 import adapters/。

import { checkSliceGateGuard, describeGuardDeviations } from '../arch/guard-wiring.js';
import type { SliceStore } from '../slice/store.js';
import { checkFrozenBaseline } from './gate.js';

/** 起跑前预检的入参 —— 只读判定，不需要 events（写事件是调用方的事）。 */
export interface RunPreflightContext {
  /** 项目根目录（解析规格路径 / 扫架构图的基准） */
  repoRoot: string;
  /** 切片状态存储 */
  store: SliceStore;
}

/** 起跑前预检的结果。 */
export interface RunPreflightResult {
  /** 是否放行 */
  ok: boolean;
  /** 拦下它的闸门（`frozen-baseline` | `arch-guard`）；空 = 放行 */
  blockedBy: string[];
  /** 阻断项的逐条说明（给人看） */
  issues: string[];
  /** 提示项（不阻断） */
  advisories: string[];
}

/**
 * 起跑前预检 —— 在 `startRun` 之前调用。
 *
 * 失败时切片仍是 `frozen`（本函数不改任何状态），调用方直接拒绝起跑即可。
 *
 * 顺序与 gate 同序：先冻结基线、再架构护栏（便宜的判定在前）。
 */
export async function runPreflight(
  ctx: RunPreflightContext,
  sliceId: string,
): Promise<RunPreflightResult> {
  const slice = await ctx.store.read(sliceId);

  // ── 1. 冻结基线漂移（R2 / AC-01）───────────────────────────────────
  // 与 gate 同一函数 —— `checkFrozenBaseline` 的措辞（含归因说明）直接复用。
  const baselineIssues = checkFrozenBaseline(slice, ctx.repoRoot);
  if (baselineIssues.length > 0) {
    return {
      ok: false,
      blockedBy: ['frozen-baseline'],
      issues: baselineIssues,
      advisories: [
        '把规格 / 写集 / 门禁命令恢复到冻结时的状态，或重新 freeze 后再 run（与 gate 同口径）',
      ],
    };
  }

  // ── 2. 架构护栏 deny（R3 / AC-02）──────────────────────────────────
  // 与 gate 同源：`checkSliceGateGuard` 只返回与本片写集相关的偏离。
  // 无确认设计时返回 null → 无护栏可执行 → 放行（老项目无感）。
  const guard = await checkSliceGateGuard(slice.writes, {
    designRoot: ctx.repoRoot,
    scanRoot: ctx.repoRoot,
  });
  if (guard?.verdict.blocked) {
    return {
      ok: false,
      blockedBy: ['arch-guard'],
      issues: describeGuardDeviations(guard.relevant, guard.designId),
      advisories: ['修好架构偏离，或改 policy.yaml 的 arch 段后再跑（与 gate 同口径）'],
    };
  }

  return { ok: true, blockedBy: [], issues: [], advisories: [] };
}
