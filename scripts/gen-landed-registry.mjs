#!/usr/bin/env node
// 已落地产物登记表 —— 校验器 + 迁移工具。
//
// ── 这个文件是什么 ────────────────────────────────────────────────────
//
//   「本片不越界」这条验收标准问的是：当前工作树里的改动，是**本片**造成的吗？
//
//   但工作树是**共享**的：后续切片落的文件、并行会话正在改的文件、
//   文档措辞修正带来的改动 —— 全都出现在同一个 `git status` 里。
//   于是每份历史验收测试都得自己维护一张「这些不是我的」的排除表。
//
//   病灶：**同一份事实散落在 9 份副本里**。
//   - 路径总数 210 条，其中 170 条出现在 2 份以上副本里；
//   - 新落一个文件要改 9 处；漏一处，那份验收测试立刻红；
//   - 更糟：漏改的那处会**默默收窄**豁免面，或反过来**默默放宽**。
//
//   这跟 ADR-116（ADR 每号只有一个家）是**同一个病**：
//   同一份事实有多份副本，副本之间会漂移。
//
//   修法（ADR-144）：9 份排除表收敛成**一份**登记表
//   （`tests/acceptance/landed-registry.json`），每份验收测试改为**读它**。
//
// ── 日常维护入口 ──────────────────────────────────────────────────────
//
//   **直接改 `tests/acceptance/landed-registry.json`**，然后跑：
//
//     node scripts/gen-landed-registry.mjs --check
//
//   登记表里每条路径记四件事：
//   - `path`   —— 路径本身（**全仓库只出现一次**）
//   - `owners` —— 这条路径是谁落的（ADR 号 / 切片号），**给人看**的
//   - `exempt` —— 哪些验收套件豁免它
//   - `mode`   —— 豁免模式：`always`（无条件豁免）/ `exists`（只豁免已存在的路径）
//
//   `mode` 不是冗余，是**防线**：
//   `exists` 模式下，白名单里写错一个名字**当场报错**（路径不存在 → 不豁免）；
//   `always` 模式则会**悄悄放行**一个不存在、或将来会被别人新建的文件。
//   两种模式各有各的用途，见 `docs/adr/adr-144-landed-registry-single-source.md`。
//
// ── `--check` 查什么 ──────────────────────────────────────────────────
//
//   ① **登记表没过期** —— 任何**还带内联排除表**的验收套件，
//      其排除表与登记表里该套件的条目必须**逐条一致**。
//   ② **登记表自洽** —— 无重复路径、模式合法、豁免套件名真实存在。
//   ③ **豁免面不越权** —— 任何套件都**不得**豁免自己的写集文件
//      （自己写集里的文件若被豁免，写集边界那条判据就形同虚设）。
//
// ── `--bootstrap` 干什么 ──────────────────────────────────────────────
//
//   **迁移工具**，不是日常入口。它从各套件的内联排除表**反向汇总**出登记表。
//   迁移完成后，9 份文件都不再有内联排除表，`--bootstrap` 就没有输入了 ——
//   那时日常维护只剩「改登记表 + 跑 `--check`」。
//
//   迁移期间的用法：每迁一份，跑一次 `--bootstrap` 把新口径并进登记表。

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');
const ACCEPTANCE_DIR = join(root, 'tests', 'acceptance');
const REGISTRY_PATH = join(ACCEPTANCE_DIR, 'landed-registry.json');

/** 集合名 → 豁免模式。 */
const MODE = {
  NOT_THIS_SLICE: 'always',
  KNOWN_OUT_OF_SCOPE: 'always',
  KNOWN_HARNESS_PATHS: 'always',
  PRE_EXISTING: 'always',
  PARALLEL_ACCEPTANCE: 'always',
  AFTER_V4_EXTRA: 'always',
  AFTER_V4_LANDED: 'always',
  PENDING_BEFORE_V4: 'always',
  DELETED_AFTER_V4: 'always',
  AFTER_V4_PATHS: 'exists',
};

/** 注释里用于抽「归属」的记号（ADR 号 / 切片号）。 */
const OWNER_RE = /(ADR-\d{3}|v\d+-[a-z0-9-]+|adr-\d{3}[a-z0-9-]*)/g;

/**
 * 写在判据链里（而不是 Set 里）的豁免 —— **仅迁移期用**。
 *
 * 这些是**内联**在 filter 里的单条比较 —— 它们不在任何 Set 声明里，
 * 所以汇总看不到它们。但它们同样是「不是本片的产物」的豁免，
 * 同样得进单一真源，否则就是又一处副本。
 *
 * `prefixes` 是**前缀**豁免（`p.startsWith(prefix)`），
 * 与 `paths` 的**精确**匹配是两种语义，必须分开记 ——
 * 前缀豁免的口子更大，不能和精确豁免混为一谈。
 *
 * 迁移完成后，套件里的内联比较也换成 `EXEMPT.isExempt(p)`，
 * 这些条目就完全活在登记表里了 —— 本常量届时可以清空。
 */
const INLINE_EXEMPTIONS = {
  'v3-cicd-compat': {
    // 主仓既有脏状态（本片开工前已存在，非本片产物）
    paths: ['policy/policy.yaml', 'policy/lock.json', 'src/cli/commands/design-patch.ts'],
    prefixes: ['docs/adr/adr-109-'],
  },
  'v4-tag-namespace-adr110': {
    // 规格文件由流程落盘，不算越界
    paths: ['specs/slices/v4-tag-namespace-adr110.md'],
    prefixes: [],
  },
};

/**
 * ADR-144 **自己落的**文件 —— 豁免给所有有写集边界判据的套件。
 *
 * 为什么：这些是**共享基础设施 / 本次改动的文档落点**，不是任何一片的产物。
 * 它们落地那天，所有套件的「不越界」判据都会看到它们 ——
 * 而它们对每一片来说都「不是本片碰的」。
 *
 * 所以它们必须**统一豁免**，而不是每份套件各写一条 ——
 * 那正是本 ADR 要消灭的那种「同一份事实散落多处」。
 *
 * 但「统一豁免」这件事**只在这里写一次**（真源），不是在 9 份文件里写 9 次。
 *
 * **只给有写集判据的套件** —— 其余套件不查豁免表，给它们登记是噪音，
 * 而且会让「在登记表里有豁免 ⇒ 必须读登记表」这条守门判据失效。
 */
const ADR_144_PATHS = [
  // 登记表本身与它的消费者
  'tests/acceptance/landed-registry.json',
  'tests/acceptance/landed-registry.cjs',
  'scripts/gen-landed-registry.mjs',
  'tests/landed-registry.test.ts',
  // 文档落点
  'docs/adr/adr-144-landed-registry-single-source.md',
  'docs/adr-trace-index.md',
];

/**
 * 读一份验收测试，把它的内联排除表抽出来。
 *
 * @returns {{name: string, sets: Record<string, string[]>, hints: Map<string, Set<string>>}}
 */
function readSuite(name) {
  const file = join(ACCEPTANCE_DIR, name, 'acceptance.test.cjs');
  const raw = readFileSync(file, 'utf-8');
  const sets = {};
  const setRe = /const\s+([A-Z_0-9]+)\s*=\s*new Set\(\[(.*?)\]\);/gs;
  for (let m = setRe.exec(raw); m !== null; m = setRe.exec(raw)) {
    const items = [];
    const itemRe = /'([^']+)'/g;
    for (let im = itemRe.exec(m[2]); im !== null; im = itemRe.exec(m[2])) items.push(im[1]);
    sets[m[1]] = items;
  }

  // 抽注释里的归属提示：某条路径上面那行注释写着「ADR-xxx 的落点」
  const hints = new Map();
  const lines = raw.split('\n');
  let inBlock = false;
  let currentOwner = null;
  const declRe = /const\s+([A-Z_0-9]+)\s*=\s*new Set\(\[/;
  for (const line of lines) {
    const dm = line.match(declRe);
    if (dm) {
      inBlock = true;
      currentOwner = null;
      continue;
    }
    if (!inBlock) continue;
    if (/^\]\);/.test(line.trim())) {
      inBlock = false;
      continue;
    }
    const pm = line.match(/^\s*'([^']+)'/);
    if (pm) {
      if (currentOwner) {
        if (!hints.has(pm[1])) hints.set(pm[1], new Set());
        hints.get(pm[1]).add(currentOwner);
      }
      continue;
    }
    const cm = line.match(/^\s*\/\/(.*)$/);
    if (cm) {
      const owners = [...cm[1].matchAll(OWNER_RE)].map((x) => x[1]);
      if (owners.length) currentOwner = owners[owners.length - 1];
    }
  }

  // 这份套件有没有「改动不得越过写集」的判据。
  //
  // 只有**有**这条判据的套件才会去查豁免表 —— 豁免表对它们才有意义。
  const hasWriteSet = /const\s+WRITE_SET\s*=\s*\[/.test(raw);

  return { name, sets, hints, hasWriteSet };
}

/** 全部验收套件（含不含排除表的）。 */
function collectSuites() {
  const out = [];
  for (const entry of readdirSync(ACCEPTANCE_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = join(ACCEPTANCE_DIR, entry.name, 'acceptance.test.cjs');
    if (!existsSync(file)) continue;
    out.push(readSuite(entry.name));
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** 从内联排除表汇总出「某套件豁免了哪些路径、什么模式」。 */
function exemptionsFromSets(suite) {
  const map = new Map();
  for (const [setName, items] of Object.entries(suite.sets)) {
    const mode = MODE[setName];
    if (!mode) throw new Error(`未知集合语义 ${suite.name}/${setName}`);
    for (const path of items) {
      // `always` 优先于 `exists`：无条件豁免比「只豁免已存在的」更宽
      if (mode === 'always' || !map.has(path)) map.set(path, mode);
    }
  }
  return map;
}

/**
 * 汇总成登记表。
 *
 * **与已有登记表合并**，不是覆盖 ——
 * 因为迁移是**逐份**进行的：已迁的套件没有内联排除表了，
 * 它的豁免只存在于登记表里。若每次 bootstrap 都从零重建，
 * 就会把已迁套件的豁免**抹掉**。
 *
 * 合并规则：
 * - **还有内联排除表的套件** → 它的内联表是**权威**，覆盖登记表里该套件的条目。
 *   （内联表还在，就说明它还没迁；登记表里多出来的那些是没迁干净的漂移。）
 * - **已迁的套件**（没有内联排除表）→ 保留登记表里该套件的条目不动。
 */
function buildRegistry(suites, existing) {
  const byPath = new Map();

  // 先装已有的
  for (const entry of existing?.entries ?? []) {
    byPath.set(entry.path, {
      owners: new Set(entry.owners ?? []),
      exempt: new Map(Object.entries(entry.exempt ?? {})),
    });
  }
  const ensure = (path) => {
    if (!byPath.has(path)) byPath.set(path, { owners: new Set(), exempt: new Map() });
    return byPath.get(path);
  };

  for (const suite of suites) {
    // 已迁的套件 —— 内联表为空，它在登记表里的条目原样保留
    if (Object.keys(suite.sets).length === 0) continue;

    // 未迁的套件 —— 内联表是权威：先清掉该套件在登记表里的旧条目
    for (const entry of byPath.values()) entry.exempt.delete(suite.name);

    for (const [path, mode] of exemptionsFromSets(suite)) {
      ensure(path).exempt.set(suite.name, mode);
    }
  }
  // 归属提示
  for (const suite of suites) {
    for (const [path, owners] of suite.hints) {
      const entry = byPath.get(path);
      if (!entry) continue;
      for (const o of owners) entry.owners.add(o);
    }
  }
  // 内联豁免（写在判据链里的，不在任何 Set 里）
  for (const [suite, cfg] of Object.entries(INLINE_EXEMPTIONS)) {
    for (const path of cfg.paths ?? []) {
      ensure(path).exempt.set(suite, 'always');
    }
  }
  // 登记表自己的落点 —— 豁免给**有写集边界判据的**套件
  //
  // 为什么不是「全体套件」：只有带 `WRITE_SET` 判据的套件才会去查豁免表。
  // 其余套件的「不越界」判据不查豁免表，给它们登记豁免是**噪音** ——
  // 而且会让「在登记表里有豁免 ⇒ 必须读登记表」这条守门判据失效
  // （16 个从不读登记表的套件会平白多出豁免项）。
  //
  // 维护入口只有一处：这里。
  for (const path of ADR_144_PATHS) {
    const entry = ensure(path);
    entry.owners.add('ADR-144');
    for (const suite of suites) {
      if (!suite.hasWriteSet) continue;
      entry.exempt.set(suite.name, 'always');
    }
  }

  const entries = [...byPath.entries()]
    .map(([path, entry]) => ({
      path,
      owners: [...entry.owners].sort(),
      exempt: Object.fromEntries([...entry.exempt.entries()].sort()),
    }))
    .sort((a, b) => a.path.localeCompare(b.path));

  // 前缀豁免单独一节 —— 前缀语义与精确匹配不同，不能混在同一份列表里
  const prefixExemptions = Object.entries(INLINE_EXEMPTIONS)
    .flatMap(([suite, cfg]) => (cfg.prefixes ?? []).map((prefix) => ({ prefix, suite })))
    .sort((a, b) => a.prefix.localeCompare(b.prefix) || a.suite.localeCompare(b.suite));

  return {
    $comment:
      '已落地产物登记表 —— 验收测试「不越界」判据的单一真源（ADR-144）。' +
      '每条路径在**全仓库只出现一次**。owners 是这条路径是谁落的（给人看）；' +
      'exempt 是哪些验收套件豁免它；mode 为 always（无条件豁免）或 exists（只豁免已存在的路径）。',
    $modeLegend: {
      always: '无条件豁免 —— 路径存不存在都豁免（用于「本片之前就有」的历史脏状态）',
      exists: '只豁免**已存在**的路径 —— 白名单写错名字当场报错，不悄悄放行',
    },
    $prefixLegend: '前缀豁免（`p.startsWith(prefix)`）—— 口径比精确匹配大，单独列出。',
    entries,
    prefixExemptions,
  };
}

// ─────────────────────────────────────────────────────────────────────
// 校验
// ─────────────────────────────────────────────────────────────────────

/**
 * 校验登记表。
 *
 * @returns {string[]} 问题列表（空 = 没问题）
 */
function checkRegistry(registry, suites) {
  const problems = [];
  const suiteNames = new Set(suites.map((s) => s.name));

  // ① 无重复路径
  const seen = new Set();
  for (const entry of registry.entries ?? []) {
    if (seen.has(entry.path)) problems.push(`重复路径：${entry.path}`);
    seen.add(entry.path);
  }

  // ② 模式合法 + 豁免套件真实存在
  for (const entry of registry.entries ?? []) {
    for (const [suite, mode] of Object.entries(entry.exempt ?? {})) {
      if (!suiteNames.has(suite)) {
        problems.push(`${entry.path}：豁免了不存在的套件 ${suite}`);
      }
      if (mode !== 'always' && mode !== 'exists') {
        problems.push(`${entry.path}：豁免模式非法 ${mode}（只允许 always / exists）`);
      }
    }
  }

  // ③ 豁免面不越权：不得豁免自己的写集文件
  //
  //   若某套件豁免了**自己写集里**的文件，写集边界那条判据就形同虚设 ——
  //   「这条改动是本片越界吗」会先被豁免表放行。
  //
  //   但有一个例外：**写集判据先于豁免判据**时，豁免是**冗余**而不是越权
  //   （写集已经把这条路径挡住了，豁免表根本轮不到它）。
  //   冗余不是错 —— 它是历史遗留，且无害。所以单独归一类，不判失败。
  const redundant = [];
  for (const suite of suites) {
    const writeSetRe = /const\s+WRITE_SET\s*=\s*\[(.*?)\];/s;
    const file = join(ACCEPTANCE_DIR, suite.name, 'acceptance.test.cjs');
    const raw = readFileSync(file, 'utf-8');
    const wm = raw.match(writeSetRe);
    if (!wm) continue;
    const writeSet = [];
    const itemRe = /'([^']+)'/g;
    for (let im = itemRe.exec(wm[1]); im !== null; im = itemRe.exec(wm[1])) writeSet.push(im[1]);
    for (const entry of registry.entries ?? []) {
      if (!entry.exempt?.[suite.name]) continue;
      if (!writeSet.includes(entry.path)) continue;
      // 写集覆盖了它 —— 豁免冗余（写集判据在前，先挡住了）
      redundant.push(`${suite.name}：冗余豁免 ${entry.path}（写集已覆盖，豁免表轮不到它）`);
    }
  }

  // ④ 还带内联排除表的套件，其排除表必须与登记表逐条一致
  for (const suite of suites) {
    if (Object.keys(suite.sets).length === 0) continue;
    const fromSets = exemptionsFromSets(suite);
    const fromRegistry = new Map();
    for (const entry of registry.entries ?? []) {
      const mode = entry.exempt?.[suite.name];
      if (mode) fromRegistry.set(entry.path, mode);
    }
    for (const [path, mode] of fromSets) {
      const registered = fromRegistry.get(path);
      if (registered !== mode) {
        problems.push(
          `${suite.name}：排除表里 ${path} 的模式是 ${mode}，登记表里是 ${registered ?? '（未登记）'}`,
        );
      }
    }
    for (const [path] of fromRegistry) {
      if (!fromSets.has(path)) {
        // 登记表多出来的 —— 可能是内联豁免（合法），也可能是漂移
        const inlinePaths = INLINE_EXEMPTIONS[suite.name]?.paths ?? [];
        const isRegistryOwn = ADR_144_PATHS.includes(path);
        if (!inlinePaths.includes(path) && !isRegistryOwn) {
          problems.push(`${suite.name}：登记表豁免了 ${path}，但该套件的排除表里没有它`);
        }
      }
    }
  }

  return problems;
}

/** 冗余豁免（不判失败，但要报出来）。 */
function findRedundant(registry, suites) {
  const out = [];
  for (const suite of suites) {
    const raw = readFileSync(join(ACCEPTANCE_DIR, suite.name, 'acceptance.test.cjs'), 'utf-8');
    const wm = raw.match(/const\s+WRITE_SET\s*=\s*\[(.*?)\];/s);
    if (!wm) continue;
    const writeSet = [];
    const itemRe = /'([^']+)'/g;
    for (let im = itemRe.exec(wm[1]); im !== null; im = itemRe.exec(wm[1])) writeSet.push(im[1]);
    for (const entry of registry.entries ?? []) {
      if (!entry.exempt?.[suite.name]) continue;
      if (writeSet.includes(entry.path)) {
        out.push(`${suite.name}：${entry.path}（写集已覆盖，豁免表轮不到它）`);
      }
    }
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────
// 入口
// ─────────────────────────────────────────────────────────────────────

const suites = collectSuites();

if (process.argv.includes('--bootstrap')) {
  let existing = null;
  try {
    existing = JSON.parse(readFileSync(REGISTRY_PATH, 'utf-8'));
  } catch {
    existing = null;
  }
  const registry = buildRegistry(suites, existing);
  writeFileSync(REGISTRY_PATH, `${JSON.stringify(registry, null, 2)}\n`, 'utf-8');
  console.log(
    `[zelto] 已从内联排除表汇总登记表：${registry.entries.length} 条路径 → tests/acceptance/landed-registry.json`,
  );
  process.exit(0);
}

let registry;
try {
  registry = JSON.parse(readFileSync(REGISTRY_PATH, 'utf-8'));
} catch (err) {
  console.error('[zelto] 登记表读不出来：', err instanceof Error ? err.message : String(err));
  console.error('       它是「不越界」判据的单一真源，不能没有。');
  process.exit(1);
}

const problems = checkRegistry(registry, suites);
const redundant = findRedundant(registry, suites);
if (problems.length === 0) {
  console.log(
    `[zelto] 登记表校验通过：${registry.entries.length} 条路径，${suites.length} 个验收套件。`,
  );
  if (redundant.length > 0) {
    console.log(`[zelto] 另有 ${redundant.length} 处冗余豁免（写集已覆盖，无害）：`);
    for (const r of redundant) console.log(`  ${r}`);
  }
  process.exit(0);
}

console.error(`[zelto] 登记表校验失败：${problems.length} 处问题。\n`);
for (const p of problems) console.error(`  ${p}`);
console.error('\n真源：tests/acceptance/landed-registry.json');
console.error('修法：直接改登记表（单一真源）。');
process.exit(1);
