// ADR-181：切片归属五分类 —— 唯一分类函数（core 纯判定，只读文件，C3）
//
// 归属类别（baseline / planned / hotfix / standalone / unassigned）回答
// 「这片在工作管理上属于哪一类」；与合并目标、执行方式（--hotfix 跳门禁②）
// 是三个独立维度，不得互相替代。

import type { EventEnvelope } from '../events/stream.js';
import type { VersionPlan } from '../version/types.js';
import { classifySliceKind, type SliceKindInput } from './baseline-kind.js';

export interface SliceDelivery {
  kind: 'hotfix' | 'standalone';
  targetBranch: string;
  fixesRef?: string;
  backportTo?: string[];
  reason: string;
}

export type OwnershipCategory = 'baseline' | 'planned' | 'hotfix' | 'standalone' | 'unassigned';
export type UnassignedReason = 'draft' | 'plan-draft-only' | 'ambiguous' | 'legacy-terminal' | null;

export interface SliceOwnershipClassification {
  category: OwnershipCategory;
  reason: UnassignedReason;
  source: 'baseline' | 'plan' | 'spec-frontmatter' | 'delivery' | 'none';
  planId: string | null;
  planStatus: string | null;
  version: string | null;
  branch: string | null;
  hits: Array<{ planId: string; version: string }>;
  delivery: SliceDelivery | null;
}

export function validateDelivery(d: unknown): string[] {
  const errs: string[] = [];
  if (!d || typeof d !== 'object') return ['delivery 必须是对象'];
  const x = d as Record<string, unknown>;
  if (x.kind !== 'hotfix' && x.kind !== 'standalone')
    errs.push('delivery.kind 必须是 hotfix 或 standalone');
  if (typeof x.reason !== 'string' || !x.reason.trim()) errs.push('delivery.reason 必填且不能为空');
  if (typeof x.targetBranch !== 'string' || !x.targetBranch.trim())
    errs.push('delivery.targetBranch 必填');
  else if (
    /[\s~^:?*[\\]/.test(x.targetBranch) ||
    x.targetBranch.startsWith('-') ||
    x.targetBranch.includes('..')
  )
    errs.push(`delivery.targetBranch "${x.targetBranch}" 不是合法分支名`);
  if (x.kind === 'hotfix' && (typeof x.fixesRef !== 'string' || !x.fixesRef.trim()))
    errs.push('hotfix 声明必须填写 fixesRef（修复对象）');
  if (
    x.backportTo !== undefined &&
    (!Array.isArray(x.backportTo) || x.backportTo.some((v) => typeof v !== 'string'))
  )
    errs.push('delivery.backportTo 必须是字符串数组');
  return errs;
}
export function isValidDelivery(d: unknown): d is SliceDelivery {
  return validateDelivery(d).length === 0;
}
export function normalizeDelivery(raw: unknown): SliceDelivery | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const x = raw as Record<string, unknown>;
  if (x.kind !== 'hotfix' && x.kind !== 'standalone') return undefined;
  const out: SliceDelivery = {
    kind: x.kind,
    targetBranch:
      typeof x.targetBranch === 'string' && x.targetBranch.trim() ? x.targetBranch.trim() : 'main',
    reason: typeof x.reason === 'string' ? x.reason : '',
  };
  if (typeof x.fixesRef === 'string' && x.fixesRef.trim()) out.fixesRef = x.fixesRef.trim();
  if (Array.isArray(x.backportTo))
    out.backportTo = x.backportTo.filter((v): v is string => typeof v === 'string');
  return out;
}

export interface ClassifyOwnershipInput {
  slice: SliceKindInput & { delivery?: SliceDelivery };
  events?: EventEnvelope[] | null;
  plans: VersionPlan[];
  specVersion?: string | null;
  branchOfVersionFn?: (v: VersionPlan['versions'][number]) => string;
}

export function classifySliceOwnership(
  input: ClassifyOwnershipInput,
): SliceOwnershipClassification {
  const { slice, plans } = input;
  const hits: Array<{ plan: VersionPlan; version: VersionPlan['versions'][number] }> = [];
  for (const plan of plans)
    for (const v of plan.versions)
      if (v.slices?.some((s) => s.id === slice.id)) hits.push({ plan, version: v });

  // 1. 歧义先于一切（多计划或同计划多版本命中）
  const distinct = [
    ...new Map(hits.map((h) => [`${h.plan.id}\0${h.version.version}`, h])).values(),
  ];
  if (distinct.length > 1) {
    return {
      category: 'unassigned',
      reason: 'ambiguous',
      source: 'none',
      planId: null,
      planStatus: null,
      version: null,
      branch: null,
      hits: distinct.map((h) => ({ planId: h.plan.id, version: h.version.version })),
      delivery: null,
    };
  }
  // 2. 基线
  if (classifySliceKind(slice, input.events ?? null) === 'baseline') {
    return {
      category: 'baseline',
      reason: null,
      source: 'baseline',
      planId: distinct[0]?.plan.id ?? null,
      planStatus: distinct[0]?.plan.status ?? null,
      version: distinct[0]?.version.version ?? null,
      branch: distinct[0]
        ? input.branchOfVersionFn
          ? input.branchOfVersionFn(distinct[0].version)
          : null
        : null,
      hits: distinct.map((h) => ({ planId: h.plan.id, version: h.version.version })),
      delivery: null,
    };
  }
  // 3. 计划内（唯一成员命中）
  if (distinct.length === 1) {
    const h = distinct[0];
    return {
      category: 'planned',
      reason: h.plan.status === 'confirmed' ? null : 'plan-draft-only',
      source: 'plan',
      planId: h.plan.id,
      planStatus: h.plan.status,
      version: h.version.version,
      branch: input.branchOfVersionFn ? input.branchOfVersionFn(h.version) : null,
      hits: distinct.map((x) => ({ planId: x.plan.id, version: x.version.version })),
      delivery: null,
    };
  }
  // 3b. frontmatter 兼容入口（唯一命中已有版本）
  if (input.specVersion) {
    const specHits: Array<{ plan: VersionPlan; version: VersionPlan['versions'][number] }> = [];
    for (const plan of plans)
      for (const v of plan.versions)
        if (v.version === input.specVersion) specHits.push({ plan, version: v });
    if (specHits.length > 1) {
      return {
        category: 'unassigned',
        reason: 'ambiguous',
        source: 'none',
        planId: null,
        planStatus: null,
        version: null,
        branch: null,
        hits: specHits.map((h) => ({ planId: h.plan.id, version: h.version.version })),
        delivery: null,
      };
    }
    if (specHits.length === 1) {
      const h = specHits[0];
      return {
        category: 'planned',
        reason: h.plan.status === 'confirmed' ? null : 'plan-draft-only',
        source: 'spec-frontmatter',
        planId: h.plan.id,
        planStatus: h.plan.status,
        version: h.version.version,
        branch: input.branchOfVersionFn ? input.branchOfVersionFn(h.version) : null,
        hits: [{ planId: h.plan.id, version: h.version.version }],
        delivery: null,
      };
    }
  }
  // 4. 已声明交付
  const delivery = normalizeDelivery(slice.delivery);
  if (delivery && isValidDelivery(delivery)) {
    return {
      category: delivery.kind,
      reason: null,
      source: 'delivery',
      planId: null,
      planStatus: null,
      version: null,
      branch: delivery.targetBranch,
      hits: [],
      delivery,
    };
  }
  if (delivery) {
    const d = delivery as SliceDelivery;
    // 声明存在但不合法 → 仍是未归属，但保留声明供界面提示
    return {
      category: 'unassigned',
      reason:
        slice.state === 'completed' || slice.state === 'abandoned' ? 'legacy-terminal' : 'draft',
      source: 'delivery',
      planId: null,
      planStatus: null,
      version: null,
      branch: d.targetBranch,
      hits: [],
      delivery: d,
    };
  }
  // 5. 未归属细分
  const reason: UnassignedReason =
    slice.state === 'completed' || slice.state === 'abandoned' ? 'legacy-terminal' : 'draft';
  return {
    category: 'unassigned',
    reason,
    source: 'none',
    planId: null,
    planStatus: null,
    version: null,
    branch: null,
    hits: [],
    delivery: null,
  };
}

export function ownershipFreezeBlock(c: SliceOwnershipClassification): string | null {
  if (c.category === 'baseline') return null;
  if (c.category === 'planned') {
    if (c.planStatus === 'confirmed') return null;
    return `切片仅登记在未确认的计划中（${c.planId ?? '?'} / ${c.version ?? '?'}，状态 ${c.planStatus ?? '未知'}）—— 先确认计划或补登记到已确认计划`;
  }
  if (c.category === 'hotfix' || c.category === 'standalone') return null;
  if (c.reason === 'ambiguous')
    return `切片归属有歧义（命中 ${c.hits.map((h) => `${h.planId}/${h.version}`).join('、')}）—— 用 zelto plan patch 消歧，不替人选`;
  return '切片尚未声明归属 —— 三条出路：① 登记到已确认计划 ② 转 hotfix（--hotfix --fixes <ref> --reason "..."）③ 转独立主干（--standalone --reason "..."）；可用 zelto slice assign <id> ... 赋值';
}
