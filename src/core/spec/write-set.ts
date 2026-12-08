// 写集判定 —— 门禁① 对「写集路径」的确定性检查
//
// C3: 纯文件存在性 + 路径判定，不调模型、不触网
// C6: core/ 内，不依赖 adapters/、不依赖 cli/
//
// 为什么要有这个模块（ADR-042 §3.1）：
//
//   门禁①原来把「写集里的路径在仓库里不存在」直接列为**阻断项**。这条规则
//   对「修改已有文件」的切片成立，对**新建文件**的切片则是死结 ——
//   新文件在 agent 动手之前本来就不存在，于是门禁①永远报同一个问题，
//   agent 永远拿不到「可以跑」的结论。
//
//   真实案例：nimrtc-zelto 的 `v1-exception-handling` 要新建
//   `safety_check.hpp` / `safety_check.cpp`，门禁①连报七次
//   「Write-set paths not found」，切片卡在 draft 一步都走不出去。
//
// 判定分成两路（两者不可混为一谈）：
//
//   - **写集本身有问题** → 阻断：写集要写进**保护域**、或者路径逃出项目根。
//     这是**运行前**就能确定、且一定会出事的问题 —— 拦住它才是门禁①的价值。
//
//     ⚠️ **保护域的清单不在这里**（ZD-069）：真源是
//     `core/policy/engine.ts` 的 `PROTECTED_PATTERNS`，**唯一真源**。
//     本文件通过 `writeSetHitsProtectedDomain()` **派生**判定，
//     不维护第二份枚举 ——
//
//     原来这里手写着「policy/**、.zelto/**、AGENTS.md、.cursor/rules/**」
//     四条，而内核后来往 `PROTECTED_PATTERNS` 里加了 `scripts/**`、
//     `.github/workflows/**`、`package.json`、各种 lock 文件。
//     于是两层判定**漂移**了：准入层放行、运行时 hook 逐条 deny ——
//     切片能冻结、能起 agent，agent 却在第一次写文件时被拒。
//     「准入层本该拦住的那一刀，拦在了 agent 跑完之后。」
//
//     现在判定从 `PROTECTED_PATTERNS` 派生 → **漂移不可能发生**。
//
//   - **写集路径还不存在** → 提示：这是 agent 要**新建**的文件。
//     门禁①不替 agent 判断「该不该建」，只是把清单摆给人看。

import { existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';

import { matchPath, matchPathCaseInsensitive, PROTECTED_PATTERNS } from '../policy/engine.js';

/** 一次写集判定的结果 */
export interface WriteSetCheckResult {
  /** 写集里已经存在的路径（agent 要改的已有文件） */
  existing: string[];
  /** 写集里尚不存在、预期由 agent 新建的路径 */
  toCreate: string[];
  /** glob 写集（写的是一片路径，无法逐个核实） */
  globs: string[];
  /** 阻断项：写集本身有问题 */
  issues: string[];
  /** 提示项：需要人看一眼，但不该拦住 */
  advisories: string[];
  /**
   * 「路径可能写错了」的候选 —— 写集里的路径不存在，
   * 但仓库里**有同名文件在别的目录**。
   *
   * 这不是阻断项（agent 大概率会新建一个同名文件），
   * 但它几乎总是「写集路径写错了」的信号：真实路径多了一层
   * `include/nimrtc/xxx/` 之类的目录段。
   */
  nearMisses: Array<{ path: string; candidates: string[] }>;
}

/** 判定选项 */
export interface WriteSetCheckOptions {
  /** 写集路径列表（相对项目根，或绝对路径） */
  writes: string[];
  /** 项目根目录；缺省用 process.cwd() */
  projectRoot?: string;
}

/** 路径归一化：统一成正斜杠（跨平台比较的前提） */
function toPosix(p: string): string {
  return p.replace(/\\/g, '/');
}

/**
 * 取写集路径里**不含通配符的那一段前缀**。
 *
 * 通配符之前的部分一定是字面路径，而保护域判定需要的是字面部分
 * （`policy/**` 的字面前缀是 `policy/`，落在 `policy/**` 这个保护域里）。
 */
function literalPrefix(pattern: string): string {
  const normalized = toPosix(pattern);
  const wildcardAt = normalized.search(/[*?]/);
  const prefix = wildcardAt === -1 ? normalized : normalized.slice(0, wildcardAt);
  // 截到最后一个目录分隔符之前（`src/modules/x*` → `src/modules/`）
  const lastSlash = prefix.lastIndexOf('/');
  return lastSlash === -1 ? '' : prefix.slice(0, lastSlash + 1);
}

/**
 * 字面路径是否落在保护域里。
 *
 * 保护域是硬约束（C5 / C8），不可被任何策略规则覆盖。
 * 写集要写进保护域 = 这片注定跑不起来（hook 会逐条 deny），
 * 所以在门禁①（agent 还没跑）就该拦下来。
 */
export function writeSetHitsProtectedDomain(pattern: string): boolean {
  const normalized = toPosix(pattern);
  const prefix = literalPrefix(normalized);

  // 字面前缀命中保护域 → 整条写集都命中
  //
  // 用**大小写不敏感**的匹配（ADR-155 决策 1）：这是保护域判定，
  // 收紧方向 —— Windows 上 `SCRIPTS/` 也必须被认出来，
  // 否则写集就能靠大小写绕过「这块不许 agent 碰」。
  if (
    prefix &&
    PROTECTED_PATTERNS.some(
      (p) =>
        matchPathCaseInsensitive(p, prefix) ||
        matchPathCaseInsensitive(p, prefix.replace(/\/$/, '')),
    )
  ) {
    return true;
  }

  // 无通配符的整条路径直接判
  if (!normalized.includes('*') && !normalized.includes('?')) {
    return PROTECTED_PATTERNS.some((p) => matchPathCaseInsensitive(p, normalized));
  }

  // 带通配符且前缀不命中：交给逐文件判定（运行时守卫会兜住）
  return false;
}

/**
 * 路径是否逃出项目根。
 *
 * 与 `core/policy/engine.ts` 的第 2 步（路径逃逸）同义，
 * 但那一步判的是**归一化后**的相对路径；这里判的是**写集声明本身**。
 */
export function writeSetEscapesRoot(pattern: string, projectRoot: string): boolean {
  const normalized = toPosix(pattern);
  if (normalized.startsWith('/') || /^[a-zA-Z]:\//.test(normalized)) {
    // 绝对路径：只要还在项目根之下就算没逃
    const abs = resolve(pattern);
    const rel = relative(resolve(projectRoot), abs);
    return rel.startsWith('..') || isAbsolute(rel);
  }
  const resolved = resolve(projectRoot, pattern);
  const rel = relative(resolve(projectRoot), resolved);
  return rel.startsWith('..') || isAbsolute(rel);
}

/**
 * glob 模式 → 正则 —— **复用 `core/policy/engine.ts` 的 `matchPath`**。
 *
 * ADR-155 决策 3：这份实现曾是**第三份** glob 副本（与 core 的 `matchPath`、
 * hook 的 `matchPath` 并存），且只有它不带 `i` flag —— 于是同一写集在不同层
 * 给出不同结论（`core/pathspec` 放行 `SRC/x.ts`，这里不放行）。
 *
 * 现在只留两份（core + hook，hook 因为要能独立编译不能 import core），
 * 由 `tests/protected-domain-parity.test.ts` 守住一致性。
 *
 * 本文件的三处用法（字面前缀提取、覆盖判定、存在性核实）都改为直接调
 * `matchPath`，语义与之前**完全一致**（已核对：两份实现仅差 `i` flag，
 * 而 `i` 已从共享原语移除）。
 */

/**
 * glob 写集是否命中了至少一个已有文件。
 *
 * 只扫通配符之前的**字面目录前缀**（`src/**` → 扫 `src/`），
 * 所以代价与前缀目录的大小有关，不会全仓库遍历。
 */
function globMatchesSomething(pattern: string, projectRoot: string): boolean {
  const normalized = toPosix(pattern);
  const prefix = literalPrefix(normalized);
  const scanRoot = resolve(projectRoot, prefix || '.');

  if (!existsSync(scanRoot)) return false;

  const stack: string[] = [scanRoot];
  let visited = 0;
  while (stack.length > 0 && visited < 5000) {
    // `pop()` 返回 `string | undefined` —— 显式守卫，不用 `!`。
    const dir = stack.pop();
    if (dir === undefined) break;
    visited++;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = resolve(dir, entry);
      const rel = toPosix(relative(resolve(projectRoot), full));
      if (matchPath(normalized, rel)) return true;
      try {
        if (statSync(full).isDirectory()) stack.push(full);
      } catch {
        /* 读不到就跳过 */
      }
    }
  }
  return false;
}

/**
 * glob 写集是否**实际包含**某个 basename 的文件（ZD-020）。
 *
 * 病灶（实测于 nimrtc-v14 v1-audio-p2）：
 *
 *   写集声明为 `src/modules/opus/**`，规格正文里写「`opus.cpp` 的
 *   `packetise` 需要…」—— 只给了**文件名**，没给完整路径。
 *   D-4 覆盖判据问「`opus.cpp` 在写集里吗」，
 *   而 glob 条目跟裸文件名做**字面比较**必然不相等
 *   → 报「规格提到 opus.cpp，但它不在写集里」→ 冻结被拦。
 *
 *   规格**完全没问题** —— `src/modules/opus/src/opus.cpp` 就在写集覆盖的
 *   目录里。这是典型的**闸门误报**：把一份正确的规格拦下来，
 *   逼人去改规格（AGENTS.md：「遇到不确定时停下来问」）。
 *
 * 判据：glob 覆盖的目录里**确实存在**同名文件，且该文件的完整相对路径
 * 命中 glob → 算覆盖。
 *
 * 为什么不是「无脑 basename 匹配」：
 *   `src/**` 会让任何裸文件名都算覆盖 → D-4 漏报
 *   （该授权的文件被放过，agent 撞写集守卫时才炸）。
 *   所以必须**落到文件级别**核实，不能靠猜。
 *
 * 代价控制：只扫 glob 字面前缀目录，深度与文件量都有限。
 *
 * ── ZD-024：新建文件也必须算覆盖 ──────────────────────────────────────
 *
 * 上面那条判据有个盲区：它要求**同名文件已经存在**。
 * 于是「这一片要新建 `tcp_socket.cpp`」这种规格必然误报：
 *
 *   写集 `src/modules/ice/**`，规格正文写
 *   「`src/modules/ice/src/tcp_socket.hpp` + `tcp_socket.cpp`」——
 *   第二项是**裸文件名**（同行的目录上下文对解析器不可见），
 *   而 `tcp_socket.cpp` 此刻**还不存在**（它是这一片要新建的）
 *   → 同名文件查不到 → 报「不在写集里」→ 冻结被拦。
 *
 *   规格**完全没问题**：`src/modules/ice/**` 明确授权了整棵树的写入，
 *   而 `tcp_socket.cpp` 显然是 `tcp_socket.hpp` 的兄弟文件。
 *   这是闸门误报，且它**系统性地**挡住所有「新建文件」的切片 ——
 *   也就是最需要写集授权的那一类。
 *
 * 修法**不在这一层**，在规格解析层（`scope.ts` 的 `parseMentionedPaths`）：
 * 让裸文件名**带上它所在目录的上下文**再进这里。
 *
 * 为什么不能在这里用「同扩展名兄弟」来放行（试过，否决）：
 *   裸文件名**没有目录信息**，「它是不是 glob 范围内某个文件的兄弟」
 *   只能靠猜。而这个猜测必然漏报：
 *
 *     写集 `src/modules/ice/**`，规格提到 `engine_media.cpp`
 *     → glob 范围内有 `ice.cpp`（同扩展名）→ 猜「是兄弟」→ 放行
 *     → `src/engine/src/engine_media.cpp` **根本没被授权**，却没报。
 *
 *   漏报比误报更糟：未授权的文件被放过，agent 撞写集守卫时才炸。
 *   所以这一路只能走「**有确切证据**」的判定 —— 而裸文件名给不出证据。
 *
 *   证据在**规格的行内上下文**里：「`a/b/x.hpp` + `x.cpp`」里的
 *   `x.cpp` 目录是 `a/b/`。那是确定的信息，不是猜。
 */
function globCoversBasename(pattern: string, base: string, projectRoot: string): boolean {
  if (!base) return false;
  const normalized = toPosix(pattern);
  const prefix = literalPrefix(normalized);
  const scanRoot = resolve(projectRoot, prefix || '.');
  if (!existsSync(scanRoot)) return false;

  const skipDirs = new Set(['.git', 'node_modules', '.zelto']);

  const stack: string[] = [scanRoot];
  let visited = 0;
  while (stack.length > 0 && visited < 5000) {
    // `pop()` 返回 `string | undefined` —— 显式守卫，不用 `!`。
    const dir = stack.pop();
    if (dir === undefined) break;
    visited++;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = resolve(dir, entry);
      const rel = toPosix(relative(resolve(projectRoot), full));
      let isDir = false;
      try {
        isDir = statSync(full).isDirectory();
      } catch {
        continue;
      }
      if (isDir) {
        if (skipDirs.has(entry)) continue;
        stack.push(full);
        continue;
      }
      if (entry === base && matchPath(normalized, rel)) return true;
    }
  }
  return false;
}

/**
 * 在仓库里找「同名文件在别的目录」的候选。
 *
 * 病灶（实测于 nimrtc-zelto v2-input-binder）：
 *
 *   写集写的是 `src/modules/rd_input/ref_frame_binder.hpp`，
 *   仓库里真实的文件在 `src/modules/rd_input/include/nimrtc/rd_input/ref_frame_binder.hpp`。
 *   写集路径「不存在」→ 门禁①只提示「agent 会新建」→ 放行 →
 *   agent 找到真实文件去改 → hook 按写集判定越界 → 拒绝。
 *
 *   也就是说：**写集路径写错 = agent 注定被拒**，但门禁①看不出来。
 *
 * 做法：按**文件名**（不含目录）在仓库里找同名文件。
 * 命中且路径不同 → 报成提示项（不阻断，但要说清「大概你想写的是那个」）。
 *
 * 代价控制：只扫有限深度、跳过常见的忽略目录、总量封顶。
 */
function findSameNameElsewhere(pattern: string, projectRoot: string, limit = 5): string[] {
  const fileName = pattern.slice(pattern.lastIndexOf('/') + 1);
  if (!fileName || fileName.includes('*') || fileName.includes('?')) return [];

  const skipDirs = new Set([
    'node_modules',
    '.git',
    '.zelto',
    'dist',
    'dist-test',
    'build',
    'target',
    '__pycache__',
    'coverage',
    '.cache',
    'out',
    '.claude',
  ]);

  const found: string[] = [];
  const stack: string[] = [resolve(projectRoot)];
  let visited = 0;

  while (stack.length > 0 && visited < 20000 && found.length < limit) {
    // `pop()` 返回 `string | undefined` —— 显式守卫，不用 `!`。
    const dir = stack.pop();
    if (dir === undefined) break;
    visited++;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = resolve(dir, entry);
      const rel = toPosix(relative(resolve(projectRoot), full));
      if (rel === toPosix(pattern)) continue; // 它自己不算「在别处」
      let isDir = false;
      try {
        isDir = statSync(full).isDirectory();
      } catch {
        continue;
      }
      if (isDir) {
        if (skipDirs.has(entry)) continue;
        stack.push(full);
        continue;
      }
      if (entry === fileName) {
        found.push(rel);
        if (found.length >= limit) break;
      }
    }
  }

  return found;
}

/**
 * 判定写集。
 *
 * 返回的 `issues` 是阻断项（写集本身有问题），`advisories` 是提示项
 * （路径还不存在 = agent 要新建的文件）。门禁①把前者计入退出码，后者只打印。
 */
export function evaluateWriteSet(options: WriteSetCheckOptions): WriteSetCheckResult {
  const projectRoot = options.projectRoot ?? process.cwd();
  const existing: string[] = [];
  const toCreate: string[] = [];
  const globs: string[] = [];
  const issues: string[] = [];
  const advisories: string[] = [];
  const nearMisses: WriteSetCheckResult['nearMisses'] = [];

  for (const raw of options.writes) {
    const pattern = raw.trim();
    if (!pattern) continue;

    // ── 保护域：写集要写进 policy/ / .zelto/ / AGENTS.md → 阻断 ──
    //
    // ZD-069 剩余问题：这些提示原本是英文，与项目其它中文提示不一致。
    //
    // 改法：**中文在前、英文短语保留在括号里**。这样：
    //   - 人看到的是中文（与其它提示同一个语言）；
    //   - 英文短语仍然可被 grep、可被既有断言匹配
    //     （`tests/core/spec/write-set.test.ts` 断言的是 `/protected domain/i`）。
    //
    // 不把英文删干净的理由：这些字符串也进事件流与报告，
    // 删掉会让「历史上说过这句话」再也搜不到。
    if (writeSetHitsProtectedDomain(pattern)) {
      issues.push(`写集路径落在保护域内，不允许修改：${pattern}（inside the protected domain）`);
      continue;
    }

    // ── 路径逃逸：写出项目根 → 阻断 ──
    if (writeSetEscapesRoot(pattern, projectRoot)) {
      issues.push(`写集路径逃出了项目根：${pattern}（escapes the project root）`);
      continue;
    }

    // ── glob 写集：写的是一片路径，无法逐个核实 ──
    if (pattern.includes('*') || pattern.includes('?')) {
      globs.push(pattern);
      if (!globMatchesSomething(pattern, projectRoot)) {
        advisories.push(`写集 glob 没有匹配到任何已有文件（将被新建）：${pattern}`);
      }
      continue;
    }

    // ── 具体路径 ──
    if (existsSync(resolve(projectRoot, pattern))) {
      existing.push(pattern);
      continue;
    }

    // 不存在 —— 这是 agent 要**新建**的文件，不是错误。
    toCreate.push(pattern);
    advisories.push(
      `写集路径还不存在（agent 将新建它）：${pattern}（does not exist yet — agent will create it）`,
    );

    // ── 近名文件在别处 → 「路径可能写错了」的提示 ──
    // 见 findSameNameElsewhere 的说明：写集路径写错 = agent 注定被 hook 拒绝。
    const candidates = findSameNameElsewhere(pattern, projectRoot);
    if (candidates.length > 0) {
      nearMisses.push({ path: pattern, candidates });
      advisories.push(
        `写集路径 "${pattern}" 不存在，但别处有同名文件：` +
          `${candidates.join(', ')} —— 写集路径很可能写错了（likely wrong path：agent 在真实路径上会被拒）`,
      );
    }
  }

  return { existing, toCreate, globs, issues, advisories, nearMisses };
}

/**
 * 写集里「agent 应当产出但没产出」的文件。
 *
 * 门禁①（跑之前）不看这个 —— 跑之前这些文件本来就不存在。
 * 这个函数给**跑完之后**的检查用：agent 说做完了，但写集里的文件一个都没动，
 * 那就是没做。
 *
 * @param writes 写集路径列表
 * @param changedPaths agent 实际改动过的路径（相对项目根）
 */
export function findUnproducedWriteSetPaths(writes: string[], changedPaths: string[]): string[] {
  const changed = new Set(changedPaths.map(toPosix));
  const missing: string[] = [];

  for (const raw of writes) {
    const pattern = raw.trim();
    if (!pattern) continue;
    if (pattern.includes('*') || pattern.includes('?')) continue; // glob 不逐个核

    const normalized = toPosix(pattern);
    if (changed.has(normalized)) continue;

    // 目录式写集（`src/foo/`）：目录里有任何改动就算动过
    if (pattern.endsWith('/')) {
      const prefix = normalized;
      if ([...changed].some((c) => c.startsWith(prefix))) continue;
    }

    missing.push(pattern);
  }

  return missing;
}

/**
 * 写集里某个具体路径是否被声明（用于「这个文件是不是本片该产的」判定）。
 *
 * **basename 匹配**（ZD-006）：规格里常常只写文件名不写全路径
 * （「`acceptance.test.cjs` 只读取一个 TURN URI」），
 * 而写集里是完整路径（`tests/acceptance/v1-n5-turn-server/acceptance.test.cjs`）。
 * 精确比较会判成「没覆盖」→ 冻结被拦，而规格**完全没问题**。
 *
 * 判据：写集里存在某个**非 glob** 条目，其 basename 与被提及路径的 basename 相同
 * → 算覆盖。glob 条目（`tests/**`）本来就覆盖一切，不受影响。
 */
export function isInWriteSet(
  filePath: string,
  writes: string[],
  projectRoot: string = process.cwd(),
): boolean {
  const normalized = toPosix(filePath);
  const base = normalized.slice(normalized.lastIndexOf('/') + 1);

  for (const raw of writes) {
    const pattern = toPosix(raw.trim());
    if (!pattern) continue;
    if (pattern.includes('*') || pattern.includes('?')) {
      if (matchPath(pattern, normalized)) return true;

      // ── ZD-069 修法 C：`目录/**` 也要覆盖**目录本身** ──────────────────
      //
      // 病灶（NimRTC R7，2026-12-03）：agent 执行 `mkdir -p
      // tests/acceptance/v1-4x-r7-measurement` 被拒，理由是
      // 「写入目标 tests/acceptance/v1-4x-r7-measurement 不在写集内
      //   （允许：tests/acceptance/v1-4x-r7-measurement/**）」。
      //
      // 写集里明明有那个目录的 `/**`，而 agent 写的是**裸目录名**
      // （没有结尾的 `/**`，也没有具体文件名）——
      // `**` 只匹配**目录下的条目**，不匹配目录本身。
      //
      // 这与 `resolveAcceptance()` **不一致**：验收那边
      // （`existsSync` + `isDirectory()`）会把裸目录当作合法的验收目标。
      // 同一个路径，在**验收解析**里是「目录」语义、在**写集判定**里是
      // 「不匹配」→ agent 还得再问一次「这个目录怎么建」。
      //
      // 修法：**写集条目**形如 `目录/**` 时，额外覆盖**裸目录名**本身。
      //
      // 为什么这不算「放松真判据」：
      //   放行的是「mkdir 这个目录」，**不是**「往这个目录里写文件」。
      //   往里写文件仍然要匹配 `目录/**` → 写集边界没松。
      //   而且这一条只影响**目录**（写集条目以 `/**` 结尾），
      //   不影响任何文件路径。
      if (pattern.endsWith('/**')) {
        // `目录/**` → 目录本身
        const dirPattern = pattern.slice(0, -'/**'.length);
        if (dirPattern && normalized === dirPattern) {
          return true;
        }
      }

      // glob + 裸文件名：核实 glob 覆盖的目录里确实有同名文件（ZD-020）
      //
      // 只对**裸文件名**（不含目录分隔符）做这个回退 ——
      // 带路径的写法走上面的正则判定，语义精确；
      // 裸文件名（「opus.cpp」）本身信息不足，才需要回到文件系统里核实。
      if (!normalized.includes('/') && globCoversBasename(pattern, normalized, projectRoot)) {
        return true;
      }
      continue;
    }
    const dir = pattern.endsWith('/') ? pattern.slice(0, -1) : pattern;
    if (normalized === dir || normalized.startsWith(`${dir}/`)) return true;

    // basename 匹配：规格只写文件名时也算覆盖
    const patternBase = pattern.slice(pattern.lastIndexOf('/') + 1);
    if (patternBase && patternBase === base) return true;
  }
  return false;
}

/**
 * 写集里是否含某个目录前缀（用于「本片是否该动某个目录」的判定）。
 *
 * glob 写集用**字面前缀**判定：`src/modules/demo/**` 的字面前缀是
 * `src/modules/demo/`，所以它覆盖 `src/modules/demo` 这个目录。
 */
export function writeSetCoversDir(writes: string[], dir: string): boolean {
  const target = toPosix(dir).replace(/^\/+|\/+$/g, '');
  return writes.some((raw) => {
    const pattern = toPosix(raw.trim()).replace(/^\/+|\/+$/g, '');
    if (!pattern) return false;
    if (pattern.includes('*') || pattern.includes('?')) {
      const prefix = literalPrefix(pattern).replace(/^\/+|\/+$/g, '');
      if (prefix && (target === prefix || target.startsWith(`${prefix}/`))) return true;
      return matchPath(pattern, target);
    }
    return (
      pattern === target || target.startsWith(`${pattern}/`) || pattern.startsWith(`${target}/`)
    );
  });
}

/** 供诊断用：某个写集路径的绝对位置 */
export function resolveWriteSetPath(pattern: string, projectRoot: string = process.cwd()): string {
  return resolve(projectRoot, pattern);
}

/** 供诊断用：写集路径的目录部分 */
export function writeSetDirname(pattern: string): string {
  return dirname(pattern);
}

/**
 * 写集覆盖判据的结果。
 *
 * D-4：「规格说要改 + 写集不允许改」这个矛盾，应该在**冻结时**暴露，
 * 而不是等到 agent 撞上写集守卫、在链接期才发现。
 */
export interface WriteSetCoverageResult {
  /** 规格提到、但写集覆盖不到的路径 —— 这些是「该写但没被授权」的文件 */
  uncovered: string[];
  /** 写集里有、但规格没提到的路径 —— 通常无害（agent 自选的写集） */
  extra: string[];
}

/**
 * 规格提到的文件是否都被写集覆盖。
 *
 * 判据用「写集是否覆盖该路径」而不是「路径是否字面等于写集条目」——
 * 写集常写成 glob（`src/engine/src/**`）或目录（`src/engine/src/`），
 * 字面比较会把大量实际覆盖的情况误报成未覆盖。
 *
 * @param mentioned 规格里提到的路径（`parseMentionedPaths` 的输出）
 * @param writes 写集路径列表
 */
export function evaluateWriteSetCoverage(
  mentioned: string[],
  writes: string[],
  projectRoot: string = process.cwd(),
): WriteSetCoverageResult {
  const uncovered: string[] = [];
  const extra: string[] = [];

  for (const path of mentioned) {
    if (!isInWriteSet(path, writes, projectRoot)) {
      uncovered.push(path);
    }
  }

  // extra：写集里的具体路径（不含 glob）在规格里没被提到
  const mentionedSet = new Set(mentioned.map(toPosix));
  for (const raw of writes) {
    const pattern = toPosix(raw.trim());
    if (!pattern) continue;
    if (pattern.includes('*') || pattern.includes('?')) continue;
    const normalized = pattern.replace(/\/$/, '');
    if (normalized.endsWith('/')) continue;
    if (mentionedSet.has(normalized)) continue;
    // 写集条目若被规格提到的某个路径前缀覆盖，也不算 extra
    const covered = mentioned.some((p) => normalized.startsWith(`${p}/`));
    if (!covered) extra.push(pattern);
  }

  return { uncovered, extra };
}
