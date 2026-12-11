// 架构报告 —— 把「设计的模块图」和「实际的 import 图」摆在一起比
//
// 比出来的东西分五类：
// - 依赖指向不存在的模块     —— 设计写错了，或者模块被删了没改设计
// - 声明了但代码里没有       —— 依赖删了、或者压根没实现
// - 代码里有但设计里没写     —— 架构腐化的主要来源
// - 依赖无法用 import 验证   —— 目标模块没有源文件（契约 JSON、规格 md）
// - 实际依赖成环             —— 模块边界已经烂了
//
// ─── 层级模块的处理 ─────────────────────────────────────────────────────
// 设计文档里的模块常常是**层级**的：`src/core` 是组，`src/core/events` 是成员。
// 这时候「`src/core` 声明依赖 `src/core/events`」并不是一条 import 边——
// 那条边在图上叫 `src/core/audit→src/core/events`（谁 import 谁，取决于真实归属）。
// 按字面比对会报一堆假缺失。
//
// 所以判定用**包含关系**（scope containment）：
//   A 覆盖 B ⟺ B 拥有的每个文件都落在 A 的 glob 范围内
// 包含关系从**实际归属结果**算出来，不是从名字猜的。
//
//   声明边 A→B 被满足，当且仅当存在实际边 X→Y，其中
//     X ∈ scope(A)   （A 这一片里的谁 import 的）
//     Y ∈ scope(B)   （import 的是 B，或 B 的成员）
//
// ─── 依赖名的解析 ───────────────────────────────────────────────────────
// 设计里写的依赖名可能是模块名，也可能是路径（`src/core/ports`）。
// 路径先按「该路径下的文件归谁」解析到模块，解析不出来才报未知模块。
// 见 core/arch/resolve.ts。
//
// ─── 层级内部边 vs 跨模块边 ─────────────────────────────────────────────
// scope(A) 与 scope(B) 有交集的边是**内部边**——它只是组与成员的关系，
// 不是跨模块依赖。这类边：
//   - 不算「未声明依赖」（组依赖自己的成员是废话）
//   - 不参与成环判定（组 → 成员 → 组 是层级结构，不是环）
// 只有 scope 互不相交的边才是真正的跨模块依赖。
//
// ─── 跨模块边 vs 跨层边（ADR-151）──────────────────────────────────────
// 跨模块边里还要再分一层：**两端是否在同一「层」**。
//
// 「环」的判据是**跨层成环**，不是图上成环：
//   - 跨模块、**跨层**、且成环 → `cycle`（硬偏离，缺省 deny）
//   - 跨模块、**同层**、互相依赖 → `layer_peer_dependency`（软偏离，永不拦，但可见）
//
// 同一层内的互相引用是「这一层的事」，不构成架构分层违规 ——
// 与 ADR-066（测试引用被测对象）、ADR-138（工具脚本读被操作对象）同源判据：
// **引用某个东西是「这件事的本职」，就不构成架构耦合。**
//
// 层**由人显式声明**（设计正文里的 `**层**` 那一行），不由工具推断 ——
// 推断出来的判据不确定，违反 C3。
// **缺省 = 自成一层** → 存量设计的行为与 ADR-151 之前一字不差。
//
// 这一层**只报告、不拦**（G-4/B）：偏离是给人看的证据，不是判定。
// 要变成硬护栏是 G-4/A，要改 policy 契约，届时单独写 ADR。

import { pathMatches } from '../pathspec/index.js';
import { normalizeModuleSpecs } from './normalize.js';
import { resolveDependencyNames } from './resolve.js';
import type {
  ArchitectureReport,
  Deviation,
  DeviationKind,
  ModuleEdge,
  ModuleSpec,
  ScanResult,
} from './types.js';

/**
 * 不影响「是否一致」结论的偏离类型。
 *
 * ADR-062 §4.4：`empty_module` 也是软偏离 ——
 * 模块声明了但一个文件都没匹配上，这是**设计侧的问题**
 * （文件路径写错了 / 目录还没建），不是代码违反了架构。
 * 硬拦会挡住「设计还没写完」的正常推进。
 *
 * ADR-064：`conditional_dependency` 也是软偏离 ——
 * 这条边只在条件编译下存在。它**仍然是依赖**（开启特性时就在），
 * 所以该声明还得声明；但它不构成「代码违反了架构」——
 * 它只是让人知道「这条边会随构建配置变」。
 */
const SOFT_DEVIATIONS = new Set<DeviationKind>([
  'unverifiable_dependency',
  'empty_module',
  'conditional_dependency',
  // ADR-151：同层互依 —— 不是架构分层违规，**永不拦人**，但必须可见。
  //
  // 它不进 `HARD_DEVIATION_KINDS`，也不进 policy 的 `arch.kind` 枚举 ——
  // 它不是闸门项，「层」是精确的放宽，不是整类环的放开。
  'layer_peer_dependency',
]);

/**
 * 生成架构报告。
 */
export function buildArchitectureReport(
  rawModules: ModuleSpec[],
  scan: ScanResult,
): ArchitectureReport {
  const modules = normalizeModuleSpecs(rawModules);
  const moduleNames = modules.map((m) => m.name);
  const deviations: Deviation[] = [];

  // ─── 包含关系 ──────────────────────────────────────────────────────────
  // scope[a] = a 覆盖到的模块集合（含自己）
  const patternsOf = new Map(modules.map((m) => [m.name, m.filePatterns]));
  const filesOf = new Map(modules.map((m) => [m.name, scan.moduleFiles.get(m.name) ?? []]));
  const scope = new Map<string, Set<string>>();
  for (const a of moduleNames) {
    const covered = new Set<string>([a]);
    const aPatterns = patternsOf.get(a) ?? [];
    for (const b of moduleNames) {
      if (a === b) continue;
      const bFiles = filesOf.get(b) ?? [];
      if (bFiles.length === 0) continue;
      const allInside = bFiles.every((file) =>
        aPatterns.some((pattern) => pathMatches(file, pattern)),
      );
      if (allInside) covered.add(b);
    }
    scope.set(a, covered);
  }

  const scopeOf = (a: string): Set<string> => scope.get(a) ?? new Set([a]);

  /** 两个模块的 scope 是否有交集（有交集 = 同一切片内部，不是跨模块） */
  const sameSlice = (a: string, b: string): boolean => {
    const sa = scopeOf(a);
    for (const member of scopeOf(b)) {
      if (sa.has(member)) return true;
    }
    return false;
  };

  // ─── 层归属（ADR-151）──────────────────────────────────────────────────
  //
  // 「环」的判据是**跨层成环**，不是图上成环。
  //
  // 同一层内的互相引用是「这一层的事」，不构成架构分层违规 ——
  // 与 ADR-066（测试引用被测对象）、ADR-138（工具脚本读被操作对象）同源：
  // **引用某个东西是「这件事的本职」，就不构成架构耦合。**
  //
  // 层**由人显式声明**（设计正文里的 `**层**` 那一行），不由工具推断 ——
  // 理由见 ADR-151 §2.2：推断的阈值没有理论依据，而显式声明把判断交给人、
  // 判断错了可查可改。（注：「推断必然违反 C3」是本段早期版本的错误说法，
  // 已在 ADR-151 §2.2.1 更正 —— 推断可以做到确定性。）
  //
  // **缺省 = 自成一层**：没声明层的模块，层名就是它自己的名字。
  // 于是「不同模块默认不同层」—— 存量设计的行为与 ADR-151 之前**一字不差**。
  const layerOfSpec = new Map(modules.map((m) => [m.name, m.layer]));

  const layerOf = (moduleName: string): string => {
    const declared = layerOfSpec.get(moduleName);
    // 缺省：模块名本身当层名 —— 「自己就是一层」
    return declared ?? `\0self:${moduleName}`;
  };

  /** 两个模块是否在同一层 */
  const sameLayer = (a: string, b: string): boolean => layerOf(a) === layerOf(b);

  // ─── 设计里声明的依赖 ──────────────────────────────────────────────────
  // 依赖名先按「归属」解析（core/arch/resolve.ts）：设计里写路径
  // （`src/core/ports`）时，它指的是某个模块内部的一块。
  // 解析不出来才报「未知模块」。
  const allDeps = [...new Set(modules.flatMap((m) => m.dependencies))];
  const resolved = resolveDependencyNames(allDeps, modules, scan);

  // ADR-065：**vendor 模块是外部边界，不是架构的一部分** ——
  // 「用了第三方库」不是架构耦合，相关偏离一律不报。
  //
  // 具体说：
  //   - A 声明依赖 vendor 模块 → 不报「缺失依赖」（第三方库当然存在）
  //   - 代码里 A 依赖 vendor 模块 → 不报「未声明依赖」（那不是架构耦合）
  const vendorModules = new Set(scan.vendorModules ?? []);

  const declaredPairs: Array<[string, string]> = [];
  for (const mod of modules) {
    // vendor 模块自己的依赖声明不参与比对
    if (vendorModules.has(mod.name)) continue;
    for (const dep of mod.dependencies) {
      const target = resolved.get(dep) ?? dep;
      if (!moduleNames.includes(target)) {
        deviations.push({
          kind: 'unknown_module',
          from: mod.name,
          to: dep,
          detail: `依赖指向的模块 "${dep}" 在设计里不存在`,
          // 设计侧问题：改名 / 漏建模块造成的，没有代码文件可归因。
          evidenceFiles: [],
        });
        continue;
      }
      // 依赖目标是 vendor 模块 → 不是架构耦合，不比对
      if (vendorModules.has(target)) continue;
      declaredPairs.push([mod.name, target]);
    }
  }
  // 解析后可能有重复边（两个依赖名指向同一个模块），去重再比对。
  // 键用 JSON 编码，避免模块名里含分隔符时撞键。
  const uniqueDeclaredPairs = [
    ...new Map(declaredPairs.map((p) => [JSON.stringify(p), p])).values(),
  ];

  // ─── 代码里实际的依赖 ──────────────────────────────────────────────────
  const actualEdges = scan.edges;
  /** 跨模块边：scope 互不相交的那些 */
  const crossEdges = actualEdges.filter((e) => !sameSlice(e.from, e.to));

  /**
   * 跨层边（ADR-151）：跨模块、且两端**不在同一层**。
   *
   * **环只在跨层边上找** —— 同层内的互依不是架构违规。
   *
   * 注意这里**不是**把 `crossEdges` 改掉，而是**另开一条**：
   * `crossEdges` 还要用于「未声明依赖」的判定，那是**模块间**的口径 ——
   * 同层的两个模块互相引用，设计**仍然该声明**（否则照样报 `undeclared_dependency`）。
   * 「放同一层」不等于「豁免依赖声明」。
   */
  const layerEdges = crossEdges.filter((e) => !sameLayer(e.from, e.to));

  /** 同层互依的边（ADR-151）：不是环，但必须可见 */
  const layerPeerEdges = crossEdges.filter((e) => sameLayer(e.from, e.to));

  /** 实际边 X→Y 是否落在声明边 A→B 的覆盖范围内 */
  const covers = (a: string, b: string, edge: ModuleEdge): boolean =>
    scopeOf(a).has(edge.from) && scopeOf(b).has(edge.to);

  // 声明了但代码里没有对应的实际边
  for (const [from, to] of uniqueDeclaredPairs) {
    const hit = actualEdges.some((edge) => covers(from, to, edge));
    if (hit) continue;

    // ADR-066：**来源模块全是测试文件** → 它的依赖不参与架构检查。
    //
    // 测试模块（`tests/`）在依赖图里没有边 —— 因为测试文件不产生边。
    // 它声明的依赖（"tests 依赖 src/core"）在**生产架构**里没有意义：
    // 那说的是测试怎么用生产代码，不是模块之间的耦合。
    //
    // 不跳过的话，每个测试模块的每条声明依赖都会报「缺失依赖」——
    // 假阳性，而且量不小（一个测试模块声明 4 个依赖就是 4 条）。
    const fromProductionFiles = (scan.moduleProductionFiles.get(from) ?? []).length;
    if (fromProductionFiles === 0) continue;

    // 同理：目标模块**全是测试文件** → 这条依赖指向的不是生产架构。
    const toProductionFiles = (scan.moduleProductionFiles.get(to) ?? []).length;
    const toIsTestOnly = toProductionFiles === 0 && (scan.moduleCodeFiles.get(to) ?? []).length > 0;
    if (toIsTestOnly) continue;

    const targetHasCode = (scan.moduleCodeFiles.get(to) ?? []).length > 0;
    // 「目标模块有代码」不等于「这条依赖能用 import 图表达」。
    //
    // 扫描器只认 TS/JS 与 Python。C++ 项目里模块依赖靠 #include，
    // 扫不到；如果目标模块里恰好混着几个扫描器认得的脚本
    // （比如 third_party 里的 googletest Python 测试），
    // 就会被判成 missing_dependency（硬偏离，deny）——
    // 实际上「代码里没有对应的 import」只是扫描器的盲区，
    // 不是架构问题。
    //
    // 判据：目标模块的**代码**里，扫描器**读得懂**的比例够高吗？
    // 比例低 → 这条依赖本来就不可能体现在 import 图里 →
    // 降为 unverifiable_dependency（软偏离，永不拦）。
    //
    // ADR-061：分母是**代码文件数**，不是全部文件数。
    //
    // 原来的分母是 `moduleFiles`（全部文件，含文档/配置/构建脚本）。
    // 一个模块里 80% 的文件是 README 和 CMakeLists.txt 时，
    // 那个比例反映的是「文档多」，不是「代码读不懂」——
    // 用它判断会把「代码读得懂」判成「读不懂」，
    // 于是本该拦的 missing_dependency 被降级成软偏离。
    const codeFiles = (scan.moduleCodeFiles.get(to) ?? []).length;
    const verifiedFiles = (scan.moduleVerifiedFiles.get(to) ?? []).length;
    // 没有代码文件 → 不是「读不懂」，是「没有代码可读」→ 不可验证
    const readableRatio = codeFiles > 0 ? verifiedFiles / codeFiles : 0;
    const scannable = readableRatio >= 0.5;

    deviations.push({
      kind: targetHasCode && scannable ? 'missing_dependency' : 'unverifiable_dependency',
      from,
      to,
      // 缺失 / 不可验证说的是「代码里**没有**对应的 import」——
      // 没有产生它的文件。归因遇空数组判 own（fail closed）。
      evidenceFiles: [],
      detail: describeUnverifiable(
        targetHasCode,
        scannable,
        codeFiles,
        verifiedFiles,
        // 来源模块一个代码文件都没匹配上 → 真正的原因在这里
        (scan.moduleCodeFiles.get(from) ?? []).length,
      ),
    });
  }

  // 代码里有但设计里没写（只看跨模块边：组依赖自己的成员不算偏离）
  for (const edge of crossEdges) {
    const covered = uniqueDeclaredPairs.some(([a, b]) => covers(a, b, edge));
    if (covered) continue;
    deviations.push({
      kind: 'undeclared_dependency',
      from: edge.from,
      to: edge.to,
      detail: `代码里存在这条 import（${edge.files.slice(0, 3).join(', ')}${edge.files.length > 3 ? ' …' : ''}），设计里没声明`,
      evidenceFiles: edge.files,
    });
  }

  // 一个文件被多个模块认领
  for (const file of scan.files) {
    if (file.ambiguousWith.length === 0) continue;
    deviations.push({
      kind: 'ambiguous_module',
      from: file.module ?? '(none)',
      to: file.ambiguousWith.join(', '),
      detail: `文件 "${file.path}" 同时落在多个模块的负责范围里`,
      evidenceFiles: [file.path],
    });
  }

  // 没有模块认领的文件
  for (const path of scan.unmapped) {
    deviations.push({
      kind: 'unmapped_file',
      from: '(none)',
      to: path,
      detail: `文件 "${path}" 不在任何模块的负责范围里`,
      evidenceFiles: [path],
    });
  }

  // ─── 实际依赖里的环（ADR-151）──────────────────────────────────────────
  //
  // 只在**跨层边**上找环：
  //   - 组 → 成员 → 组 是层级结构，不是环（跨模块边已滤掉同 slice 的）
  //   - 同层内的互依是「这一层的事」，不是架构分层违规（ADR-151）
  const cycles = findCycles(layerEdges);
  for (const cycle of cycles) {
    deviations.push({
      kind: 'cycle',
      from: cycle[0],
      to: cycle.join(' → '),
      detail: `实际依赖成环：${cycle.join(' → ')}`,
      // ADR-173：环上的每一跳都是一条真实边，把这些边的文件并起来，
      // 交付门才能判「这个环是不是本版本改出来的」。
      evidenceFiles: cycleEdgeFiles(cycle, layerEdges),
    });
  }

  // ─── 同层互依（ADR-151）────────────────────────────────────────────────
  //
  // **软偏离**：永不拦人，但**必须可见** ——
  // 「不算环」不等于「悄悄放过」（ADR-150 决策三）。
  // 人要能看到「这一处被放过了，理由是这两个模块在同一层」。
  for (const edge of layerPeerEdges) {
    deviations.push({
      kind: 'layer_peer_dependency',
      from: edge.from,
      to: edge.to,
      detail:
        `同层互依：这两个模块同属「${layerOf(edge.from)}」层，` +
        `互相引用是这一层内部的事，不算架构分层违规` +
        `（${edge.files.slice(0, 3).join(', ')}${edge.files.length > 3 ? ' …' : ''}）`,
      evidenceFiles: edge.files,
    });
  }

  // ─── 条件编译产生的依赖（ADR-064）──────────────────────────────────────
  //
  // **条件边仍然是依赖** —— 开启那个特性时它就在，设计该声明就得声明。
  // 所以这里**不报「未声明依赖」**，只提示一句「这条边有条件成分」。
  //
  // 为什么值得单独说：
  //   1. 读者看到一条边时，会默认「所有构建配置下都有这条边」。
  //      条件成分打破了这个默认 —— 换一套构建配置，依赖图就变了。
  //   2. 条件边是**特性开关的痕迹** —— 比如「h264 模块依赖 plugins，
  //      但有一部分只在开了 AMF/DXVA/QSV 时才这样依赖」。
  //
  // 分两种情况说清楚：
  //   - **纯条件**：整条边都来自条件编译 —— 换构建配置这条边会消失
  //   - **混合**：边有无条件来源，也有条件来源 —— 边一直在，但有额外的条件路径
  //
  // **软偏离**：它不违反任何设计约束，只是让人知道真相。
  for (const edge of crossEdges) {
    const hasConditional = (edge.conditionalSources ?? 0) > 0;
    if (!hasConditional) continue;
    const conditions = edge.conditions ?? [];
    const condText = conditions.length > 0 ? conditions.join('、') : '未知条件';

    if (edge.conditionalOnly) {
      deviations.push({
        kind: 'conditional_dependency',
        from: edge.from,
        to: edge.to,
        detail:
          `这条依赖**只在条件编译下存在**（${condText}）—— ` +
          `关闭对应特性时这条边不存在（${edge.files.slice(0, 2).join(', ')}${edge.files.length > 2 ? ' …' : ''}）`,
        evidenceFiles: edge.files,
      });
    } else {
      deviations.push({
        kind: 'conditional_dependency',
        from: edge.from,
        to: edge.to,
        detail:
          `这条依赖有**条件成分**（${condText}）—— ` +
          `依赖本身一直存在，但有 ${edge.conditionalSources} 处来源只在特定构建配置下生效`,
        evidenceFiles: edge.files,
      });
    }
  }

  // ─── 每个模块的概况 ────────────────────────────────────────────────────
  const moduleSummaries = modules.map((mod) => ({
    name: mod.name,
    fileCount: (scan.moduleFiles.get(mod.name) ?? []).length,
    // ADR-061：`codeFileCount` 数**所有**代码文件（不限语言），
    // `verifiedFileCount` 数扫描器读得懂的。
    //
    // 原来只有一个字段，装的是「扫描器读得懂的文件」——
    // 于是 C++ 模块在报告里显示「0 源码」。`.cpp` 就是源码，
    // 只不过扫描器读不懂它的依赖语义。这两件事不能混。
    codeFileCount: (scan.moduleCodeFiles.get(mod.name) ?? []).length,
    verifiedFileCount: (scan.moduleVerifiedFiles.get(mod.name) ?? []).length,
    declaredDeps: [
      ...new Set(
        mod.dependencies.map((d) => resolved.get(d) ?? d).filter((d) => moduleNames.includes(d)),
      ),
    ],
    // 实际依赖只看跨模块边：组依赖自己的成员不算对外依赖
    actualDeps: crossEdges
      .filter((e) => e.from === mod.name)
      .map((e) => e.to)
      .sort(),
    // ADR-065：vendor 模块标出来 —— 它的依赖不算架构耦合
    ...(vendorModules.has(mod.name) ? { isVendor: true } : {}),
  }));

  // ─── 模块声明了但一个文件都没匹配上（ADR-062 §4.4）─────────────────────
  //
  // 真实项目里踩到的：设计声明 `src/dtls`，代码实际在 `src/modules/dtls/`。
  // 于是 `src/dtls` 匹配到 0 个文件，报告里显示「src/dtls  0 个文件」——
  // 看着像个正常的空模块，实际是**设计里的路径写错了**。
  //
  // 不报出来的话，这个错误会一路飘到「依赖无法验证」里，
  // 人看到的是「src/dtls 验不了」，而真相是「src/dtls 根本不存在」。
  for (const mod of modules) {
    // vendor 模块的文件被排除在归属之外 —— 它「0 个文件」是正常的
    if (vendorModules.has(mod.name)) continue;
    const owned = (scan.moduleFiles.get(mod.name) ?? []).length;
    if (owned > 0) continue;
    deviations.push({
      kind: 'empty_module',
      from: mod.name,
      to: mod.name,
      detail: `模块 "${mod.name}" 声明了文件路径，但一个文件都没匹配上（${mod.filePatterns.join('、') || '没有声明路径'}）—— 路径写错了，或目录还不存在`,
      // 设计侧问题（路径写错），没有代码文件可归因。
      evidenceFiles: [],
    });
  }

  return {
    modules: moduleSummaries,
    declaredEdges: declaredPairs.map(([a, b]) => edgeKey(a, b)).sort(),
    actualEdges: crossEdges.map((e) => edgeKey(e.from, e.to)).sort(),
    deviations,
    cycles,
    // ADR-151：同层互依的边单独列出 —— 让人一眼看到「这里有一处被放过了」
    layerPeerDependencies: layerPeerEdges.map((e) => edgeKey(e.from, e.to)).sort(),
    coverage: scan.coverage,
    vendorDirs: scan.vendorDirs ?? [],
    vendorModules: scan.vendorModules ?? [],
    // 「一致」= 没有任何硬偏离。软偏离（无法用 import 验证）不算不一致。
    ok: !deviations.some((d) => !SOFT_DEVIATIONS.has(d.kind)),
  };
}

/**
 * 不可验证时的说明文案。
 *
 * ADR-061：原来只有一句话 ——「目标模块没有源文件（契约 / 规格一类），
 * 无法用 import 验证」。但触发这条的原因有**三种**，排查方向完全不同：
 *
 *   1. 目标模块**根本没有代码** —— 契约/规格一类，确实无从验证
 *   2. 目标模块**有代码，但扫描器读不懂** —— C++ / Go / Rust 项目
 *      （`#include` / `use` 的语义还没实现）
 *   3. 目标模块**有代码，也读得懂**，但读懂的比例低于 0.5
 *
 * 把三种混成一句话，等于让人对着错误的方向排查 ——
 * 看到「没有源文件」会去找「是不是漏写了」，而真相是「语言不支持」。
 *
 * ADR-062 §4.4 补充了第 4 种：**来源模块自己没认领到代码文件**。
 * 真实项目里 `src/log` 的设计路径是 `src/log/*`，
 * 而代码在 `src/log/src/log.cpp` —— 模块只认领到了 CMakeLists.txt。
 * 于是 `src/log → src/core` 的依赖**真实存在**（log.cpp include 了
 * `nimrtc/core/log.hpp`），但因为源文件没被认领，扫不到这条边，
 * 报成了「缺失依赖」—— **诊断指错了地方**。
 */
function describeUnverifiable(
  targetHasCode: boolean,
  scannable: boolean,
  codeFiles: number,
  verifiedFiles: number,
  fromCodeFiles: number,
): string {
  if (targetHasCode && scannable) {
    // 目标模块读得懂，但没找到对应的边 —— 两种原因：
    //   a) 依赖真的不存在（设计说了但代码没做）
    //   b) 来源模块没认领到代码文件（依赖真实存在，但扫不到）
    if (fromCodeFiles === 0) {
      return '来源模块没有匹配到任何代码文件 —— 依赖可能真实存在但扫不到（先查来源模块的文件路径对不对）';
    }
    return '设计声明了依赖，代码里没有对应的 import';
  }
  if (!targetHasCode) {
    return '目标模块没有代码文件（契约 / 规格一类），无法用 import 验证';
  }
  if (verifiedFiles === 0) {
    return `目标模块有 ${codeFiles} 个代码文件，但扫描器读不懂它们（暂只支持 TypeScript / JavaScript 与 Python），无法用 import 验证`;
  }
  return `目标模块的 ${codeFiles} 个代码文件里只有 ${verifiedFiles} 个是扫描器读得懂的，未达到 0.5 的可读比例，无法用 import 验证`;
}

/**
 * 在实际依赖图里找环。
 *
 * DFS 三色标记，返回所有找到的环（按起点字典序，结果确定）。
 */
export function findCycles(edges: ModuleEdge[]): string[][] {
  const adjacency = new Map<string, string[]>();
  for (const edge of edges) {
    const list = adjacency.get(edge.from) ?? [];
    list.push(edge.to);
    adjacency.set(edge.from, list);
  }
  for (const list of adjacency.values()) list.sort();

  const cycles: string[][] = [];
  const seen = new Set<string>();
  const state = new Map<string, number>(); // 0=未访问 1=在栈上 2=已完成
  const stack: string[] = [];

  const visit = (node: string): void => {
    state.set(node, 1);
    stack.push(node);

    for (const next of adjacency.get(node) ?? []) {
      const nextState = state.get(next) ?? 0;
      if (nextState === 0) {
        visit(next);
      } else if (nextState === 1) {
        // 找到环：从栈上 next 的位置截出来
        const start = stack.indexOf(next);
        const cycle = stack.slice(start);
        const key = canonicalCycleKey(cycle);
        if (!seen.has(key)) {
          seen.add(key);
          cycles.push(cycle);
        }
      }
    }

    stack.pop();
    state.set(node, 2);
  };

  for (const node of [...adjacency.keys()].sort()) {
    if ((state.get(node) ?? 0) === 0) visit(node);
  }

  return cycles;
}

/** 环的规范键：把环按最小节点旋转后拼起来，用于去重 */
function canonicalCycleKey(cycle: string[]): string {
  if (cycle.length === 0) return '';
  let minIndex = 0;
  for (let i = 1; i < cycle.length; i++) {
    if (cycle[i] < cycle[minIndex]) minIndex = i;
  }
  const rotated = [...cycle.slice(minIndex), ...cycle.slice(0, minIndex)];
  return rotated.join('→');
}

function edgeKey(from: string, to: string): string {
  return `${from}→${to}`;
}

/**
 * 一个环上**每条跳**（`a → b`）对应的边文件并集（ADR-173）。
 *
 * 环是模块名的序列 `[m0, m1, …, mn-1]`，第 i 跳是 `mi → m(i+1 mod n)`。
 * 同一条 `from→to` 可能有多条边（不同文件产生），全部并进来 ——
 * 归因问的是「这些文件里有没有本版本改过的」，少算一个文件就会误判成 inherited。
 */
function cycleEdgeFiles(cycle: string[], edges: ModuleEdge[]): string[] {
  if (cycle.length === 0) return [];
  const hops = new Set<string>();
  for (let i = 0; i < cycle.length; i++) {
    hops.add(edgeKey(cycle[i], cycle[(i + 1) % cycle.length]));
  }
  const files = new Set<string>();
  for (const edge of edges) {
    if (hops.has(edgeKey(edge.from, edge.to))) {
      for (const file of edge.files) files.add(file);
    }
  }
  return [...files].sort();
}
