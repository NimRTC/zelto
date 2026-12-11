# Slice: v3-run-preflight-guard

## 目的

v3-hook-cache 的实战暴露了两个「跑完一整轮才知道」的浪费：冻结基线漂移与架构护栏拦截都只在门禁②（gate）才判定，而 agent 已经跑完、门禁已经花了数分钟。另外 `freeze --refreeze` 静默重锚、gate 的架构拦截只说「未声明依赖×1」不说是哪条边，都让人只能手工翻代码定位。

本切片把这两类判定**前移到起跑前预检**（`zelto run` 在 `startRun` 之前、切片仍 frozen 时失败，无需回滚），并把失败信息补成「可定位、可修复」的形式。

## 范围

要改的（这些是 agent 会去改的文件）：
- `src/core/lifecycle/**`  —— 导出冻结基线校验、refreeze 时打印规格漂移归因证据。
- `src/cli/commands/core-slice.ts`  —— run 起跑前预检里调用冻结基线校验与架构护栏校验。
- `src/core/arch/guard-wiring.ts`  —— 架构护栏结论附带逐条偏离与修复命令提示。
- `tests/**/*.ts`  —— 单测（验收测试由本规格的验收标准物化，agent 不直接改）。

只读参考（不得修改，agent 只许读）：
- 只读 `src/core/gate/**` —— 门禁命令执行与签字请求；本片不改变门禁②本身的判定，只复用其判定函数。
- 只读 `src/core/sched/**` —— 调度状态机；本片不改状态迁移。

## 需求

- R1 起跑前预检必须在 `startRun` 之前完成，失败时切片仍是 `frozen`（无需回滚 running）。
- R2 冻结基线漂移（规格内容 / 写集 / 门禁命令 / 验收摘要与冻结时不一致）在起跑前就拦下，错误信息与 gate 同一口径（同一函数、同一措辞来源，不复制判定）。
- R3 架构护栏的 deny 级偏离在起跑前就拦下；失败信息包含每条相关偏离的 from / to / detail，并给出可执行的修复提示（如 `zelto design patch <designId> --module <m> --dep <d>`）。
- R4 `freeze --refreeze` 不得静默重锚：必须在输出里带上规格漂移归因证据（复用 `attributeSpecDrift` / `describeSpecDrift` 的既有输出），让人看到「为什么哈希对不上」再决定。
- R5 所有新增判定必须是确定性的（只读文件、纯计算，不调模型、不触网——C3），并且 CLI 与 Web 复用同一份判定（不各自实现）。

## 设计

- 漂移判定：把 gate 的 `checkFrozenBaseline` 从 `src/core/lifecycle/gate.ts` 的私有函数提升为导出函数（或挪到 `src/core/lifecycle/freeze.ts` 旁），run 预检与 gate 直接 import 同一份实现。
- 护栏判定：run 预检调用现有的 `checkSliceGateGuard(slice.writes, { designRoot, scanRoot })`，与 gate 同源。
- 修复提示：`describeGuardKinds` 之外新增逐条偏离渲染（from / to / detail），修复命令由偏离 kind 映射生成。
- refreeze：在 `src/core/lifecycle/freeze.ts` 的 refreeze 分支里调用既有的 `attributeSpecDrift` / `describeSpecDrift` 并打印。
- 预检入口：`src/cli/commands/core-slice.ts` 的 run 命令里，放在 ADR-171 预检块之后、`judgeDuplicateAgent` 与 `startRun` 之前。

## 验收标准

1. **AC-01 起跑前拦截冻结基线漂移**：切片处于 frozen 且规格文件内容与 `frozenHash` 不一致时，`zelto run` 在起跑前失败，切片状态仍为 `frozen`，错误包含「冻结基线」与归因说明。
   验证方式：单测构造漂移切片（改规格内容后调用 run 预检函数），断言返回失败、状态未变、消息含漂移关键词。

2. **AC-02 起跑前拦截架构护栏 deny**：切片写集涉及未声明依赖时，`zelto run` 在起跑前失败并列出偏离（from / to / detail）与修复提示。
   验证方式：单测注入护栏结论（deny + 一条 undeclared_dependency），断言失败消息包含 `from → to` 与 `design patch` 提示。

3. **AC-03 无漂移无偏离时预检放行**：基线一致、护栏无 deny 时，预检返回通过，不产生额外事件、不改状态。
   验证方式：单测对干净切片调用预检，断言 ok 且切片文件字节不变。

4. **AC-04 与 gate 判定同源**：预检使用的漂移判定与 gate 的 `checkFrozenBaseline` 是同一函数（同一口径），不得复制实现。
   验证方式：单测断言 run 预检与 gate 对同一漂移切片给出相同的漂移条目。

5. **AC-05 refreeze 输出归因证据**：`zelto freeze <id> --refreeze` 的输出包含规格漂移归因（谁在何时改过 / 无法归因时明确说「查不到改动记录」）。
   验证方式：单测构造「规格已改且可归因」与「基线本身不对、无改动记录」两种情形，断言输出含对应归因语句。

6. **AC-06 架构拦截信息含偏离详情**：`zelto gate` 因架构护栏失败时，错误与 `gate.result` 事件包含逐条偏离，而不是只有计数。
   验证方式：单测断言失败消息包含 `src/hook`、`src/core` 与 detail 文本。

7. **AC-07 确定性**：新增判定不调用模型、不触网，只读文件。
   验证方式：单测在屏蔽网络与模型通路的条件下执行预检（沿用仓库既有的确定性测试手段），断言正常返回。

## 风险

1. `core/` 是零第三方依赖区，改动必须只用 Node 内置；应对：门禁的 lint 与架构护栏会兜底，保持纯 TS 实现。
2. 预检重复 gate 的昂贵工作（架构扫描）可能拖慢起跑；应对：预检只做只读判定、不跑测试命令，并复用 `checkSliceGateGuard` 的既有缓存路径。
3. 规格文件解析依赖「范围」「验收标准」章节格式；应对：本规格按仓库既有格式书写，`zelto check` 在冻结前校验。
