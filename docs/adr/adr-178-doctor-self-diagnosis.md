# ADR-167 · 自助诊断：`zelto doctor`

**状态**：**已实现**（2026-12-09）
**日期**：2026-12-09
**决策者**：人（「先继续开发 0.7.x」）
**相关**：ZD-043（登记缺陷）、ADR-080（构建锁）、ZD-041/042（锁探活与可见性）、
ADR-100/105（事件哈希链与三态结论）、ADR-106（单一判定真源）、
ADR-144（单一真源 + 守卫测试）、ADR-156（判不了 ≠ 判为安全）、
C1（只读状态）、C3（确定性判定）、C4（事件流只读校验）

---

## 1. 病灶：排障证据全靠手拼

排查「构建/测试卡住」「依赖悬空」「事件链断了」时，需要的证据散在
几个地方，每次都要人肉拼命令并自己判断：

- 构建锁：谁持有、持有多久、进程还活着吗、有读者租约吗
- 依赖：`node_modules` 里的 junction 是不是悬空／半成品
- 工作树：有没有未解决冲突、合并进行中、陈旧锁残骸
- 事件链：各条流是否断链（ADR-105 的三态，不是布尔）

这些证据**全部是确定性可读的**（读文件 + 纯计算），没有一条需要模型。
重复手拼 5 次之后，人肉流程本身就是缺陷 —— 一次漏看一个字段，
结论就从「持有者死了」滑成「还在跑」。

---

## 2. 决策

### 决策一：新增只读命令 `zelto doctor [--json]`

一条命令输出上述四类证据，**只读、不修任何东西**：

| 检查项 id | 内容 | 级别判据 |
|---|---|---|
| `build-lock` | 锁是否存在 / 持有者 pid、主机、标签、开始时刻 / 探活 / 锁目录 mtime / 读者租约 | 持有者已死 → `warn` |
| `deps` | 运行时依赖坏了几个、开发依赖缺了几个 | 运行时依赖坏 → `error`；开发依赖缺 → `warn` |
| `worktree` | `git status` 条目数、未解决冲突、`MERGE_HEAD`、`.build-lock.stale-*` 残骸 | 未解决冲突 → `error` |
| `events` | 每条流 `verifyChain` 的三态计数 | 有 `broken` → `error` |

退出码：总结论为 `error` 时 1，否则 0（诊断命令不因 `warn` 失败）。

### 决策二：判定放 `core/health/`，CLI 只做输出

- `src/core/health/doctor.ts`：`runDoctor()` 返回结构化报告（C3：纯判定）
- `src/cli/commands/doctor.ts`：只负责渲染文本 / JSON

这样判定可以被单元测试直接调用（不需要起 CLI 进程），
也守住 C2：`core/` 只用 Node 内置，不 import `adapters/`。

### 决策三：只报告锁的事实，不复制「能否接管」的判据

接管判据的真源是 `scripts/build-lock.mjs`（ADR-106 §5：同一个问题不许两处判定）。
`core/` 又不能反向依赖 `scripts/`，所以 doctor 读的是**同一批文件**
（`.build-lock/owner.json`、`.build-lock-readers/*.json`），
输出原始事实（pid、探活、mtime），**不替 build-lock 判「该不该接管」**。

探活本身（`process.kill(pid, 0)`，ESRCH 才判死、EPERM 判活）是同一判据的最小复制，
与 `build-lock.mjs` 的 `isProcessAlive` 一致。

### 决策四：判不了 ≠ 健康

读不动的项报 `warn` 并写明原因，不静默当成 `ok`（ADR-156 同一纪律）。
事件链的 `no-chain` 单独计数 —— 它不是失败，但也**不是「验过了」**（ADR-105）。

---

## 3. 影响

- 不新增状态载体（C1）：doctor 不写任何文件。
- 不触碰事件流（C4）：只用 `EventStream.verifyChain` 只读校验。
- 命令目录（`catalog.ts`）增加一项 `doctor`；文档里的命令总数同步 +1。

---

## 4. 验收标准

1. 干净仓库 → 不报 `error`。
2. 死持有者的构建锁 → `warn`，并指出持有者已死、报出 pid。
3. 依赖悬空 → `error`，点名坏掉的包。
4. 未解决冲突 → `error`。
5. 被篡改的事件链 → `error`，点名是哪条流且判 `BROKEN`。
6. `zelto doctor --json`（CLI 冒烟）能跑通并输出含四个检查项的可解析 JSON。

---

## 5. 版本追溯

| 项 | 值 |
|---|---|
| 所属版本号 | v0.7.3 |
| 关联 ADR 编号 | ADR-080 / ADR-100 / ADR-105 / ADR-106 / ADR-144 / ADR-156 |
| 提交哈希 | （实施提交，见 `git log --grep ADR-167`） |
| 验证方式 | `tests/zd043-doctor.test.ts` 6 个用例全绿 + `npm run test:quick` 全量通过（4468 用例）+ `npm run lint` 通过 |
