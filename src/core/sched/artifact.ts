// Artifact conflict detection — semantic conflict detection beyond file path overlap
//
// C3: deterministic, no model calls, no network
// C6: core/ only — no adapters/ imports
//
// See docs/adr-012-parallel-coordination.md §3.3

import { pathMatches } from './paths.js';

/**
 * Categories of artifacts.
 */
export type ArtifactCategory =
  | 'type_definition' // .d.ts, interfaces, types.ts
  | 'api_contract' // API routes, handler signatures
  | 'schema' // JSON Schema, data contracts
  | 'config' // configuration files
  | 'test_fixture' // test fixtures, mocks
  | 'documentation'; // documentation files

/**
 * Mapping from file pattern to logical artifact.
 */
export interface ArtifactMapping {
  pattern: string;
  artifact: string;
  category: ArtifactCategory;
}

/**
 * Severity of an artifact conflict.
 */
export type ConflictSeverity = 'info' | 'warning' | 'error';

/**
 * A detected artifact-level conflict between two slices.
 */
export interface ArtifactConflict {
  sliceA: string;
  sliceB: string;
  artifact: string;
  category: ArtifactCategory;
  severity: ConflictSeverity;
  description: string;
}

/**
 * Built-in artifact mappings.
 * Hardcoded for determinism (C3) and protected from policy override (C5/C8).
 */
export const BUILTIN_MAPPINGS: ArtifactMapping[] = [
  // Type definitions
  { pattern: '**/types.ts', artifact: 'type-definitions', category: 'type_definition' },
  { pattern: '**/*.d.ts', artifact: 'type-definitions', category: 'type_definition' },
  { pattern: '**/interfaces/**', artifact: 'interfaces', category: 'type_definition' },
  { pattern: '**/types/**', artifact: 'type-definitions', category: 'type_definition' },

  // API contracts
  { pattern: '**/routes/**', artifact: 'api-routes', category: 'api_contract' },
  { pattern: '**/api/**', artifact: 'api-contracts', category: 'api_contract' },
  { pattern: '**/handlers/**', artifact: 'api-handlers', category: 'api_contract' },

  // Schemas
  { pattern: 'contracts/schemas/*.json', artifact: 'contract-schemas', category: 'schema' },
  { pattern: '**/*.schema.ts', artifact: 'runtime-schemas', category: 'schema' },
  { pattern: '**/*.schema.json', artifact: 'json-schemas', category: 'schema' },

  // Config
  { pattern: 'policy/**', artifact: 'policy', category: 'config' },
  { pattern: '.zelto/**', artifact: 'zelto-state', category: 'config' },
  { pattern: '**/config/**', artifact: 'config-files', category: 'config' },

  // Test fixtures
  { pattern: '**/fixtures/**', artifact: 'test-fixtures', category: 'test_fixture' },
  { pattern: '**/__mocks__/**', artifact: 'test-mocks', category: 'test_fixture' },
  { pattern: 'tests/acceptance/**', artifact: 'acceptance-tests', category: 'test_fixture' },

  // Documentation
  { pattern: 'docs/**', artifact: 'documentation', category: 'documentation' },
  { pattern: '*.md', artifact: 'root-docs', category: 'documentation' },
];

/**
 * Map a file path to the artifacts it belongs to.
 */
export function mapPathToArtifacts(
  filePath: string,
  customMappings?: ArtifactMapping[],
): ArtifactMapping[] {
  const mappings = [...BUILTIN_MAPPINGS, ...(customMappings ?? [])];
  return mappings.filter((m) => pathMatches(filePath, m.pattern));
}

/**
 * Detect artifact-level conflicts between multiple slices.
 *
 * Algorithm:
 * 1. Map each slice's write-set to artifacts
 * 2. Find slices that share the same artifact
 * 3. Assign severity based on artifact category
 * 4. Return all conflicts sorted by severity (most severe first)
 *
 * @param slices - Array of [sliceId, writes[]] tuples
 * @param customMappings - Optional custom artifact mappings
 * @returns Array of artifact conflicts
 */
export function detectArtifactConflicts(
  slices: Array<[string, string[]]>,
  customMappings?: ArtifactMapping[],
): ArtifactConflict[] {
  const sliceArtifacts = new Map<string, Map<string, ArtifactMapping>>();

  // Build artifact map per slice
  for (const [sliceId, writes] of slices) {
    const artifactMap = new Map<string, ArtifactMapping>();
    for (const writePath of writes) {
      const mappings = mapPathToArtifacts(writePath, customMappings);
      for (const m of mappings) {
        if (!artifactMap.has(m.artifact)) {
          artifactMap.set(m.artifact, m);
        }
      }
    }
    sliceArtifacts.set(sliceId, artifactMap);
  }

  // Detect conflicts
  const conflicts: ArtifactConflict[] = [];
  const sliceIds = Array.from(sliceArtifacts.keys());

  for (let i = 0; i < sliceIds.length; i++) {
    for (let j = i + 1; j < sliceIds.length; j++) {
      const a = sliceIds[i];
      const b = sliceIds[j];
      // `sliceIds` 来自 `sliceArtifacts.keys()`，所以这两个键必然存在 ——
      // 但「必然」不该由 `!` 承担（断言一失效就是运行时崩）。
      // 显式守卫：拿不到就跳过这一对（退化成「不报冲突」，不崩）。
      const artifactsA = sliceArtifacts.get(a);
      const artifactsB = sliceArtifacts.get(b);
      if (!artifactsA || !artifactsB) continue;

      for (const [artifactName, mappingA] of artifactsA) {
        const mappingB = artifactsB.get(artifactName);
        if (!mappingB) continue;

        const severity = severityForCategory(mappingA.category);
        conflicts.push({
          sliceA: a,
          sliceB: b,
          artifact: artifactName,
          category: mappingA.category,
          severity,
          description: `Both "${a}" and "${b}" touch "${artifactName}" (${mappingA.category})`,
        });
      }
    }
  }

  // Sort: error first, then warning, then info; within same severity alphabetically
  const severityRank: Record<ConflictSeverity, number> = {
    error: 0,
    warning: 1,
    info: 2,
  };

  conflicts.sort((a, b) => {
    const rankDiff = severityRank[a.severity] - severityRank[b.severity];
    if (rankDiff !== 0) return rankDiff;
    return a.description.localeCompare(b.description);
  });

  return conflicts;
}

/**
 * 工件类别的严重度 —— **全代码库一份**（ADR-157 §3.2）。
 *
 * 原本是模块私有的；ADR-157 要让**阶段划分、准入、合并计划三处**
 * 用同一份分级真源，所以这里导出。
 *
 * 为什么分级重要（ADR-157 §3.2）：
 * - `error`（`type_definition` / `api_contract`）→ **准入期硬拦** ——
 *   两片同时改类型定义或 API 契约，合出来的东西自相矛盾，git 也救不了；
 * - `warning`（`schema` / `config`）→ 放行，**合并期实测**兜底；
 * - `info`（`test_fixture` / `documentation`）→ 放行，合并期实测兜底。
 *
 * C3: 纯查表，确定性。
 */
export function severityForCategory(category: ArtifactCategory): ConflictSeverity {
  switch (category) {
    case 'type_definition':
    case 'api_contract':
      return 'error';
    case 'schema':
    case 'config':
      return 'warning';
    case 'test_fixture':
    case 'documentation':
      return 'info';
  }
}

/**
 * 这个工件类别该不该在**准入期硬拦**（ADR-157 §3.2）。
 *
 * 判据 = 工件类别的严重度是 `error` ——
 * 即「两片同时改这份东西，合出来的结果一定是坏的」。
 */
export function categoryBlocksParallel(category: ArtifactCategory): boolean {
  return severityForCategory(category) === 'error';
}

/**
 * 这个路径是不是「契约类」（ADR-157 §3.2 的硬拦判据）。
 *
 * 判据 = 落在 `type_definition` 或 `api_contract` 类别的工件映射里。
 * 真源是 {@link BUILTIN_MAPPINGS} —— 不另抄一份路径表（ADR-116 的同一纪律）。
 *
 * ⚠️ **按路径形态判，不按语义**：`src/core/types.ts` 算，
 * `src/core/engine.hpp` 不算（哪怕它在语义上同样是公共契约）。
 * 这是有意的保守偏差（见 ADR-157 §3.2 的说明）：
 * 语义判断要调模型（违反 C3），路径形态是确定性可判的。
 *
 * ⚠️ **目录 / glob 形态不算**：`src/core/` 不算 ——
 * 它可能包含契约文件，但也可能不包含；把它算成契约类会让
 * **每个目录**都变成契约路径（「types.ts 在任何目录下都『可能』命中」），
 * 于是硬拦面扩大到几乎所有路径 —— 那等于没收窄（ADR-157 §3.2 的收窄就没意义了）。
 *
 * 目录与具体契约文件的碰撞由 {@link contractPathsOverlap} 判 ——
 * 那是**成对**判定（目录 `src/core/` 与文件 `src/core/types.ts` 确实撞），
 * 而不是把单个路径归类。
 *
 * C3: 纯查表 + glob 匹配，确定性。
 */
export function isContractPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/').trim();
  if (!normalized) return false;

  const contractMappings = BUILTIN_MAPPINGS.filter(
    (m) => m.category === 'type_definition' || m.category === 'api_contract',
  );

  return contractMappings.some((m) => pathMatches(normalized, m.pattern));
}

/**
 * 两个写集路径的交集里**是否可能有契约文件**（ADR-157 §3.2 的硬拦判据）。
 *
 * 这是**成对**判定 —— 比「两个路径各自是不是契约类」更准：
 *
 * - `src/core/` × `src/core/types.ts` → **挡路**
 *   （目录形态的写集确实覆盖了那份契约文件）
 * - `docs/` × `docs/readme.md` → 不挡路
 *   （`docs/` 里没有契约文件 —— 契约 glob 的文件名是 types.ts / *.d.ts …）
 * - `src/**` × `src/core/types.ts` → **挡路**
 * - `src/core/types.ts` × `src/core/engine.hpp` → 不挡路
 *   （一个碰契约、一个不碰 —— 合出来的契约没被改坏）
 *
 * 判据 = **交集里存在一个既是契约文件、又落在两边的路径**。
 * 具体做法：对每条契约 glob，取一个代表性文件名，
 * 拼出「同时落在 a 与 b 里」的那个路径，看它是否命中契约 glob。
 *
 * ⚠️ **这是「可能」不是「必然」** —— 方向是**多拦**：
 * 宁可多拦（并行度少一点），不可漏拦（契约被改坏）。
 *
 * C3: 纯查表 + glob 匹配，确定性。
 */
export function contractPathsOverlap(a: string, b: string): boolean {
  const contractMappings = BUILTIN_MAPPINGS.filter(
    (m) => m.category === 'type_definition' || m.category === 'api_contract',
  );

  // 交集里**最具体**的那个路径 ——
  // 两边都是目录形态时取更长的那个（更具体的那个必然落在短的那个里）。
  //
  // 为什么只取一个候选而不是枚举所有可能文件：
  // 交集里的文件**具体路径**就是它 —— 目录 `src/core/` 与文件 `src/core/types.ts`
  // 的交集就是 `src/core/types.ts` 本身。
  // 编造别的候选（`src/core/types.ts` 之外的）会凭空扩大交集 ——
  // 那正是「`src/cli/` × `src/cli/main.ts` 也算撞契约」这种误判的来源。
  const candidate = mostSpecificOverlap(a, b);
  if (!candidate) return false;

  return contractMappings.some((m) => pathMatches(candidate, m.pattern));
}

/**
 * 两个写集路径的交集里**最具体**的那个具体路径。
 *
 * 例子：
 * - `src/core/` × `src/core/types.ts` → `src/core/types.ts`
 * - `src/core/types.ts` × `src/core/types.ts` → `src/core/types.ts`
 * - `src/core/` × `src/core/engine.hpp` → `src/core/engine.hpp`
 * - `src/**` × `src/core/types.ts` → `src/core/types.ts`
 * - `src/a/**` × `src/b/**` → null（交集为空）
 *
 * 判据：先看一方是不是另一方的前缀。
 * - 一方是另一方的前缀 → 取**更具体**的那个；
 * - 都不是 → 交集是两个 glob 的公共前缀（若有），否则 null。
 *
 * C3: 纯字符串判定，确定性。
 */
function mostSpecificOverlap(a: string, b: string): string | null {
  const pa = a.replace(/\\/g, '/').trim();
  const pb = b.replace(/\\/g, '/').trim();
  if (!pa || !pb) return null;

  // 一方覆盖另一方 → 取更具体的那个
  if (pathCoveredBy(pa, pb)) return pa;
  if (pathCoveredBy(pb, pa)) return pb;

  // 两边都是 glob → 取公共前缀（若有）
  if (pa.includes('*') && pb.includes('*')) {
    const headA = pa.slice(0, pa.indexOf('*'));
    const headB = pb.slice(0, pb.indexOf('*'));
    const common = headA.startsWith(headB) ? headB : headB.startsWith(headA) ? headA : null;
    if (!common) return null;
    // 公共前缀本身不是文件 —— 除非它本身不含 glob 且是完整路径
    return common.includes('*') ? null : common;
  }

  return null;
}

/**
 * 某个具体路径是否被写集条目覆盖。
 *
 * 与 {@link pathMatches} 的区别：这里还认**目录形态** ——
 * `src/core/` 覆盖 `src/core/types.ts`。
 */
function pathCoveredBy(filePath: string, writePath: string): boolean {
  const target = filePath.replace(/\\/g, '/').trim();
  const pattern = writePath.replace(/\\/g, '/').trim();
  if (!target || !pattern) return false;

  if (pattern.includes('*')) return pathMatches(target, pattern);

  if (pattern.endsWith('/')) return target.startsWith(pattern);

  // 裸目录（前缀形态）：`src/core` 覆盖 `src/core/x.ts`
  return target === pattern || target.startsWith(`${pattern}/`);
}
