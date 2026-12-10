# Slice: v4-version-slices

## 目的
本片旨在实现“版本分支切片归属展示”能力：在指定版本分支上逐片列出该分支已合入的切片，信息从事件流与 `promote.executed` 事件中获取，并结合 git commit 证据输出。当前没有关联需求条目，因此本片暂不进入实现，需待人工补齐验收标准后再确认规格与开发范围。

## 范围

要改的（这些是 agent 会去改的文件）：
- `src/cli/commands/version-slices.ts`
- `src/core/promotion/**`

只读参考（不得修改，agent 只许读）：
- 只读 `src/core/events/**` —— 需要读取事件流与归档布局，以正确获取 `promote.executed` 事件。
- 只读 `src/core/slice/**`、`src/core/spec-snapshot/**` —— 需要了解切片状态机与规格快照对外提供的 slice id 列表接口。
- 只读 `src/cli/commands/promote-slice.ts` —— 需要仿照其命令结构，并确认“仅在盘上”策略如何在 commit message 中嵌入事件引用与证据哈希。

## 需求
无（当前没有关联需求条目）。

## 验收标准
1. 在人工补齐关联需求正文并更新本规格的验收标准之前，本片不进行任何代码改动；验证方式：人工核对“需求”章节仍为“无”时，写集路径 `src/cli/commands/version-slices.ts` 与 `src/core/promotion/**` 下不存在本片新增或修改的代码。

## 风险
- 风险：没有关联需求与验收标准，直接开始实现会导致范围蔓延、无法验收；应对：等待人工补齐需求正文并确认验收标准后再开发。
- 风险：`promote.executed` 事件可能分布在活动事件文件和 gzip 归档文件中，直接读取会遗漏历史数据；应对：参考 `src/core/events/**` 的归档合并查询方式。
- 风险：`src/core/promotion/**` 中既有“仅在盘上”策略的核心实现，又有本片新增的查询逻辑，改动可能影响现有 promote 流程；应对：仅新增版本切片归属查询能力，不改动现有 promote 执行路径。
