# Slice: v3-arch-guard

## 目的

本切片用于落地架构 guard 自动化：把 `zelto arch check` 作为门禁接入 `npm test` 与 CI，将检查结果写入事件流，在 baseline 更新时自动报告模块依赖变化，并优化多 root 扫描场景下的架构检查性能。当前没有已批准的关联需求正文，因此具体实现行为与验收口径需在需求补齐后最终确认；本规格先固定写集边界与只读参考范围。

## 范围

要改的（这些是 agent 会去改的文件）：
- `src/cli/commands/architecture.ts`
- `src/cli/commands/catalog.ts`
- `scripts/arch-guard.mjs`
- `scripts/test.mjs`

只读参考（**不得修改**，agent 只许读）：
- 只读 `src/core/events/**` —— 需对接现有 append-only 事件流，沿用 `.zelto/events/<streamId>/events.jsonl` 布局与归档方式，读取以仿照其写入格式
- 只读 `src/core/contract/**`、`src/cli/commands/contract.ts`、`contracts/schemas/**` —— 需参考契约演进检查如何产生 `contract.breaking` 事件与门禁反馈，确保 arch guard 的门禁输出风格与其一致

## 需求

无

## 验收标准

1. 本切片当前关联需求正文为空，因此不实现任何由需求驱动的具体行为；验证方式：检查需求关联列表确为空，并在规格评审记录中确认。
2. 在关联需求正文补齐后，本规格的验收标准必须按该正文的验收口径逐条重写；验证方式：由需求方在规格评审中确认重写后的验收标准与需求正文的每一条要求一一对应。

## 风险

- 没有关联需求正文，实现内容不明，可能造成返工；应对：在需求补齐前不开展实质实现，先仅完成边界与路径确认。
- 多 root 扫描性能优化不当可能拖慢 CI；应对：改动 `scripts/arch-guard.mjs` 时保留现有可执行路径，并用现有 CI 耗时作为基准对比。
- 写入事件流时若格式与现有 `.zelto/events/<streamId>/events.jsonl` 布局不一致，会被核心事件流模块拒绝；应对：严格只读参考 `src/core/events/**`，按既有事件结构与字段写入。
- `src/cli/commands/catalog.ts` 同时被命令补全模块涉及，修改时可能越过模块边界；应对：只改动与架构 guard 自动化相关的命令逻辑，避免改动补全相关输出结构。
