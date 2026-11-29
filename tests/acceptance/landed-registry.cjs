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
     */
    isExempt(p) {
      if (always.has(p)) return true;
      if (exists.has(p) && fs.existsSync(path.join(root, p))) return true;
      return prefixes.some((pre) => p.startsWith(pre));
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

module.exports = { exemptFor, ownersOf, allPaths, REGISTRY_PATH, ROOT };
