// Artifact conflict detection — semantic conflict detection beyond file path overlap
//
// C3: deterministic, no model calls, no network
// C6: core/ only — no adapters/ imports
//
// See docs/adr-012-parallel-coordination.md §3.3

import { findPathWitness, pathInWriteSet, pathMatches } from './paths.js';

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
 * - `docs/` × `docs/readme.md` → 不挡路
 * - `src/**` × `src/core/types.ts` → **挡路**
 * - `src/core/types.ts` × `src/core/engine.hpp` → 不挡路
 * - `src/**` × `src/**` → **挡路**（两片都声称整个 src，交集里可能有契约文件）
 * - `docs/**` × `docs/**` → 不挡路（交集是文档面，无契约文件）
 *
 * 判据 = **三方交集存在**：写集 A ∩ 写集 B ∩ 任一契约 glob 里有具体路径。
 * 由 `findPathWitness` 做段级回溯搜索（取代旧的「mostSpecificOverlap 取
 * 一个代表路径」—— 旧法在双方都是 glob 时判不出交集，如 `src/**`×`src/**`）。
 * 找到见证后还要经 `pathInWriteSet` 复核：见证是逐段拼的构造路径
 * （`*` 被具体段填充），可能只满足契约 glob 而不落在某侧写集的目录形态里；
 * 复核不过就换下一条契约 glob 继续找，全不过才判不挡路。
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

  for (const m of contractMappings) {
    const witness = findPathWitness(a, b, m.pattern);
    if (witness === null) continue;
    // 见证为空数组 = 三方交集存在但不需要任何具体段（都是 `**` 零段形态），
    // 此时交集里能放任意符合契约 glob 的路径 → 挡路。
    if (witness.length === 0) return true;
    const candidate = witness.join('/');
    // 复核构造见证确实落在两侧写集里（目录形态前缀在回溯中被当作可耗尽项），
    // 再确认它命中契约 glob。
    if (
      pathInWriteSet(candidate, [a]) &&
      pathInWriteSet(candidate, [b]) &&
      pathMatches(candidate, m.pattern)
    ) {
      return true;
    }
    // 见证段里含目录形态前缀被补的情形（findPathWitness 耗尽目录形态后
    // 见证只剩后续段）：把两侧前缀拼回去再复核一遍。
    const withPrefix = (p: string): string => {
      const t = p.replace(/\\/g, '/').replace(/\/+$/, '');
      if (!t || t.includes('*')) return candidate;
      return t.endsWith('/') || !t.split('/').pop()?.includes('.')
        ? `${t}/${candidate}`
        : candidate;
    };
    const prefixed = [withPrefix(a), withPrefix(b)];
    // 只在两边确实需要补前缀时尝试，避免凭空扩大交集。
    if (
      prefixed[0] !== candidate &&
      prefixed[1] !== candidate &&
      pathInWriteSet(prefixed[0], [a]) &&
      pathInWriteSet(prefixed[0], [b])
    ) {
      return true;
    }
  }
  return false;
}
