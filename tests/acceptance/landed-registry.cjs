// 已落地产物登记表 —— 消费端。
//
// ── 这是什么 ──────────────────────────────────────────────────────────
//
//   「本片不越界」这条验收标准问的是：当前工作树里的改动，是**本片**造成的吗？
//
//   但工作树是**共享**的。后续切片落的文件、并行会话正在改的文件、
//   文档措辞修正带来的改动 —— 全都出现在同一个 `git status` 里。
//   于是每份历史验收测试都得自己维护一张「这些不是我的」的排除表。
//
//   病灶：**同一份事实散落在 9 份副本里**。
//   路径总数 206 条，其中 170 条出现在 2 份以上副本里。
//   新落一个文件要改 9 处；漏一处，那份验收测试立刻红；
//   更糟的是漏改的那处可能**默默收窄**豁免面、或反过来**默默放宽**。
//
//   这跟 ADR-116（ADR 每号只有一个家）是**同一个病**：一份事实有多份副本，副本会漂移。
//
//   修法（ADR-144）：把 9 份排除表收敛成**一份**登记表
//   （`tests/acceptance/landed-registry.json`），每份验收测试改为**读它**。
//
// ── 怎么用 ────────────────────────────────────────────────────────────
//
//   const { exemptFor } = require('../landed-registry.cjs');
//   const exempt = exemptFor('v3-cicd-compat');
//
//   // exempt.isExempt(path) —— 这条路径是不是「不是我的」
//   // exempt.always.has(path) —— 无条件豁免
//   // exempt.exists.has(path) —— 只豁免已存在的路径
//
// ── 两种豁免模式不是冗余，是防线 ──────────────────────────────────────
//
//   `always`：无条件豁免。用于「本片开工前就在树上的历史脏状态」
//            （`policy/policy.yaml` 之类）—— 它们可能已经被删，
//            「存在才豁免」会让删动作本身被判成越界。
//
//   `exists`：只豁免**已存在**的路径。白名单里写错一个名字，
//            **当场报错**（路径不存在 → 不豁免 → 断言红），
//            而不是悄悄给一个不存在、或将来会被别人新建的文件开后门。
//
//   什么时候用哪个是**判据选择**，不是实现细节 —— 所以登记表里显式记着。

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const REGISTRY_PATH = path.join(__dirname, 'landed-registry.json');

let cached = null;

/** 读登记表（进程内缓存）。 */
function loadRegistry() {
  if (cached) return cached;
  const raw = fs.readFileSync(REGISTRY_PATH, 'utf-8');
  cached = JSON.parse(raw);
  return cached;
}

/**
 * 还原 git porcelain 路径里的引号 / 八进制转义。
 *
 * 为什么需要：git 在 `core.quotepath` 打开时（默认）会把非 ASCII 路径
 * 转义成 `"docs/zelto-\345\234\272..."` 这样的形式。
 * 登记表里存的是**字面路径**（`docs/zelto-场景功能地图.md`），
 * 所以拿转义形态去查表 —— **永远查不到**。
 *
 * 这不是洁癖：查不到意味着**豁免失效**，
 * 而豁免失效的方向取决于写集 —— 落进写集的非 ASCII 路径会被误判成越界，
 * 越界的非 ASCII 路径则会被 `inWriteSet` 漏放。两头都错。
 *
 * 之前只有 4 份验收文件各自抄了一份解码函数，
 * `adr-135` / `adr-136` 抄漏了 —— 于是它们一直在**看不见**中文路径的写集越界。
 * 现在解码收敛到这张表（ADR-144 的单一真源）里，谁用都自动拿到正确行为。
 *
 * ── 为什么分隔符要「两种都认」 ──────────────────────────────────────
 *
 * git 的转义形态用 `\` 作转义符：`docs/zelto-\345\234\272...md`。
 * 但 `adr-135` / `adr-136` 为了把 Windows 路径分隔符统一成 `/`，
 * 做了 `.replace(/\\/g, '/')` —— 这一步**顺手把转义符也换掉了**：
 * `docs/zelto-/345/234/272...md`。
 *
 * 两种形态都得认，否则总有一份验收文件永远匹配不上。
 *
 * 怎么区分「真路径分隔符」与「被换掉的转义符」：
 * git 转义形态里，非 ASCII 字节是**连续**转义的 ——
 * 于是出现「分隔符 + 3 位八进制」**连着来**的串。
 * 真的路径分隔符后面跟 3 位数字再跟一个分隔符，可能性极低。
 * 所以判据是：**存在连续 2 组以上**才认为这是转义形态。
 *
 * 解错了也不会坏事：解出来的候选必须**命中登记表里的某条路径**才生效，
 * 而登记表是白名单 —— 解错等于查不到，等于没豁免（fail closed）。
 *
 * @param {string} p porcelain 路径
 * @returns {string} 字面路径
 */
function decodeGitPath(p) {
  const trimmed = p.replace(/^"|"$/g, '');
  // 连续 2 组以上的「分隔符 + 3 位八进制」才当作转义串。
  if (!/(?:[\\/][0-7]{3}){2,}/.test(trimmed)) return trimmed;
  return trimmed.replace(/(?:[\\/][0-7]{3})+/g, (run) => {
    const bytes = [];
    for (const m of run.matchAll(/[\\/]([0-7]{3})/g)) {
      bytes.push(Number.parseInt(m[1], 8));
    }
    return Buffer.from(bytes).toString('utf8');
  });
}

/**
 * 某个验收套件的豁免视图。
 *
 * @param {string} suite 套件名（验收测试目录名）
 * @param {string} [root] 仓库根 —— 判定「路径是否存在」用
 * @returns {{
 *   always: Set<string>,
 *   exists: Set<string>,
 *   prefixes: string[],
 *   isExempt: (p: string) => boolean,
 * }}
 */
function exemptFor(suite, root = ROOT) {
  const registry = loadRegistry();
  const always = new Set();
  const exists = new Set();
  const prefixes = [];

  for (const entry of registry.entries) {
    const mode = entry.exempt[suite];
    if (!mode) continue;
    if (mode === 'always') always.add(entry.path);
    else exists.add(entry.path);
  }
  for (const pe of registry.prefixExemptions ?? []) {
    if (pe.suite === suite) prefixes.push(pe.prefix);
  }

  return {
    always,
    exists,
    prefixes,
    /**
     * 这条路径是不是「不是本片产物」。
     *
     * `exists` 模式要查文件系统 —— 路径不存在就不豁免，
     * 这样白名单写错名字会**当场报错**而不是悄悄放行。
     *
     * 传入的路径可能是 git 的**转义形态**（含八进制转义与非 ASCII 路径），
     * 所以这里同时用字面形态与解码形态查表 —— 两种形态都查，
     * 免得哪份验收文件忘了解码就静默失效。
     */
    isExempt(p) {
      const candidates = p === decodeGitPath(p) ? [p] : [p, decodeGitPath(p)];
      for (const c of candidates) {
        if (always.has(c)) return true;
        if (exists.has(c) && fs.existsSync(path.join(root, c))) return true;
        if (prefixes.some((pre) => c.startsWith(pre))) return true;
      }
      return false;
    },
  };
}

/**
 * 登记表的**归属者**（这条路径是谁落的）—— 给人看 / 报错用。
 *
 * @param {string} p 路径
 * @returns {string[]}
 */
function ownersOf(p) {
  const registry = loadRegistry();
  const entry = registry.entries.find((e) => e.path === p);
  return entry ? entry.owners : [];
}

/** 登记表里登记的全部路径（校验用）。 */
function allPaths() {
  return loadRegistry().entries.map((e) => e.path);
}

module.exports = { exemptFor, ownersOf, allPaths, decodeGitPath, REGISTRY_PATH, ROOT };
