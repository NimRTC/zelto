# ADR-179 · 度量的 `cycle_time` 改为「门禁执行时长」，并修掉单位显示

**状态**：**已实现**（2026-12-10）
**日期**：2026-12-10
**决策者**：人（「检查 zelto UI 上的度量界面……」→ 保留指标名、编号用 169）
**相关**：ADR-010（Web 驾驶舱）、ADR-072（只读面板）、ADR-081（度量读放大）、
ADR-086 §3（一条 `gate.executed`）、C3（确定性）、C4（事件流是唯一证据载体）、
`core/metrics/collector.ts`、`src/adapters/web/frontend/app.js`

---

## 1. 病灶：度量页看着「单位和数值对不上」

人在驾驶舱「度量」页上看到的时间数字大到不可信，单位列也读不懂。
核实后是**四件事叠加**，不是单一 bug：

### 1.1 `cycle_time` 是「首末事件跨度」，不是执行时间

实现（`collector.ts` 的 `cycleTimeFrom`）取事件流**第一条与最后一条**的 ts 相减。

但事件流覆盖切片的**整个生命周期**，签字之后还会长：

- `budget.spent`
- `slice.drift_detected`
- `merge.*`

实测本仓 `.zelto/events`（240 片）：

| 切片 | `cycle_time` | 真相 |
|---|---|---|
| `config-loading` | 4,528,918 秒 ≈ **52 天** | 门禁在 10-16 跑完，最后一条 `slice.drift_detected` 是 12-07 |
| `agent-execution` | ≈ 52 天 | 同上 |
| `clarify-command` | ≈ 52 天 | 同上 |
| `acceptance-abandon` | 约 24 秒 | `gate.executed 03:23:31` → `gate.result 03:23:55` |

所以「大得离谱」是算法的必然结果，不是数据坏了。
**它也回答不了「这片跑了多久」** —— 而这正是度量页被赋予的期望。

另外，函数上方的注释写的是「time from first event to gate.result」，
**与实现（末事件）不一致**，读代码的人会被注释误导。

### 1.2 事件流不保证按时间单调

`EventStream.read()` 只按文件行序返回，**不按 ts 排序**。
实测 240 片里有 **11 片**时间非单调，例如
`policy-edit-command` 中间夹着一条 ts 更早的 `budget.spent`。

于是「first / last」未必是最早 / 最晚，差值可能为负，
再被 `Math.max(0, …)` **静默压成 0** —— 度量上说「0 秒」，而事实是有跨度。

### 1.3 值列与单位列的呈现方式不同

后端值一律按秒返回，前端 `formatMetricValue` 会把秒格式化成
「12 分 30 秒」「1 小时 5 分」，`ratio` 乘 100 显示成 `50.0%`；
但「单位」列仍原样打印 `seconds` / `ratio`。
**值被换算了、单位没跟着换**，于是两列看起来对不上。

### 1.4 「时间」列不携带信息

每行的时间戳是 `new Date().toISOString()`，即**报告生成时刻**，
所有行都一样。它既不表示指标发生的时间，也不能用来排序。

---

## 2. 决策

### 决策一：`cycle_time` 改为「门禁执行时长之和」

> **口径**：按 ts 排序后，把每个 `gate.executed` 与它之后**最近的** `gate.result`
> 配对，累加 `(gate.result.ts − gate.executed.ts)`，单位秒。
> 没有任何完整配对时返回 `null`（不是 0）。

理由：

- 问的是「切片执行了多久」，最接近的既有证据就是门禁的起止（C4：不另造数据源）；
- `gate.result` 的 payload 里已经有 `totalDurationMs`（executor 自己用
  `performance.now()` 量的墙钟时长）。实施时**优先取它**，
  取不到再退回 ts 配对 —— 这样不会把「事件写入的间隙」算进执行时间；
- 一次门禁重跑会产生多对 `executed/result`，**按对累加**是诚实的：
  返工花的时间也是执行时间。返工本身仍由 `rework_rate` 单独表达。

**不做什么**：

- 不新增事件类型（`gate.executed` / `gate.result` 已够；契约零改动）；
- 不改 `rework_rate` / `stall_counts` 的口径；
- 不把 `cycle_time` 改名（保持指标名与 `metrics-def` 契约稳定，
  只改**语义与注释**）—— 若要改名，另开 ADR。

### 决策二：计算前先按 ts 稳定排序

在 `cycleTimeFrom` 内部（以及任何依赖顺序的度量）先按 `ts` 排序，
**不**依赖文件行序。这样：

- 非单调的文件不再产生负跨度或假 0；
- 不再需要 `Math.max(0, …)` 这种「把错误藏起来」的兜底。

排序只影响计算，不回写事件文件（C4：append-only，读时不动）。

### 决策三：单位列显示格式化后的单位，时间列改成指标的时间

前端 `viewMetrics`：

- 单位列：`ratio` → `%`，`seconds` → 可读时长或 `秒`，`count` → `次`；
  或者干脆**去掉单位列**，因为值列已经带了单位（推荐去掉，列越少越好读）；
- 时间列：改为指标自身的时间（如 `cycle_time` 的结束时刻），
  取不到就不显示该列，而不是打印报告生成时刻。

### 决策四：度量页按切片排序、并给出汇总

表格按 `sliceId` 排序（与切片列表一致），并在每组指标上方给出一行汇总
（例如 `cycle_time` 的平均 / 最大），避免长列表只能一行行扫。

---

## 3. 影响

- `core/metrics/collector.ts`：`cycleTimeFrom` 语义变化（纯函数，仍确定性，C3）。
- `src/adapters/web/frontend/app.js`：`viewMetrics` / `formatMetricValue` 显示变化。
- `docs/zelto-技术架构.md` §3.8 的公式表：`cycle_time` 一行同步改。
- 事件流、schema、策略、保护域、门禁判定：**零改动**。
- 既有测试：
  - `tests/metrics-collector.test.ts` 只断言 `name` / `unit`，语义改动后仍应通过，
    但应补一条「值等于门禁起止差」的断言；
  - `tests/metrics-read-once.test.ts` 断言的是「报告与单指标接口的值相等」，
    口径改了它仍然有效（两条路径都走同一个纯函数）。
- **不动** `tests/acceptance/**`。

---

## 4. 验收标准

1. 构造「首末事件相隔很久、但门禁只跑了 10 秒」的事件流，
   `cycle_time` 必须约等于 10，而不是几天。
2. 事件文件里 ts 非单调时，`cycle_time` 不得为负、也不得因
   `Math.max(0, …)` 被压成假 0。
3. 没有完整 `gate.executed → gate.result` 配对时，返回 `null`，
   报告里**不出现** `cycle_time`（与 `rework_rate` 的 null 语义一致）。
4. 度量页的单位列与值列不再互相矛盾；时间列不再显示报告生成时刻。
5. `rework_rate` / `stall_counts` 的值与改动前**完全一致**。

---

## 5. 版本追溯

| 项 | 值 |
|---|---|
| 所属版本号 | （待定） |
| 关联 ADR 编号 | ADR-010 / ADR-072 / ADR-081 / ADR-086 |
| 提交哈希 | （实施提交，见 `git log --grep ADR-179`） |
| 验证方式 | 新增 `tests/adr179-metrics-cycle-time.test.ts` + `npm test` 全绿 + `npm run lint` 通过 |
