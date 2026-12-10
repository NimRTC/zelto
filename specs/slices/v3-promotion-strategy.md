# Slice: v3-promotion-strategy

## 目的
本片实现「仅在盘上」完成片进版本分支策略：完成片的写集在磁盘上、`.zelto/` 被 gitignore 时，仍能以可审计的方式进入版本分支。达成结果：交付 `src/core/promotion/**` 策略核心与 `promote-slice` 命令，以写集运行时强制校验 + commit message 嵌入事件引用/证据哈希为策略核心，保证推广动作来源可追溯、不受 gitignore 影响、全过程可审计，并与核心事件流、切片状态机、规格快照兼容。

## 范围
要改的（这些是 agent 会去改的文件）：
- `src/core/promotion/**`
- `src/cli/commands/promote-slice.ts`

只读参考（不得修改，agent 只许读）：
- 只读 `src/core/events/**` —— `promote.executed` 事件需按既有 append-only 事件流布局（`.zelto/events/<streamId>/events.jsonl`）与归档布局（`archive/*.jsonl.gz`）写入，并兼容完整性校验与跨活动/归档的 trace 查询；需仿照现有事件写入方式。
- 只读 `src/core/slice/**` —— 推广前需读取切片生命周期状态（frozen/active、拉闸退回 frozen）与 slice id 列表接口，判断切片是否处于可推广状态。
- 只读 `src/core/spec-snapshot/**` —— 写集运行时强制校验需对照切片规格快照的写集边界，并参照 `spec.diff` 事件的写入方式处理执行后差异。
- 只读 `src/cli/commands/version-slices.ts` —— 该命令消费 `promote.executed` 事件并输出 git commit 证据；本片写入的事件字段必须与其读取方式兼容。

## 需求
无

## 验收标准
1. 需人补齐：本片没有关联需求正文（`# 关联需求` 为空 `[]`），验收口径与测试形态待需求人补充并确认后再定稿；确认前本列表无可判定条目，不对任何行为作判定。验证方式：以需求人最终补充并确认的需求正文为准，逐条替换本条目并补全验收标准。

## 风险
1. 验收口径缺失：无关联需求正文，规格未定稿，实现可能偏离需求人后续补充的验收口径；应对：以设计上下文模块职责作为临时实现依据，将候选验收口径留档，待需求补齐后逐条对齐，不在确认前宣称完成。
2. `src/core/promotion/**` 同时被「版本分支切片归属展示」模块消费：改动 `promote.executed` 事件字段或 commit 证据格式会破坏 `version-slices.ts` 的分支切片展示；应对：只读参考 `version-slices.ts`，保持事件字段与既有消费逻辑兼容，并用该命令自测解析本片产出的事件。
3. 事件流与归档属只读模块：若 `promote.executed` 事件写入位置、行格式或归档后读取方式不匹配，完整性校验与 trace 查询会漏读；应对：实现前先读 `src/core/events/**` 的事件布局、归档读取与校验逻辑，严格仿照现有事件写入。
4. commit message 嵌入格式未定：设计只要求嵌入事件引用与证据哈希，未规定精确格式；格式不可稳定解析会断审计链；应对：定义固定键值格式（事件引用含 streamId 与事件序号，证据哈希用 sha256），并用 `git show -s --format=%B` 自测解析。
5. 写集运行时强制校验可能被 gitignore 影响：若校验依赖 git 追踪状态，会误判或漏判写集文件；应对：校验以磁盘文件系统存在性与内容哈希为准，不依赖 git 追踪状态。
