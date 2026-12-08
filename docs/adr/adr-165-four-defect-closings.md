# ADR-165 · 四条缺陷的收尾：可见度、告警档、判定一致性与基线长存

**状态**：**已实施**（2026-12-08）
**日期**：2026-12-08
**决策人**：人（A–D 四项一并拍板「都做了」）
**相关**：ADR-160（归属判据）、ADR-163（预算闸门要造得出才算有）、
ADR-144（产物登记表 —— 单一真源）、ADR-154（保护域扩张）、
`docs/实战缺陷记录-nimrtc-v14.md`（ZD-052 / ZD-061 / ZD-068 / ZD-069）、
C1（状态只在文件里）、C2（`core/` 零第三方依赖）、C3（判定确定性）、
C4（append-only 事件流）、C9（写集预约运行时强制）

---

## 1. 为什么这四条要一起做

四条缺陷看起来无关（一处报告、一处测试、一处预算、一处文案），
但它们**是同一族问题的最后一层**：

> **「事实已经存在，但没人能一眼看到它。」**

- ZD-052：改动幅度**已经是 git 事实**，但报告只说「改了 6 个文件」；
- ZD-068：花费**已经在账上**，但闸门只有「超了才叫停」一档；
- ZD-061：环境的**形状**没人管，于是同一个用例时红时绿；
- ZD-069：判定**已经正确**，但提示的语言与项目其它地方不一致。

前两轮（ADR-163 / ADR-164）修的是「事实**不存在**」——
闸门造不出开火量、收尾挂住没人看得见。
这一轮修的是「事实**存在但看不见**」。

**四条的共同做法**：**不新增判定，只把已有事实搬到人眼前。**
这与 ADR-157「判不了 ≠ 判为安全」是同一原则的另一面：
「判到了」也要**说得出来**，否则等于没判。

---

## 2. 决策记录

| # | 决策 | 依据 |
|---|---|---|
| 1 | **ZD-052 只做「报告列出增删行数」这一半** | 另一半（区分「工作区文件」与「运行期一次性产物」）动的是 **policy 判定口径** → 要过 policy 锁、要单独 ADR。本 ADR **不碰 policy 判定** —— 只加可见度 |
| 2 | **二进制文件的增删行数给「不适用」而不是 0** | ADR-033：「不知道」与「没有」必须能区分。给 0 = 把「无意义」说成「没变」 |
| 3 | **可疑改动的判据：绝对量 + 相对量都要看** | 「-5 行」在 5000 行的大文件里是 0.1%，在 20 行的小文件里是 25%。只看绝对量会漏掉小文件被整个删掉 |
| 4 | **软阈值只告警，不停手** | 停手是**硬闸门**的权限。软阈值的职责是「让人和 agent 提前知道快到了」，从而**有机会自己收手** |
| 5 | **软阈值默认 80%** | 90% 时留给「收手」的时间太少 —— 闸门的轮询间隔本身是分钟级。80% 给了至少两轮轮询的余量 |
| 6 | **软阈值比例非法时用默认值**（不报错、不静默改成 0） | `0` 会让告警变成「立刻告警」，`>1` 等于关掉。两个都是「看起来配了、实际没用」—— 必须夹回默认 |
| 7 | **ZD-069 提示改中文，但保留英文短语在括号里** | 中文在前 = 人看到的是中文；英文短语保留 = 可 grep、既有断言（`/protected domain/i`）仍匹配、历史事件流里说过的话仍搜得到 |
| 8 | **ZD-061 的规则只抓「整张 `process.env`」** | `process.env.FOO` 读单个变量是**一个确定的值**（不会随终端漂移）；`process.env` 是**一整张表**（内容取决于跑测试的 shell）。前者允许，后者拒绝 |
| 9 | **基线快照与事件流**双写**，不是「搬」** | 事件流是 C4 的追溯载体，不能删；产物目录可能被清。两个都在 = 精确档；只剩一个 = 精确档；都没了 = 退弱档（**仍然正确**，只是不够精确） |
| 10 | **基线快照**幂等** —— 已存在时不覆盖** | 归属判据要的是「**开工那一刻**」的基线。重试会重拍基线，覆盖 = 把「开工那一刻」换成「重试那一刻」→ 越界判定漂移 |
| 11 | **快照读不到返回 `null`，不是空数组** | 「没有快照」（判据退弱档）与「快照说当时很干净」（判据精确）必须能区分。压平 = 「快照丢了」被当成「当时很干净」→ **假精确** → 假红灯 |

---

## 3. ZD-052：写集内改动的增删行数

### 3.1 病灶

实测（NimRTC Track R wave 3，2026-12-03）：agent 的一次中间态把
`handle_rtcp` 从约 243 行压成 10 行。

那次改动**全程合法** —— 文件在写集里，hook 照常放行，
门禁也只问「构建过不过、测试绿不绿」。
于是「一个函数被削掉 96%」在收尾报告里**完全不出现** ——
报告只说「改动了 6 个文件」。

而同一轮里，**真正被拦下的是无害的东西**：
agent 想把 `cmake --build` 的日志落到 `build/configure.log`，
被判「越界写入」。

> 守卫拦住了无害的那一下，放过了危险的那一下。

### 3.2 修法（只做独立可做的那一半）

**报告里列出写集内每个文件的增删行数** —— 不是拦，是让人第一眼看到。

新增 `src/core/progress/line-delta.ts`：

- `parseNumstatLine` / `parseNumstat` —— 解析 `git diff --numstat`；
- `isSuspiciousDelta` —— 判「这个改动值得多看一眼吗」；
- `formatDeltaLine` —— 渲染成人能看的一行；
- `pickSuspiciousDeltas` —— 只挑值得看的（报太多就没人看了）。

新增 `src/core/progress/collect.ts` 的 `listLineDeltas(worktree)` ——
读「已暂存 + 未暂存 + 未跟踪」三段差异并累加。

接线：`ProgressReport` 加 `lineDeltas` 字段；
`formatProgressLines` 在写集内改动清单之后加一段
「📉 改动幅度值得核对」。

### 3.3 为什么这一段**不在**越界清单里

越界清单单列（那是「把这一轮废了的东西」）；
增删行数是**写集内**的改动（合法但可能有问题）。

两件事混在一起会让人以为「报了 = 越界」→ 麻木。
所以措辞明说：「这些**在写集内**，不越界，但看一眼」。

### 3.4 边界

**另一半没做**：区分「工作区文件」与「运行期一次性产物」
（`build/`、`/tmp/` 显式 allow）。那动的是 **policy 判定口径**，
要过 policy 锁、单独写 ADR（ADR-052 的「剩余问题」里记着）。

---

## 4. ZD-068：预算软阈值

### 4.1 病灶

闸门只有「超过上限才叫停」一档。

而实测（R4：$15.34 / 上限 $6.00）说明了一件事：

> **等到超限才叫停，人已经花掉了 2.5 倍的钱。**
> 叫停只挡住「继续烧」，挡不住「已经烧的」。

### 4.2 修法

`RuntimeBudgetGuard.check()` 新增第四态 `warning`：

```ts
export type BudgetCheckResult =
  | { status: 'ok'; spentUsd: number; limitUsd: number }
  | { status: 'warning'; spentUsd: number; limitUsd: number; threshold: number }
  | { status: 'exceeded'; spentUsd: number; limitUsd: number }
  | { status: 'unknown'; spentUsd: null; limitUsd: number };
```

判据是**比例**（`spent / limit`），不是绝对金额 ——
上限 $1 与上限 $100 的「接近」是不同的比例。

**告警只发一次**（每轮轮询喊一遍会把终端刷爆）。

接线：单片前台路径（`core-slice.ts`）、并行路径（`parallel-executor.ts`）、
后台监督路径（`core-slice.ts` 的 detach 分支）——
三条路径**同一口径**。

### 4.3 配置

`.zelto/config.yaml` 顶层：

```yaml
budgetLimitUsd: 6
budgetWarnThreshold: 0.8   # 不配 = 默认 0.8
```

范围必须在 `(0, 1]` 内 —— 越界按「没配」处理（用默认 0.8）。

### 4.4 措辞（三条，缺一条就白说）

1. **说清这是告警不是拦截** —— 人看到「预算」两个字就以为被停了；
2. **说清还能烧多少** —— 「已经 80%」不给出还剩多少，
   人没法判断「要不要现在收手」；
3. **给出行动方向** —— 该做什么（收手 / 调上限 / 接受超出）。

---

## 5. ZD-069：准入提示改中文

### 5.1 病灶

`evaluateWriteSet` 的提示全是英文
（`Write-set path is inside the protected domain`），
与项目其它中文提示不一致。

判定**完全正确**（从 `PROTECTED_PATTERNS` 派生）——
这纯粹是一致性问题。

### 5.2 修法

**中文在前、英文短语保留在括号里**：

```
写集路径落在保护域内，不允许修改：policy/policy.yaml（inside the protected domain）
```

为什么不把英文删干净：
这些字符串也进**事件流与报告** ——
删掉会让「历史上说过这句话」再也搜不到，
而既有断言（`tests/core/spec/write-set.test.ts` 的 `/protected domain/i`）
也会被迫改。

### 5.3 未做

「存量规格里若有指向保护域的写集条目」——
冻结时被拦是**修正**（以前能过是因为准入层漏判），
但要留痕说明。这条需要一次**存量扫描**，不在本轮。

---

## 6. ZD-061：测试环境隔离

### 6.1 病灶

`tests/agent-env-placeholder-strip.test.ts` 曾把**真实的** `process.env`
传给被测函数。被测函数会剔除「`${VAR}` 形状的未展开占位符」；
只要跑测试的那个终端自己导出了这种形状的变量，
用例的期望值就被终端环境改写了。

> 全量套件的结果**依赖跑测试的那个 shell**。
> CI 上绿、本机红，或反过来 —— 人开始不信红灯。

### 6.2 修法

新增 `scripts/check-test-env-isolation.mjs`，接进 `scripts/test.mjs`
（与 `check-test-tmpdirs.mjs` 同一位置、同一形状）。

判据：`tests/**` 里 `mergeAgentEnv(<arg>, process.env)` —— 第二参是**整张真实环境** → 报。

**只抓「整张表」**：单参 `process.env.FOO` 读单个变量是**一个确定的值**，
不会随终端漂移 → 允许。

解析用**括号配平扫描**（不是正则硬凑）——
实参里可能有嵌套调用、对象字面量、字符串里的逗号；
解析不出来就**不猜**（猜错 = 漏报或误报，两个都比「不知道」坏）。

### 6.3 边界

规则只管 `mergeAgentEnv` 这一个入口。
别的函数将来若也接受「环境表」当输入，
需要再加一条 —— 本轮只堵已知的那个洞。

---

## 7. ADR-160 开放问题 5：基线快照的长存

### 7.1 病灶

基线（D-29 预置脏快照）是**归属判据的唯一精确来源**。
它原本只住在 `reservation.acquired` 事件的 payload 里 ——

> **事件流可能被清理**（归档、压缩、清理旧切片）。
> 清理之后，归属判据从「精确档」掉到「弱档」—— 而**掉档没人知道**，
> 报告里只说「越界 8 条」，不说「判据很弱」。

### 7.2 修法

新增 `src/core/audit/baseline-snapshot.ts`：

- `writeBaselineSnapshot(artifactsDir, snapshot)` —— **幂等**（已存在不覆盖）；
- `readBaselineSnapshot(artifactsDir, sliceId)` —— 读不到返回 `null`。

接线：
- `installRuntimeGuard` 在写 `reservation.acquired` 之后**双写**一份到
  `.zelto/artifacts/<sliceId>.baseline.json`；
- `attributeSlice` 新增 `artifactsDir` 选项：
  **事件流优先**（C4 的唯一载体），事件流读不到才用快照兜底。

### 7.3 为什么是「双写」不是「搬」

| 两个副本都在 | 只有一个 | 都没了 |
|---|---|---|
| 精确档 | 精确档 | **退弱档**（仍然正确，只是不够精确） |

- 事件流是 C4 的追溯载体，**不能删**；
- 产物目录可能被清（`zelto clean`）—— 那时还有事件流兜底；
- 两个都没了 → 退弱档。**不会退成「假精确」**（那才是危险的）。

---

## 8. 影响面

| 文件 | 改动 |
| --- | --- |
| `src/core/progress/line-delta.ts`（**新增**） | 增删行数的解析、判据、渲染 |
| `src/core/progress/collect.ts` | 加 `listLineDeltas(worktree)` |
| `src/core/progress/report.ts` | `ProgressReport` 加 `lineDeltas`；`formatProgressLines` 加「改动幅度值得核对」段 |
| `src/core/progress/index.ts` | 出口加新模块 |
| `src/cli/commands/progress-collect.ts` | 采集增删行数（排除托管文件与越界文件） |
| `src/core/budget/runtime-guard.ts` | `BudgetCheckResult` 加 `warning` 态；加 `budgetWarningMessage`；加 `DEFAULT_WARN_THRESHOLD` |
| `src/core/config/loader.ts` | 加 `budgetWarnThreshold`（`(0, 1]`） |
| `src/cli/commands/core-slice.ts` | 前台 + 后台两条路径接软阈值告警 |
| `src/cli/commands/parallel-executor.ts` | 并行路径接软阈值告警 |
| `src/cli/commands/run-support.ts` | `createRuntimeBudgetGuard` 接 `warnThreshold` |
| `src/core/spec/write-set.ts` | 准入提示改中文（英文短语保留） |
| `src/core/audit/baseline-snapshot.ts`（**新增**） | 基线快照的读写（幂等 + 版本） |
| `src/core/audit/attribution.ts` | 加 `artifactsDir` 兜底 |
| `src/cli/commands/runtime-guard.ts` | 拍基线时双写快照 |
| `scripts/check-test-env-isolation.mjs`（**新增**） | ZD-061 的守门脚本 |
| `scripts/test.mjs` | 接入环境隔离检查 |
| `tests/acceptance/write-set-guard.cjs` | 传 `artifactsDir` |
| `tests/zd052-zd061-zd068-zd069-closings.test.ts`（**新增**） | 四项 + 基线快照的守门测试 |

---

## 9. 不变量核对

- **C1**（状态只在文件里）：基线快照写在 `.zelto/artifacts/` 下 —— 文件。✅
- **C2**（`core/` 零第三方依赖、不 import `adapters/`）：
  `line-delta.ts` / `baseline-snapshot.ts` 只用 Node 内置。✅
- **C3**（判定确定性）：新增的全是纯计算 + 文件读取，不调模型、不触网。✅
- **C4**（append-only 事件流）：**没有新增或修改事件类型** ——
  快照是**另一个副本**，不是新事实；事件流仍是唯一载体。✅
- **C5**（保护域外部化）：**没碰** `PROTECTED_PATTERNS`，
  也没碰 policy 判定口径（ZD-052 的另一半明确留到单独 ADR）。✅
- **C9**（写集预约运行时强制）：**没改**写集判定逻辑，
  只在报告里多显示增删行数。✅

**不改 schema**：新增的 `budgetWarnThreshold` 是**配置项**不是契约；
基线快照是 `.zelto/` 下的内部文件，不是切片产物格式的契约变更
（ADR-160 §7 开放问题 5 的原意是「基线要长存」，
本 ADR 用「双写 + 兜底」实现，**不改**切片产物的 schema）。

---

## 10. 版本追溯

| 字段 | 值 |
| --- | --- |
| 所属版本号 | v0.7.1 |
| 关联 ADR 编号 | ADR-165 |
| 提交哈希 | `752d2cd` |
| 验证方式 | `tests/zd052-zd061-zd068-zd069-closings.test.ts` **24 条全绿**；`npm run lint` 通过；`npm test` 单元部分全绿；验收套件与 HEAD 基线逐条持平 |
