# ADR-187：每日自进化闭环（zelto evolve）—— 让 zelto 自己推进自己，止步于待签字

- **状态**：已接受（Accepted，2026-12-24 人对 §8 四项决策全部拍板；本 ADR 是设计真源，实施按 §7 切片推进）
- **日期**：2026-12-24
- **相关**：ADR-018（签字不自动合并）、ADR-056（版本是一等分支）、ADR-121 / ADR-128（不许自动回写计划）、
  ADR-149（事件上链共享原语）、ADR-160（提交归属只是辅助证据）、ADR-174（批次监督）、
  ADR-175（复盘结论回流）、ADR-184（MCP 写工具调用者归因）、
  **ADR-186（签字诚实边界与三元组锚，见 `specs/slices/orbit-p0-sign-honesty.md`，尚在运行中）**、
  `docs/zelto-缺陷修复流程.md`、`docs/zelto-并行自治计划.md`、`zelto-review/orbit-对照-该抄清单.md`
- **关联约束**：C1、C2、C3、C4、C5、C7、C9

---

## 1. 摘要

目标：**每天 zelto 自己扫描自己、自己起草候选、自己在隔离区开发自己、自己跑门禁、自己复盘，
并停在「待签字」等人**。

自动化边界（已由人选定为「只到待签字全自动」）：

| 阶段 | 谁做 | 依据 |
|---|---|---|
| 扫描异常与卡点，产出候选清单 | zelto（确定性计算） | 事件流、debrief、doctor/drift、arch-guard、CI |
| 起草规格草稿 | LLM（**草稿**，C7） | 候选清单 + 仓库事实 |
| 选定候选并确认规格 | **人** | `approved.json` + `specHash` 锚点 |
| `create → check → freeze → run → gate` | zelto（全自动，隔离 worktree） | 人已批准的规格与写集 |
| `sign` / `merge` / `version ship` | **人**（显式命令） | ADR-018、负向清单 |

一句话：**自动化的合法性来自「人批准过的规格哈希」，不是来自 agent 的判断。**
不自动改规格、不自动签字、不自动合并，因此与 C7 和负向清单不冲突。

---

## 2. 动机与实证

### 2.1 已经具备的零件

 Zelto 不是从零造自进化框架，以下能力已在主干：

| 环节 | 现有实现 | 锚点 |
|---|---|---|
| 隔离执行 + 独立监督进程 | `zelto run --detach` / `version start --detach` | `src/cli/commands/supervisor.ts:1`、`batch-supervisor.ts:1`（D-50 / ADR-174） |
| 逐写守卫 + 运行后审计 | PreToolUse hook + 归属判据 | `src/core/audit/attribution.ts:1`、`CLAUDE.md` C9 |
| 分阶段并行与写集冲突 | `planExecutionPhases()` | `src/core/sched/batch.ts`、`engine.ts` |
| 门禁与不假绿 | `verifyAcceptanceRanTests`、`classifyAcceptanceFailure` | `src/core/gate/executor.ts:650-690` |
| 复盘回灌 | `zelto debrief`（生成 / 采纳 / 拒绝） | `src/core/lifecycle/debrief.ts:1`、ADR-175 |
| 隔离工作目录与提交验证 | `dev-worktree.mjs new/verify` | `scripts/dev-worktree.mjs:27-32,563` |
| 架构不变量常跑守卫 | C1–C9 测试 | `tests/arch-guard.test.ts` 等 |

### 2.2 闭环断在哪里

`docs/zelto-缺陷修复流程.md` §8.2 的实测（2026-12-12）：

- `debrief.generated` **35** 条，`debrief.accepted` **0** 条，`debrief.rejected` **0** 条；
- 草稿目录 `.zelto/debriefs/` 17 份，没有一条结论回灌到下一轮。

即「生成 → 人采纳 → 下一轮执行」只走完第一段。另外
`zelto-review/orbit-对照-该抄清单.md` 与 `docs/zelto-可用性优化清单-评审.md`
已经沉淀了带证据锚点的 P0/P1/P2 清单，今天仍以 Markdown 形式靠人手工挑活。

### 2.3 为什么要学 Orbit 的身份落痕

`jianghailong-xy/orbit`（2026-06-15 ~ 12-24）半年 24,480 次贡献中，
约 22,214 次（**90.7%**）来自 `@orbit` / `coordinator` / `Test` / `Orbit Runner` 等
agent 身份，人类主力只有一人。这证明「单人指挥一支 agent 团队」在真实项目里
能跑到 2.4 万提交量级。

 Zelto 要借的是「agent 身份落进证据链」：
`actor` 字段已有（`src/core/events/chain.ts:59`）、promote 的 git 身份有缺省入口
（`src/core/promotion/git.ts:40`）、提交带 `Refs-Slice` trailer
（`src/cli/commands/merge-runner.ts:120`）。同时必须遵守 ADR-160 的结论：
**提交归属只是辅助证据，不是文件归属判据**（`src/core/audit/attribution.ts:44`）。

---

## 3. 关键决策

### D1：`zelto evolve` 是一次性进程，由本机计划任务每日触发

**决策**：每日由**本机计划任务**（Windows 任务计划程序 / macOS launchd / Linux cron，
跑在本人机器上以使用本机 agent 凭据）触发一次 `zelto evolve daily`，跑完即退；
不监听、不常驻、不持有内存状态（人拍板，见 §8 决策 1）。

**理由**：C1 与负向清单明确排除常驻 daemon。本机计划任务负责「每天叫醒」，
zelto 负责「醒来后按文件状态做该做的事」——断电、崩溃、重跑都可从文件恢复。
不用 CI `schedule`：CI 缺本机 agent 凭据，且每日运行成本与可观测性都不如本机。

### D2：两条队列分离——`backlog.json` 与 `approved.json`，批准走显式命令

**决策**：`.zelto/evolve/` 下维护两份文件，职责不混：

| 文件 | 谁写 | 内容 | 能否直接执行 |
|---|---|---|---|
| `backlog.json` | `zelto evolve scan`（确定性） | 当日扫描出的候选，带 `source` / `evidence` / `writesHint` / `digest` | **否**，只供人挑选 |
| `approved.json` | **`zelto evolve approve`**（人的显式命令） | 已批准的条目 + `specPath` + `specHash` + `writes` + `approvedAt` + `approvedBy` | **是**，daily 只取这里 |

`zelto evolve approve <id> --spec-hash <sha>` 是批准入口（人拍板：加命令，见 §8 决策 3）：
写 `approved.json` 并追加 `evolve.candidate_approved` 事件，
`actor` 取显式通道标记（如 `owner-cli`，不写无来源的 `'human'` 字面量），
`via: 'cli'`。批准命令**必须**核对 `<spec-hash>` 与磁盘规格文件的 SHA-256 一致，
不一致则拒绝批准并写事件。LLM 与自动扫描**一律不得调用该命令、不得写 `approved.json`**（C7）。

**理由**：把「发现该做什么」与「批准做什么」分成两个文件和两条命令，
才能让「每天自动开发自己」和「不许自动改规格」同时成立。

### D3：自动 `freeze` 接受，唯一合法性是 `specHash` 锚点

**决策**（人拍板接受，见 §8 决策 4）：daily 自动执行 `create → check → freeze` 的前提是
`approved.json` 条目的 `specHash` 与 `specs/slices/<id>.md` 的实际 SHA-256 一致。
不一致则**拒绝推进并写 `evolve.spec_drift` 事件**，等人重新确认。

**理由**：规格不是 agent 改的，是人批准的既有文件。
这一条把「自动 freeze」从「工具替人拍板」降格为「工具忠实执行人已拍板的冻结」，
与负向清单「自动改规格」不冲突。同时呼应 `orbit-对照-该抄清单.md` #5：
确认必须绑哈希，否则语义编辑会静默顺延旧批准。

### D4：扫描是 `core/` 的纯计算，不评分、不调模型

**决策**：新增 `src/core/evolve/scan.ts`（C2 零第三方依赖、C3 纯计算），
输入为文件与事件流，输出确定性候选列表：

- 扫描源：`debrief` 草稿与 `debrief.rejected` 的理由、`stall.classified` /
  `gate.result` 失败聚集、`drift` / `doctor` / `arch-guard` 结果、
  `sign.revised` / `sign.returned` 的人话、纸面清单的显式登记项
  （`zelto-review/orbit-对照-该抄清单.md`、`docs/zelto-可用性优化清单-评审.md`、
  缺陷 D 档）。
- 每条候选必带：`source`、`evidence`（事件 id / commit / 文件路径）、
  `writesHint`、`digest`。按确定性规则排序，**不产出 0–100 评分**（ADR-175 D9）。
- LLM 只能通过上层端口补 `proposal` / `narration` 草稿字段，
  不参与筛选、排序、判定（C7；同 ADR-175 的 `NarrationPort` 形状）。

**理由**：`docs/zelto-缺陷修复流程.md` §7.3 的三类证据（文档 + 仓库 + 真实事件流）
本来就是可判定输入；把扫描做成纯计算，才经得起事后审计。

### D5：每日闭环的精确步骤与停点

```
外部调度器每日触发
  │
  ├─ 0. 幂等检查：读 .zelto/evolve/daily-YYYYMMDD.json；已完成则直接退
  ├─ 1. 独立 worktree：scripts/dev-worktree.mjs new evolve-YYYYMMDD
  │     （dist/ 复制、.zelto 本地状态复制、dist-test/ 按本工作树重编）
  ├─ 2. evolve scan    → backlog.json + evolve.scanned（确定性）
  ├─ 3. debrief 生成   → 复盘草稿 + debrief.generated（进入次日 scan 输入）
  ├─ 4. 读 approved.json，逐条校验 specHash
  │     不一致 → evolve.spec_drift，跳过该条，不停整批
  ├─ 5. 对通过校验的条目，按批次阶段执行（最多 N=3 片，人拍板；成本闸门）：
  │       zelto create --from-spec → check → freeze
  │       → zelto run --detach（逐写守卫 PreToolUse + 运行后审计，C9）
  │       → zelto gate（失败即停、写事件，**绝不 --hotfix 绕过**）
  │       → 自动请求签字 → sign.requested
  ├─ 6. 写 daily-YYYYMMDD.json 汇总 + evolve.run_finished
  └─ 7. 进程退出；人收到 inbox 待签字列表，显式 zelto sign / zelto merge
```

**硬停点**：`sign.requested` 之后没有任何自动动作。
evolve actor 不得产生 `sign.approved`、`merge.completed`、`version.integrated` 事件。
这条由事件流断言守死，而不是靠注释。

### D6：失败、断电与幂等（C1 / C4 / C9）

- 每日进度文件 `.zelto/evolve/daily-YYYYMMDD.json` 记录每步完成标记与产物哈希；
  同一天重复触发时已完成步骤跳过，绝不重复 `freeze` / `run` / `gate`。
- 任一步失败：写事件、保留 worktree 供复现、进程以非 0 退出。
  **不跳过门禁、不放宽写集、不绕过 policy、不自动重试超过配置上限**
  （沿用 `.zelto/config.yaml` 的 `gate.retry.max` / `agent.maxRetries`）。
- 所有动作经 `core/events/chain.ts` 上链，保持 hashchain 不断（ADR-149）。

> **修订（2026-12-26，S3 实现收口）**：D6 的「当日已完成」判据必须同时满足
> ①聚合状态 `status === 'finished'` ②每个计划切片都真的记录到 `sign_requested`。
> 只看 `status` 不够——流程在执行中崩溃会留下半截进度，若判据只看状态字段，
> 重跑会被误判为「今日已完成」而永久跳过未完成切片，直接违背 D6 的崩溃可恢复。
> 落点：`core/evolve/planner.ts` 的 `isDailyComplete`，被 `evolve daily` 的幂等检查独占使用；
> 执行前落盘只写中间态 `not_implemented`，`finished` 只在收尾写一次。

### D7：事件类型与契约增量

新增 5 种事件类型（**实施切片中同步改三处真源**：
`contracts/schemas/event-envelope.json`、`src/core/events/stream.ts:25-122` 的 `EVENT_TYPES`、
`src/core/audit/trail.ts:32` 的 `EVENT_SUMMARIES`；由
`tests/event-contract-parity.test.ts` 对账）：

| 事件 | payload 关键字段 | 触发 |
|---|---|---|
| `evolve.scanned` | `sources`, `candidateCount`, `backlogDigest`, `approvedDigest` | 扫描完成 |
| `evolve.candidate_approved` | `id`, `specHash`, `approvedBy`, `via` | 人批准候选 |
| `evolve.spec_drift` | `id`, `expectedHash`, `actualHash` | 批准后规格内容已变 |
| `evolve.run_planned` | `date`, `sliceIds`, `worktree`, `maxSlices` | 当日批次确定 |
| `evolve.run_finished` | `date`, `signRequested`, `gateFailed`, `skipped`, `debriefDrafted` | 当日停到待签字 |

新增 `.zelto/evolve/` 文件布局属于工具状态（C1），需实施切片在
`.gitignore` 中确认忽略策略，并明确 `approved.json` 的备份/恢复口径。

### D8：与现有治理命令的关系

- 不新增审批口：`zelto inbox` / `zelto sign` / `zelto merge` 仍是唯一签字与合并入口（D-48）。
- `debrief` 的采纳白名单（`src/core/lifecycle/debrief.ts:18` 只写计划备注 / 片段 / 提示）
  **不扩大**；`evolve scan` 只是读取草稿与事件，不替人 `accept`。
- 版本归属沿用 ADR-056 / ADR-121：切片目标按 `resolveSliceOwnership` 解析，
  不许兜底合主干。

---

## 4. 前置条件（必须先闭合，否则不动工）

1. **签字诚实边界（P0）**：按 `zelto-review/orbit-对照-该抄清单.md` #4 / #5 与
   `specs/slices/orbit-p0-sign-honesty.md`（正在运行中的切片，ADR-186），
   使 `SignRequest`（`src/core/gate/sign.ts:10-30`）加三元组哈希锚
   （`frozenHash + boundaryHash + acceptanceDigest`），
   CLI 的 `decidedBy` 不再硬编码 `'human'`（`src/cli/commands/gate-sign.ts:675,678`、
   `src/cli/commands/inbox.ts:100`），并落实 ADR-184 的 actor/via 口径。
   **没有这一步，每日自动产出的签字请求经不起「谁批准的」这一问。**
2. **契约同步**：D7 的 5 个事件类型三处对齐，`event-contract-parity` 全绿。
3. **隔离工作目录**：每日跑在独立 worktree，遵守 `AGENTS.md` 的多会话纪律，
   不在主仓工作树直接跑自动开发。

---

## 5. 不变量自查

| 约束 | 本设计如何守 |
|---|---|
| C1 状态只在文件里 | `backlog.json` / `approved.json` / `daily-YYYYMMDD.json` / 草稿全落 `.zelto/evolve/`；一次性进程无常驻内存状态 |
| C2 `core/` 纯洁 | `src/core/evolve/scan.ts` 只用 Node 内置，不 import `adapters/`、`llm/` |
| C3 判定确定性 | 扫描、排序、哈希校验、停点判定全为纯计算；模型只能补草稿文本 |
| C4 append-only 事件 | 5 类新事件经 `core/events/chain.ts` 上链，不覆盖历史事件 |
| C5 保护域不可覆盖 | `policy/**`、`AGENTS.md`、`contracts/schemas/**`、`specs/slices/**`（已冻结文件）不在任何自动写集内；策略锚点不动 |
| C7 `llm/` 只产草稿 | LLM 仅补候选说明与规格草稿；不筛选、不批准、不冻结、不判定 |
| C9 写集预约运行时强制 | 自动 `zelto run` 走与人工完全同一条 PreToolUse 守卫 + 运行后审计；预约缺失 fail closed |

**负向清单自查**：不常驻 daemon（D1）、不一键批准 / 不自动合并（D5）、
不自动改规格（D3）、不重造 agent 编排引擎（复用 `supervisor.ts` / `batch-supervisor.ts`）、
不路由自动学习（D4）、不做完整 GUI。

---

## 6. 验收标准（这个框架做成没有）

1. 连续 7 天由调度器触发，每天产出 `evolve.scanned` 与 `backlog.json`，无人工干预。
2. 给定 `approved.json` 中 1 条通过 `specHash` 校验的条目，daily 自动走到
   `sign.requested`，期间 `spec.frozen` 的哈希与批准锚点逐字节一致。
3. 同一天重复触发两次，`daily-YYYYMMDD.json` 幂等，不产生重复 `spec.frozen` / `run.started`。
4. 篡改已批准切片规格后重跑：产出 `evolve.spec_drift`，该片不执行，其余片不受影响。
5. 连续 7 天由 evolve actor 发起的 `sign.approved` / `merge.completed` / `version.integrated`
   均为 **0**（事件流断言）。
6. 至少一条 `debrief` 草稿的结论进入次日 `backlog.json`（闭环回灌）。
7. `pnpm test`（含 `arch-guard` 与 `event-contract-parity`）全绿；每日 worktree 与主仓互不污染。

---

## 7. 实施切片拆分（提案，待排期）

| 序号 | 切片 | 内容 | 依赖 |
|---|---|---|---|
| S0 | `evolve-sign-honesty` | §4 前置 1：与运行中的 `orbit-p0-sign-honesty` 合并推进，避免重复实现 ADR-186 | 无（已在运行） |
| S1 | `evolve-events-contract` | §4 前置 2：5 个事件类型三处同步与测试 | 无 |
| S2 | `evolve-scan-core` | `core/evolve/scan.ts` 纯计算 + `zelto evolve scan` | S1 |
| S3 | `evolve-daily-loop` | `approved.json` 校验、`evolve daily`、worktree 隔离、幂等与停点 | S0, S1, S2 |
| S4 | `evolve-agent-identity` | runner/coordinator 身份贯通事件流与 `Refs-Slice` 提交（ADR-160 口径） | S3 |

---

## 8. 已定决策（2026-12-24 人拍板）

1. **每日触发方式** → **本机计划任务**（Windows 任务计划程序 / launchd / cron），
   非 CI `schedule`；理由见 D1。
2. **每日自动推进片数上限 N** → **3**（上限，不是配额；本仓 `.zelto/config.yaml` 的
   `budgetLimitUsd: 20` 仍为最终成本闸门）。
3. **`approved.json` 的批准形式** → **加命令** `zelto evolve approve <id> --spec-hash <sha>`，
   写 `approved.json` + `evolve.candidate_approved` 事件；理由见 D2。
4. **自动 `freeze`** → **接受**，但仅限 `specHash` 与人已批准条目；理由见 D3。
