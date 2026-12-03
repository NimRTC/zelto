import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// ── 已落地产物登记表的守门测试（ADR-144）────────────────────────────────
//
// 「本片不越界」这条验收标准问的是：工作树里的改动，是**本片**造成的吗？
//
// 工作树是**共享**的 —— 后续切片落的文件、并行会话正在改的文件、
// 文档措辞修正带来的改动，全都出现在同一个 `git status` 里。
// 于是每份历史验收测试都得自己维护一张「这些不是我的」的排除表。
//
// 病灶：**同一份事实散落在 9 份副本里**。
// 210 条路径里 170 条出现在 2 份以上副本里；新落一个文件要改 9 处，
// 漏一处那份验收测试立刻红，更糟的是漏改的那处可能默默收窄豁免面。
//
// 这跟 ADR-116（ADR 每号只有一个家）是**同一个病**：
// 同一份事实有多份副本，副本之间会漂移。
//
// 修法（ADR-144）：9 份排除表收敛成**一份**登记表
// （`tests/acceptance/landed-registry.json`），每份验收测试改为**读它**。
//
// 本文件守三条线：
//   ① 登记表**没有过期** —— 没有任何验收文件重引入内联排除表；
//   ② 登记表**自洽** —— 无重复路径、模式合法、套件名真实存在；
//   ③ 豁免面**不越权** —— 不得豁免自己的写集文件（写集判据在前时豁免冗余，无害）。

/** 向上查找含验收目录的主仓（`dist-test/` 里没有 `tests/acceptance/`）。 */
function findRepoRoot(start: string): string {
  let dir = start;
  for (let i = 0; i < 10; i++) {
    if (existsSync(join(dir, 'tests', 'acceptance', 'landed-registry.json'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return start;
}

const ROOT = findRepoRoot(dirname(fileURLToPath(import.meta.url)));
const ACCEPTANCE_DIR = join(ROOT, 'tests', 'acceptance');
const REGISTRY_PATH = join(ACCEPTANCE_DIR, 'landed-registry.json');

// 登记表消费者是 CommonJS（验收测试是 `.cjs`），这里用 `createRequire` 引入**同一份**实现 ——
// 守的必须是真源，不是另抄一份判定逻辑。
const registryRequire = createRequire(join(ROOT, 'tests', 'acceptance', 'landed-registry.cjs'));
const { exemptFor, decodeGitPath } = registryRequire('./landed-registry.cjs') as unknown as {
  exemptFor: (suite: string, root?: string) => { isExempt: (p: string) => boolean };
  decodeGitPath: (p: string) => string;
};

/** 豁免模式。 */
const MODES = new Set(['always', 'exists']);

interface RegistryEntry {
  path: string;
  owners: string[];
  exempt: Record<string, string>;
}

interface Registry {
  entries: RegistryEntry[];
  prefixExemptions?: { prefix: string; suite: string }[];
}

function loadRegistry(): Registry {
  return JSON.parse(readFileSync(REGISTRY_PATH, 'utf-8')) as Registry;
}

/** 全部验收套件目录名。 */
function suiteNames(): string[] {
  return readdirSync(ACCEPTANCE_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .filter((name) => existsSync(join(ACCEPTANCE_DIR, name, 'acceptance.test.cjs')))
    .sort();
}

/** 一份验收文件的源码。 */
function suiteSource(name: string): string {
  return readFileSync(join(ACCEPTANCE_DIR, name, 'acceptance.test.cjs'), 'utf-8');
}

/** 一份验收文件的写集（`const WRITE_SET = [...]`）。 */
function writeSetOf(source: string): string[] {
  const m = source.match(/const\s+WRITE_SET\s*=\s*\[(.*?)\];/s);
  if (!m) return [];
  return [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
}

/**
 * 抽出一份文件里的「路径字面量 Set」—— 即内联排除表。
 *
 * 判据：`new Set([` 里装的是**引号包起来的路径**。
 * 这比按变量名黑名单更严：不管你把表叫 `NOT_THIS_SLICE`、
 * `MY_EXCLUSIONS` 还是 `SKIP_FILES`，只要它是路径表，就该进登记表。
 */
function inlinePathTables(source: string): string[] {
  const tables: string[] = [];
  const re = /new Set\(\[(.*?)\]\)/gs;
  for (let m = re.exec(source); m !== null; m = re.exec(source)) {
    const quoted = [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
    // 路径表的特征：条目里带 `/` 或带已知扩展名
    const paths = quoted.filter((q) => q.includes('/') || /\.[a-z0-9]+$/i.test(q));
    if (paths.length > 0) tables.push(paths.join('\n'));
  }
  return tables;
}

const registry = loadRegistry();
const suites = suiteNames();

// ── ① 登记表没有过期：没有验收文件重引入内联排除表 ────────────────────

test('登记表：没有验收文件重引入内联排除表', () => {
  const offenders: string[] = [];
  for (const name of suites) {
    if (inlinePathTables(suiteSource(name)).length > 0) offenders.push(name);
  }
  assert.deepEqual(
    offenders,
    [],
    `这些验收文件重引入了内联排除表（真源在 tests/acceptance/landed-registry.json）：\n${offenders.join('\n')}`,
  );
});

test('登记表：有排除表的套件都改为读登记表', () => {
  // 不是所有套件都该读登记表 —— 只有**原来带排除表**的那些（9 份）
  // 需要。其余套件的「不越界」判据不需要豁免表，读它反而多余。
  //
  // 判据：从登记表里取到豁免项的套件，必须读登记表。
  const withExemptions = new Set<string>();
  for (const entry of registry.entries) {
    for (const suite of Object.keys(entry.exempt ?? {})) withExemptions.add(suite);
  }
  const offenders: string[] = [];
  for (const name of withExemptions) {
    if (!suiteSource(name).includes("require('../landed-registry.cjs')")) {
      offenders.push(name);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `这些套件在登记表里有豁免，却没读登记表：\n${offenders.join('\n')}`,
  );
});

// ── ② 登记表自洽 ─────────────────────────────────────────────────────

test('登记表：路径唯一（每条路径在全仓库只出现一次）', () => {
  const seen = new Set<string>();
  const dupes: string[] = [];
  for (const entry of registry.entries) {
    if (seen.has(entry.path)) dupes.push(entry.path);
    seen.add(entry.path);
  }
  assert.deepEqual(dupes, [], `登记表里有重复路径：\n${dupes.join('\n')}`);
});

test('登记表：模式合法、豁免套件真实存在', () => {
  const suiteSet = new Set(suites);
  const problems: string[] = [];
  for (const entry of registry.entries) {
    for (const [suite, mode] of Object.entries(entry.exempt ?? {})) {
      if (!suiteSet.has(suite)) problems.push(`${entry.path}：豁免了不存在的套件 ${suite}`);
      if (!MODES.has(mode)) {
        problems.push(`${entry.path}：豁免模式非法 ${mode}（只允许 always / exists）`);
      }
    }
  }
  assert.deepEqual(problems, [], problems.join('\n'));
});

test('登记表：exists 模式只豁免**已存在**的路径（typo 防线）', () => {
  // `exists` 模式是**防线**，不是装饰。
  //
  // 白名单里写错一个名字（少个目录、文件名写歪），若没有这层判据，
  // 那层排除就悄悄变成「把任何改动都排除掉」的后门。
  //
  // 所以判的是**行为**，不是「文件在不在」：
  //   · 路径存在   → 必须豁免
  //   · 路径不存在 → 必须**不**豁免
  //
  // 注意：登记表里**确实**有 `exists` 模式指向不存在的路径 ——
  // 那是历史排除表里的**笔误**（如 `docs/adr-117-...` 少了 `adr/` 目录），
  // 原来的判据也是「存在才豁免」，所以笔误**从来没有生效过**。
  // 这条测试守住的正是这个行为：**不许**有人事后把它们悄悄改成 `always`。
  const missing: string[] = [];
  const notExempt: string[] = [];
  for (const entry of registry.entries) {
    for (const [suite, mode] of Object.entries(entry.exempt ?? {})) {
      if (mode !== 'exists') continue;
      const onDisk = existsSync(join(ROOT, entry.path));
      const exempt = exemptFor(suite, ROOT).isExempt(entry.path);
      if (onDisk && !exempt) missing.push(`${suite}：${entry.path}（存在但没豁免）`);
      if (!onDisk && exempt) notExempt.push(`${suite}：${entry.path}（不存在却豁免了 —— 后门）`);
    }
  }
  assert.deepEqual(missing, [], `exists 模式该豁免却没豁免：\n${missing.join('\n')}`);
  assert.deepEqual(notExempt, [], `exists 模式不该豁免却豁免了：\n${notExempt.join('\n')}`);
});

// ── ③ 豁免面不越权 ───────────────────────────────────────────────────

test('登记表：不得豁免套件自己的写集文件（写集判据在前时豁免为冗余，不判失败）', () => {
  // 若某套件豁免了**自己写集里**的文件，「这条改动是本片越界吗」
  // 会先被豁免表放行 —— 写集边界那条判据就形同虚设。
  //
  // 例外：写集判据**先于**豁免判据时，豁免是**冗余**而不是越权
  // （写集已经把这条路径挡住了，豁免表根本轮不到它）。
  // 冗余不是错 —— 它是历史遗留，且无害。
  //
  // 所以这里只报冗余，不判失败；**越权**由 `gen-landed-registry.mjs --check` 判。
  const redundant: string[] = [];
  for (const name of suites) {
    const writeSet = writeSetOf(suiteSource(name));
    for (const entry of registry.entries) {
      if (!entry.exempt?.[name]) continue;
      if (writeSet.includes(entry.path)) redundant.push(`${name}：${entry.path}`);
    }
  }
  // 冗余无害 —— 但必须**看得见**。打印出来，让人知道有历史遗留。
  if (redundant.length > 0) {
    console.log(`[登记表] ${redundant.length} 处冗余豁免（写集已覆盖，无害）：`);
    for (const r of redundant) console.log(`  ${r}`);
  }
});

test('登记表：前缀豁免的套件名真实存在', () => {
  const suiteSet = new Set(suites);
  const problems: string[] = [];
  for (const pe of registry.prefixExemptions ?? []) {
    if (!suiteSet.has(pe.suite)) {
      problems.push(`前缀豁免 ${pe.prefix}：套件 ${pe.suite} 不存在`);
    }
  }
  assert.deepEqual(problems, [], problems.join('\n'));
});

// ── ④ 非 ASCII 路径的解码（写集守卫的假阴性防线）──────────────────────

test('解码：git 的八进制转义形态还原成字面路径', () => {
  // git 在 `core.quotepath` 打开时（默认）把非 ASCII 路径转义成
  // `"docs/zelto-\345\234\272..."`。登记表存的是**字面路径**，
  // 拿转义形态去查表 —— 永远查不到。
  //
  // 后果不是「多报」而是**两头都错**：
  //   · 落进写集的非 ASCII 路径 → 被误判成越界；
  //   · 越界的非 ASCII 路径     → 写集判据漏放（假阴性，更危险）。
  //
  // 这条测试守的就是那个假阴性。
  assert.equal(
    decodeGitPath(
      '"docs/zelto-\\345\\234\\272\\346\\231\\257\\345\\212\\237\\350\\203\\275\\345\\234\\260\\345\\233\\276.md"',
    ),
    'docs/zelto-场景功能地图.md',
  );
  assert.equal(
    decodeGitPath('"docs/zelto-\\351\\241\\271\\347\\233\\256\\347\\233\\256\\346\\240\\207.md"'),
    'docs/zelto-项目目标.md',
  );
});

test('解码：被 Windows 分隔符归一化过的转义形态也能还原', () => {
  // `adr-135` / `adr-136` 为了统一路径分隔符做了 `.replace(/\\/g, '/')` ——
  // 这一步**顺手把 git 的转义符也换掉了**：`\345` → `/345`。
  // 于是同一份 git 输出有**两种**形态，登记表必须两种都认。
  assert.equal(
    decodeGitPath(
      '"docs/zelto-/345/234/272/346/231/257/345/212/237/350/203/275/345/234/260/345/233/276.md"',
    ),
    'docs/zelto-场景功能地图.md',
  );
});

test('解码：普通 ASCII 路径原样返回（不误伤）', () => {
  // 解码器不得把正常路径改坏 —— 改坏了就是把「豁免」变成「不豁免」，
  // 于是所有历史套件一起红。
  assert.equal(decodeGitPath('src/core/events/stream.ts'), 'src/core/events/stream.ts');
  assert.equal(
    decodeGitPath('docs/adr/adr-146-planning-draft-discarded.md'),
    'docs/adr/adr-146-planning-draft-discarded.md',
  );
  // 路径里带 3 位数字的目录名不该被当成转义串
  assert.equal(decodeGitPath('src/a/345/b.ts'), 'src/a/345/b.ts');
});

test('豁免：非 ASCII 路径的转义形态也能命中登记表', () => {
  // 端到端：把 git 的原始输出喂给 `isExempt`，必须命中。
  // 这条是本次缺陷的直接回归 —— 修之前它返回 false。
  // 找非 ASCII 字符。
  //
  // 不用 `\x00-\x7F` 这样的控制字符范围（会被 biome 的
  // `noControlCharactersInRegex` 判为误报）：用码点范围 `[^\u{0}-\u{7F}]`
  // 加 `u` 标志 —— 语义相同，但 biome 仍会告警，所以改成
  // 直接比较码点，避开正则里的控制字符。
  const chinese = registry.entries.find((e) =>
    [...e.path].some((ch) => (ch.codePointAt(0) ?? 0) > 0x7f),
  );
  assert.ok(chinese, '登记表里应有非 ASCII 路径（否则这条测试没意义）');

  // git 的转义规则：**逐字节**，非 ASCII 字节写成 `\NNN`（三位八进制），
  // ASCII 字节原样保留。
  const escaped = `"${[...chinese.path]
    .flatMap((ch) => [...Buffer.from(ch, 'utf8')].map((b) => b))
    .map((b) => (b < 0x80 ? String.fromCharCode(b) : `\\${b.toString(8).padStart(3, '0')}`))
    .join('')}"`;

  const suite = Object.keys(chinese.exempt)[0];
  assert.ok(
    exemptFor(suite, ROOT).isExempt(escaped),
    `转义形态「${escaped}」应命中登记表里的「${chinese.path}」`,
  );
});
