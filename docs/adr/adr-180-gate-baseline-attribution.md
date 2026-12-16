# ADR-180：门禁失败的基线归因（已接受）

**状态**：**已接受**（2026-12-15）—— 分两阶段实施：阶段一已完成并合并
（`e1e84a1`，2026-12-15）；阶段二待实施（实施决策见 §8，尚未开切片）
**日期**：2026-12-15
**相关**：ADR-047（停机分类与退回 frozen）、ADR-142（配额耗尽先于 cognitive_stuck）、
`src/core/lifecycle/gate.ts`（门禁执行）、`src/core/stall/classifier.ts`（停机分类）、
C3（判定确定性、不调模型、不触网）、C7（llm 只产草稿）

---

## 1. 问题

门禁（gate）是全量判定：切片 worktree 里跑一遍完整测试，任何一条红都算本片失败。
但**红不一定属于本片**。

实测（2026-12-14 夜间）：

| 切片 | 门禁唯一失败 | 失败测试的归属 |
|---|---|---|
| `adr-170-question-recovery-after-supervisor-death` | `tests/agent-execution.test.ts` | 主干 9232061 改了重试语义、未同步测试 —— **既存失败** |
| `adr-171-startup-fixture-preflight-and-dir-grading` | 同一个测试 | 同上 |
| `adr-170` 第二轮 | `tests/acceptance/notify-webhook/acceptance.test.cjs` AC-03 | 主干 af3fc6b 改了 `core/pending` 文案 —— **既存失败** |

两片都有：自身单测全绿、验收全绿、lint 全绿，唯独被别人的回归卡住。
而修复点在写集外，写集钩子禁止 agent 修改 —— agent 唯一能做的就是**反复提问等人**。
每一轮问答都要重新起 agent 会话、重跑一遍近 5 分钟的全量门禁。

这不是 agent 的错，也不是写集规则的错：

- 写集规则是对的（agent 不该顺手改别人的文件）；
- 门禁是对的（它只报告事实：这个 worktree 里有红）；
- **缺的是「红是谁造成的」这一层归因。**

## 2. 为什么不能「失败文件不在写集内就放行」

这是最朴素、也最危险的实现：

> 门禁失败 → 看失败文件 → 不在写集里 → 判定「与本片无关」→ 放行

它是 **fail open** 的。反例正是 9232061 的形状：

- 切片只改了 `run-support.ts`（写集内）；
- 行为随之变化，使 `agent-execution.test.ts`（写集外）变红；
- 失败文件在写集外，但**确确实实是这一片造成的**。

按写集归因会把这个真实回归放行。所以判据**不能**是「和写集比」，
必须是「和基线比」。

## 3. 方案：与基线对照，而不是与写集对照

### 3.1 判定流程

门禁失败时：

1. 从门禁输出里取出**失败用例集合**——即阶段一抽出的
   `GateFailureSummary.test` 用例名（`gate.result.failedTests` 的来源），
   **不是测试文件列表**。归因的最小单位是用例名。
2. 为切片的基线 commit（§8.2）开一个临时 worktree（只读、用完即删）。
3. 在 base 上**只重跑这些失败用例**（不是全量）；收窄手段按运行器分级，
   见 §8.3。基线构建前置步骤（configure/build）照常在基线目录执行。
4. 归因：

| base 上失败用例的结果 | 归因 | 处置 |
|---|---|---|
| 也全部失败 | 既存失败（基线本来就有） | 门禁可放行，但要**显式记录**「基线容忍：N 条」 |
| 至少一条通过 | 本片引入的回归 | 照常判失败 |

5. 无论放行与否，都往事件流写一条 `gate.result`（附 `baselineTolerated` 清单），
   让事后审计能看到「这次放了哪几条、凭什么」。

### 3.2 为什么符合不变量

- **C3（确定性、不调模型、不触网）**：全程只读文件、跑本地测试命令、比较结果集。
  同一 base、同一失败集 → 同一结论。
- **C1（状态只在文件里）**：临时 worktree 是只读副本，判定结束后删除；
  结论只落事件流。
- **C4（append-only 事件）**：容忍清单进事件，事后可审计。
- **C5 / 写集规则**：不改动任何写集判定，agent 依旧不能碰写集外文件。

### 3.3 不放行的兜底

如果 base worktree 建不起来（比如 baseCommit 已被 GC、磁盘不足），
**fail closed**：按原行为判失败，并在事件里记录「基线不可得」。

## 4. 备选方案与被否原因

| 方案 | 否因 |
|---|---|
| 失败文件 vs 写集 | fail open（§2 的反例） |
| 全局「已知失败清单」配置文件 | 清单会腐烂：没人敢删条目，红越积越多，真回归被淹没；且清单本身成了可被改的判定输入 |
| `--hotfix` 跳过门禁 | 全跳，不留证据；且跳过的是整道门禁，不是「仅容忍既存红」 |
| 主干保持常绿、不加入任何机制 | 理想，但**不能靠意志力**：本次两处红都是「改行为未同步测试」，人来也一样会犯。机制只是把归因做扎实，不替代常绿 |
| 门禁只跑本片相关测试 | 需要「相关」的定义，而依赖是间接的（§2 反例）；容易漏掉真实回归 |

## 5. 兼容性与影响

- 全绿的切片完全不受影响（不进入归因分支）。
- 失败的切片：多跑一小撮失败用例（通常 < 1 分钟），换来确定性的归因。
- 事件 schema：`gate.result` 增加可选字段 `baselineTolerated: string[]`
  （**契约变更**，需按 ADR 流程同步 `contracts/schemas/`）。
- 驾驶舱：门禁结果卡片可显示「通过（容忍 N 条既存失败）」并展开清单。

## 6. 关键风险：容忍清单会腐蚀主干

基线归因的副作用是：**主干长期红也能让切片通过**，于是没人急着修主干。

缓解（实施时口径见 §8.6）：

1. 容忍事件每次都要写，且驾驶舱把「容忍中」的条目单独成栏、持续可见；
2. 同一条既存失败被容忍超过 N 次（比如 3 次）时，驾驶舱升级为告警，
   提示「主干有未修回归」；
3. 容忍**不**写入任何持久清单文件 —— 每次都是现算，主干修好后自然消失，
   不存在「条目没人删」的腐烂问题。

## 7. 决策（2026-12-15 拍板）

1. 采纳 §3 的「基线对照」方案。
2. 告警阈值：同一条既存失败被容忍 **3 次**后，驾驶舱升级为告警。
3. `gate.result` 新增 `baselineTolerated` 字段，同步更新 `contracts/schemas/`
   与驾驶舱。
4. 实施粒度：**分两阶段**。
   - **阶段一**（本切片）：失败集提取 + 事件记录。
     门禁失败时解析出失败用例集合，写入 `gate.result` 事件
     （`failedTests: string[]`）。此阶段**不改变门禁的通过/失败判定**。
   - **阶段二**（后续切片）：在阶段一的数据之上接 base worktree 重跑与归因，
     落地 §3.1 的放行规则与 §6 的告警（实施口径见 §8）。

---

## 8. 阶段二实施决策（2026-12-15 补定，待开切片）

本节把阶段二从「方向已定」补到「可直接写规格实施」。未在此写明的细节，
按现有代码口径（`core/gate/diagnostics.ts`、`core/gate/executor.ts`）取，
不再另行发明。

### 8.1 触发范围：只归因门禁命令的测试失败

- 只对 `gate.result` 中 `passed === false` 且存在可聚合失败用例
  （复用 `aggregateFailedTests`）的命令做基线重跑；
- `acceptance` 失败不走基线归因——它是本片验收目标的判定，与基线无关，
  保持原判；
- 命令级失败但抽不出用例名（`failedTests` 为空）：没有可重跑的子集，
  **不放行、不伪造**，按原行为判失败，并在事件中记录
  `baselineAttribution: 'no-failed-tests'`（见 §8.5）；
- 构建/配置/ lint 命令失败没有用例名，同样不进归因。

### 8.2 基线解析：复用 `resolveDiffBase` 的口径，不新造一套

基线 = 切片基点，优先级与 `src/core/sign-review/diff.ts` 的
`resolveDiffBase` **完全一致**（一处说了算，不许两处判）：

1. 切片文件 `baseCommit` 且该 commit 在当前仓库存在；
2. 规格文件首次提交的 commit（冻结点兜底）；
3. 都取不到 → 基线不可得，走 §3.3 fail closed。

注意：与 diff 口径的区别只有最后一格——diff 的兜底二「取 HEAD」在归因
里**不成立**。基线不可得只许 fail closed，不许退回 `HEAD` 冒充基线：
`HEAD` 是切片分支尖端，拿它当基线等于和自己比，结论恒为「无回归」，
那是假放行。规格首次提交的 commit（第 2 项）仍可用作兜底。

### 8.3 重跑粒度与命令拼装：按运行器分级复用现有收窄

归因重跑的最小单位是**用例名**（`failures[].test`），不是文件。
收窄手段按运行器分级，全部复用阶段一已有的确定性实现：

| 运行器 | 基线重跑方式 | 依据 |
|---|---|---|
| `ctest` | 清单文件 `--tests-from-file`（落点用 `resolveCtestManifestPlacement`，写在 `--test-dir` 目录、绝对路径引用） | ADR-096 已选定；不用 `-R` 正则（Windows `cmd` 管道符陷阱） |
| `gtest`（裸） | `--gtest_filter` 精确拼名 | 仅当命令含 gtest 二进制；拼不出则退回整命令 |
| `node-tap` / `node-spec` | **整条失败命令原样重跑**（基线目录下全跑该命令），再按用例名比对 | 本仓 `pnpm test` 即此类；无用例级过滤手段，不臆造 `--test-name-pattern` 之类未验证拼法 |
| `jest` / `vitest` | 整条失败命令原样重跑，同上 | 同上 |
| `unknown` | 不重跑，不放行（§8.1） | 宁可 fail closed |

- **前置阶段照跑**：baseline 目录里先按门禁命令的 `phase` 跑 configure/build
  （复用 `orderGateCommands`），再收窄重跑 test 阶段。基线构建失败 =
  基线不可得 → fail closed（§3.3）。
- **假绿防线**：收窄重跑后必须用 `verifyNarrowedTestsRan` 验真
  （`--tests-from-file` 没匹配到用例时 ctest 退出码是 0）。验真不过 =
  基线不可得 → fail closed，不许据此放行。
- **比对口径**：基线重跑的失败用例集合 ⊆ 本片失败集合（按测试名全名精确
  比对，去重后比较），逐命令、逐用例判定，不按文件近似。
- **命令超时**：沿用该命令自身的 `timeoutSec`（`GateCommand.timeoutSec`
  优先于全局）；基线重跑不另设新超时口径。基线重跑总耗时计入
  `gate.result.totalDurationMs` 的归因说明字段，不改变其原语义。

### 8.4 归因处置：逐用例判定，整体「全容忍才放行」

| 情形 | 处置 |
|---|---|
| 失败用例在基线**全部仍失败** | 既存失败 → 放行，`baselineTolerated` = 全部失败用例 |
| **混合**：部分基线仍失败、部分基线通过 | 整体判失败（真回归未清零不放行）；事件仍记 `baselineTolerated` = 基线仍失败的子集，`baselineRegressed` = 基线通过的子集，让人看到「哪几条是它自己的锅」 |
| 至少一条基线通过（无容忍子集） | 本片回归 → 照常判失败 |
| 基线不可得 / 验真失败 / 构建失败 / 无用例名 | fail closed，判失败 + `baselineAttribution` 原因 |

### 8.5 事件契约：同一条 `gate.result`，不新增事件类型

给 `gate.result` 增加可选字段（payload 是开放对象，schema 结构不变，
仅在 `contracts/schemas/event-envelope.json` 的事件说明中注明）：

- `baselineTolerated?: string[]` —— 基线仍失败、被容忍的用例名（保持
  `failedTests` 的首次出现顺序）；阶段二未触发或无容忍子集时**不写键**，
  不写空数组（与阶段一 `failedTests` 的写法一致）。
- `baselineRegressed?: string[]` —— 基线通过、判定为本片回归的用例名；
  无则不写键。
- `baselineCommit?: string` —— 实际用的基线 commit 全称（仅归因执行过
  且取到基线时写；取不到不写，原因在下一字段）。
- `baselineAttribution?: 'tolerated-all' | 'mixed' | 'regressed' |
  'unavailable' | 'no-failed-tests' | 'disabled'` —— 归因结论枚举
  （语义见 §8.4；`disabled` 见 §8.8）；
  `unavailable` 时另附 `baselineUnavailableReason?: string`
  （基线取不到 / 构建失败 / 验真失败 / worktree 建不起来，四选一原文）。

`passed` 的最终值：归因结论为 `tolerated-all` 且其余门禁项
（验收、lint 等）全过时才可为 `true`；其余情形维持阶段一的行为。
签字请求只在最终 `passed === true` 时发起（沿用既有链路，不另造）。

### 8.6 告警与驾驶舱：计数从事件流派生，不落持久状态

- **计数口径（3 次告警，§7.2）**：告警阈值按「用例全名」计数——统计
  全仓事件流中「该用例名出现在 `gate.result.baselineTolerated` 的不同
  `gate.result` 事件次数」，`>= 3` 即该用例处于告警状态。
  计数是每次读事件流现算（纯派生、不写状态文件），主干修好后自然
  不再出现、告警自动消失；不设时间窗口，不需要「清零」动作。
- **驾驶舱呈现**：门禁结果卡片显示「通过（容忍 N 条既存失败）」并可
  展开 `baselineTolerated` 清单（§5）；处于告警的用例在卡片上显式标注
  「已容忍 N 次（≥3）」。§6.1 的「容忍中单独成栏、持续可见」由同一份
  事件派生在 pending/驾驶舱待办中实现，**不在本切片改 pending 的分类
  体系**——pending 只消费既有字段，告警条目后续如需进待办另开切片。
- 告警是呈现层派生，不产生新事件类型，不改判定（`passed` 不因告警
  变红）。

### 8.7 基线目录：临时 worktree 的生命周期与依赖

- **位置**：临时目录不得落在被 gitignore 扫描的工作区根下冒充切片产物；
  实现时用系统临时目录或 `.zelto/` 下的专用临时前缀（与
  `GATE_NARROWING_MANIFEST_PREFIX` 的收窄清单同理：固定前缀 + 可清理）。
  固定名 + 唯一后缀（随机串），并行门禁不互相覆盖。
- **创建**：`git worktree add --detach <dir> <baselineCommit>`；
  创建失败（含磁盘、登记冲突）→ `baselineAttribution: 'unavailable'`，
  fail closed。
- **依赖**：基线目录的 `node_modules` 按既有论证处理——锁文件与主仓
  一致时可 junction 共享（`core/worktree/dependencies.ts` 的既有路径），
  否则独立安装；submodule 按既有口径同步（对齐主仓 pin）。
  依赖装失败 = 基线不可得 → fail closed，不许拿「缺依赖的红」当归因证据。
- **清理**：归因结束必删（`finally`），走 `git worktree remove --force`
  + 目录删除 + `git worktree prune`；删除失败不是致命错误（记
  `baselineAttribution` 原因附言「临时目录清理失败：<path>」），
  但不可静默吞——事件里要留路径让人能收拾。
- **只读**：基线目录禁止任何写进仓库状态的操作（不写事件、不写切片
  文件）；收窄清单文件是唯一允许写入的临时文件，跑完即删。

### 8.8 配置开关：默认开启，一个显式出口

- `GateConfig` 新增可选字段 `baselineAttribution?: boolean`（默认 `true`）：
  `false` = 完全关闭归因，回到阶段一行为（失败即失败，不重跑基线）。
  人显式关时，事件多写 `baselineAttribution: 'disabled'` 并在门禁结果中
  明说「基线归因已关闭，本轮为归因前行为」。这是人主动要求的降级，
  必须可见，不许静默。
- 配置解析在 `core/config/loader.ts` 的 `gate:` 段加同名键
  （与 `submoduleCheck` 同形态：`false` 才关）。

### 8.9 与既有机制的边界（防重复造）

- **作用域收窄（ADR-097）** 只决定本片跑哪些用例，不参与归因；
  归因重跑在基线目录按原命令拼装，不受本片作用域影响。
- **重试收窄（ADR-096）** 是本片内「再试一次」的优化，与基线归因正交：
  归因在整个门禁判失败之后才触发，只看最终 `results`。
- **flaky 的处理**：基线重跑失败用例时，若同一用例基线重跑集合里
  时过时不过（不稳定），按 §8.3 的「⊆ 比对」逐次判定——基线通过即记
  `baselineRegressed`（偏严、安全侧）；不做二次重跑确认，不新增 flaky
  豁免逻辑。事件留痕足够事后定责。
- **C3 / C1 / C4 不变量**：归因全程只读文件 + 本地命令 + 事件，
  不调模型、不触网、无常驻状态；判定结论只落 `gate.result`。

### 8.10 验收口径（阶段二规格的 AC 草案，实施时以规格为准）

1. AC-B1 本片失败用例在基线全失败 → `passed=true`（其余门禁全过时），
   事件含 `baselineTolerated` 全集 + `baselineAttribution='tolerated-all'`。
2. AC-B2 混合 → `passed=false`，`baselineTolerated` 与
   `baselineRegressed` 各自子集正确，`baselineAttribution='mixed'`。
3. AC-B3 至少一条基线通过 → `passed=false`，`baselineAttribution='regressed'`。
4. AC-B4 基线 commit 不存在 / worktree 建不起来 / 基线构建失败 →
   `passed=false` + `baselineAttribution='unavailable'` + 原因；`HEAD`
   不得被冒充为基线。
5. AC-B5 `ctest` 收窄验真：清单没匹配到用例（`No tests were found`）时
   不得放行（假绿防线），用 `verifyNarrowedTestsRan` 同一判据。
6. AC-B6 Node 类命令（以本仓 `pnpm test` 为样本）整命令重跑归因正确；
   抽不出用例名 → `baselineAttribution='no-failed-tests'`，判失败。
7. AC-B7 全绿切片完全不受影响（不建基线目录、不写归因字段）。
8. AC-B8 临时基线目录在成功/失败/异常三条路径下都不残留（可注入故障
   断言目录已删）；清理失败时事件留路径。
9. AC-B9 `baselineAttribution: false` 配置关闭时行为与阶段一一致，
   事件含 `baselineAttribution='disabled'`。
10. AC-B10 告警派生：构造 3 次容忍同一用例的事件流，驾驶舱数据含告警
    标记；<3 次无标记；计数不落任何状态文件。
