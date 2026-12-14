# ADR-176：`.gitignore` 纳入硬编码保护域（已接受）

**状态**：**已接受**（2026-12-14）—— 决策 1 已实施（core/hook 双真源 + 一致性测试）
**日期**：2026-12-14
**相关**：ADR-154（保护域扩容）、ADR-155（大小写语义）、
`src/core/policy/engine.ts`（`PROTECTED_PATTERNS` 唯一真源）、
`src/hook/protected.ts`（hook 侧可独立编译的副本）、C5（保护域硬编码、不可被策略覆盖）

---

## 1. 问题

保护域里有 `AGENTS.md`、`policy/**`、`.zelto/**`、`scripts/**`、`package.json`，
唯独没有 `.gitignore`。

`.gitignore` 与 `AGENTS.md` 是同一档的东西：它决定**什么算数**。

| 改动 | 后果 |
|---|---|
| 追加 `src/**` | 新写的源码不进 `git status` → 越界审计与写集核对看不到它 |
| 追加 `tests/**` | 回归测试被忽略，门禁跑不到 |
| 删除 `dist` | 构建产物被跟踪，diff 与事件追溯全被污染 |
| 追加 `*.json` | 切片、事件、策略锚点都可能被藏起来 |

它不改任何一行判定代码，却能让「判定看到的仓库」与「磁盘上的仓库」不一致。
这正是 ADR-154 的理由（「决定判定怎么被执行」）在同一逻辑下的漏项。

## 2. 为什么这是 C5 而不是策略规则

与 ADR-154 §2 相同：`.gitignore` 影响的是所有后续判定的输入视野。
若只在 `policy.yaml` 里写一条 deny，一次 `policy.yaml` 的编辑就能把它关掉（自指）。
硬编码保护域是唯一不可自我覆盖的位置。

## 3. 方案

### 3.1 扩容 `PROTECTED_PATTERNS`

在 `AGENTS.md` 之后追加一项：

```
'.gitignore',
```

精确名，不带通配符：根级 `.gitignore` 受保护；`sub/.gitignore`、
`docs/.gitignore-notes.md`、`src/gitignore.ts` 不受影响（不是后缀、不是子串）。
这与 `AGENTS.md`（只保护根级那一个）的口径一致。

### 3.2 两处真源同步

`core/policy/engine.ts` 与 `src/hook/protected.ts` 各一份（hook 可独立编译、
不能 import core）。`tests/protected-domain-parity.test.ts` 锁住两份逐项相同，
并新增 `.gitignore` / `.GITIGNORE`（大小写变体）的探针。

## 4. 兼容性与影响

- 人改 `.gitignore`：不受影响（保护域只拦 agent；`git-human` 上下文放行）。
- agent 的切片若需要改 `.gitignore`（例如新产物目录要忽略），会被保护域拒绝。
  这是**期望行为**：与改 `package.json` 同档，必须由人显式处理。
- 不改变 `policy.yaml`，`policy/lock.json` 的策略哈希不用重新锚定。

## 5. 决策（2026-12-14）

1. `.gitignore`：**纳入**硬编码保护域（精确名，根级）。
2. 两份真源同步修改，一致性测试新增正反探针。

## 6. 实施验证

- `tests/protected-domain-parity.test.ts`：`.gitignore` / `.GITIGNORE` 在保护域内；
  `sub/.gitignore`、`docs/.gitignore-notes.md`、`src/gitignore.ts` 不在。
- 运行 `node --test dist-test/tests/protected-domain-parity.test.js` 全绿。
