# Slice: gate-baseline-attribution

## 目的

门禁失败时，人只看到「门禁未通过」，看不到**哪几条用例红了**的机器可读清单，
更无法回答「这些红是不是本片造成的」。本片是 ADR-180 的**阶段一**：
门禁失败时把失败用例集合提取出来并写进事件流，为后续的基线归因（阶段二）
准备确定性数据。

本片**不改变**门禁的通过/失败判定 —— 只做「失败集提取 + 事件记录」。

## 范围

要改的（这些是 agent 会去改的文件）：

- `src/core/gate/executor.ts` —— 在 `gate.result` 事件里聚合失败用例清单。
- `src/core/lifecycle/gate.ts` —— 失败路径的 facts 也带上同一份清单。
- `contracts/schemas/event-envelope.json` —— 事件契约说明同步（目标字段）。
- `src/adapters/web/frontend/app.js` —— 驾驶舱门禁结果卡片展示失败清单。
- `tests/**/*.ts` —— 单元测试。
- `tests/acceptance/gate-baseline-attribution/acceptance.test.cjs` —— 验收断言。

只读参考（不得修改，agent 只许读）：

- 只读 `src/core/gate/diagnostics.ts` —— 失败摘要提取已经存在
  （`GateFailureExtraction.failures[].test`），本片复用，不重写。

## 需求

- R1 门禁失败时，`gate.result` 事件的 payload 必须带 `failedTests: string[]`：
  所有失败命令抽出的失败用例名去重合并；抽不出名字的跳过而不是造假名。
- R2 同一份清单必须同时出现在 `gate.result` 的每条失败命令的 `failures`
  里已有的结构化摘要中（不另写一份），顶层 `failedTests` 只是它们的聚合。
- R3 门禁**通过**时不写 `failedTests`（字段不出现，不写空数组）。
- R4 判定结果不变：加了清单前后，同一输入的 passed 结论完全一致。
- R5 判定确定性：只读既有命令输出、纯计算（C3），不调模型、不触网。
- R6 驾驶舱门禁卡片在有 `failedTests` 时逐条列出，没有时行为不变。

## 设计

- 失败集来源：`src/core/gate/diagnostics.ts` 已经抽出结构化失败摘要
  （`GateFailureExtraction.failures[].test`），executor 在每条命令执行后已有该结果。
- 聚合点：`src/core/gate/executor.ts` 写 `gate.result` 的地方
  （通过 / 失败两处），由各命令的 `failures` 派生顶层 `failedTests`
  （去重、保持出现顺序、跳过空名）。只在**失败**时写。
- 失败路径的 facts：`src/core/lifecycle/gate.ts` 的 `runGateCommands` 失败分支
  把同一份聚合放进 outcome facts，CLI 与 Web 共用同一份口径（ADR-086 §1）。
- 契约说明：`contracts/schemas/event-envelope.json` 的 payload 是开放对象
  （`"payload": { "type": "object" }`），不需要改 schema 结构；
  在事件类型说明里注明 `gate.result` 新增可选字段 `failedTests`。
- 驾驶舱：`src/adapters/web/frontend/app.js` 的门禁卡片渲染函数读取
  `failedTests`，有则逐条列出，无则走原路径。
- 判定不变：`failedTests` 只在既有 `passed` 判定完成后派生，不参与任何判定。

## 验收标准

1. **AC-01 失败时写清单**：一条失败的测试命令，抽出 2 条失败用例名，
   `gate.result` 的 payload 里 `failedTests` 恰好是这 2 条（去重后）。
   验证方式：构造带失败输出的门禁执行，断言事件的 `failedTests`。

2. **AC-02 与既有 failures 同源**：`failedTests` 的每一项都出现在
   同一条事件里某条命令的 `failures[].test` 中，不凭空造名字。
   验证方式：逐项反查。

3. **AC-03 通过时不写**：门禁通过的事件里没有 `failedTests` 键。
   验证方式：`Object.hasOwn(payload, 'failedTests') === false`。

4. **AC-04 判定不变**：同一输入下，`passed` 的值与不聚合清单时一致。
   验证方式：对失败与通过两种输入分别断言 `passed`。

5. **AC-05 确定性（C3）**：`core/gate` 与 `core/lifecycle` 的改动不引入
   模型调用或网络访问，只读命令输出、纯计算。
   验证方式：架构护栏与依赖扫描；单测不注入任何模型通路。

6. **AC-06 驾驶舱展示**：门禁结果卡片有 `failedTests` 时逐条渲染，
   没有时不变。
   验证方式：前端可读性测试断言渲染函数对两种输入的输出。

## 风险

1. 失败用例名抽不出（非标准运行器）时清单为空，可能被误读成「没有失败」；
   应对：只在失败命令存在时写字段，且与 `reportedFailureCount` 并列呈现
   「还有 N 条没抽到」。
2. 顶层聚合与 `failures` 各自演化导致两份口径漂移；
   应对：顶层由 `failures` 聚合而来，单测锁住同源关系（AC-02）。
3. 把「记录」顺手做成「放行」；应对：本片明确不改判定，AC-04 锁住。
