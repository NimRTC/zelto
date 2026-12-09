# ADR-166 · 验收标准的编号与覆盖核对：门禁要能回答「规格里的每一条都被验到了吗」

**状态**：**已实施**
**日期**：2026-12-09
**决策人**：人（要求把未开发的缺陷条目开发完 → ZD-053）
**相关**：ADR-033（切片级验收）、ADR-034（验收骨架）、ADR-075（骨架里的断言写法）、
ADR-070（签字复查）、`docs/实战缺陷记录-nimrtc-v14.md`（ZD-053）、
C3（判定确定性）、C4（append-only 事件流）

---

## 1. 病灶（ZD-053）

门禁②只验一件事：验收文件里**有没有非 todo 的真断言**。
它不验「规格里的每一条验收标准是否都被验到」。

实测（nimrtc v1.4）：一片的规格有「协作类纪律 / 行为不变 / 守则 / 公共头未动 / 文档」
四节若干条，其中「`engine_impl.hpp` ≤ 400 行」「公共头 diff 为空」「CHANGELOG 有条目」
**不是测试能表达的**。那一节能放心签，是因为人**逐条手工量过**。
下一次没人逐条量时，「门禁绿 = 全验了」就成了默认路径。

**根因**：验收标准的「条目」与验收文件的「断言」之间没有任何编号或标记关联。
同一件事、两种载体，没有核对机制。

## 2. 决策

| # | 决策 | 依据 |
|---|---|---|
| 1 | **编号是规格侧的 opt-in**：验收标准条目可以在开头写 `AC-NN`（如 `AC-01 用户可见错误是中文`）。**一条编号都没有 → 不核对**（向后兼容，老规格零变化） | 编号进规格格式是契约变化，但要求全仓立刻改写法不现实；opt-in 让新切片逐步用上，老切片行为不变 |
| 2 | **一旦开始编号，就必须完整**：有编号条目时，同章节里没编号的条目判为不通过 | 半套编号比没有编号更危险 —— 核对只覆盖一半，人却以为全覆盖了 |
| 3 | **验收断言名里带同一编号即算覆盖**（`test('AC-01 …')` / `describe('AC-03 …')`）。`test.todo` **不算** | 骨架本来就是按验收标准逐条生成 todo，编号会自然带进用例名；todo 没跑过，不能算验证（与 ADR-034 同口径） |
| 4 | **非测试可表达的条目在规格里声明「谁验」**：`验证方：gate` / `checker` / `human`（可写中文 `门禁` / `检查器` / `人`）。没声明 → 按「测试验证」处理 | 这是 ZD-053 原提议的后半条：不能默默漏掉，必须写明谁验 |
| 5 | **门禁摘要逐条输出 `verified` / `unverified`，不许省略** | 「没验到」必须看得见；`human` 条目永远显示为 unverified（待人验），但不判失败 |
| 6 | **缺覆盖 = 门禁失败**（只对「测试验证」却没被断言的条目，以及没编号的条目） | 门禁是闸门，fail closed。`human` 是**已声明**的待办，不是缺口 |

## 3. 修法

新增 `src/core/gate/criteria-coverage.ts`（纯函数，C3）：

- `extractNumberedCriteria(specText)` —— 从「验收标准」章节的编号条目里抽
  `{ id, text, verifier }`；没编号的条目 `id` 为 `null`。
- `extractAcIdsFromAssertions(files)` —— 扫验收文件，只认**非 todo** 的
  `test(` / `it(` / `describe(` 名字里的 `AC-NN`。
- `evaluateCriteriaCoverage(specText, files)` —— 判定，输出
  `{ applicable, total, verified, unverified, missing, findings }`。
- `formatCriteriaCoverage(report)` —— 渲染成门禁摘要行。

接线：

- `src/core/gate/executor.ts` 的 `runAcceptance`：验收测试跑过之后做覆盖核对，
  结论写进 `AcceptanceOutcome.criteriaCoverage`（`gate.result` 事件的 payload 是
  自由对象，**不是**契约 schema 变更）；缺覆盖时把验收判为 failed。
- `src/cli/commands/gate-sign.ts`：门禁输出里逐条打印覆盖摘要。
- `src/core/spec/skeleton.ts`：骨架头部加一行提示「保留 AC 编号」。

## 4. 边界

- **不改**规格章节契约（`SPEC_SECTIONS`）：编号是条目**内部**的写法，不是新章节。
- **不改**冻结判定：编号缺失不影响 freeze，只影响门禁的验收覆盖核对。
- 核对只在切片级验收**真的跑了**的时候做（`gate.acceptance` 未配 → skipped，零变化）。
- `AC-NN` 只认阿拉伯数字两位编号（`AC-1` 也认，统一归一成 `AC-01`）。

## 5. 不变量核对

- **C1**：无新状态载体，结论只进事件流。✅
- **C2**：`criteria-coverage.ts` 只用 Node 内置。✅
- **C3**：纯字符串解析 + 纯计算，不调模型、不触网。✅
- **C4**：没有新增事件类型 —— 结论挂在既有 `gate.result` 的 payload 上。✅

---

## 6. 版本追溯

| 字段 | 值 |
| --- | --- |
| 所属版本号 | v0.7.1 |
| 关联 ADR 编号 | ADR-166 |
| 提交哈希 | （待回填） |
| 验证方式 | `tests/zd053-acceptance-criteria-coverage.test.ts` 全绿；相关门禁/规格测试全绿；`npm run lint` 通过 |
