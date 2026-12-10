// ADR 与代码的「描述一致性」对账
//
// ── 为什么要有这个 ──────────────────────────────────────────────────────
//
// 2026-11-28/29 实测出的一个真问题：**文档稳定地撒谎**。
//
// 事情经过：
//   ① 上一轮给驾驶舱的可点行加上 `tabindex="0"` + `role="button"`
//      —— 目的是让键盘用户进得去。
//   ② 下一轮实测发现：**`role="button"` 顶掉了 `<tr>` 原生的 `row` 角色**，
//      154 个可点击行全变成「按钮」，表格的行/单元格结构几乎消失
//      （无障碍树实测：`cell` 只剩 15 个）——
//      也就是说，把「键盘用户进不去」换成了「读屏用户没法浏览表格」。
//   ③ 修法改成「第一格里放一个真 `<button>`」，**代码改对了**。
//   ④ **但 ADR-109 与 CHANGELOG 还在描述 ① 那个已被推翻的修法。**
//
// 后果：文档与代码说的不是一回事。后来的维护者照文档读，
// 会以为 `<tr>` 上还挂着 `role="button"` —— 而真相是「那是个坑，别再踩」。
//
// **为什么这不能靠人记着**：漂移不是「有人忘了改」，
// 而是**改了代码但没回头看文档**这一步天然容易漏 ——
// 而且漏了之后**没有任何地方会报错**。
// 文档里的错误陈述读起来跟正确陈述一模一样顺。
//
// ── 这个检查做两件事 ────────────────────────────────────────────────────
//
// **第一件（通用，无需人维护）：ADR 说的文件必须真的存在。**
//
// ADR 的「影响面 / 修改」表格是**逐文件**列出改动的。
// 那些行里写着 `src/...` 路径 —— 路径是**可判定的**：
// 文件要么在树上，要么不在。
// 文档说「新增 `src/adapters/acp/startup-phase.ts`」而文件不在，
// 那就是**文档描述了一个不存在的东西**。
//
// 这一条抓的是「文档说的东西和树上的东西不是一回事」，
// **判据完全来自文件本身，不需要人维护任何清单**。
//
// **第二件（需要人写一句话）：已知是坑的形状必须被记下来。**
//
// 「这是个坑」是人的判断 —— 机器能从代码里看出「`<tr>` 上没有 `role`」，
// 但看不出「**为什么**不能加」。那句话只有人能写，
// 而且写下来才不会失传。
//
// 所以这一件用一张**显式的坑表**（`KNOWN_PITS`）：
// 机器能做的只是「代码里还有这个形状吗」+「文档有没有记这个坑」。

import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { COMMAND_CATALOG } from '../src/cli/commands/catalog.js';

const here = dirname(fileURLToPath(import.meta.url));

function repoRoot(): string {
  let dir = here;
  for (let i = 0; i < 10; i++) {
    try {
      readFileSync(join(dir, 'package.json'));
      return dir;
    } catch {
      dir = dirname(dir);
    }
  }
  throw new Error('找不到仓库根');
}

const ROOT = repoRoot();

function read(...parts: string[]): string {
  return readFileSync(join(ROOT, ...parts), 'utf-8');
}

// ── 坑表 ──────────────────────────────────────────────────────────────────
//
// **这张表必须手写**，而且**手写本身就是这份检查的价值**：
// 机器能从代码里看出「`<tr>` 上没有 `role`」，
// 但看不出「**为什么**不能加」——
// 那句话只有人能写，且写下来才不会失传。
//
// 每个坑记四件事：
//   token   —— 代码里的那个形状（能直接 grep 的片段）
//   where   —— 它一旦出现就会出事的地方
//   reason  —— 为什么它是坑（**这句话必须出现在文档里**）
//   docs    —— 必须提到这个坑的文档
//
// 只列**真源文档**（ADR 本身）—— 派生文档转述时不必带坑表。
interface Pit {
  /** 代码里的形状片段（会被当成字面量 grep） */
  token: string;
  /** 出事的地方 */
  where: string;
  /** 为什么是坑 —— 这句话必须出现在 docs 里 */
  reason: string;
  /** 必须提到这个坑的文档（相对仓库根） */
  docs: string[];
  /** 代码里搜这个形状的范围（相对仓库根） */
  scan: string[];
}

const KNOWN_PITS: Pit[] = [
  {
    token: 'role="button"',
    where: '`<tr>` 上 —— 它会顶掉 `<tr>` 原生的 `row` 角色',
    reason: '顶掉',
    docs: ['docs/adr/adr-109-cockpit-vpn-reach-and-mobile.md'],
    scan: ['src/adapters/web/frontend/app.js', 'src/adapters/web/frontend.ts'],
  },
];

/** 标注词 —— 出现其一即认为「这一段在讲这个坑，不是在描述现状」。 */
const REJECTION_MARKERS = ['已否决', '被否决', '已改掉', '那是错的', '不得', '不许', '别再', '坑'];

// ── ADR 清单 ──────────────────────────────────────────────────────────────
//
// 只收「已落地」的 ADR —— 草案里的 ADR 描述的是**还没发生**的事，
// 拿它跟树对账必然红。
//
// 「已落地」的判据用 ADR 正文里的**状态**行 ——
// 这行是 ADR 自己的真源（`docs/adr-trace-index.md` 也认它）。
const ADR_DIR = 'docs/adr';

function listAdrs(): string[] {
  return readdirSync(join(ROOT, ADR_DIR))
    .filter((f) => f.startsWith('adr-') && f.endsWith('.md'))
    .map((f) => join(ADR_DIR, f));
}

/**
 * ADR 的「状态」行。
 *
 * 格式在仓库里不统一：`**状态**：已采纳（2026-11-25）`、
 * `- 状态：实施（…）`、`**状态**: 已决…` 都见过。
 * 所以只认「行首可有 markdown 列表符 + 粗体可选 + 状态 + 冒号」这个形状。
 */
function statusLine(raw: string): string | null {
  const m = raw.match(/^[-*]?\s*\*{0,2}状态\*{0,2}[:：]\s*(.+)$/m);
  return m ? m[1].trim() : null;
}

/**
 * ADR 是否已落地 —— 状态行写着「已采纳 / 已接受 / 已落地 / 已决 / 已实施 / 已实现」。
 *
 * 为什么把「已接受」「已实现」也算进来（2026-12-03 补）：
 * 这两个词在仓库里**确实表示已落地**（ADR-138 写着「已接受」，ADR-090 写着「已实现」），
 * 但旧判据只认前四个字，于是这 8 份 ADR **从不被扫描** ——
 * 它们声称改过的文件是否存在，**从来没人查过**。
 *
 * 这类「判据漏掉一份文档」的问题最难发现：测试是绿的，绿得毫无意义。
 * 扩大扫描范围只可能**多查出问题**，不会**少查出问题** ——
 * 方向上是安全的（宁可多查，不可漏查）。
 */
function isLanded(raw: string): boolean {
  const s = statusLine(raw);
  if (!s) return false;
  return /已采纳|已接受|已落地|已决|已实施|已实现|实施|落地/.test(s);
}

/**
 * 从 ADR 正文里抽出「声称改过的文件路径」。
 *
 * 判据：markdown 表格行里第一格是反引号包住的路径。
 * 只认 `src/` / `tests/` / `scripts/` / `contracts/` / `policy/` 前缀 ——
 * 其它前缀（`docs/`）在 ADR 里常指「引用的文档」而不是「改过的文件」。
 *
 * **一格里可能有多个路径** —— 写法有两种：
 *   `src/a.ts` / `src/b.ts`     （反引号各自包住，中间用斜杠连）
 *   `src/a.ts` `src/b.ts`       （各自反引号包住）
 * 两种都要认出来，所以按**反引号片段**切，而不是按整格切。
 *
 * ── 一条重要的排除规则 ──────────────────────────────────────────────────
 *
 * 有些 ADR 讨论的是**别的项目**（nimrtc 等）——
 * 那些表格里的 `src/core` / `src/modules` 是**那个项目的**路径，
 * 不是 zelto 的。zelto 自己的 `src/` 底下没有 `core/`（zelto 的核心叫
 * `core/`，但 `src/core` 是另一个项目的）… 这里用一条更硬的判据：
 *
 * **只认「第一格**整个**就是一个路径」的行** —— 也就是「变更清单」表。
 * 那种表的第一格里不会有 `→`（依赖边）也不会有 `/` 分隔多个路径
 * （多路径写法在 zelto 的 ADR 里是 `` `a.ts` / `b.ts` ``，会被反引号切开）。
 *
 * 于是排除规则变成：**路径里不许含 `→`**（那是依赖边的记法，
 * 表示「A 依赖 B」，两边都是别的项目的东西）。
 */
function claimedFiles(raw: string): string[] {
  const out = new Set<string>();
  for (const line of raw.split('\n')) {
    if (!line.trim().startsWith('|')) continue;
    const cells = line.split('|');
    if (cells.length < 2) continue;
    const first = cells[1].trim();
    // 依赖边（`A → B`）—— 两边都是**别的项目**的路径，不是 zelto 的文件。
    if (first.includes('→')) continue;
    for (const m of first.matchAll(/`([^`]+)`/g)) {
      const p = m[1].trim();
      // 去掉 `（**新增**）` 之类的尾注
      const clean = p.replace(/[（(].*$/, '').trim();
      // Glob / 模板占位不是「声称改过的文件」——目录分级表里的
      // `examples/**`、`src/modules/<本片模块>/**` 描述的是策略口径，
      // 不是具体文件是否存在（ADR-171）。含 `*` 或 `<...>` 一律跳过。
      if (clean.includes('*') || clean.includes('<') || clean.includes('>')) continue;
      if (/^(src|tests|scripts|contracts|policy)\//.test(clean)) {
        out.add(clean);
      }
    }
  }
  return [...out];
}

describe('ADR 与代码的描述一致性', () => {
  describe('通用：ADR 声称改过的文件必须真的存在', () => {
    const adrs = listAdrs().filter((f) => isLanded(read(f)));

    it('至少扫到了几份已落地的 ADR —— 否则这组断言是空的', () => {
      // 防止「判据写坏了导致一条都不扫」这种假绿。
      assert.ok(adrs.length >= 10, `只扫到 ${adrs.length} 份已落地 ADR —— 判据可能坏了`);
    });

    // ── 「讲的是别的项目」的文件要排除 —— 但**只排除那些确属别的项目的** ──
    //
    // 有些 ADR 描述的是**别的仓库**（nimrtc-v14 等）—— ADR-138 表里的
    // `scripts/api_freeze_scan.js` 是**那个项目**的文件，zelto 树里当然没有。
    //
    // ── 判据的方向必须反过来 ────────────────────────────────────────────────
    //
    // **旧判据（方向是反的）**：先问「这条路径在 zelto 的 git 历史里存在过吗」，
    // 不存在就**跳过**。于是「从未存在过」同时是两条路的判据 ——
    //   - 「这确实是别的项目的文件」（该跳过）——
    //   - 「这是**新** ADR 把路径写错了」（该报出来）——
    // 两条路**共用一个判据** ⇒ **旁路**。
    //
    // 为什么这条检查的价值全在「文档声称改过的文件**真的存在**」，
    // 而旧判据给了一个「静默跳过」的口子：
    // 「这条路径在 zelto 的 git 历史里从未存在过」就跳过
    // ⇒ 「新 ADR 把路径写错了」和「这确实是别的项目的文件」共用一个判据。
    // 前者被**静默跳过**，防线出现旁路。
    //
    // **实测（2026-12-04）**：旧判据把 **13 条**路径判成「别的项目」，
    // 其中 **12 条其实是 zelto 自己的文件**（且**全都存在于树上**）——
    // 旧判据把 12 个真文件排除在检查之外，是**覆盖率的净损失**。
    // 真正属于别的项目的只有 **1 条**。
    //
    // 那 12 条被排除的原因（`git log --diff-filter=A` 只看**新增**的文件）：
    //   - 目录形态的路径（`src/core/glossary/`）**永远**不在历史里；
    //   - **修改**出来的文件（`src/core/sched/merge-plan.ts`）也不在。
    //
    // ── 新判据（正面登记）──────────────────────────────────────────────────
    //
    // **默认「报出来」**，只对**正面登记**为「确属别的项目」的路径豁免。
    //
    // 豁免表是**人写的**，每条都要写明**出处**：
    //   - 它属于哪个项目（`project`）——
    //   - 出处那份 ADR（`adr`）—— **那份 ADR 必须真的提到那个项目**，
    //     不许「登记时就写错」。
    //
    // 为什么不用「ADR 提到 nimrtc 就整份排除」：
    // 那会把 42 份 ADR 一次性踢出扫描范围，其中 **10 份**（ADR-067/068/071/
    // 076/110/111/113/137/151 等）声称改过的**全是 zelto 自己的文件** ——
    // 整份排除等于**放弃对这些文件的检查**，是覆盖率的净损失。
    const FOREIGN_PATHS: { path: string; adr: string; project: string }[] = [
      {
        path: 'scripts/api_freeze_scan.js',
        adr: 'docs/adr/adr-138-tooling-scripts-are-not-architecture.md',
        project: 'nimrtc-v14',
      },
    ];

    const foreignPaths = new Set(FOREIGN_PATHS.map((f) => f.path));

    // 豁免表自身的自检 —— 表是「人写的」，所以它自己也会写错。
    // 每条豁免都必须站得住：出处那份 ADR 必须真的提到那个项目。
    it('豁免表每一条都要站得住 —— 出处 ADR 必须真的提到那个项目', () => {
      for (const f of FOREIGN_PATHS) {
        const raw = read(f.adr);
        assert.ok(
          raw.includes(f.project),
          `${f.path} 被登记为「${f.project} 的文件」，但出处 ${f.adr} 里没提到「${f.project}」—— ` +
            `豁免登记错了，或出处 ADR 变了（豁免要跟着改）`,
        );
      }
    });

    // ── 回归：判据不许给「路径写错」开后门（2026-12-04 补）───────────────
    //
    // 病灶：旧判据用「这条路径在 zelto 的 git 历史里从未存在过」当作豁免条件，
    // 于是**新 ADR 把路径写错时也会被静默跳过** ——
    // 「文档 - 代码一致」这条唯一防线出现旁路。
    //
    // 为什么这条测试不能靠「现有 ADR 恰好没写错」来保证：
    // 现有 ADR 全对，只说明**过去**没人写错，不说明**判据**能抓住写错。
    // 判据的旁路要**构造一个写错的路径**来证伪。
    it('判据不许给「拼错的新路径」开后门 —— 从未存在过的路径必须被报出来', () => {
      // 一个从未存在过的路径（真实 typo 形状）
      const typo = 'src/adapters/web/apis.ts';
      assert.ok(
        !existsSync(join(ROOT, typo)),
        `这条测试用的路径必须在树上不存在，否则测不到「跳过」这条旁路：${typo}`,
      );
      assert.ok(
        !foreignPaths.has(typo),
        `这条测试用的路径不能被登记为豁免，否则测不到旁路：${typo}`,
      );

      // 构造一份「声称改过这个路径」的 ADR 文本，走同一套抽取逻辑
      const fakeAdr = [
        '# ADR-999 测试用',
        '',
        '## 状态',
        '已接受',
        '',
        '## 修改',
        '',
        '| 文件 | 改动 |',
        '| --- | --- |',
        `| \`${typo}\` | 新增（不存在的路径） |`,
        '',
      ].join('\n');

      const claimed = claimedFiles(fakeAdr);
      assert.ok(claimed.includes(typo), `抽取逻辑没认出 ${typo} —— 判据可能坏了，测不到旁路`);

      // 核心断言：**未登记**的路径一律算「缺失」，不许被静默跳过
      const missing = claimed.filter((p) => !existsSync(join(ROOT, p)) && !foreignPaths.has(p));
      assert.deepEqual(
        missing,
        [typo],
        `从未存在过且未登记豁免的路径必须被报出来 —— 旧判据会把它静默跳过`,
      );
    });

    for (const adr of adrs) {
      it(`${adr} 声称改过的文件都在树上`, () => {
        const raw = read(adr);
        // 判据方向：**默认「报出来」**，只对**正面登记**为「确属别的项目」
        // 的路径豁免。不再问「git 历史里有没有这条路径」——
        // 那个问法把「从未存在过」同时当成「该跳过」和「该报出来」的判据，
        // 于是「新 ADR 把路径写错了」会被**静默跳过**。
        const missing = claimedFiles(raw).filter(
          (p) => !existsSync(join(ROOT, p)) && !foreignPaths.has(p),
        );
        assert.deepEqual(
          missing,
          [],
          `${adr} 声称改过这些文件，但它们不在树上：${missing.join(', ')} —— ` +
            `文档描述了不存在的东西`,
        );
      });
    }
  });

  describe('坑表：已知是坑的形状必须被文档记下来', () => {
    it('每个坑都必须在文档里留下「为什么是坑」', () => {
      for (const pit of KNOWN_PITS) {
        for (const doc of pit.docs) {
          const raw = read(doc);
          assert.ok(
            raw.includes(pit.reason),
            `${doc} 必须记下这个坑「为什么是坑」（含「${pit.reason}」）—— ` +
              `机器能看出「代码里没有它」，看不出「为什么不能加」`,
          );
        }
      }
    });

    it('每个坑都必须在文档里被明确标成「不是现状」', () => {
      for (const pit of KNOWN_PITS) {
        for (const doc of pit.docs) {
          const raw = read(doc);
          assert.ok(
            REJECTION_MARKERS.some((m) => raw.includes(m)),
            `${doc} 提到了「${pit.token}」但没有把它标成「不是现状」—— ` +
              `读者会以为代码里现在还这样`,
          );
        }
      }
    });

    it('坑的形状不得回到代码里 —— 除非文档记着它为什么是坑', () => {
      for (const pit of KNOWN_PITS) {
        const codeHas = pit.scan.some((f) => read(f).includes(pit.token));
        if (!codeHas) continue;
        for (const doc of pit.docs) {
          const raw = read(doc);
          assert.ok(
            raw.includes(pit.reason),
            `代码里又出现了「${pit.token}」（${pit.where}），` + `但 ${doc} 没说明它为什么是坑`,
          );
        }
      }
    });
  });

  describe('定向：本轮实测出的那次漂移', () => {
    it('ADR-109 提到旧的 `role="button"` 修法时必须就近标出「那是错的，已改掉」', () => {
      // 不要求删掉旧描述 —— 保留它有价值（那是「怎么错错的」记录），
      // 但必须**就近说明它已被推翻**，否则读者会照着它去改代码。
      const doc = read('docs/adr/adr-109-cockpit-vpn-reach-and-mobile.md');
      const staleIdx = doc.indexOf('挂 `tabindex="0"` + `role="button"`');
      if (staleIdx < 0) return; // 文档压根没提，不构成漂移
      const window = doc.slice(Math.max(0, staleIdx - 400), staleIdx + 400);
      assert.ok(
        REJECTION_MARKERS.some((m) => window.includes(m)),
        'ADR-109 提到旧的 `role="button"` 修法时，必须就近标出「那是错的，已改掉」—— ' +
          '否则读者会照着它去改代码',
      );
    });

    it('代码现状：`<tr>` 上不挂 role / tabindex，第一格放真按钮', () => {
      const code = read('src/adapters/web/frontend/app.js');
      assert.match(
        code,
        /if \(r\.onClick && i === 0\) \{/,
        '代码必须在第一格里放真按钮（ADR-109 补齐之三的修法）',
      );
      assert.match(code, /el\('button', 'row-open'\)/, '代码必须造一个真按钮');

      const trBlock = code.slice(code.indexOf("const tr = el('tr');"));
      assert.doesNotMatch(
        trBlock.slice(0, trBlock.indexOf('r.cells.forEach')),
        /setAttribute\('role'|setAttribute\('tabindex'/,
        '`<tr>` 上不得挂 role / tabindex —— 那会毁掉表格语义',
      );
    });
  });
  describe('通用：CLI 命令数量不许与文档漂移', () => {
    // ── 病灶（实测 2026-12-03）────────────────────────────────────────
    //
    //   `src/cli/commands/catalog.ts` 里有 **67** 个命令，
    //   而 5 处文档说的是 **59**：
    //
    //     docs/zelto-场景功能地图.md  「cli/ CLI 命令实现（59 个命令）」
    //     docs/zelto-项目目标.md       「59 个命令的学习成本」（×4 处）
    //
    //   漂了 8 个。
    //
    // ── 为什么这条不能靠人记着 ─────────────────────────────────────────
    //
    //   这跟 ADR-109 那次漂移是**同一个病**：改了代码没回头看文档，
    //   而且漏了之后**没有任何地方会报错** ——
    //   「59 个命令」和「67 个命令」读起来一样顺。
    //
    //   而命令数量是**产品定位的论据**（`docs/zelto-项目目标.md` 用它论证
    //   「交互成本高，要压日常交互密度」）—— 数字错了，那个论断就站不住。
    //
    // ── 判据 ─────────────────────────────────────────────────────────
    //
    //   **真源是 catalog.ts**（`docs/zelto-项目目标.md` 自己写的：
    //   「`src/cli/commands/catalog.ts` 是唯一真源」）。
    //   文档里凡是「N 个命令」这种写法，N 必须等于真源里的条目数。
    //
    //   为什么扫「N 个命令」这个形状而不是逐个点名那 5 处：
    //   逐个点名 = 又一份要人维护的清单（ADR-116 的同一个病）。
    //   扫形状 = **新增文档里的同一说法也会被管住**。
    it('文档里说的命令数量必须等于 catalog.ts 的真实条目数', () => {
      // 真源是 `COMMAND_CATALOG` 本身 —— **import 它**，不要去数源码里的
      // `name:` 出现次数。
      //
      // 为什么（实测踩过的坑）：`name:` 这个形状在 catalog.ts 里**不止一处** ——
      // 除了命令条目，`CommandInfo` 接口的字段声明也是 `name: string`，
      // 加上别处的用法，直接数文本会数出**错的数**。
      // 数字错了，这条判据就变成了「文档必须等于一个假数」——
      // 那比没有判据更坏（它会逼着人把文档改成假数字）。
      //
      // 真源是**导出的数据**，import 它就对了。
      const real = COMMAND_CATALOG.length;
      assert.ok(real >= 40, `只数到 ${real} 个命令 —— 判据可能坏了`);

      // 文档里「N 个命令」的写法 —— 数字后面必须紧跟「个命令」
      // （「59 个命令」「59 个命令的学习成本」都能命中）。
      const docs = [
        'docs/zelto-场景功能地图.md',
        'docs/zelto-项目目标.md',
        'docs/zelto-技术架构.md',
        'docs/zelto-开工包.md',
        'README.md',
        'README.zh-CN.md',
      ];
      for (const doc of docs) {
        if (!existsSync(join(ROOT, doc))) continue;
        const raw = read(doc);
        // 正则要盖住「N+ 个命令」这种写法 ——
        //
        // 实测踩到的坑（2026-12-04）：`docs/zelto-开工包.md` 写的是
        // 「CLI 实现（40+ 个命令）」，而原来的 `/(\d+)\s*个命令/g`
        // **匹配不到** —— 中间的 `+` 挡住了。那处数字漂了 27 个，却没人管。
        //
        // 判据的立意是「扫形状而不是点名」（ADR-116 的同一个病），
        // 那就必须把**同形状的变体**也盖住 ——
        // 否则漏一个变体，这条判据就只守住了一部分形状。
        for (const m of raw.matchAll(/(\d+)(\+?)\s*个命令/g)) {
          if (m[2] === '+') {
            // 「40+ 个命令」是**下界**说法 —— 它不声称精确值。
            // 但它仍然得**对**：catalog 里有 67 个命令时，
            // 「40+ 个」不算错（67 ≥ 40）；可 catalog 只有 30 个时，
            // 「40+ 个」就是**假话**。
            //
            // 判据：N+ 这个下界必须 **≤** 真实数量。
            // 反过来（「真实数量比 N 大就报错」）是错的 ——
            // 「40+」在 67 个命令时依然是真的。
            assert.ok(
              Number(m[1]) <= real,
              `${doc} 说「${m[1]}+ 个命令」，但 catalog.ts 里只有 ${real} 个 —— ` +
                `「${m[1]}+」是下界，下界比实际还大就是说假话。`,
            );
            continue;
          }
          assert.equal(
            Number(m[1]),
            real,
            `${doc} 说「${m[1]} 个命令」，但 catalog.ts 里是 ${real} 个 —— ` +
              `命令数量是产品定位的论据，数字错了那个论断就站不住。` +
              `（改文档，或改 catalog.ts —— 但别让它们漂着）`,
          );
        }
      }
    });
  });
});
