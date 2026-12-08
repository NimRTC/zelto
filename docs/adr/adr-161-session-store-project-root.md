# ADR-161：会话文件跟着**项目根**走，不跟着进程 cwd 走

**状态**：**已实施**（2026-12-07）
**日期**：2026-12-07
**相关**：ADR-086（会话文件格式只有一份定义）、ADR-116（同一份事实不许有多份副本）、
ADR-133（ACP 路线）、ADR-155（路径匹配大小写语义收敛）、ADR-156（仓库根统一，不绑 cwd）、
ADR-159（验收摘要与边界摘要分开物化；提交佐证豁免口径）、
ADR-162（规格漂移要**归因**，冻结钉不住就**拒绝**）—— 与本 ADR 共享同一条原则，
但管的是另一件事（规格基线 vs 会话落点），故拆号。
C1（状态只在文件里）、C2（`core/` 零第三方依赖）、C3（判定确定性）、
C4（每个动作写 append-only 事件）、C9（写集预约 fail closed）

---

## 1. 问题

### 1.1 现象：测试把会话文件写进了**仓库自己**

`.zelto/sessions/` 里堆了 **52,640** 个会话文件。
逐一核对 `.zelto/slices/` 里的**真切片** —— 对应会话数 **0**。
**全是测试污染。**

### 1.2 根因：会话文件按**相对路径**定位

`src/adapters/session-store.ts` 原来这么定位会话文件：

```ts
export const SESSIONS_DIR = '.zelto/sessions';

export function sessionPath(sessionId: string): string {
  return join(SESSIONS_DIR, `${sessionId}.json`);   // ← 相对路径
}
```

相对路径由 `process.cwd()` 解析。于是**会话文件的落点与
「这个适配器在为哪个项目跑」毫无关系**。

而适配器**明明有 `projectRoot`** —— 写集预约、事件流、policy
全都在它下面判定的，**只有会话文件不在**。

### 1.3 为什么这个 bug 藏了这么久

测试里有一个**变通**：

```ts
// tests/adr-143-startup-phase.test.ts（改动前）
originalCwd = process.cwd();
process.chdir(workDir);   // ← 为了躲开仓库
```

`process.chdir()` 把 cwd 挪到临时目录，会话文件就落进临时目录了 ——
**测试绿了，bug 还在**。

于是这个 bug 的表现是「**测试能过，但仓库一直在脏**」：
没人会因为「仓库里多了几个 json」去看它。

---

## 2. 后果：不只是「脏」

污染本身不可怕 —— 可怕的是它**参与判定**。

| 判据 | 位置 | 受污染的后果 |
|---|---|---|
| 活性判定 | `core/activity/liveness.ts` 的 `newestRunningRecord` | 每次判定都要 `readdirSync` **整个**会话目录 —— 5 万个文件时每次判定都变慢 |
| 世代过滤 | 同上 | 判定**按 `sliceId` 匹配** —— 测试切片的 id 一旦撞上真切片，测试残留就被当成**真切片的运行现场** |
| 重复 agent 守卫 | `judgeDuplicateAgent` | 同一目录 —— 撞上就误判「有 agent 在跑」，把人挡住 |
| `zelto status` | `cli/commands/info-help.ts` | 扫同一个目录 —— 慢，且可能显示幽灵会话 |

---

## 3. 方案

### 3.1 决策 1：会话文件**跟着项目根**走

`SessionStore` **绑定一个 root**：

```ts
export class SessionStore {
  readonly dir: string;
  constructor(root: string = process.cwd()) {
    this.dir = join(root, SESSIONS_DIR);
  }
  path(sessionId: string): string { ... }
  save(data: PersistentSessionData): void { ... }
  load(sessionId: string): PersistentSessionData | null { ... }
  list(): string[] { ... }
}
```

三个适配器各持一个**绑定到 `projectRoot`** 的实例。

### 3.2 决策 2：root 是**实例状态**，不是进程内全局

一开始想用「进程内全局根」—— 改一处，所有调用点自动跟着走。

**但那会引入新的错**：一个进程里可以有**多个 root 不同**的适配器
（ACP / Cursor / Claude Code 三家，各带各的 `projectRoot`）。
全局根会让**后构造的那个**改掉**前一个**的落点 ——
前一个的会话文件就写错地方了。

适配器本来就是「一个进程里可以有好几个」的东西，
所以**根必须是实例状态**。

### 3.3 决策 3：模块级函数保留，走「默认实例」

`saveSession` / `loadSession` / `listSessionIds` 继续导出，
指向 `new SessionStore(process.cwd())` 的默认实例。

**为什么保留**：不改既有调用方的行为（默认根 = cwd = 改动前的行为）。
**为什么不只留类**：模块级函数是 `claude-agent` 适配器里
**几十个调用点**的入口 —— 逐个改成 `this.sessionStore.xxx` 会改一大片，
**漏掉的那个就又写回 cwd 了**，正是这个 bug 的成因。

### 3.4 决策 4：`createExecutorAdapter` 多收一个 `projectRoot`

适配器的**唯一工厂**多一个参数：

```ts
createExecutorAdapter(overrideType?, agentCommand?, timeoutSec?, cwd?, projectRoot?)
```

`cwd` 是 agent 的**工作目录**（隔离 worktree），
`projectRoot` 是**项目根**（`.zelto/` 所在处）——
**两者不是一回事**，之前只有前者。

所有调用点显式传 `resolveRepoRoot()`（与 ADR-156 决策 3 同一条理由：
**不绑 cwd**，在子目录里跑 CLI 时 cwd 不是仓库根）。

### 3.5 决策 5：测试里的 `process.chdir` **变通删掉**

`adr-143-startup-phase.test.ts` 原来靠 `chdir` 躲开仓库。
现在会话文件跟着 `projectRoot` 走，**chdir 不再需要** ——
少一处**全局状态改动**，就少一类「并行测试互相踩」的坑。

其余测试的 `chdir` **保留**（它们改的是别的东西：git 仓库根、
配置查找路径）—— 这次不顺手改，避免把范围扩到没测过的地方。

---

## 4. 顺带修掉的两件事

### 4.1 `claude-agent` 适配器**另抄了一份**会话存储实现

`src/adapters/claude-agent/index.ts` 原来**自己**实现了
`sessionPath` / `saveSession` / `loadSession` / `PersistentSessionData` ——
与 `adapters/session-store.ts` **逐字段重复**。

两份实现改一份就漂移 —— 正是 ADR-116 说的那个病。

**现在统一走 `SessionStore`**：接口定义权归 `session-store.ts` 一处，
`claude-agent` 只**转出**（`export type { PersistentSessionData }`）。

### 4.2 一个**先前存在**的类型错误

`tests/remote-only-slice-branch.test.ts` 的 mock 切片缺 `spec` 字段
（ADR-159 给 `SliceData` 加了 `spec`）→ `tsc` 编译不过。

**这是改动前就有的**（把改动 stash 掉重跑 `tsc` 确认过），
但它**卡住 `dist-test/` 的构建** → 卡住全量测试 → 必须修。

---

## 5. 影响面

| 落点 | 改了什么 |
|---|---|
| `src/adapters/session-store.ts` | 新增 `SessionStore` 类（绑定 root）；模块级函数改为走默认实例 |
| `src/adapters/acp/index.ts` | 持 `sessionStore`（绑 `projectRoot`）；20 处调用改实例方法 |
| `src/adapters/cursor-agent/index.ts` | 持 `sessionStore`；`CursorAgentAdapterOptions` 加 `projectRoot`；19 处调用改实例方法 |
| `src/adapters/claude-agent/index.ts` | 删掉**重复实现**，统一走 `SessionStore`；加 `projectRoot` 选项；23 处调用改实例方法 |
| `src/cli/commands/shared.ts` | `createExecutorAdapter` 多收 `projectRoot` |
| `src/cli/commands/core-slice.ts` | `run` / `start` / 两条重试路径都显式传 `resolveRepoRoot()` |
| `src/cli/commands/parallel-executor.ts` | 并行路径传 `projectRoot` |
| `src/cli/commands/supervisor.ts` | 监督进程传 `args.projectRoot` |
| `src/cli/commands/question.ts` | 提问续跑传 `resolveRepoRoot()` |
| `tests/acp-e2e.test.ts`、`tests/adr-035-usage.test.ts`、`tests/adr-055-timeout-kills-tree-and-continues.test.ts`、`tests/adr-130-hook-run-id.test.ts`、`tests/adr-130-run-id-wiring.test.ts`、`tests/adr-140-acp-session-continuation.test.ts`、`tests/adr-141-settle-permissions.test.ts`、`tests/adr-143-startup-phase.test.ts`、`tests/cursor-agent-adapter.test.ts`、`tests/executor-adapter.test.ts` | 适配器构造补 `projectRoot`；`adr-143` 删掉 `chdir` 变通 |

---

## 6. 决策记录

| # | 决策 | 依据 |
|---|---|---|
| 1 | 会话文件**跟着项目根**走（`SessionStore` 绑定 root） | 会话文件是「这个项目的运行现场」，落点必须与**判定、事件流、预约**同源 |
| 2 | root 是**实例状态**，不是进程内全局 | 一个进程里可以有多个 root 不同的适配器 —— 全局根会让后构造的改掉前一个的落点 |
| 3 | 模块级函数保留，走「默认实例」（根 = cwd） | 不改既有调用方的行为；逐个改几十个调用点**漏一个**就又写回 cwd —— 那正是本 bug 的成因 |
| 4 | `createExecutorAdapter` 多收 `projectRoot`；所有调用点显式传 `resolveRepoRoot()` | `cwd`（worktree）与 `projectRoot`（`.zelto/` 所在处）**不是一回事**；不绑 cwd（ADR-156 决策 3 同款） |
| 5 | 测试里的 `chdir` 变通**删掉**（只删会话那个） | 会话跟着 `projectRoot` 走之后，chdir 不再必要；少一处全局状态改动就少一类并行互踩。别的 `chdir` 用途不同，**不顺手改** |
| 6 | `claude-agent` 的**重复实现**合并进 `SessionStore` | 两份实现改一份就漂移 —— ADR-116 说的那个病 |

---

## 7. 验证（2026-12-07 实测）

- **污染归零**：全量单元测试 **4247** 个跑完，`.zelto/sessions/` 里的文件数 **0**
  （改动前：单轮跑就几十个，本仓累计 **52,640** 个，其中真切片对应 **0** 个）
- **单元测试**：**4246/4247 全绿** —— 唯一一次失败是
  `lint-toolchain-guard`（并行编辑期间的**瞬时**格式态），隔离重跑 **6/6 绿**
- **验收测试**：**295/295 全绿**（退出码 0）
- **适配器测试**：ACP / Cursor / Claude 三个适配器的测试全绿
- `adr-143`：**17/17 绿**（改动前该文件在全量并发下会红 —— 它读的是 cwd 下的会话文件，
  而并发跑的别的测试会 `chdir` 走）
- `tsc --noEmit` 干净（**0 错**）；`tsc -p tsconfig.test.json` 干净
  （顺带修掉了 §4.2 那个**先前存在**的类型错误）
- `npm run lint` 通过（**796 文件 0 错**）
- `node scripts/adr-trace-check.mjs` 通过（全部 ADR 版本追溯字段齐全、编号单家、无断链）
- 守门测试 `tests/adr-161-session-store-project-root.test.ts`：**11/11 绿**

## 8. 版本追溯

| 字段 | 值 |
---|---|
| 所属版本号 | v0.7.1 |
| 关联 ADR 编号 | ADR-161 |
| 提交哈希 | `f0e7c7d`（实现：会话文件跟着项目根走）／ `96365dc`（拆号定稿：第二部分独立成 ADR-162） |
| 验证方式 | 见 §7（本次实测：单元 **4260/4260**、验收 **295/295**、tsc 0 错、lint **799** 文件 0 错、编码 **1069** 文件 0 污染、adr-trace 通过、登记表 69 条路径、文档路径引用 111/111 有效、`.zelto/sessions/` 污染 0） |

---
