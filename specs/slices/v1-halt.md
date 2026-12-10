# Slice: v1-halt

## 目的

实现高可用拉闸机制：提供可靠、可恢复、幂等的拉闸入口，使拉闸后正在运行的 agent 进程真正退出，对应切片退回 frozen，并在事件流中写入 `run.aborted` 事件；同时保持 `src/core/halt` 不依赖 adapters，进程终止由 `src/cli/commands/halt.ts` 调用 `src/adapters/process-tree.ts` 完成，确保即使其他模块异常，人工仍可通过独立 halt 命令路径快速收回控制权。

## 范围

要改的（这些是 agent 会去改的文件）：
- `src/core/halt/**`
- `src/cli/commands/halt.ts`
- `src/adapters/process-tree.ts`

只读参考（**不得修改**，agent 只许读）：
- 只读 `src/core/events/**` —— 需要向其追加 `run.aborted` 事件，需读取既有事件写入与工作区隔离约束
- 只读 `src/core/slice/**` —— 需要将切片状态置为 frozen，需读取状态机对外接口与生命周期定义

## 需求

无。

## 验收标准

1. 当前无关联需求正文，本切片的验收标准暂缺；验证方式：待需求正文补齐后，由人工依据其验收口径补充并复核本切片验收标准。

## 风险

1. 进程树终止可能不彻底，导致 agent 进程残留；应对：在 `src/adapters/process-tree.ts` 中实现完整进程树终止策略（如先 SIGTERM 再 SIGKILL），并返回终止结果供 halt 命令记录。
2. 事件流写入失败时，拉闸状态与实际进程状态可能不一致；应对：设计幂等写入与状态持久化顺序，确保拉闸记录可重复回放且不产生重复终止副作用。
3. `src/core/halt` 的依赖最小化约束容易被破坏，误引入 adapters；应对：通过 CLI 命令层注入进程终止能力，核心 halt 只负责编排与状态记录，并在代码评审中检查依赖方向。
