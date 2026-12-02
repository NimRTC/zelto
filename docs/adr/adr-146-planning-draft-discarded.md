# ADR-146：规划草稿的「作废」语义 —— 已实现的活不该留一条待确认的假待办

**状态**：已决（2026-11-30）· **已落地**（提交 `7faf35a`）
**日期**：2026-11-30
**相关**：ADR-082（ADR 单家与无漂移）、ADR-116（同一份事实只能有一个家）、
ADR-144（已落地产物登记表单一真源）、ADR-145（总览信息架构收敛）、
D-11（同一结论只许有一处产出）、C1（状态只在文件里）、C3（判定确定性）、
C4（每个动作写 append-only 事件流）

## 背景

### 病灶：功能已经实现，草稿还挂在「待办」里

2026-11-30 实测本仓：驾驶舱总览页与 `zelto next` 都把两条规划草稿
列为最优先待办：

```
规划草稿待确认（2）
  req-1794530874393   --help 功能需求文档
  req-1795422140168   命令行工具 --help 帮助功能需求文档
```

而 `--help` 功能**早已实现**（`v3-help-system` 切片，2026-11-16 合并），
`zelto --help` 现在能正常跑。

于是驾驶舱对人说：「上游没确认，下游跑了也白跑」——
而事实是：**下游早就跑完了，活早干完了**。

这不是「一条待办还没做」，而是**一条永远做不完的待办**：
人看完草稿，确认它，然后呢？切片已经存在、代码已经在主干上、
追溯链上也没有任何切片引用这两条需求 id。

### 为什么不能直接「确认」了事

确认看起来是最省事的：把 `status` 从 `draft` 改成 `confirmed`，待办就没了。

但那会**让追溯链说假话**，而且是 zelto 最在意的那种假话：

- 「已确认」在 zelto 里的语义是「**这是人批准的出处**，
  下面的代码都该能追溯到这里**」。
- 而这两条需求**下面什么都没有** —— 没有任何切片引用它们
  （实测：`.zelto/slices/*.json` 与 `specs/slices/*.md` 里
  **零命中**这两个 id）。
- `v3-help-system` 切片的 `trace.requirements` 写的是**它自己的验收标准**，
  不是引用这份需求文档。

确认之后的状态是：「人批准了一份需求 → 没有任何代码追溯到它」。

这是**假批准**。人本来只想清掉一条假待办，却顺手批准了一份
不存在的「需求 → 代码」关系。追溯链从「缺一条边」变成
「有一条指向空的边」—— 后者更坏，因为**它看起来是连着的**。

### 为什么不能直接删文件

删掉更简单，但：

- **C4**：状态变更只经事件流，删文件没有事件 =
  「这件事从来没发生过」。事后审计查不到「这份需求被作废了」。
- 草稿是**人写的输入**（`zelto require --help` → AI 生成规格 → 人看）。
  删掉它，人在 `show --diff` 里就再也看不到自己当初要求了什么。
- 与 ADR-116 同源：**同一份事实只能有一个家**。删文件是让这份事实
  「没有家」，而不是「换个状态」。

### 现有状态词汇不够用

`RequirementStatus` / `DesignStatus` 已经是
`'draft' | 'confirmed' | 'superseded'`，`VersionPlan.status` 是
`'draft' | 'confirmed'`。

看起来 `superseded` 可以复用 —— 但它语义不对：

- `superseded` = 「**被新版本取代**」（有 `supersedes` 指针指向继任者）。
- 而这两条草稿的情况是「**功能已经实现了，不需要再走实现流程**」——
  它**没有被任何东西取代**，它是**终态**。

而且 `superseded` 这个状态**当前根本没被写过** ——
`grep` 全仓，`status = 'superseded'` 零命中；`supersedes` 字段
只在创建时写 `null`（`ai-pipeline.ts:413` / `:612`）。
也就是说：**代码里有个状态，但从没有代码路径能到达它**。

这本身是个隐患：一个**不可达的状态**。ADR-116 的病根就在这 ——
类型上存在、实际不可达，两边会漂移。

## 决策

### 决策一：新增 `discarded` 状态（不复用 `superseded`）

`RequirementStatus` / `DesignStatus` / `VersionPlan.status`
统一扩为：

```ts
'draft' | 'confirmed' | 'superseded' | 'discarded'
```

（`VersionPlan.status` 补齐 `superseded`，保持三类一致。）

**为什么是 `discarded` 而不是 `superseded`**：

| | `superseded` | `discarded` |
| --- | --- | --- |
| 语义 | 被**继任版本**取代 | 需求**作废**，不再需要实现 |
| 有继任者吗 | 有（`supersedes` 指针） | **没有** |
| 可复活吗 | 不可（继任者接管） | 不可（作废就是作废） |
| 下游还有活吗 | 有（照新版本做） | **没有** |

**为什么必须显式区分**：两者对下游的**行为**不同。
`superseded` 的需求，下游该去找它的继任者；
`discarded` 的需求，下游**什么都不该找** ——
它是「这条需求不需要实现」。

把「不需要实现」编码成「被取代了」，下游一旦按 `superseded`
去找继任者，就会**顺着 `supersedes` 指针找到空** ——
又一次静默的坏结论。

### 决策二：`discarded` 是**终态**，与 `draft` 互斥

`discarded` 的需求**不再出现在待办里**（判定见决策三），
也**不能被 `confirm`** —— 与 `draft` 一样是终态守卫：

- `require confirm <id>` 遇到 `discarded` → 报 `INVALID_STATE`
- `require refine <id>` 遇到 `discarded` → 报 `INVALID_STATE`
  （现在它只挡 `status !== 'draft'`，`discarded` 自然被挡住）
- `require discard <id>` 遇到**非 `draft`** → 报 `INVALID_STATE`
  （只有草稿能作废）

**为什么只有草稿能作废**：`confirmed` 的需求可能已经有切片引用它了 ——
作废它等于**抽掉已有代码的追溯出处**。那是「改历史」，不是「清理待办」。

### 决策三：待办判定只看 `draft`，`discarded` 与 `superseded` 一律不算

`core/pending/drafts.ts` 的 `collectPlanningDrafts()` 现在的判据是
`r.status === 'draft'` —— **这已经是正确的**。

`discarded` 加进来后，判据**一个字都不用改** ——
因为 `discarded !== 'draft'`。

**为什么强调「一个字都不用改」**：这是 ADR-116 的核心纪律 ——
**同一份事实只能有一个家**。「哪些草稿待确认」这个判定
本来就住在 `core/pending/drafts.ts`；新增状态只要落在这个判据的
「不是 draft」一侧，就**自动**不出现，不需要在别处再维护一份排除名单。

**这就是为什么决策一要新增状态而不是复用 `superseded`** ——
如果复用，就得改判据（`status !== 'superseded'`），
而那会**给这个判据加一个必须同步维护的条件**：
以后再加一个「不算待办」的状态，就得回来改这里。
新增终态则零改动。

### 决策四：新增 `zelto <kind> discard <id>` 命令，三类草稿对称

`require` / `design` / `plan` 三类都加：

```
zelto require discard <id> [--reason "<说明>"]
zelto design  discard <id> [--reason "<说明>"]
zelto plan    discard <id> [--reason "<说明>"]
```

**为什么三类都要有**：三类草稿的**状态机是同构的** ——
都是「draft → confirmed → 下游开工」。作废这一个动作也该同构。
只给 requirement 加，design/plan 就会**永远留着同一种假待办**。

**为什么带 `--reason`**：作废是**人做的决定**，决定得**留痕**。
`discarded` 状态本身说「被作废了」，但**为什么**作废（功能已实现？
需求写错了？重复了？）是另一回事。

理由写进**两个地方**：

1. 需求文档的 frontmatter（`discardReason:`）—— 状态在文件里（C1），
   事后看文档就知道为什么。
2. 事件流（`draft.discarded` 事件）—— 动作的审计凭据（C4）。

**为什么理由是可选的**：不强制人写字。但**人给了就一定存** ——
给了不存等于没给。

### 决策五：写 `draft.discarded` 事件，事件类型加进契约

`contracts/schemas/event-envelope.json` 的事件类型枚举加
`draft.discarded`（紧挨 `draft.confirmed`）。

事件载荷：

```json
{
  "kind": "requirement",
  "id": "req-1794530874393",
  "title": "--help 功能需求文档",
  "reason": "功能已由 v3-help-system 切片实现，需求作废"
}
```

**为什么必须是事件而不只是状态**：
「状态改成 `discarded`」和「人**决定**作废它」是**两件事**。
事件记的是**决定**（C4：每个动作写 append-only 事件流）。
只有状态没有事件 → 事后审计只知道「它是 discarded」，
不知道「谁在什么时候决定作废的」。

### 决策六：`discarded` 的需求**不进**下游的需求正文池

下游取需求正文的地方（`slice-spec.ts:137`、`ai-pipeline.ts:93`）
判据都是 `status === 'confirmed'` —— `discarded` 自然被排除。

**为什么强调「自然」**：这是「不可达状态」的另一个好处 ——
`discarded` 永远不会污染「已确认需求」的池子，
**不需要在每个下游加排除条件**。

### 决策七：不删文件，保留可查性

草稿文档留在 `.zelto/requirements/<id>.md`，`status: discarded`。
`zelto require show <id>` 仍能看（并显示作废原因）。

**为什么**：`show --diff` 的价值在于「回头看当初要求了什么」。
作废不等于抹掉。而且文件留着，`git log` 里那段历史仍然可读。

## 被否决的方案

1. **直接 `confirm` 了事**：
   制造「已批准但无下游」的假批准 —— 追溯链从「缺一条边」
   变成「有一条指向空的边」，**看起来更完整，实际更坏**。
2. **删掉草稿文件**：
   违反 C4（无事件 = 从没发生过）；人再也看不到当初的要求；
   且与 ADR-116 同源（让事实「没有家」而非「换状态」）。
3. **复用 `superseded`**：
   语义不对（不是被继任者取代，是终态）；且必须改待办判据
   （`!== 'superseded'`），给判据**加一个要同步维护的条件** ——
   正是 ADR-116 要治的病。
4. **只给 requirement 加 `discard`**：
   design/plan 会永远留着同一种假待办 —— 三类状态机同构，
   动作也该同构。
5. **加一个「已实现」状态而不是「作废」**：
   「已实现」是**结论**（谁实现？在哪？），「作废」是**决定**。
   「已实现」的判定要人给证据（切片 id / 提交），
   那是另一套追溯机制（切片本体的 trace 已经在管这件事）。
   本 ADR 只管「这条草稿不再需要你确认了」。
6. **自动作废（检测到功能已实现就自动 discard）**：
   「功能是否已实现」是**判定**，而判定要确定性（C3）。
   自动作废一个草稿 = 自动替人做决定。
   人**显式**执行 `discard`，这是「人保留控制权」的一部分。

## 影响面

| 文件 | 改动 |
| --- | --- |
| `src/core/requirements/types.ts` | `RequirementStatus` 加 `discarded` + `discardReason` / `discardedAt` |
| `src/core/design/types.ts` | `DesignStatus` 加 `discarded` + 同上两个字段 |
| `src/core/version/types.ts` | `VersionPlan.status` 加 `superseded` \| `discarded` + 同上两个字段 |
| `src/core/requirements/store.ts` | frontmatter 增写/解析 `discardReason` / `discardedAt` |
| `src/cli/commands/ai-pipeline.ts` | 三类各加 `discard` 子命令 + `confirm`/`refine` 的终态守卫 |
| `src/cli/commands/draft-review.ts` | `show` 时显示作废时间与原因 |
| `src/core/events/stream.ts` | `EVENT_TYPES` 加 `draft.discarded` |
| `src/core/audit/trail.ts` | `draft.discarded` 的专属审计摘要 |
| `src/core/report/report-analyzer.ts` | 作废的**单独计数**（`confirmed` / `draft` 都不是它） |
| `src/core/report/report-generator.ts` | 报告正文列出 `Discarded` —— 不列的话 `total ≠ confirmed + draft`，差额没人解释 |
| `src/cli/commands/panoramic-project.ts` / `src/cli/commands/trace/trace.ts` | 作废项显示 `🚫`（不跟「还没确认」共用 📝） |
| `contracts/schemas/event-envelope.json` | 事件类型枚举加 `draft.discarded` |
| `docs/zelto-场景功能地图.md` / `docs/zelto-技术架构.md` / `docs/zelto-项目目标.md` / `README.zh-CN.md` | 事件类型总数 68 → 69（`tests/event-contract-parity.test.ts` 在对账） |
| `tests/acceptance/landed-registry.json` | 登记新路径（ADR-144 单一真源） |
| `tests/planning-draft-discard.test.ts`（**新增**） | 行为守卫 |
| `tests/landed-registry.test.ts` | 非 ASCII 路径解码的回归守卫（见下） |
| `tests/acceptance/landed-registry.cjs` | 解码逻辑收敛到单一真源 |

**不涉及**：`core/pending/` 的待办判据（**一个字都不用改** —— 见决策三）、
`core/policy/`、`core/gate/`、`core/sched/`、任何新依赖。

### 附带修掉的缺陷：写集守卫对非 ASCII 路径失明

落地本 ADR 时改动了 `docs/zelto-*.md`（中文名），`adr-135` /
`adr-136` 两份验收测试立刻报「写集之外存在改动」。

查下来是**既有缺陷**，不是本 ADR 引入的：

- git 在 `core.quotepath` 打开时（默认）把非 ASCII 路径转义成
  `"docs/zelto-\345\234\272..."`；
- 登记表里存的是**字面路径**（`docs/zelto-场景功能地图.md`）；
- `adr-135` / `adr-136` 把 git 输出**原样**喂给豁免查表 → **永远查不到**。

后果不是「多报」而是**两头都错**：落进写集的非 ASCII 路径被误判成越界，
越界的非 ASCII 路径则被写集判据**漏放**（假阴性，更危险）。

之前只有 4 份验收文件各自抄了一份解码函数，抄漏的就是这两份 ——
它们一直在**看不见**中文路径的写集越界。

**修法**：解码收敛到单一真源 `landed-registry.cjs`（ADR-144 的纪律），
谁用都自动拿到正确行为；`isExempt()` 同时用**字面形态**与**解码形态**查表，
两种形态都认（`adr-135` / `adr-136` 做过
`.replace(/\\/g, '/')` 的分隔符归一化，**顺手把转义符也换掉了** ——
所以实际存在两种转义形态）。

**这不是范围蔓延**：不改它，本 ADR 的合法改动**无法通过验收**。


## 验收标准

1. **`discard` 让草稿离开待办** ——
   验证方式：实机 `zelto next` / `/api/pending-actions` 里
   `req-1794530874393` 与 `req-1795422140168` **不再出现**。
2. **作废走的是事件流** ——
   验证方式：`draft.discarded` 事件出现在事件流里，
   载荷含 `kind` / `id` / `reason`。
3. **作废后不能被确认或修订** ——
   验证方式：`zelto require confirm <已作废的 id>` 返回
   `INVALID_STATE` 且退出码非 0。
4. **已确认的需求不能被作废** ——
   验证方式：`zelto require discard <已确认的 id>` 返回
   `INVALID_STATE` 且退出码非 0。
5. **`discarded` 不进下游需求正文池** ——
   验证方式：作废后 `loadRequirementDetails` 取不到它的正文。
6. **理由被存下来** ——
   验证方式：给了 `--reason` 时，文档 frontmatter 与事件载荷里都有；
   不给时不报错。
7. **三类草稿对称** ——
   验证方式：require / design / plan 三类都有 `discard` 子命令，
   行为一致。
8. **`npm test` 全绿、`npm run lint` 通过、验收测试全绿。**

## 一个自省：为什么「不可达状态」是个隐患

本 ADR 之前，`superseded` 已经是 `RequirementStatus` / `DesignStatus`
的合法值，但**全仓没有任何代码路径能把它写进去** ——
`grep 'status = 'superseded''` 零命中。

这意味着：类型说「有三种状态」，实际只有两种会出现在盘上。
一旦有代码开始**读**这个状态（比如「已确认的需求里排除掉被取代的」），
它读到的永远是空 —— **判据看起来有保护，实际没有**。

这是 ADR-116（同一份事实只能有一个家）的另一个切面：
**类型的取值集合**和**实际可达的状态集合**是两份事实，
它们会漂移。

本 ADR 的对策是**让每个状态都可达**：

- `discarded` —— 有 `discard` 命令写它（决策四）
- `superseded` —— **仍然不可达**。

**这是本 ADR 明确留下的已知缺口**：真正的修法是加
「`zelto require supersede <old-id> <new-id>`」，把 `supersedes`
指针真的用起来 —— 但那需要一个「继任者必须已存在」的校验，
且要处理「继任者又被取代」的链。本 ADR 不做，
因为**本仓当前没有一条草稿真的被另一条取代过** ——
为了一个不存在的场景加一条命令，是「按想象实现功能」。

**但这条缺口必须写下来**（ADR-116 的纪律）：
`superseded` 当前不可达，是**已知且有意保留**的状态，
不是忘了实现。将来若要实现继任链，**先写 ADR**。

## 参考

- 本仓库：`docs/adr/adr-116-adr-single-home-and-no-drift.md`
  （同一份事实只能有一个家 —— 本 ADR 决策三的纪律来源）、
  `docs/adr/adr-144-landed-registry-single-source.md`、
  `docs/adr/adr-145-cockpit-overview-information-architecture.md`
  （驾驶舱的历次复查 —— 本 ADR 沿用它「实测优先于静态断言」的纪律）、
  `src/core/pending/drafts.ts`（待办判据 —— 决策三说的「一个字都不用改」的那一处）、
  `src/core/requirements/criteria.ts`（需求条目的 id 形状与正文提取）

---

## 版本追溯

| 字段 | 值 |
| --- | --- |
| 所属版本号 | v0.7.1 |
| 关联 ADR 编号 | ADR-146 |
| 提交哈希 | 7faf35af7095ffbc269c71ef12b7fb88c2d3bb64 |
| 验证方式 | [实机 `zelto next` / `/api/pending-actions` 里两条草稿消失 + `draft.discarded` 事件载荷含 `kind` / `id` / `reason` + 作废后 `confirm` / `refine` / 再次 `discard` 均返回 `INVALID_STATE` + 已确认的需求 `discard` 返回 `INVALID_STATE` + `loadRequirementDetails` 取不到作废需求的正文 + 三类草稿（require / design / plan）行为一致 + 事件契约三方对账（69 种）+ npm test 全绿（exit 0）+ npm run lint 通过 + 编码检查通过] |
