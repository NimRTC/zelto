# Slice: adr-170-question-recovery-after-supervisor-death

## 目的

实施 ADR-170（`docs/adr/adr-170-question-recovery-after-supervisor-death.md`）：
**监督进程死亡后，按持久化的 session-id 恢复登记 agent 提问**，不让问题随监督进程丢失。

## 背景

实测（NimRTC B1，2026-12-10）：监督进程因输出管道截断先退出，agent 随后以
`<<<ZELTO_QUESTION` 提问并停笔，但问题从未登记进 `.zelto/questions/` 待答队列——
登记只发生在收尾 `finishRun` 的 `detectQuestion`（`src/cli/commands/question.ts`、
`src/cli/commands/run-finish.ts`）。监督死在收尾之前 → 标记无人解析 →
无 `agent_question` 分类 → reap 按死切片处理。

待答队列本身已持久化（`QuestionStore` + `question.raised` 事件），
本片只补「死亡后恢复登记」这一环，复用既有登记逻辑，不新建通道。

## 范围

要改的：

- `src/cli/commands/question.ts` —— 恢复登记入口：按 session-id 重读输出、幂等判重、登记并挂起
- `src/cli/commands/run-finish.ts` —— 退出边界登记前移：提问登记提到收尾步骤最前且永不抛
- `src/cli/commands/supervisor.ts` —— 收尾异常/死亡路径补恢复登记；任务文件 session-id 落盘时机核对
- `src/core/stall/reap.ts` —— reap 前先恢复扫描，命中提问的切片不判 dead
- `src/cli/commands/info-help.ts` —— `zelto resume` 前置恢复扫描的接线
- `src/adapters/claude-agent-sdk/index.ts` —— 输出增量落盘到会话文件（补持久化缺口）
- `src/adapters/session-store.ts` —— 会话文件输出字段对齐其他 adapter
- `tests/adr-170-question-recovery.test.ts`（**新增**）—— 恢复登记与输出持久化用例

只读参考（**不得修改**）：

- 只读 `docs/adr/adr-170-question-recovery-after-supervisor-death.md` —— 规则真源（已决策：退出边界登记 + 恢复扫描 + 输出持久化）
- 只读 `src/core/question/protocol.ts` —— 提问协议（本片不改外壳/字段解析）
- 只读 `src/hook/**` —— 判定内核

## 需求

- 无（验收口径见下）。

## 验收标准

1. **监督死后、agent 已以问题收尾：问题能被恢复登记** —— 验证方式：单测造持久化 session 输出含完整 `<<<ZELTO_QUESTION` 标记、且收尾从未执行，断言恢复扫描后 `.zelto/questions/` 出现 pending 记录、`question.raised` 事件落盘、切片 `stall.class = 'agent_question'`。
   > **为什么这条不能省**：这就是 B1 的病灶本身。

2. **恢复登记幂等** —— 验证方式：同一 session-id/内容连续扫描两次，断言只登记一条，不产生重复 pending 问题。

3. **无标记不编造** —— 验证方式：输出无标记时恢复扫描不登记、不改切片状态。

4. **恢复命中的切片不被 reap 判 dead** —— 验证方式：单测断言恢复登记为 `agent_question` 后 reap 跳过该切片（ADR-053 排除条件生效）。

5. **登记与正常收尾同构** —— 验证方式：断言恢复路径生成的记录字段（type/severity/question/options）与 `detectQuestion` 正常路径一致，severity 仍由固定表决定（C7）。

6. **判定只读文件、确定性** —— 验证方式：源码检查恢复函数不调用模型、不触网，只读任务/会话文件与事件流（C3）。

7. **退出边界登记前移** —— 验证方式：单测断言 agent 退出后收尾的第一步就是提问登记（排在门禁/审计/签字之前），且登记失败不阻断收尾对问题的处理。

8. **SDK 路线输出落盘可恢复** —— 验证方式：单测造 claude-agent-sdk 会话输出含提问标记、进程内状态已丢，断言从会话文件能重读到该标记并完成恢复登记（证明恢复扫描对 SDK 路线不是假修复）。

9. **现有单测全绿、`npm test` 全绿、`npm run lint` 通过。**

10. **不越界** —— 改动路径全部落在写集内；`docs/adr/adr-170-*.md` 正文不得改动。

## 边界（规格里已定）

- 不改提问协议与队列文件格式；不改事件类型清单；
- 不引入内存态问题状态（C1）；不放宽写集守卫（C9）；
- 不引入第三方依赖（C2）；
- 不做运行中轮询提前登记（已否决，见 ADR-170 §3 末）。

## 已定事项（人已确认）

- 机制：退出边界登记前移 + reap/resume/ask 三入口前置恢复扫描（幂等）；
- 同步补 claude-agent-sdk 输出增量落盘（否则恢复扫描对该路线无效）。
