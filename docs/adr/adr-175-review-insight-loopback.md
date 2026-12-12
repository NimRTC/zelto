# ADR-175：复盘结论回流（debrief）—— 把「这次为什么返工」变成下次能用的草稿

**状态**：提案（Proposed），等人拍板
**日期**：2026-12-12
**作者**：系统架构
**关联约束**：C1, C2, C3, C4, C5, C7, C9
**相关**：ADR-094（人类门三动作）、ADR-148（追认 —— **注意不是复盘**）、
ADR-169（cycle_time 口径）、ADR-118（判据说清边界）、ADR-146（人做的决定要留痕）、
ADR-018（签字不自动合并）、ADR-121/128（**不许**自动回写计划）、ADR-023（概念不许泄漏给人）、
`docs/loopforge-对照学习.md`（本文的对照来源）

---

## 1. 摘要

zelto 现在**算得出卡点、留得住人话，但没有一处把两者变成下一次能用的东西**：

| 已有 | 位置 | 它回答 |
|---|---|---|
| 返工率 / 门禁耗时 / 停机分布 | `core/metrics/collector.ts` | 「这一片返工几次、门禁多久、停在哪类」 |
| 停机下一步 | `core/stall/next-step.ts` | 「这一类停机现在该敲什么」 |
| 人的退回意见 | `sign.revised` / `sign.returned` 事件 → `core/review/human-feedback.ts` | 「人当时说了什么」 |
| 状态报告 | `zelto report` / `zelto summary` | 「项目现在什么状态」 |

缺的是最后一环：**「这一次为什么返工」不能沉淀成下一次可用的约束**。
真实样本就在 `docs/实战缺陷记录-nimrtc-v14.md` —— ZD-027（门禁失败证据被截断）、
ZD-028（重试是全量重跑，810 秒在再确认同一个失败）、`--rerun-failed` 在 `cmd /c` 下认不出 ctest，
这三条都是**人肉复盘时发现的**，且都与「上一次到底为什么停」有关。

本文加一条命令 **`zelto debrief`**：从事件流里**确定性地**算出「这次交付的卡点」，
产出一份**草稿**；人看过后**显式采纳**其中某几条，采纳只允许写入**三类确定性的位置**，
采纳与拒绝都写 append-only 事件。

**不**引入评分、**不**自动改规格/写集/policy、**不**让 LLM 决定结论条目。

---

## 2. 病灶

### 2.1 复盘的结论今天只能口头传递

`zelto report` 给的是「现在什么状态」。而复盘要回答的是「**为什么**变成这个状态」，
以及「下次怎么不这样」。这两件事的产物形态不同：

| 问题 | 产物 | 是否可判定 |
|---|---|---|
| 现在什么状态 | 快照（数字 + 清单） | ✅ 可以直接算 |
| **为什么返工** | **归因（哪几条证据指向同一个原因）** | ✅ 证据可判定，**归因语句产自人** |
| 下次怎么避免 | 约束（写进计划 / 模板 / 待办提示） | ✅ 写入动作可判定 |

第 2 行是 zelto 目前完全空着的一格。**它不是「缺一个报告模板」——是缺一个产物形态。**

### 2.2 为什么不能把这个产物塞进现有命令

| 候选 | 为什么不 |
|---|---|
| 塞进 `zelto report` | `report` 的语义是「项目现状快照」，**没有写入动作**。加写入会让一个只读命令变成有副作用的命令 |
| 塞进 `zelto retro` | 名字被 ADR-148 的**追认**占用，语义是「产物已在目标上、补记状态」，与复盘正交。混用会让两条路都说不清 |
| 塞进驾驶舱「度量」页 | 度量是**跨片聚合**的只读视图；复盘是**单次交付**的归因，且有采纳动作 |

### 2.3 LoopForge 的形状与它的问题

LoopForge 的做法是：运行后打 0–100 分、定位返工与耗时卡点、修改建议**一键写回 SOP**。

| 它的做法 | zelto 的判断 |
|---|---|
| 定位返工与耗时卡点 | ✅ 要 —— 事实 zelto 已经有 |
| 评分（0–100） | ❌ **不**要 —— 见 §6.2 |
| 一键写回 SOP | ❌ **不**要 —— 见 §6.3；改为「草稿 + 人显式采纳」 |

---

## 3. 关键决策

### D1：新命令叫 `debrief`，不叫 `retro`

**决策**：`zelto debrief [<slice-id> | --version <label> | --plan <plan-id>]`。

**理由**：
- `retro` 已被 ADR-148 的**追认**占用，语义是「产物已在目标上、把治理记录补齐」；
  复盘是「为什么返工 + 下次怎么避免」。两个概念共用一个词，人一定会混（R3）。
- `debrief` 在航空/军语的既有含义正是「行动后回顾」，与本文语义一致。

### D2：产物是**草稿文件**，不是状态、不是数据库

**决策**：产出落在 `.zelto/debriefs/<scope>/<ts>.json` 与同名 `.md`。
`<scope>` = `slice-<id>` / `version-<label>` / `plan-<id>`。

**理由**：
- C1：状态只落在文件里。草稿是文件，且可被覆盖 —— 与 `draft.*` 那套同形。
- 复盘产出**不是**切片的属性，所以不进切片 JSON，也不进计划（同 ADR-094 D2 的形状）。

**不是 append-only 的东西**：草稿可以被重新生成覆盖（重跑 `debrief` 就换一份新的）。
**append-only 的是事件**（D7）：哪份草稿生成过、哪条建议被采纳过 —— 进事件流。

### D3：事实全部确定性计算，同一输入逐字节同输出

**决策**：`core/debrief/` 是一个**纯函数模块**：输入 = 事件流 + 规格事实 + 计划事实 + 时间窗，
输出 = `DebriefReport`。不调模型、不触网、不读时钟以外的外部状态
（生成的 `generatedAt` 与草稿文件名里的 `<ts>` 是唯一的时间来源）。

**理由**：C3。复盘的结论**会被拿去做决定**（采纳哪条建议），所以它必须可复现 ——
同样的事件流跑两次得到同样的建议清单，否则「上次说要改这个」就不可信。

### D4：每条建议必须**自带证据**；没有证据就不给建议

**决策**：`Insight` 的形状：

```ts
interface Insight {
  /** 稳定 id —— 同一份事实永远同一个 id，用来跨次对齐（与 ADR-023 的决策点同款） */
  id: string;
  /** 一句话说清「这一条要改什么」 */
  title: string;
  /** 归因类别（见 §4.1） */
  kind: InsightKind;
  /** 证据：**必须是可重算的事实** */
  evidence: EvidenceRef[];
  /** 建议的写入目标（D5 的三类之一） */
  target: InsightTarget;
  /** 建议的写入内容（**确定性生成的骨架**；人采纳时可以不改） */
  proposal: string;
}

interface EvidenceRef {
  /** 证据来自哪类事件 / 哪条规格事实 */
  source: string;
  /** 命中的条数 */
  count: number;
  /** 时间窗（可选，ISO 闭区间） */
  window?: { from: string; to: string };
  /** 具体引用（切片 id、失败用例名、文件路径等，**不超过 5 条**） */
  sample: string[];
}
```

**理由（R2 + ADR-118）**：
- 一条没有证据的「建议」= 一个主观判断伪装成结论。它会变成**第二个真源**，
  与事件流说的事实打架。
- 证拠四要素（来源 / 条数 / 时间窗 / 样本）是人**当场能复核**的最小集合：
  人不需要读完全部事件，只要点开这四个字段就能判断「这条建议站不站得住」。
- 样本**截到 5 条**：草稿是给人看的，不是给机器吃的。全量清单属于 `zelto trace`。

### D5：**采纳**只有三类写入，全部确定性、全部可审计

**决策**：`zelto debrief accept <debrief-id> <insight-id> ...` 只允许三种写入：

| # | target | 写入什么 | 为什么允许 | 为什么**别的**不允许 |
|---|---|---|---|---|
| T1 | `plan-note` | 版本的 `VersionSlice.note`（走 `applyPlanPatch`，**不**直接改文件） | 这是人写自由文本的既有通道；ADR-127 已规定 note 的语义是「归属依据」 | 改 `writes` / `slices` 会动「人批准过的边界」（ADR-128） |
| T2 | `spec-fragment` | `.zelto/debriefs/snippets/<name>.md`（**新建**的片段文件，供人复制进下一份规格） | 它是**草稿片段**，没有任何代码路径自动读它 —— 唯一消费方式是人在写规格时复制 | 直接写进 `specs/slices/*.md` 会篡改人冻结过的基线（ADR-159/162 的摘要锚点） |
| T3 | `pending-hint` | `.zelto/debriefs/hints.json`（待办提示注记） | 只影响呈现，不影响任何判定 | 改 policy / 保护域 —— 那是 C5 的硬线 |

**D5 的推论**：
- `accept` **不许**改切片 `state`（追认才是 ADR-148 的事）；
- `accept` **不许**改 `spec` / `writes` / `policy` / `lock.json`；
- `accept` **不许**触发 `run` / `gate` / `merge` —— 采纳结论 ≠ 批准执行。
  这一条与 ADR-018、ADR-094 D4 是同一个形状：**人的决定不代替人启动下一步。**

### D6：拒绝也要留痕，且拒绝理由必填

**决策**：`zelto debrief reject <debrief-id> <insight-id> --reason "…"`，
拒绝写事件并落进草稿的 `decision` 字段。

**理由**：「为什么这次不采纳」和「为什么采纳」是同等价值的复盘材料。
下次同一个形状又出现时，人能看到「上次判断过，理由是 X」——
这正是 ADR-146 的同一把尺子：人做的决定必须留痕。理由必填的理由同 ADR-148 决策四：
不给理由的拒绝，事后只知道「有人拒过」，不知道「凭什么拒」。

### D7：生成 / 采纳 / 拒绝**都**写 append-only 事件

**决策**：新增三个事件类型：

| 事件 | payload 关键字段 |
|---|---|
| `debrief.generated` | `scope`, `debriefId`, `insightCount`, `factsDigest`, `window` |
| `debrief.accepted` | `debriefId`, `insightIds`, `targets`, `actor`, `via` |
| `debrief.rejected` | `debriefId`, `insightIds`, `reason`, `actor`, `via` |

`factsDigest`：本轮事实集合的摘要（`sha256`）。用于回答「这条建议当时是基于哪份事实」——
事件流会增长，几个月后重跑 `debrief` 得到的建议可能不同。带上摘要才追得回去。

**走完整的三方对账**（`tests/event-contract-parity.test.ts` 守着）：
`contracts/schemas/event-envelope.json` 的 enum、`src/core/events/stream.ts` 的 `EVENT_TYPES`、
`src/core/audit/trail.ts` 的摘要表 —— 三处都要加，且三处的数量必须与文档里
「N 种事件类型」的说法一致。

### D8：LLM 只能**增补描述**，不许增删条目、不许改证据

**决策**：`--describe` 可选开启通路 B（`llm/`）为每条建议生成一段「人话解释」，
写进草稿的 `narration` 字段，**与 `title` / `evidence` / `proposal` 分开存**。

**理由（C7）**：
- 结论条目与证据必须来自确定性计算 —— 那是判定的输入。
- LLM 生成的自然语言**只帮人读懂**，不参与任何判定，也不参与 `accept` 的写入内容。
- 分开存是为了「关掉 LLM 之后草稿依然完整」：`narration` 缺席不影响任何一条建议的可采纳性。

### D9：不做评分

**决策**：不产出任何单一数字分数。

**理由**：
1. 评分一旦存在，优化目标会从「交付」偏移到「分数」—— 归因改起来很便宜，分数涨起来也便宜。
2. 0–100 这个刻度**没有判定依据**。返工率、耗时、停机次数是三件不同量纲的事，
   把它们压成一个数字必然引入一组无人复核的权重 —— 那就是第二个真源（R2）。
3. zelto 的既有度量已经够了：三个指标各自可读、口径各自写清（ADR-169）。

### D10：不做跨项目经验库

**决策**：`debrief` 只看**当前仓库**的事件流与规格。

**理由**：
- 跨项目经验库是一个**新的状态中心**（要选位置、要定冲突合并、要定清理）——
  与 C1 的「状态只在文件里」不冲突（还是文件），但它把「这个仓库的追溯链」
  变成了「一个共享库的投影」，追溯边界就模糊了。
- 真要跨项目沉淀，正确形态是 `blueprint`（`zelto create --from-blueprint`，
   见蓝图那一层），而不是让复盘数据跨仓库乱跑。本文不碰。

---

## 4. 归因类别（初版 8 类，`InsightKind`）

类别**只从事实里判定**，每类对应一条可重算的判据。判据写在这里，实现时不许另立。

| kind | 判据（全部来自事件流 / 规格事实） | 典型 target |
|---|---|---|
| `gate-flaky` | 同一门禁命令在**同一批文件**上成功过又在无改动时失败过（`gate.result` 的 exit 交替） | T3 |
| `gate-slow` | 某条门禁命令累计耗时超过该片 `cycle_time` 的 50%，且累计 ≥ 阈值 | T3 |
| `retry-wasted` | `gate.retry` 的失败清单与上一轮**完全相同**（同用例、同断言） | T1 / T3 |
| `repeat-question` | 同一切片出现 ≥ 2 次同类 `stall.classified`（如 `cognitive_stuck`） | T2 |
| `churn-writeset` | 写集内某路径在多次 `gate.result` 之间反复被改（按审计的归属判据，ADR-160） | T1 |
| `review-loop` | 同一片出现 ≥ 2 次 `sign.revised` / `sign.returned` | T2 |
| `scope-creep` | 提交归属（ADR-160）里属于本片但**不在写集**的路径 ≥ N 条 | T1 |
| `unverified-acceptance` | 门禁通过但验收没跑（`core/sign-review/collect.ts` 的 `acceptanceRan === false`） | T2 |

**每类都要说清「命中了才给，没命中就一条不给」** —— 空报告是合法结果，不许凑数。
给「8 类全部命中」的演示数据（相比给出 2 条真命中的报告）是更坏的产物。

---

## 5. 不变量自查

| 约束 | 本文怎么守 |
|---|---|
| **C1** 状态只在文件里 | 草稿在 `.zelto/debriefs/`；提示在 `.zelto/debriefs/hints.json`；无内存态、无常驻进程 |
| **C2** `core/` 零第三方依赖 | `core/debrief/` 只用 `node:` 内置（`crypto` 算摘要、`fs` 读文件），不 import `adapters/` |
| **C3** 判定确定性 | `buildDebrief()` 是纯函数：输入事实 → 输出报告；同样输入逐字节同输出（测试断言） |
| **C4** append-only 事件 | `debrief.generated` / `debrief.accepted` / `debrief.rejected` 三个事件；草稿可覆盖，事件不可改 |
| **C5** 保护域与锚点 | 采纳**不**写 `policy/`、**不**写 `lock.json`、**不**写 `.zelto/**` 之外的状态；保护域不动 |
| **C7** LLM 只产草稿 | LLM 只写 `narration`；不参与条目生成、不参与 `proposal`、不参与采纳 |
| **C9** 写集预约 | `debrief` 本身不跑 agent、不写工作树；`accept` 写的 `versions/<id>.json` 是**计划文件**（`zelto plan patch` 的既有通道），`snippets/` 在 `.zelto/` 内（受保护域只读不拦） |

**不动的**：判定内核（`src/hook/`）、写集匹配、状态的迁移图、`core/sched/` 的准入、签字与合并的判据。

---

## 6. 被否决的方案

### 6.1 「把复盘结论直接追加进切片规格的『复盘』章节」

**否决**。规格是人冻结过的基线（含 `spec.hash` 锚点，ADR-159/162）。
工具往规格里写东西 = 篡改冻结基线 —— 而且是**绕过 author 写**的那种篡改。
规格要变只能人来改，或者走 `spec revise`（那时它会从 `completed → draft`，
带完整的状态迁移与复核）。

### 6.2 「打一个 0–100 分，人看分数就知道这次交付好不好」

**否决**（D9）。三个理由见 D9。补一条实测视角：
`docs/实战缺陷记录-nimrtc-v14.md` 里那些 ZD 的价值**全部来自具体数字与具体证据**
（「4055 秒里 90% 在 test」「2333 个用例里失败的那个在中段被截掉」），
一个 0–100 分说不出这些。

### 6.3 「一键写回 SOP / 计划模板」

**否决**（§2.3）。让工具的结论直接改流程定义，
等于把「人 confirm 过的约束」换成了「工具算出来的约束」。C7 的边界就在这里：
草稿可以自动产生，进下游必须经人。所以是 `accept`（显式、逐条、可审计），不是写回。

### 6.4 「让 LLM 直接生成『下次要改哪几条』」

**否决**（D8）。理由与 ADR-148 §被否决的第 4 条同形：自动 = 没人负责。
建议条目一旦由模型决定，`evidence` 就退化成「模型认为的证据」，
人无法复核 —— 那整条追溯链在复盘这一环上就断了。

### 6.5 「debrief 顺手把计划里过时的 `mergeCommit` 也回写掉」

**否决**。ADR-121 与 ADR-128 已明确否决「自动回写计划」：
写集与合并提交是**人批准过的边界**，回写会让「批准的是这个边界」这条话消失。
`debrief` 可以**建议**「这一片的 `mergeCommit` 与事实不符」（作为一条 Insight），
但写入必须走 `zelto plan patch --slice <id> --merge-commit <sha>` —— 人敲的。

### 6.6 「把复盘结果写进 `.zelto/slices/<id>.json`」

**否决**（D2）。切片 JSON 描述「这片现在什么样」；复盘描述「这次为什么这样」。
混在一起，「这片是什么」会随「复盘过什么」漂移（与 ADR-094 §4.2 同一条理由）。

---

## 7. 影响面

| 文件 | 改动 |
|---|---|
| `src/core/debrief/types.ts`（**新增**） | `Insight` / `EvidenceRef` / `DebriefReport` / `InsightKind` |
| `src/core/debrief/insights.ts`（**新增**） | 8 类判据的纯函数实现 |
| `src/core/debrief/build.ts`（**新增**） | `buildDebrief()` —— 事实 → 报告（纯函数） |
| `src/core/debrief/store.ts`（**新增**） | 草稿读写（`.zelto/debriefs/`） |
| `src/core/debrief/index.ts`（**新增**） | 导出 |
| `src/core/lifecycle/debrief.ts`（**新增**） | 编排：生成 / 采纳 / 拒绝，含事件写入 |
| `src/cli/commands/debrief.ts`（**新增**） | `zelto debrief` / `debrief accept` / `debrief reject` |
| `src/cli/commands/catalog.ts` | 目录加 `debrief` 一行 |
| `src/cli/commands/index.ts` | 注册命令 |
| `src/cli/commands/plan-patch.ts` | `accept` 复用 `applyPlanPatch`（**不新增写入路径**） |
| `src/core/events/stream.ts` | `EVENT_TYPES` 加 3 种 |
| `contracts/schemas/event-envelope.json` | enum 加 3 种 |
| `src/core/audit/trail.ts` | 审计摘要加 3 条 |
| `docs/zelto-场景功能地图.md` | 命令表加 `debrief`；事件表加 3 行；事件类型数量跟着改 |
| `docs/zelto-技术架构.md` | 事件类型数量 |
| `docs/zelto-项目目标.md` | 事件类型数量 |
| `README.zh-CN.md` | 事件类型数量 |
| `tests/debrief-insights.test.ts`（**新增**） | 8 类判据各自的命中 / 不命中 |
| `tests/debrief-accept-reject.test.ts`（**新增**） | 采纳三类写入白名单、拒绝留痕、事件载荷 |

**不涉及**：`src/hook/`、`policy/`、`src/core/policy/`、`src/core/gate/`、
`src/core/sched/`、`src/core/trace/`、签字与合并的实现、`src/llm/` 的既有接口
（只调用「生成一段描述」这一档）。

**只读复用（不改它们）**：`core/metrics/collector.ts`（返工率 / 门禁耗时 / 停机分布三指标
的既有算法）、`core/sign-review/collect.ts`（`acceptanceRan` 的既有口径）、
`core/audit/attribution.ts`（ADR-160 的提交归属判据，`scope-creep` 与 `churn-writeset` 要用它）。

---

## 8. 验收标准

1. **同样的事实跑两次，报告逐字节相同** ——
   验证方式：单测构造固定事件流，两次 `buildDebrief` 的 JSON 序列化相等
   （`factsDigest` 与 `generatedAt` 之外的全部字段）。
2. **没有命中的类别不出条目** ——
   验证方式：构造只有干净门禁事件的事件流，断言 `insights.length === 0`。
3. **每条建议都有证据，且证据可重算** ——
   验证方式：单测断言每条 `Insight.evidence.length >= 1`，
   且把 `evidence.source` 指回事件流能查到至少 `count` 条。
4. **`retry-wasted` 判据真抓得住「全量重跑的浪费」** ——
   验证方式：用 nimrtc 的形状（同一失败清单连续 3 次）构造事件流，断言命中且 `count === 3`。
5. **采纳只允许三类写入** ——
   验证方式：单测构造一个 `target: 'policy'` 的伪造 Insight（直接调 `accept`），
   断言被拒绝且事件流里没有任何 `policy.*` / `spec.*` 写入。
6. **采纳写计划 note 走 `applyPlanPatch`** ——
   验证方式：断言采纳后 `versions/<id>.json` 的 `note` 变了，且变化方式与
   `zelto plan patch --slice-state` 一致（复用同一函数，不另写）。
7. **采纳不改切片状态 / 不触发运行** ——
   验证方式：断言采纳后无 `slice.state.changed` / `run.started` / `gate.executed` / `merge.completed` 事件。
8. **拒绝必须带理由** ——
   验证方式：单测断言无 `--reason` 时拒绝失败、起草稿 `decision` 不变。
9. **三个事件类型三方对账通过** ——
   验证方式：`tests/event-contract-parity.test.ts` 全绿（契约 / 代码 / 审计摘要 / 文档数量一致）。
10. **LLM 只能写 `narration`** ——
   验证方式：单测用一个假的 LLM 端口返回篡改过的建议（改了 `title` / `evidence`），
    断言草稿里只有 `narration` 被填充，其余字段与无 LLM 时逐字节相同。
11. **隔离环境里不需要新的前置依赖** ——
    验证方式：`debrief` 只在 `npm test` 同款环境里执行，不入 Docker / 守护进程依赖。
12. **`npm test` 全绿、`npm run lint` 通过、`npm run check:encoding` 通过。**

---

## 9. 待人决策（不自行拍板）

### D11：`debrief` 的默认 scope

**背景**：`zelto debrief` 不带参数时，是「最近一次交付的版本」还是「全部？」
或者必须显式给 scope？

**候选**：
- **A**：不带参数时报**最近一个已交付版本**（`version ship` 过的最后一个）。
- **B**：不带参数时报**当前有活动的全部版本**（可能很大）。
- **C**：必须显式给 `<slice-id>` / `--version` / `--plan`。

**建议**：C。理由同 ADR-094 D9 的形状 —— 复盘是**一次有目标的动作**，
范围模糊会让报告变成一锅什么都有的清单；而清单越长，人越不会读完。

### D12：`gate-slow` 的阈值

**背景**：`<= 50% of cycle_time` 里的 50% 与绝对阈值（如 60 秒）都是**建议值**，
没有实测依据。AGENTS.md 明确：遇到「建议值」按原样提问，不许填默认。

**候选**：
- **A**：只用相对比例（> 50%），不设绝对阈值 —— 小片也会命中。
- **B**：相对比例 + 绝对阈值（两者都超才命中）—— 大片的正常耗时不会误报。
- **C**：做成 `config.yaml` 可配，默认 B 的阈值。

**建议**：先按 **B**，阈值写进 ADR 拍板后不许实现里偷改；跑过至少两个真实项目再决定要不要做成配置。

### D13：`debrief` 是否进驾驶舱

**背景**：驾驶舱是只读 + 签字动作（ADR-072）。`accept` 是一个有副作用的写入动作。

**候选**：
- **A**：暂不进驾驶舱。终端里 `zelto debrief` → 人读 → `zelto debrief accept`。
- **B**：进驾驶舱，但只读（看报告、看证据），采纳仍在终端。
- **C**：进驾驶舱，采纳也可点（与签字动作同款，带二次确认）。

**建议**：先 **B**，观察一段再考虑 C。理由：采纳是一种「人对流程定义下判断」的动作，
与签字同类但**比签字更少发生**（一次交付一次，不是一片一次），
它的价值在于「人认真读过」，把它变成按钮会让它变成点一下的事。

---

## 10. 教训

**复盘的价值不在「产出报告」，在「产出能被复核的约束候选」。**

一份只有结论的报告，读的时候点头，读完就忘 —— 因为它没有钩子：
人无法回到「这个结论凭什么」。而带证据的结论，人当场就能反驳，
反驳过的结论才有资格变成下一次的约束。

**这也是它必须走 `accept` 而不是 `apply` 的原因。**
工具把结论写好、等人点一下，和工具把结论直接写进流程，
中间差的不是一次点击 —— 差的是「人真的想过」这件事发生过没有。

---

## 版本追溯

| 字段 | 值 |
|---|---|
| 所属版本号 | 待定（提案，未落地） |
| 关联 ADR 编号 | ADR-175 |
| 提交哈希 | 未落地 |
| 验证方式 | 待落地后填写 |
