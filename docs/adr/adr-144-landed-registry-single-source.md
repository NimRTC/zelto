# ADR-144：已落地产物登记表 —— 验收测试排除表的单一真源

**状态**：已决（2026-11-29）· 已落地
**日期**：2026-11-29
**相关**：ADR-046（验收目录按写集豁免）、ADR-106（规格写集豁免）、
ADR-116（ADR 单家与无漂移）、ADR-118（规格符合性与术语表）、C4/C5/C9

## 背景

### 9 份验收测试，各抄一份排除表

每份历史验收测试都有一条「改动不得越过写集」的判据（ADR-046 / ADR-075 / C9）。
这条判据问的是：**当前工作树里的改动，是本片造成的吗？**

但工作树是**共享**的：

- 后续切片落的文件（ADR-113、ADR-139、ADR-140……），
- 并行会话正在改的文件（驾驶舱、ACP 适配器……），
- 文档措辞修正带来的改动（README 的「未发布」说法），
- 规格文件由流程落盘的改动，

全都出现在**同一个** `git status` 里。
于是每份验收测试都得自己维护一张「这些不是我的」的排除表。

实测规模：**9 份套件、210 条路径、22 种不同的表名**
（`NOT_THIS_SLICE` / `PRE_EXISTING` / `KNOWN_OUT_OF_SCOPE` /
`AFTER_V4_PATHS` / `DELETED_AFTER_V4` / `AFTER_V4_LANDED` /
`PENDING_BEFORE_V4` / `PARALLEL_ACCEPTANCE` / `AFTER_V4_EXTRA` /
`KNOWN_HARNESS_PATHS` ……）。

**210 条路径里 170 条出现在 2 份以上副本里。**

### 病灶：同一份事实散落在 9 处副本里

这是 ADR-116 说的**同一个病**：同一份事实有多份副本，副本之间会漂移。

具体会出什么事：

1. **漏一处就红** —— 新落一个文件要改 9 处，漏一处那份验收测试立刻失败。
   这是**响**的错，不难发现。
2. **默默收窄豁免面** —— 更难发现。漏改的那处若本来是 `exists` 模式
   （只豁免已存在的路径），改成漏了之后那条路径就**不再豁免**，
   验收测试可能因此**误报**「越界」。
3. **默默放宽豁免面** —— 最坏的一种。若漏改的那处本该是 `exists` 模式，
   而有人改成了 `always`，那层排除就悄悄变成
   「把任何改动都排除掉」的后门 —— **写集边界那条判据形同虚设**，
   而**没有任何地方会报错**。
4. **同一个词，不同的意思** —— `AFTER_V4_PATHS` 在 v1 里是 `exists`、
   在 v3 里也是 `exists`，但在 v4 里被拆成
   `AFTER_V4_PATHS`（exists）+ `AFTER_V4_LANDED`（always）+
   `PENDING_BEFORE_V4`（always）三个语义不同的表。
   读代码的人看到同一个名字，得到的是不同的口径。

**这跟 ADR-116 的结论一致**：一份事实只能有一个家。ADR-116 收的是 ADR 文档，
本 ADR 收的是「已落地产物」这个事实。

## 决策

### 决策一：9 份排除表收敛成**一份**登记表

真源落在 `tests/acceptance/landed-registry.json`：

```json
{
  "path": "docs/adr/adr-113-release-tag-version-guard.md",
  "owners": ["ADR-113"],
  "exempt": {
    "v1-acceptance-triage": "exists",
    "v2-tag-namespace": "exists",
    "v3-cicd-compat": "exists",
    "v4-tag-namespace-adr110": "always"
  }
}
```

每条路径记四件事：

| 字段 | 含义 |
| --- | --- |
| `path` | 路径本身 —— **全仓库只出现一次** |
| `owners` | 这条路径是谁落的（ADR 号 / 切片号），**给人看** |
| `exempt` | 哪些验收套件豁免它 → 什么模式 |
| `mode` | `always`（无条件豁免）/ `exists`（只豁免已存在的路径） |

**路径只出现一次**是这张表的核心性质：
「这条路径被谁豁免」不再需要跨文件查找 ——
在登记表里搜这一个路径，就得到全部豁免关系。

### 决策二：`exists` 与 `always` 是**两种不同语义**，必须分开记

| 模式 | 语义 | 用在哪 |
| --- | --- | --- |
| `exists` | **只豁免已存在的路径** | 「后续切片落的文件」—— 写错名字当场不豁免 |
| `always` | 无条件豁免 | 「本片开工前就存在的脏状态」、「已删文件」 |

**为什么 `exists` 是防线而不是装饰**：
白名单里写错一个名字（少个目录、文件名写歪），若没有这层判据，
那层排除就悄悄变成「把任何改动都排除掉」的后门。
`exists` 让写错的名字**当场失效** —— 不豁免，而不是默默放行。

**为什么不能一律 `exists`**：
有些路径**本来就不存在** —— 「已删文件」（如 ADR-102/103/104 的扁平影子，
按 ADR-116 决策一删掉了）。删动作本身也是「后来落的」，
所以这类必须 `always`。

**为什么不能一律 `always`**：
那就等于取消了这道防线，代价见上文病灶第 3 条。

**登记表里确实有 `exists` 模式指向不存在的路径** ——
那是历史排除表里的**笔误**（如 `docs/adr-117-...` 少了 `adr/` 目录）。
原来的判据也是「存在才豁免」，所以**这些笔误从来没有生效过**。
本 ADR 不修它们（改了就是**放宽**豁免面，是越权），
但守门测试会把这条行为钉住（见决策六）。

### 决策三：前缀豁免**单独一节**，不与精确匹配混用

`v3-cicd-compat` 原本有一条前缀豁免：`p.startsWith('docs/adr/adr-109-')`。

前缀豁免的口子**比精确匹配大** —— 它匹配的是一整族文件。
混在同一份路径列表里，读者会以为它也是「精确的一个路径」。

所以登记表有独立的 `prefixExemptions` 节。

### 决策四：豁免判据**排在写集判据之后**

顺序是硬的：**先判写集，再叠豁免表**。

理由：若豁免判据在前，某个套件豁免了**自己写集里的文件**，
那层豁免会把「这条改动是本片越界吗」直接放行 ——
写集边界那条判据就形同虚设。

**例外**：写集判据在前时，豁免**自己写集文件**只是**冗余**，不是越权
（写集已经把这条路径挡住了，豁免表根本轮不到它）。
冗余无害，是历史遗留，但要**看得见** —— 校验器会把它报出来。

实测 5 处冗余（4 处是套件自己的验收文件，1 处是 `version-ship.ts`）。

### 决策五：消费者是**一份实现**，验收文件**读它**

`tests/acceptance/landed-registry.cjs` 导出：

```js
const { exemptFor } = require('../landed-registry.cjs');
const EXEMPT = exemptFor('<suite-id>', ROOT);
// ...
const outside = changed.filter((p) => !inWriteSet(p) && !EXEMPT.isExempt(p));
```

**为什么是 `.cjs`**：验收测试是 CommonJS（`.cjs`），
登记表消费者必须能被它们直接 `require`。

**为什么不是 `.ts`**：验收测试不走 `dist-test/`，
它们是**直接被 `node --test` 跑的源文件**。
让它们 import 一个编译产物，就多了一条「改了 `src/` 但没重建」的失败路径 ——
那正是 AGENTS.md 里反复警告的那个坑。

**维护入口只有一处**：直接改 `tests/acceptance/landed-registry.json`，
然后跑 `node scripts/gen-landed-registry.mjs --check`。

### 决策六：守门测试把三条线钉住

`tests/landed-registry.test.ts`（7 个用例）：

1. **没有验收文件重引入内联排除表** ——
   判据是**结构性的**：`new Set([...])` 里装的是引号包起来的路径就算表。
   不按变量名黑名单 —— 不管你把表叫 `NOT_THIS_SLICE`、
   `MY_EXCLUSIONS` 还是 `SKIP_FILES`，只要它是路径表，就该进登记表。
2. **在登记表里有豁免的套件，必须读登记表** ——
   不是所有套件都该读它（只有原来带排除表的那 9 份需要），
   但凡在登记表里有豁免的，就必须读。
3. **登记表自洽** —— 无重复路径、模式合法、套件名真实存在。
4. **`exists` 模式的行为钉住** —— 路径存在 → 必须豁免；
   路径不存在 → 必须**不**豁免。
   这条**故意不判「路径必须存在」** ——
   历史笔误（`docs/adr-117-...`）在原判据下也从未生效，
   把它改成「必须存在」就是**放宽**豁免面，是越权。
   守的是**行为**，不是**数据形状**。

### 决策七：登记表**自己**的落点全体豁免

登记表的 4 个文件（`landed-registry.json` / `landed-registry.cjs` /
`gen-landed-registry.mjs` / 本 ADR）登记为**全体套件**豁免。

**为什么**：它是**共享基础设施**，不是任何一片的产物。
它落地那天，所有套件的「不越界」判据都会看到它 ——
而它对每一片来说都「不是本片碰的」。

**为什么不是每份套件各写一条**：那正是本 ADR 要消灭的那种副本。

**为什么登记在真源里、而不是写进代码**：真源只写一次。

## 被否决的方案

1. **保持现状（各抄一份）**：
   就是问题本身。ADR-116 对 ADR 文档的结论同样适用于这里。
2. **让每份验收文件自己判断「这改动是不是我的」**：
   那需要知道每份改动的**归属**，而归属信息在 git 里不在文件里。
   本 ADR 的 `owners` 字段是**给人看的**，不是判定依据。
3. **把排除表挪进 `policy/`**：
   违反 C3 / C5 的边界 —— 排除表是**验收判据**，
   不是**写集策略**。保护域与写集策略由 `policy/` 管，
   验收测试的排除表是「本片之外」的记账，两者混在一起会让
   「谁的写集」这个概念糊掉。
4. **用 glob 代替路径清单**：
   glob 的口径比精确匹配宽。本 ADR 的核心诉求是**精确** ——
   「这条路径豁免给哪几个套件」必须能逐条查证。
   只有原来就是前缀语义的那一条（`docs/adr/adr-109-`）保留为前缀，
   并且**单独列出**（决策三）。
5. **从 git 历史自动推导豁免**：
   「谁落的」可以从提交历史推，但**「哪个验收套件该豁免它」**推不出来 ——
   那是人的判断（v4 知道 ADR-113 不是自己的，v1 也知道）。
   而且 git 历史会**重写**（rebase、squash），推出来的结果会漂。

## 影响面

| 文件 | 改动 |
| --- | --- |
| `tests/acceptance/landed-registry.json`（**新增**） | 登记表真源：210 条路径 |
| `tests/acceptance/landed-registry.cjs`（**新增**） | 消费者：`exemptFor(suite, root)` |
| `scripts/gen-landed-registry.mjs`（**新增**） | 校验器（`--check`）+ 迁移工具（`--bootstrap`） |
| `tests/acceptance/adr-134-symlink-containment/acceptance.test.cjs` | 内联排除表 → 读登记表 |
| `tests/acceptance/adr-135-incomplete-changeset/acceptance.test.cjs` | 内联排除表 → 读登记表 |
| `tests/acceptance/adr-136-checkable-path-shape/acceptance.test.cjs` | 内联排除表 → 读登记表 |
| `tests/acceptance/adr-139-resume-guard-reinstall/acceptance.test.cjs` | 内联排除表 → 读登记表 |
| `tests/acceptance/v1-acceptance-triage/acceptance.test.cjs` | 内联排除表 → 读登记表 |
| `tests/acceptance/v2-adr-trace/acceptance.test.cjs` | 内联排除表 → 读登记表 |
| `tests/acceptance/v2-tag-namespace/acceptance.test.cjs` | 内联排除表 → 读登记表 |
| `tests/acceptance/v3-cicd-compat/acceptance.test.cjs` | 内联排除表 → 读登记表 |
| `tests/acceptance/v4-tag-namespace-adr110/acceptance.test.cjs` | 内联排除表 → 读登记表 |
| `tests/landed-registry.test.ts`（**新增**） | 守门测试，7 个用例 |

**不涉及**：`src/` 任何文件、`core/` 任何文件、事件类型、
事件契约 schema、policy 配置格式、`policy/lock.json`。

**不改变任何一条写集边界**：豁免面**逐条不变**（见验收标准 1）。

## 验收标准

1. **豁免面逐条不变** ——
   验证方式：迁移前后逐套件比对「路径 → 模式」映射，
   **零丢失、零模式变更**；新增的只有登记表的 4 个自有落点
   与 3 条原本内联在判据链里的豁免（`policy/policy.yaml`、
   `policy/lock.json`、`src/cli/commands/design-patch.ts`、
   `specs/slices/v4-tag-namespace-adr110.md`）。
   > **为什么这条不能省**：迁移豁免表时最容易犯的错是**顺手多放几条**。
   > 少放几条会红（看得见），多放几条**不红**（看不见）——
   > 而多放正是越权。必须逐条比对。
2. **9 份验收测试全部改读登记表** ——
   验证方式：守门测试断言「在登记表里有豁免的套件必须读登记表」。
3. **没有验收文件重引入内联排除表** ——
   验证方式：守门测试，结构性判据（`new Set([...])` 里装路径）。
4. **登记表自洽** —— 验证方式：守门测试（无重复路径、模式合法、套件名存在）。
5. **`exists` 模式的行为钉住** ——
   验证方式：守门测试断言「存在 → 豁免；不存在 → 不豁免」。
6. **校验器可跑** —— 验证方式：`node scripts/gen-landed-registry.mjs --check` 退出码 0。
7. **9 份验收测试全绿** —— 验证方式：`node --test tests/acceptance/<suite>/acceptance.test.cjs`。
8. **`npm test` 全绿、`npm run lint` 通过。**
9. **不越界** —— 改动只在写集内。

## 影响面之外的一个自省

本 ADR 修的是**症状**（验收测试的排除表漂移），
但**病因**是「共享工作树 + 历史验收测试的静态判据」这个结构。

只要验收测试还在**运行时的当前工作树**上判「不越界」，
这个结构就会**继续生产**新的排除表需求 ——
本 ADR 只是把收集口从 9 处收到 1 处，**没有**取消需求本身。

真正的解法是让验收测试在**隔离的切片 worktree** 里判越界
（`.zelto/worktrees/<slice>/`），那里面**没有**别人的改动。
本 ADR 不做那件事 —— 那是**独立的**决定，且要改所有验收测试的取数口径。
这里只保证：**需求再出现时，收集口只有一处**。

## 参考

- 本仓库：`docs/adr/adr-116-adr-single-home-and-no-drift.md`（同一个病）、
  `docs/adr-046-acceptance-skeleton-in-write-set.md`（验收目录按写集豁免的由来）、
  `docs/adr-106-spec-write-set-exemption.md`（规格写集豁免）、
  `scripts/adr-trace-check.mjs`（ADR 单家检查的同类思路）

---

## 版本追溯

| 字段 | 值 |
| --- | --- |
| 所属版本号 | v0.7.1 |
| 关联 ADR 编号 | ADR-144 |
| 提交哈希 | 4ea04dfdf1f5690c48ca4644048f370316a24a72 |
| 验证方式 | [迁移前后逐套件豁免面比对零丢失 + 9 份验收测试全绿 + 守门测试 7 个用例全绿 + npm test 全绿（3940 用例 0 失败）+ npm run lint 通过] |
