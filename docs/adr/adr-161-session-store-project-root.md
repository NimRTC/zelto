# ADR-161：会话文件跟着**项目根**走；规格漂移要**归因**，冻结钉不住就**拒绝**

**状态**：**已实施**（2026-12-07）
**日期**：2026-12-07
**相关**：ADR-086（会话文件格式只有一份定义）、ADR-116（同一份事实不许有多份副本）、
ADR-133（ACP 路线）、ADR-155（路径匹配大小写语义收敛）、ADR-156（仓库根统一，不绑 cwd）、
ADR-159（验收摘要与边界摘要分开物化；提交佐证豁免口径）、
C1（状态只在文件里）、C2（`core/` 零第三方依赖）、C3（判定确定性）、
C4（每个动作写 append-only 事件）、C9（写集预约 fail closed）

> **两部分共享同一条原则**：**约束的锚点缺失时一律拒绝，不许假装有**。
> 第一部分是「会话文件落在哪儿」，第二部分是「规格基线钉没钉住」——
> 两处都是「落点/基线的归属」问题。
>
> 本 ADR 编号同时覆盖这两部分，是因为它们**同一次落地、同一批测试**，
> 拆成两个号反而让「这两处是同一条原则」这件事看不出来。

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

### 7.1 第二部分的验证（2026-12-07 实测）

- **全量单元测试**：**4420/4420 全绿**
- **全量验收测试**：**199/199 全绿**（退出码 0）
- `tsc --noEmit` 干净（**0 错**）；`tsc -p tsconfig.test.json` 干净
- `npm run lint` 通过（**798 文件 0 错**）
- `node scripts/check-encoding.mjs` 通过（**1067 个文件，未发现乱码污染**）
- `node scripts/adr-trace-check.mjs` 通过（编号单家、副本无漂移、引用无断链）
- `node scripts/gen-landed-registry.mjs` 通过（**69 条路径、25 个验收套件**）
- **污染仍然归零**：`.zelto/sessions/` 里的文件数 **0**
- **归因真的接上了**：
  - `zelto drift v3-cicd-compat` → 「规格在冻结后被提交改过（有据可查）：`7d22322`（2026-11-25T13:00:39+08:00）」
  - `zelto drift resume-command`（假哈希）→ 「**查不到**任何改动记录 —— 冻结时钉的基线可能本身就不对」
- **fail closed 暴露的存量缺口已补**（§12）：`clarify --auto` 那两条路径过去走的是**假冻结**——
  没写规格文件就冻结，冻结其实**被拒**了（切片停在 `draft`），而测试断言的是「冻结成功」。
  修法是让 `clarify --auto` 与 `zelto freeze` 走**同一份**占位规格实现（`ensurePlaceholderSpec`）——
  不是放宽 fail closed。

---

## 8. 版本追溯

| 字段 | 值 |
|---|---|
| 所属版本号 | v0.7.1 |
| 关联 ADR 编号 | ADR-161 |
| 提交哈希 | `f0e7c7d`（第一部分：会话文件归位）／ `fc9e7b3`（第二部分：规格漂移归因与假哈希处置） |
| 验证方式 | 见 §7（第一部分：单元 4246/4247、验收 295/295、tsc 0 错、lint 796 文件 0 错、污染归零）与 §7.1（第二部分：单元 4420/4420、验收 199/199、tsc 0 错、lint 798 文件 0 错、编码 1067 文件 0 污染、污染 0） |

---

# 第二部分：规格漂移要**归因**，冻结钉不住就**拒绝**

> 本部分回答一个此前没被问过的问题：
> **全仓到底有多少片真的规格漂移了？漂移的成因是什么？**
> 查的过程顺带挖出一个**活的缺陷** —— 冻结时会写**假哈希**。
>
> 两部分**共享同一条原则**：**约束的锚点缺失时一律拒绝，不许假装有**。
> 第一部分是「会话文件落在哪儿」，本部分是「规格基线钉没钉住」——
> 两处都是「落点/基线的归属」问题。

## 9. 问题：规格漂移到底有多少

`zelto drift` 报 `spec.hash_mismatch`，但**没人知道它报的是不是真的**。

ADR-159 §7.3 说过一句关键的话：

> `spec.frozenHash` | **未动** —— 规格是否被改过是**另一件事**

也就是说 ADR-159 处理的是**验收目录**的漂移，
**规格文件本身**的漂移**一直是没人管的**。

### 9.1 怎么量的

**不自己重算哈希** —— 那会与 CLI 的口径不一致，量出来的数不可信。
用 **CLI 自己的 `zelto drift <id> --json`** 逐片跑，解析它吐的 issue。

### 9.2 实测结果（2026-12-07，全仓 152 片）

| issue 类型 | 切片数 |
|---|---|
| `acceptance.missing` | 81 |
| **`spec.hash_mismatch`** | **23** |
| `spec.missing` | 21 |
| `writes.changed` | 18 |
| `writes.check_skipped` | 9 |
| `writes.uncommitted` | 7 |

有漂移 issue 的切片共 **109 / 152**。

`acceptance.missing`（81）与 `spec.missing`（21）是**另外两类**：
前者是「这片没有验收目录」，后者是「规格文件不在盘上」——
它们**不是**「规格被改过」，本 ADR **不处理**。

**本 ADR 只处理 `spec.hash_mismatch`（23 片）。**

### 9.3 这 23 片的成因分类

判据沿用 ADR-159 §7.2.1 的**提交佐证**口径：

| 分类 | 切片数 | 含义 |
|---|---|---|
| **A. 有 commit 佐证** | **15** | 冻结**之后**有提交改过规格文件 —— 改动**有据可查** |
| **D. 无改动记录** | **2** | `resume-command` / `stall-command` —— 存的是**假哈希** `sha256:registered` |
| C. 文件不在盘上 | 0 | — |

**A 类的 15 片**逐片看，绝大多数是同一个形状：

> 实现提交里**顺手改了规格**（commit message 里明写着「规格按实测改写」）。

例如 `v3-cicd-compat` —— 冻结于 `11-25 12:17:58 +08:00`，
而规格文件在 `11-25 11:37:54` 被改过一次（**冻结前**），
在 `11-25 13:00:39` 的**实现提交**里又改了一次（**冻结后**）。
三个哈希各不相同：

```
11:37 的版本      sha256:1204b9776dde...
冻结时记录的      sha256:858af33c333d...
今天的版本        sha256:2065bb0e91a1...
```

### 9.4 这 23 片**要不要处置**？—— 本 ADR 的判断

**处置，但不是「洗掉」。**

理由：规格被改过这件事**本身就是追溯链上的信息**。
把它「重锚」掉，等于说「规格没被改过」——那是**撒谎**。

所以本 ADR 的处置分三档：

| 档 | 处置 | 理由 |
|---|---|---|
| **A 类（15 片）** | **保留漂移，但改归因** —— 报成「规格在冻结后被提交改过（有 commit 佐证）」，而不是含糊的「规格被改过」 | 真相是「改动有据可查」。归因说清楚，审计链才断得对 |
| **D 类（2 片）** | **假哈希，重新冻结** —— 它的基线**从来没钉住过**，不是「漂移」 | 假哈希必须换成真锚点（§10.5） |
| 其余 129 片 | 不动 | `acceptance.missing` / `spec.missing` 属于别的问题域 |

## 10. 顺带挖出的**活缺陷**：冻结时会写**假哈希**

### 10.1 病灶

`src/core/lifecycle/freeze.ts`（以及 3 个 CLI 调用点）原来这么写：

```ts
const specHash = hashSpecFile(specPath);
slice.spec.frozenHash = specHash ?? `sha256:${Date.now()}`;
```

`hashSpecFile` 在**规格文件读不到时返回 `null`** —— 这是**常态**
（规格还没写、路径写错、在子目录里跑 CLI 路径解析错）。

于是就存了一个 `sha256:<13 位时间戳>`。

### 10.2 为什么这个「兜底」比「直接失败」更坏

坏处不是「算错了」，是**判定静默失效**：

| 步骤 | 发生了什么 |
|---|---|
| `drift` 拿今天的**真哈希**和它比 | 必不等 → 报 `spec.hash_mismatch` |
| 归因 | 「规格被改过」—— 而真相是「规格**从来没被钉住**」 |
| 人去查 | 「谁改了规格？」—— **查不到，因为没人改过** |

**假哈希把「钉不住」伪装成了「被篡改」**，
让排查从一开始就走错方向。

而且它是**永久的**：`sha256:registered`（`resume-command` / `stall-command`）
和截断成 13 位的 `sha256:1792113322297`（`config-loading` / `probe-claude-smoke`）
——**这 4 片就是历史留下的假哈希**。

全仓 65 片有 `frozenHash`，其中：
- **61 片**是真 sha256（64 位十六进制）
- **4 片**是假哈希（2 个 `sha256:registered` + 2 个截断的 13 位）

### 10.3 决策 7：**钉不住就不许冻结**（fail closed）

删掉 `?? \`sha256:${Date.now()}\``，改成：

```ts
if (!specHash) {
  // 写 spec.checked 事件（failed）→ 拒绝冻结
  return fail('规格文件读不到，拒绝冻结', details, [...]);
}
```

**为什么是拒绝而不是降级**：

追溯链的基线必须是**真的**。
钉不住就**当场说钉不住**，让人去把规格放好 ——
而不是留一个「看起来钉住了」的假锚点。

这与 C9 的「预约缺失时 fail closed」是**同一个原则**：
**约束的锚点缺失时，一律拒绝，不许假装有**。

### 10.4 改的 4 处

| 落点 | 改了什么 |
|---|---|
| `src/core/lifecycle/freeze.ts` | `specHash` 为 `null` → 写 `spec.checked`（failed）+ `fail()` 拒绝冻结 |
| `src/cli/commands/core-slice.ts`（3 处） | 同款：报 `❌ 规格文件读不到，拒绝冻结`，退出码 1 |
| `src/cli/commands/ai-pipeline.ts`（1 处） | 同款：`f.error('BLOCKED', …)`，退出码 1 |

### 10.5 假哈希的**历史存量**怎么办

4 片（`resume-command` / `stall-command` / `config-loading` / `probe-claude-smoke`）
存着假哈希。**本 ADR 不自动改它们** ——

理由与 ADR-159 §7.2.1 一致：**迁移脚本绝不能变成「一个可以重置冻结基线的开关」**。
自动把假哈希换成「今天的真哈希」= 假装当初钉住了 = 撒谎。

正确的路径是**走人**：`zelto refreeze`（重新冻结）——
那是**一次显式的、有人负责的状态变更**，不是后台悄悄修数据。

## 11. 规格漂移**必须归因**

### 11.1 决策 8：三档归因

`spec.hash_mismatch` 说的是「今天的规格 ≠ 冻结时的规格」。
这句话本身**没说**改动是什么、能不能追溯。

人拿到这条 issue 只会做一件事：去查「谁改了规格」。
于是归因必须回答那件事 —— 否则排查从第一步就走错方向。

| 档 | 判据 | 含义 |
|---|---|---|
| `committed` | 冻结**后**有提交动过规格文件 | 改动**有据可查** —— 审计链断得对 |
| `uncommitted` | 工作区有未提交改动 | 改动**不在任何提交里** —— 没人评审过 |
| `unknown` | 两者都不是 | **查不到** —— 要么基线是假的，要么历史被改写 |

`unknown` 之所以**不是**「committed」的默认分支：
「冻结后没人动过它」+「今天的哈希对不上」= **基线本身有问题**
（假哈希、或冻结时的文件已被回滚/替换）。
那不是「规格被改过」，那是**基线不可信** —— 归因必须说清楚。

### 11.2 为什么用「提交佐证」而不是「时间戳」

时间戳可以改、可以倒填，**不可审计**。
commit 是一条**不可变的历史记录** —— 它证明「这个改动被人提交过、进了版本库」。
这与 ADR-159 §7.2.1 对验收目录用的是**同一把尺子**。

### 11.3 门禁的措辞**不许断言未经证实的原因**

门禁是**拦人的**动作 —— 它说的话会被当成事实。
原来写的是「规格在冻结后被修改」—— 但「哈希对不上」**只**说明
「今天的内容 ≠ 冻结时钉的内容」，它**没**说：

- 是**谁**改的？改了什么？
- 甚至：**有没有人改过**？（基线本身可能是假的 —— 见 §10）

断言一个没查过的原因，等于让排查从第一步就走错方向。

所以改成只说**查得到的事实**：哈希对不上 + 归因结果。

### 11.4 落地

| 落点 | 改了什么 |
|---|---|
| `src/core/lifecycle/spec-drift-attribution.ts` | **新增** —— 三档归因（`committed` / `uncommitted` / `unknown`）+ 人话措辞 |
| `src/core/lifecycle/gate.ts` | 漂移措辞改成「只说查得到的事实」+ 归因结果 |
| `src/cli/commands/drift.ts` | `spec.hash_mismatch` 的 message 带归因 |
| `src/cli/commands/core-slice.ts` | `check` 命令的漂移措辞同款；事件带 `attribution` + `evidenceCommits` |

**实测**：`zelto drift v3-cicd-compat` 报
「规格在冻结后被提交改过（有据可查）：7d22322 (2026-11-25T13:00:39+08:00）」
—— 归因到的正是那笔「实现提交里顺手改了规格」的真实提交。

而 `resume-command`（假哈希）报的是
「**查不到**任何改动记录 —— 冻结时钉的基线可能本身就不对」——
**这才是真相**，而不是含糊的「规格被改过」。

## 12. fail closed 顺带**暴露**出来的存量缺口

改完 §10.3 之后，有 **3 处测试**立刻变红 —— 它们过去走的是**假冻结**路径：

| 测试 | 问题 |
|---|---|
| `tests/gate-frozen-baseline.test.ts` | 断言「规格在冻结后被修改」—— 那是**未经证实**的断言（§11.3） |
| `tests/core/trace/freeze-enforcement.test.ts` | **没写规格文件就冻结** —— 冻结其实**被拒**了（切片停在 `draft`），而测试断言的是「冻结成功」 |
| `tests/zd023-stale-halt-request.test.ts` | 同上 |

**这说明它们断言的从来不是真实行为** —— 过去那套「假冻结」让测试绿着，
但它测的根本不是冻结流程。补上**真的**规格文件才是修。

> 这条值得单独记一笔：**fail closed 会把「测错了」的测试变成红的**。
> 那不是 fail closed 的副作用，是它**本来就在替测试兜底**。
> 一个判定只有在「兜底的东西没了」时才暴露 —— 兜底越久，暴露得越晚。

## 13. 测试里踩到的坑（值得记一笔）

归因判据比的是「**提交时刻** vs 冻结时刻」，用真实时钟会踩到秒的边界 ——
两笔提交可能落在同一秒。三个测试**各用各的仓**（共用一个仓的话，
前一个留下的提交会把后一个的结论顶掉），
提交时刻用 `GIT_COMMITTER_DATE` **显式指定**，
冻结时刻取夹在「基线提交」与「改动提交」**之间**的固定值。

**为什么这么较真**：归因判据本身是**判定**（C3）——
它必须对同样的输入给同样的结论，不能因为「时钟碰巧在同一秒」就翻转结论。

## 14. 决策记录（第二部分）

| # | 决策 | 依据 |
|---|---|---|
| 7 | 冻结时**钉不住就拒绝**（fail closed），不写假哈希 | 假哈希把「钉不住」伪装成「被篡改」，排查从一开始就走错方向 |
| 8 | 规格漂移**按成因分档**，不一律「重锚」 | 重锚 = 说「规格没被改过」= 撒谎。改归因比洗掉更诚实 |
| 9 | A 类（15 片，有 commit 佐证）**保留漂移**，只改归因 | 改动有据可查 —— 追溯链要断在「有据可查」的地方，而不是断在「查不到」 |
| 10 | D 类（2 片假哈希）**不自动修**，走 `zelto refreeze` | 迁移脚本不能变成「重置冻结基线的开关」（ADR-159 §7.2.1 同款） |
| 11 | 门禁措辞**不许断言未经证实的**「被修改」 | 门禁说的话会被当成事实 —— 断言错的原因，排查从第一步就走错方向 |

## 15. 影响面（第二部分）

| 落点 | 改了什么 |
|---|---|
| `src/core/lifecycle/spec-drift-attribution.ts` | **新增** —— 三档归因 + 人话措辞 |
| `src/core/lifecycle/freeze.ts` | 冻结时**不再**写假哈希；读不到规格就拒绝冻结 |
| `src/core/lifecycle/gate.ts` | 漂移措辞改成「只说查得到的事实」+ 归因结果 |
| `src/cli/commands/drift.ts` | `spec.hash_mismatch` 的 message 带归因 |
| `src/cli/commands/core-slice.ts` | 3 处冻结路径同款 + `check` 命令的漂移措辞同款 |
| `src/cli/commands/ai-pipeline.ts` | 1 处冻结路径同款 |
| `tests/adr-161-session-store-project-root.test.ts` | 守「钉不住就不许冻结」+「漂移按成因归因」+「会话跟着根走」 |
| `tests/gate-frozen-baseline.test.ts` | 断言改成「不许断言未经证实的『被修改』」 |
| `tests/core/trace/freeze-enforcement.test.ts` | 补上**真的**规格文件 —— 过去走的是**假冻结**路径 |
| `tests/zd023-stale-halt-request.test.ts` | 同上 |


---
