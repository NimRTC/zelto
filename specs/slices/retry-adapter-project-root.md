# Slice: retry-adapter-project-root

## 目的

修一条真实的路径缺陷：并行执行器在**重试**时重建 adapter，漏传了 `projectRoot`，
导致重试那一轮的会话文件落到 worktree 里，而不是项目根下。

ADR-161 已经定过判据：会话文件跟着**项目根**走，不跟着进程 cwd 走。
首轮创建 adapter 时传了 `projectRoot`，重试路径没传 ——
`createExecutorAdapter` 的第 5 个参数缺省成 `process.cwd()`，
而重试时调用点的工作目录是 `st.worktreePath`。于是：

- 会话文件写进 `<worktree>/.zelto/sessions/`；
- `zelto status`、看门狗、`zelto doctor` 在项目根下找不到它，
  表现为「agent 在跑但没人看得见」，或收尾后残留孤儿会话文件；
- worktree 被清理时，这一轮的会话证据一起被删掉（追溯链断在这里）。

这是「每条路径都接上了 ≠ 每条路径都接全了」的又一次实例（D-56 / D-66 同一形态）。

## 范围

- `src/cli/commands/parallel-executor.ts`
  - Phase 5 的重试分支：`adapters[i] = createExecutorAdapter(...)` 补传
    `projectRoot`（与 Phase 3 首轮创建时同一个值）。
- `tests/parallel-run.test.ts`（或新建同名 `.test.ts`）：
  一条回归用例，钉住「重试后的会话文件在项目根下」。

## 验收标准

1. 重试分支重建 adapter 时传入 `projectRoot`，值与首轮相同
   （不是重新解析的 `process.cwd()`，不是 `st.worktreePath`）。
2. 回归测试：构造一次「首轮失败 → 进入重试」的并行执行，
   断言重试那一轮的会话文件落在 `<projectRoot>/.zelto/sessions/`，
   且 `<worktree>/.zelto/sessions/` 里**没有**该会话文件。
3. 现有并行相关测试全部通过（`npm test` 先构建再跑）。
4. `npm run lint` 通过，`tsc --noEmit` 干净。

## 设计

改动是一行参数 + 一条测试，不改任何判定逻辑：

```
adapters[i] = createExecutorAdapter(
  adapterType,
  agentName,
  timeout,
  st.worktreePath ?? process.cwd(),
  projectRoot,          // ← 补上这一行
);
```

为什么不是「让 `createExecutorAdapter` 自己上溯 git 根」：
函数的契约就是「调用方告诉我项目根在哪」，它已经在别处被依赖这个契约
（ADR-161 决策：root 是实例状态，不是进程内全局）。在函数内部偷偷上溯，
会让「两个 root 不同的 store 互不干扰」这条保证失效。
修调用点，不修契约。

## 风险

- 低。行为上只影响重试路径的会话文件落点；首轮路径完全不变。
- 需要确认重试用例不会因为等待时长而变成慢测试（用假的 adapter 或短超时）。
