# ADR-172 合并目标工作区必须自证为 git worktree

状态：已落地（2026-12-10 实测 `zelto merge v1-halt` 误判后修复）

## 背景

`zelto merge v1-halt`（目标 `version/v1`）被拒绝为 `worktree-dirty`：
「目标工作区有未提交改动（2 项）」，列出主仓未跟踪的
`docs/adr/adr-170*.md`、`adr-171*.md`，修法建议
`git -C .zelto/version-worktrees/v1 stash`。

实测该目录是空壳：存在但没有 `.git`、git 未登记、`version/v1`
分支不存在。`WorktreeManager.versionExists` 只做 `existsSync`，
于是把空壳当版本工作区；执行器在其中跑 `git status` 时 git
向上找到主仓，主仓的脏被误判为目标工作区的脏。

根因不是豁免清单缺条目，而是**判定读错了对象**：在确认目录
本身是工作区之前就问它脏不脏。

## 决策

1. **`versionExists` 验真**（`src/core/worktree/manager.ts`）：
   目录存在且（有 `.git` 指针文件或 git 登记着该路径），并且
   `git rev-parse --show-toplevel`（真实路径归一化后）等于目录
   本身。与切片侧 `exists()`（ZD-075）、`status()` 同口径。
   只问「是不是 worktree」，不问当前检出分支（游离 HEAD 调试
   时目录仍是真的）。

2. **`createVersionWorktree` 自愈**：目录在但不是可用 worktree
   时，先删残留再走创建；删不掉明确报错（目录、原因、修法），
   不静默复用。与 slice 侧 `create()`（ZD-075）一致。

3. **合并执行器前置自检**（`src/cli/commands/merge-executor.ts`
   `isOwnWorktreeRoot`）：跑 `git status` 之前先验 `targetDir`
   有 `.git` 且 toplevel 等于自身。否则以新拒绝码
   `target-not-worktree` 中止，不借父仓状态作答。

4. **结构化 abortCode**：`MergeExecutionResult.abortCode`
   区分 `worktree-dirty` 与 `target-not-worktree`；
   `merge.ts` 按码记账，不再靠自由文本 `abortReason` 猜码。

## 拒绝码表变更

`contracts/schemas/merge-refusal.json` 与
`src/core/merge/refusal.ts` 新增 `target-not-worktree`
（actor=`human`，修法 `zelto version start <label>` 前先删空壳）。
这是 ADR-158 码表的增量变更，`tests/adr-158-refusal-classification.test.ts`
对账同步。

## 不做的事

- 不给 `docs/adr/**` 新增豁免：那批文件是人要 commit 的，
  守卫拦「目标工作区的人未提交改动」是对的（C4 可追溯）；
  本次问题在对象指错，不在豁免范围。
- 不校验目标分支等于 `version/<label>`：目录可以游离 HEAD，
  分支一致性由上游归属解析负责。

## 验证

- `tests/path-escape-guard.test.ts`：空壳目录 `versionExists=false`，
  真 worktree 为 true。
- `tests/merge-executor.test.ts`：空壳 `targetDir` →
  `abortCode=target-not-worktree`，主仓未跟踪文件不被归咎。
- `tests/adr-158-refusal-classification.test.ts`：码表/契约对账含新码。
