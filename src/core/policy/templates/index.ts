import { releasePack } from './release.js';
import { securityPack } from './security.js';
import { tddPack } from './tdd.js';
import type { PolicyPackTemplate } from './types.js';

/**
 * 内置流程包注册表（R1）。
 *
 * 顺序即 `zelto policy-pack list` 的展示顺序。
 */
export const BUILTIN_PACKS: readonly PolicyPackTemplate[] = [tddPack, securityPack, releasePack];

export function listPacks(): PolicyPackTemplate[] {
  return [...BUILTIN_PACKS];
}

export function findPack(name: string): PolicyPackTemplate | null {
  return BUILTIN_PACKS.find((p) => p.name === name) ?? null;
}

export function listPackNames(): string[] {
  return BUILTIN_PACKS.map((p) => p.name);
}
