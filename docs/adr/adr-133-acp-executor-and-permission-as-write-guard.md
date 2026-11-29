# ADR-133：ACP 作为一等执行器载体，C9 的主判定点按 adapter 声明

**状态**：已决（2026-11-27）· **已落地**（S1–S5 全部完成，含落地期三处修正）
**日期**：2026-11-27
**相关**：ADR-083（多 harness 判定内核与 harness 无关）、ADR-087（Cursor 执行器）、ADR-090（凭证外部化）、ADR-130（判定事件带 `runId`）、C2/C3/C4/C9

**落地提交**：`ef000b8`（S1–S3 依赖与判定内核）、`7c0ce29`（S4 适配器与协议层）、
`5f0d782`（S5 端到端与验收）、`f7e2e6c`（落地期三处修正）。
**验证**：3542 个单元测试 + 156 个验收测试全绿（`npm test` exit 0）。

## 背景

zelto 现在的执行器都是「spawn 某家 CLI + 解析它私有的事件流」：

| adapter | 驱动 | 协议 | 写前拦截靠什么 |
|---|---|---|---|
| `claude-agent` | `claude` CLI | `--output-format json` | `.claude/settings.local.json` 的 `PreToolUse` |
| `claude-agent-sdk` | Agent SDK | SDK 回调 | SDK `hooks` 选项 |
| `cursor-agent` | `cursor-agent` CLI | `--output-format stream-json`（NDJSON） | `.cursor/hooks.json` 的 `preToolUse` |

问题在于**每接一家 agent 都要写一遍私有协议解析 + 装一遍私有 hook 配置 + 赌它的工具名**。
ADR-083 已经踩过「matcher 写了假想的工具名 → 钩子永远不被调用 → 写集预约在 Cursor 下等于没有」的坑；
再多几家（Codex 已在 `hook-install.ts` 里各自一份，gemini-cli / 其它还在后面），
这个「每家一份私有协议」的成本只会上升。

ACP（Agent Client Protocol，Zed 主导）把这一层标准化了：

- agent 是**子进程**，stdio 上的 JSON-RPC；zelto 作为 **client** 掌握会话；
- `session/new` / `session/prompt` / `session/update` 覆盖「起跑 / 喂提示词 / 收进度」；
- **`session/request_permission` 是 agent 的写前询问** —— agent 要动工具（尤其写文件与执行命令）时，
  先向 client 请求授权，**client 回 allow / reject**。

T3 Code（`pingdotgg/t3code`，MIT）已经用它统一驱动 Claude Code、Codex、Cursor、OpenCode 等
（其 `packages/provider-acp`），证明这条路可行。

**关键观察**：`session/request_permission` 正是 C9 需要的东西 ——
而且是**由 agent 主动问、由 zelto 回答**，比「装个 hook 等它触发」更硬：
不回答 = 拒绝，不依赖任何一家 harness 的 `failClosed` 配置。

### T3 怎么用 Cursor 的 ACP（2026-11-27 核对源码）

T3 有**两条** Cursor 路线，**ACP 那条是 `cursor-agent acp`**：

```
T3 thread
  → CursorAdapter
    → shared AcpSessionRuntime
      → cursor-agent [flags] acp     ← ACP 路线
        ↔ ACP JSON-RPC over stdio
```

T3 的 spawn 参数（源码实录）：

```ts
[
  ...(apiEndpoint ? ["-e", apiEndpoint] : []),
  ...(runtimeMode === "auto" ? ["--auto-review"] : []),
  ...(runtimeMode === "full-access" ? ["--force"] : []),
  "acp",
]
```

**与 zelto 的选型完全一致**（`DEFAULT_ACP_COMMAND = 'cursor-agent acp'`）。

对照三条路：

| | T3 | zelto | 备注 |
|---|---|---|---|
| `cursor-agent acp` | ✅ **主力** | ✅ **采用** | 同一条路 |
| `cursor-agent` **SDK** worker | ✅ 另一条独立的路 | ❌ | 见下 |
| `cursor desktop`（IDE 线程） | ❌ **源码里 0 命中** | ❌ | 见 ADR-091 |

**T3 的 SDK 路线上周炸了**（`CursorAgentSdkProcessRunner`）：
Linux 上 `ProcessLauncher` 成实际父进程，而 `ProviderProcesses.register` 硬要求
`provider.ppid === process.pid` → 75/77 次 turn 失败
（[t3code#41929](https://github.com/pingdotgg/t3code/issues/41929)、
[#43530](https://github.com/pingdotgg/t3code/issues/43530)）。

社区给出的绕法**恰好是换到 ACP**：

> run Cursor through ACP instead of the SDK worker. The ACP path never calls
> `ProviderProcesses.register`, so the ppid check doesn't apply.

**独立佐证了 ACP 是更稳的路**（进程模型更简单，不依赖 ppid 校验）。

### zelto 与 T3 的三处刻意分歧

| 项 | T3 | zelto | 为什么 |
|---|---|---|---|
| `authenticate` | 直接调 `authenticate { methodId: "cursor_login" }` | **不代劳**，识别并给人话 | 登录是**人自己的账号授权**（浏览器流程，弹窗在子进程里 zelto 点不了）。ADR-133 的取舍 |
| permission 答复 | 会自动选 `allow_always` | **永不发 `allow_always`** | 写集预约是**逐写**判定的；`allow_always` 会永久绕开它（ADR-133 决策四硬规则 1） |
| fs / terminal 回调 | 全关（`false`） | 全关（`clientCapabilities: {}`） | **一致**。执行交给 agent 自己的工具，不给 ACP server 第二个 client 侧 shell/文件系统面 |

第三条对 C9 有意义：既然 fs 回调关着，**agent 的文件写入由 agent 自己执行**，
但**每次写之前**都要过 `session/request_permission` —— 那正是 zelto 拦的地方。
（实测见下文「路径在 `title` 里」—— 拦得住的前提是**判得出写目标**。）

## 决策

### 决策一：ACP 是 `ExecutorAdapter` 的第三种实现，端口不变

`src/core/ports/executor.ts` 的**方法**不改。新增 `src/adapters/acp/`：

```
src/adapters/acp/
  index.ts        AcpAdapter implements ExecutorAdapter
  protocol.ts     JSON-RPC 信封、ACP method 名、版本协商
  events.ts       session/update → zelto 事件（进度信号 / 输出文本）
  auth.ts         initialize 的 authMethods → 鉴权失败的修法（落地补充）
  permission.ts   session/request_permission → C9 判定 → allow_once / reject_once
```

`createExecutorAdapter()` 增加 `acp` 分支，由 `agent.acp.command` 指定驱动哪个 ACP agent：

```yaml
agent:
  adapter: acp
  acp:
    command: "cursor-agent acp"     # 或 "codex acp" —— 由用户的 agent CLI 决定
    # 凭证：与 ADR-090 同口径，走 agent.env / 用户已有登录态，zelto 不接管
```

> **「ACP 要不要单独安装」的答案：不用装 —— 但子命令可能被藏起来。**
>
> 实测（2026-11-27，`cursor-agent 2026.09.18-9a7762b`）：`cursor-agent acp`
> **存在且可用**，但注册时带 `hidden: true`，所以 `cursor-agent --help`
> 列出的 20 个子命令里**看不到它**。
>
> 只查 `--help` 会得出「不支持 ACP」的错误结论 —— 这也是为什么本 ADR
> 的实测章节要求**直接跑一次握手**，而不只看帮助文本。

`start / resume / continueSession / stop / waitForExit / markProgress / getUsage` 的语义逐一对应：

| 端口方法 | ACP 落地 |
|---|---|
| `start` | `initialize` → `session/new` → 记下 ACP sessionId → `session/prompt` |
| `resume`（问答回路） | `session/prompt` 往同一 session 追加人的回答 |
| `continueSession`（超时续跑） | 同上，提示词换「接着上次做」 |
| `markProgress` | `session/update` 里任何 `tool_call` / `tool_call_update` 都算进展 |
| `stop` | 终止子进程（与 ADR-055 同：杀整棵进程树） |
| `getOutput` | 累积的 `agent_message_chunk` 文本；`session/prompt` 的 `stopReason` 记状态 |
| `getUsage` | ACP 没有标准用量字段 → **返回 null（测不到），不谎报 0**（ADR-035 口径） |

**会话 id 的取舍与 `CursorAgentAdapter` 一致**：agent 发的 sessionId 是唯一续跑锚点；
拿不到就**抛错**，不静默开新会话（ADR-013 §3.4）。

### 决策二：C9 的「主判定点」是 adapter 声明的能力，不是全局固定的

在 `AdapterMeta.capabilities` 增加一个字段：

```ts
capabilities: {
  resume: boolean;
  events: boolean;
  modelSelection: boolean;
  /** C9 的主判定点：hook（agent 侧装钩子）或 permission（ACP 回调） */
  writeGuard: 'hook' | 'permission';
}
```

- 现有三个 adapter 声明 `writeGuard: 'hook'` —— 行为**完全不变**；
- `AcpAdapter` 声明 `writeGuard: 'permission'`；
- `zelto run` / 并行执行 / 主管在拉起 agent 前读这条声明：
  - `'hook'` → 按现状装 `.claude/settings.local.json` / `.cursor/hooks.json` / `.codex/hooks.json`；
  - `'permission'` → **不装 hook**（装了也不会在 ACP 通道上被调用；见决策四）。

**为什么放在 `AdapterMeta` 而不是配置**：这是「这个 adapter 怎么实现 C9」的事实，
不是用户的偏好。让用户去配「用哪套闸门」等于给「关掉闸门」开了一个配置项 ——
C9 是硬约束，不可选。

### 决策三：permission 回调的判定**只在 `src/hook/` 里**，adapter 只做翻译

沿用 ADR-083 §1 的分层，只把「输入」从 hook 的 stdin 换成 ACP 的 `request_permission`：

```
ACP request_permission ──▶ normalizeAcpToolCall() ──▶ 统一载荷 {tool_name, tool_input}
                                                         │
                                                         ▼
                                          judgeWriteTargets()  ← 不变量在这（一行不改）
                                                         │
                                                         ▼
   ACP response ◀── renderAcpPermission(判决) ◀─────── 统一判决
```

- 新增 `src/hook/acp.ts`（与 `harness.ts` 并列）：`normalizeAcpToolCall(kind, rawInput) → NormalizedPayload`、
  `renderAcpPermission(verdict) → { outcome: 'selected', optionId }`；
- ACP 的 `ToolCallKind`（`read` / `edit` / `delete` / `move` / `execute` / `search` / `fetch` / `think` / `other` …）
  映射到现有归一化工具名：`edit|delete|move → Write`，`execute → Bash`，`read|search|fetch|think → 只读（read_only: true）`；
- **`kind` 不认识、`rawInput` 里找不到路径或命令 → 按现有兜底「找路径字段」，仍找不到 → 拒绝**
  （与 ADR-083 §2 同一个原则：不认识不等于放行）。

### 决策四：ACP 下「写集预约主判定」与「hook」的边界

| 机制 | ACP 路线下 | 理由 |
|---|---|---|
| **写集预约 / 保护域 / 路径逃逸（C9 主闸门）** | `session/request_permission` → `judgeWriteTargets()` | 逐写判定，**没有 allow_always**（见下） |
| hook（`.claude/…`、`.cursor/…`、`.codex/…`） | **不装** | 同一会话两套闸门 = 两份 `policy.decision`、两种结论可能并存，追溯链反而变脏 |
| git 审计（`core/sched/audit.ts`） | **照旧兜底** | fail open，只报告；不受本 ADR 影响 |

**必须遵守的两条硬规则**：

1. **永不发 `allow_always`。** ACP 允许 agent 用一次请求拿到「以后都允许」；
   这与「写集预约是**逐写**判定的」直接冲突。
   适配器只回 `allow_once` / `reject_once`（在 agent 提供的 options 里挑最窄的；
   没有「一次」选项时退回 `reject_once` 并在事件里记原因）。
2. **拒绝要在事件流里留完整证据。** 每次 permission 回调都写一条 `policy.decision`（C4），
   字段与 hook 路径一致（`sliceId / tool / harness / policyVersion / runId / basis / ruleId`），
   `harness` 记为 `acp:<agentCommand>`（例如 `acp:cursor-agent`），**不是**硬编码成某一家
   （ADR-083 §6 的「写假账」同形状）。

### 决策四之二：「以后都允许」的选择权交给用户（2026-11-27 补充）

**用户诉求**：把 `allow_always` 的选择权交给用户 —— 缺省不开，
不重要的模块用户可以打开。

**先看清一件事实（实测，2026-11-27，`cursor-agent` 2026.09.18-9a7762b）**：

agent 收到 `allow_always` 后的动作是 `InteractivePermissionsService.addToAllowList`：

```js
async addToAllowList(e, t, r) {
  const n = `${t}(${r})`;
  await this.permissionsProvider.updatePermissions((e) => {
    const t = e.allow.includes(n) ? e.allow : [...e.allow, n];
    return { ...e, allow: t };
  });
}
```

条目被写进 **agent 自己的 `.cursor/permissions.json`**（工作区级、持久化）。
之后同类操作**根本不再问 zelto**：

1. zelto 的**逐写判定**对该路径永久失效；
2. 这份记忆**跨切片存活** —— 上一轮的「以后都允许」会变成下一轮的越界通道
   （写集预约是**按切片**的）。

**所以「把 `allow_always` 回给 agent」这条路被否决** ——
它不是「用户的意图没实现」，是那个开关**一旦打开就再也关不上**。

**采用的方案**：**zelto 自己记住「以后都允许」，但对 agent 始终回 `allow_once`。**

| | 回给 agent | 记忆存在哪 | 逐写判定 | 跨切片 |
|---|---|---|---|---|
| 直接回 `allow_always`（否决） | `allow_always` | agent 的 `.cursor/permissions.json` | ❌ 被绕过 | ❌ 存活 |
| **本方案** | **永远是 `allow_once`** | **zelto 的 `.zelto/locks/always-<sliceId>.json`** | ✅ 不被绕过 | ✅ 按切片失效 |

- agent 的 allowlist 里**永远不会有** zelto 管理的路径 → 每次写仍然问 zelto；
- 用户仍然得到「别再烦我」的体验 —— zelto 直接放行，不再提问；
- 每次放行照常写 `policy.decision` 事件 → 审计链不丢；
- 代价：agent 侧仍会反复请求权限，但 zelto 秒回，人看不到提示。

**授权范围（用户拍板）**：**只对当前切片写集内的路径**放开。两条必须同时满足：

1. 路径在**本次判定的写集内**（`ctx.writes`）—— 白名单**不能**放宽写集；
2. 路径在**用户配置的白名单**里（`agent.acp.alwaysAllowPaths`）——
   **缺省为空 = 关闭**，用户说「不重要的模块可以打开」就明确列出那些模块。

判定在 `src/hook/acp-always.ts`（C3：纯计算、确定性）；
adapter 只负责「问人」与「记账」（有 I/O，不进 hook 层）。

**交互方式（用户拍板）**：zelto 在终端问人，三选一
——「仅本次 / 以后都允许 / 拒绝」。

**非 TTY 一律不放开**（用户拍板）：CI、后台跑时没有人能回答，
提问只会挂死；而「不问就放开」等于把开关变成默认开启，
与「缺省是关的」直接矛盾。所以非 TTY 下只走 `allow_once`。

**授权记忆是确切路径，不是 glob** ——
「允许写 `src/a.ts`」不能悄悄变成「允许写整个 `src/`」。

**硬规则 1 一字未改**：对 agent 永远只回 `allow_once`。
本节新增的是「zelto 侧的授权记忆」，不是「放开 `allow_always`」。

### 决策五：并列上线，**不改默认**

- 新增 `'acp'` 作为 `agent.adapter` 的可选值；**默认仍是 `claude-agent`**；
- 在至少一个真实版本里用 `--adapter acp` 跑通验收，再决定是否改推荐；
- 现有三个 adapter 行为不变 —— 本 ADR 是**增量**，不是迁移。

### 决策六：ACP 的 `session/update` 同时解决两件事

- 输出文本 → `getOutput()` / `onOutput`（人看得到 agent 在说什么）；
- `tool_call` / `tool_call_update` → `markProgress()`（D-55 的空转超时信号）。
  这比 `ClaudeAgentAdapter` 下靠 hook 事件喂 `markProgress` 更直接。

ACP 规范的 `session/update` 种类是封闭集合；**不认识的 `sessionUpdate` 值一律忽略并记警告**，
不因新版本多一种通知就让会话崩掉。

## T3 值得学的三处（2026-11-27 实测源码后补记）

上午讨论 T3 时记了「zelto 与 T3 的三处**刻意分歧**」（那些是**不学**什么）。
这里是反过来 —— **值得学**的，实测过源码（`packages/provider-acp/src/server/clientPolicy.ts`）
并在 Windows 上跑过对比。

### 一、符号链接感知的路径 containment —— **这是真的越界漏洞**

ADR 上文那条「决定：借鉴 T3 的 `clientPolicy.ts`」当时**只写了字、没落代码** ——
`src/hook/` 里搜不到任何 `realpath` / `symlink` 处理。

**实测出来的差距**（Windows，junction 实测）：

```
worktree = D:\MyOpen\zelto-symlink-test\wt
target   = ...\wt\escape\secret.txt
（wt\escape 是指向 worktree 外的 junction）

zelto 现在的判定：
  relativizeTarget -> escape/secret.txt
  判定 -> 在 worktree 内，放行          ← 越界！

T3 的做法（realpath 感知）：
  canonical -> D:\MyOpen\zelto-outside\secret.txt
  判定 -> 已逃出 worktree，拒绝          ← 正确
```

**为什么 zelto 会漏**：`relativizeTarget()`（`src/hook/pretool.ts:114`）做的是
**纯词法**归一化 —— `resolve()` + `relative()`。词法归一化**看不见符号链接**：
`wt/escape/secret.txt` 词法上确实在 `wt/` 里面，但它的**真实落点**在 `wt/` 外面。

**后果**：agent 只要在 worktree 里建一个指向外部的 junction/symlink，
就能把文件写到写集之外 —— 而写集检查是在**词法路径**上做的，
所以「写集内」也会被误判为真。**C9 的主闸门在这个形状下是可绕过的。**

**T3 的修法**（值得学的核心）：`acpCanonicalPathForContainment()` ——
用 `realpathSync.native()` 解析**已存在的祖先**，再把不存在的后缀接回去：

```ts
function acpCanonicalPathForContainment(path: string): string | undefined {
  let candidate = path;
  const missingSuffix: Array<string> = [];
  for (;;) {
    try {
      return resolve(realpathSync.native(candidate), ...missingSuffix);
    } catch (cause) {
      if (cause.code !== 'ENOENT') return undefined;   // 非「不存在」→ 失败即拒绝
    }
    const parent = dirname(candidate);
    if (parent === candidate) return undefined;
    missingSuffix.unshift(basename(candidate));
    candidate = parent;
  }
}
```

两个要点：
1. **先 realpath 再判包含** —— 词法 `..` 归一化会掩盖符号链接逃逸；
2. **失败即拒绝**（fail closed）—— realpath 抛非 ENOENT 错误就返回 `undefined`，
   调用方一律当「不可信」处理。

**要注意**：这条**不只**影响 ACP 路线 —— `relativizeTarget()` 是 hook 路线
（Claude Code / Cursor / Codex）**共用**的路径判定。所以修的时候要一起修，
否则 ACP 补上了、hook 路线还漏着。

### 二、「unknown 传播」：读不全的改动集**不许**被当作「读全了」

zelto 现在的 `pickPathFromContent()`（`src/hook/acp.ts:272`）是
**「找到第一个就返回」**：

```ts
for (const block of content) {
  const direct = pickPath(block as Record<string, unknown>);
  if (direct) return direct;      // ← 只取第一个命中的
}
```

**问题**：`content` 是一个**块数组**。一个改动集可能有多个 diff 块、
且 `diff.changes[]` 里每个 change 还带自己的路径（`move` 有 `oldPath` + `path`）。
zelto 只取**第一个**，**其余的写目标就看不见了** —— 判据是**不完整**的，
而 C9 要求的恰恰是「判不出就拒绝」。

**T3 的修法**：`acpChangedPathsOfToolCall()` 把结果建模成
**三态**而不是「数组或空」：

```ts
export type AcpChangedPaths = ReadonlyArray<string> | "unknown";
```

- 收齐**所有**来源：`locations` / `content[].diff.path` / `content[].diff.changes[].path` /
  `content[].diff.changes[].oldPath` / `rawInput` 的路径键；
- **任何一块读不明白 → 整体变 `"unknown"`**（不是「跳过那块」）；
- 超过 `MAX_ACP_CHANGED_PATHS = 256` 个路径 → 也是 `"unknown"`；
- `mergeAcpChangedPaths()`：任一边是 `"unknown"` → 合并结果是 `"unknown"`。

**关键那句注释**：

> An unknown change is never approved by a folder check.

—— 「读不全的改动集**永远不许**被目录检查放行」。这正是 C9 的 fail closed，
但 zelto 现在表达不了这个状态（只有 `string[]`，没有「读不全」）。

**还有一个细节值得学**：T3 明确区分了 `copy` 与其它操作 ——

```ts
case "copy":
  // A copy only reads its source.
  requirePath(change.path);
  break;
```

`copy` 的源路径是**只读**的，不算写目标。而 `move` 要**两个**路径都算
（`oldPath` + `path`）。zelto 现在的实现没区分这两者。

### 三、`acpCheckablePath`：哪些路径字符串**根本不该**被当成路径

T3 对「什么算一个可检查的路径」有明确判据（`acpCheckablePath()`）：

```ts
if (typeof value !== "string" || value.trim().length === 0 || value.includes("\0")) return undefined;
if (isAbsolute(value)) return value;
if (value.startsWith("~") || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(value)) return undefined;
if (sep === "/" && value.includes("\\")) return undefined;
```

拒绝的四类：
- **空串 / 非字符串 / 含 NUL 字节** —— 不是文件名；
- **`~` 开头** —— `~` 的展开规则各 agent 不同，zelto 猜不出来；
- **带 URL scheme**（`file://`、`http://`）—— 不是本地路径；
- **POSIX 上带反斜杠** —— `a\b` 与 `a/b` 含义不同。

**为什么值得学**：zelto 现在的路径提取是「字段名候选列表 + 取第一个非空」。
它**不检查值的形状**。一个 `file:///etc/passwd` 或 `~/../../etc/passwd`
会被当成普通路径塞进判定流程 —— 判定结果取决于后续的词法归一化，
而不是「这个值根本不是合法路径」的判断。

### 修法的边界（不能照抄 T3）

T3 是**通用 coding agent**，它的策略维度是「runtimeMode / sandboxPolicy /
approvalPolicy」；zelto 的维度是**写集预约 + 保护域**（C9）。
所以：

- **判定的骨架不换** —— 还是 zelto 的 `judgeWriteTargets()`（写集 / 保护域 / 逃逸）；
- **只借它的「路径可信度」那一层** —— realpath canonicalize、
  「读不全 → unknown → 拒绝」、可检查路径的形状判据；
- **不合并为共享模块** —— 路径判定留在各自的 hook 层，`core/` 保持 C2 纯洁
  （这条在上面的「已决」里已经写死了）；
- **要一起修 hook 路线** —— `relativizeTarget()` 是三条 hook 路线共用的。

**这三条都需要写 ADR 落地**（改了路径判定的语义 = 动了 C9 的主闸门）。
本节只记录「差距是什么、参照物是什么、修法的边界在哪」。


1. **把 ACP 塞进 `hook-install.ts`（继续装 hook）**：
   ACP agent 并不读某家 CLI 的 hooks 配置；继续装等于「看起来装了、实际不生效」。
   这正是 ADR-083 注释里那段「假想工具名」的坑的另一种形状。
2. **让 ACP adapter 自己实现一套判定**：
   判定从 `src/hook/` 漂到 `src/adapters/`，下一次审计会发现「同一个结论两处产出」。
   违反 ADR-083 §1 与 ADR-025（追溯判定单一来源）。
3. **把 ACP 的 toolKind 映射放进 `core/`**：
   `core/` 不应知道任何 agent 协议的名字（C2 精神：core 只认自己的端口）。
   映射放 `src/hook/acp.ts`，与现有 `harness.ts` 并列。
4. **允许 `allow_always` 以换「少打断」**：
   违反「逐写判定」。少打断 = 少追溯，这是 zelto 不做的交易。
   （**2026-11-27 补充**：这条否决的**具体理由**已查明并写进决策四之二 ——
   agent 收到 `allow_always` 会写进自己的 `.cursor/permissions.json`，
   之后不再问 zelto，那个开关**一旦打开就再也关不上**。
   用户要的「少打断」由 zelto 侧的授权记忆实现，代价只是 agent 多问几次。）

## 影响面

| 文件 | 改动 |
|---|---|
| `src/core/ports/executor.ts` | `AdapterMeta.capabilities` 增加 `writeGuard: 'hook' \| 'permission'`（**类型扩展，字段必填**） |
| `src/adapters/claude-agent/` `claude-agent-sdk/` `cursor-agent/` | 只加 `writeGuard: 'hook'` 一行 |
| `src/adapters/acp/`（**新增**） | adapter + JSON-RPC 协议层 + 事件映射 + permission 回调 |
| `src/hook/acp.ts`（**新增**） | `normalizeAcpToolCall` / `renderAcpPermission` |
| `src/hook/index.ts` | 对外导出新增函数（若需要） |
| `src/cli/commands/shared.ts` | `createExecutorAdapter` 增加 `acp` 分支；用户配置解析 `agent.acp.*` |
| `src/core/config/loader.ts` | 解析 `agent.acp.command` |
| `src/cli/commands/core-slice.ts` / `parallel-executor.ts` / `supervisor.ts` | 按 `capabilities.writeGuard` 决定装不装 hook |
| `tests/hook/acp.test.ts`（**新增**） | 归一化/渲染纯函数单测 |

> **2026-11-27 修正（落地时）**：上面这行原先写的是
> `tests/adapters/acp/`（**新增**）——
> **那个目录最终没有建**。ACP 的测试按 zelto 现有惯例放在 `tests/` 根下，
> 实际落地见下面「实际落地时新增的文件」。
> 详见 `docs/adr/adr-133-acp-executor-and-permission-as-write-guard.md` §落地时发现并修掉的三处。

**实际落地时新增的文件**（ADR 原稿未列，是落地必需的）：

| 文件 | 作用 |
|---|---|
| `tests/acp-adapter.test.ts` | 协议层 / 事件映射 / 用量口径 / **依赖作用域断言** |
| `tests/acp-e2e.test.ts` | **真子进程**跑通 permission 判定（mock ACP agent） |
| `tests/acp-write-guard.test.ts` | **permission 路线不装任何 hook**（验收 2） |
| `tests/acp-command-resolution.test.ts` | 命令解析与 `--adapter` 取值校验 |
| `tests/fixtures/mock-acp-agent.mjs` | mock ACP agent（端到端测试用，非生产代码） |

**决策四之二新增的文件**（2026-11-27）：

| 文件 | 作用 |
|---|---|
| `src/hook/acp-always.ts`（**新增**） | 「能不能放开」的**判定**（纯计算，C3）：写集内 + 白名单内 |
| `src/adapters/acp/always-grants.ts`（**新增**） | 授权**记忆**（zelto 侧，按切片分文件） |
| `src/adapters/acp/always-prompt.ts`（**新增**） | **问人**（非 TTY 不问、不放开） |
| `tests/acp-always.test.ts`（**新增**） | 判定 + 记忆 + 配置解析（26 条） |

**原计划的 `tests/adapters/acp/dependency-scope.test.ts` 落到了
`tests/acp-adapter.test.ts`**（同一份文件里已经有依赖作用域那条断言）——
测试文件的位置按 zelto 现有惯例放在 `tests/` 根下，与其它适配器测试一致。

**不涉及**：`core/policy/`、`core/gate/`、`core/sched/` 的判定逻辑（C3 不受影响）、
`.zelto/config.yaml` 的 JSON Schema（没有 schema，手写解析，同 ADR-090）。

## 依赖（已拍板 2026-11-27）

**决定：引入 `@agentclientprotocol/sdk`，且只允许在 `src/adapters/acp/` 里 import。**

已核实的包事实（2026-11-27，`@agentclientprotocol/sdk@2.12.0`）：

| 项 | 值 | 对 zelto 的意义 |
|---|---|---|
| license | **Apache-2.0** | 与 zelto MIT 兼容（不传染） |
| `type` | `"module"`（纯 ESM） | 与 zelto 的 ESM / `NodeNext` 一致；`esModuleInterop` 已开启 |
| `dependencies` | **无** | 不引入传递依赖 |
| `peerDependencies` | `zod`（必选）、`@modelcontextprotocol/server`（optional） | **需要手动把 `zod` 加进 `dependencies`**；MCP peer 不装 |
| 稳定入口 | `@agentclientprotocol/sdk`（ACP v1） | 只用这个入口；`unstable` / `experimental/v2` 一律不用（v2 是 Preview） |
| 体积 | 解包 5.2 MB（含 `schema/*.json`） | npm 包只发 `dist/`，不进最终产物；可接受 |
| engines | 无声明 | 不新加 Node 版本约束（zelto 已要求 ≥22） |

**为什么不再退回手写 JSON-RPC**：
ACP v1 的 `session/update` 是**封闭 union**；`initialize` 带 `clientCapabilities` 时，
客户端还必须「忽略不认识的命名字段、保留未知 alias」。
手写 JSON-RPC 意味着 zelto 自己实现这层宽容度，并跟 v1 schema 演进同步。SDK 已带
`schema/v1/schema.json`，协议面用 fixtures 覆盖即可。

**为什么不让 SDK 进 `core/`**：
C2 不许 —— `core/` 零第三方运行时依赖。判定模块（`judgeWriteTargets`）**根本不 import SDK**；
SDK 只出现在 `src/adapters/acp/`，它把 ACP 的 `toolCall` 翻译成 `src/hook/acp.ts` 的
`NormalizedPayload`，再把判决翻译回 `RequestPermissionOutcome`。

**落地要求**：

1. `package.json` 新增：
   ```jsonc
   "dependencies": {
     "@agentclientprotocol/sdk": "^2.12.0",
     "zod": "^4.0.0",            // SDK 的必需 peer，zelto 直接依赖
     ...
   }
   ```
2. 只允许 `src/adapters/acp/**` 引用该包。**新增测试断言**：
   扫描 `src/`，一旦在 `src/adapters/acp/`
   之外出现 `from '@agentclientprotocol/sdk'` 就判非零。
   （该断言最终落在 `tests/acp-adapter.test.ts` ——
   原计划的 `tests/adapters/acp/dependency-scope.test.ts` 未建，见上面的修正。）
3. `src/adapters/acp/` 直接挂在根 `tsconfig.json`（`module: NodeNext`）下 ——
   SDK 是 ESM，`import * as acp from '@agentclientprotocol/sdk'` 在 NodeNext 下即可。

**不符合预期时的退路**（不修改本 ADR 状态，只记录边界）：
- SDK 在 NodeNext / strict 下编译失败 → 退回**手写 JSON-RPC**，
  并把 `schema/v1/schema.json` 作为契约文件落 `contracts/schemas/acp-v1.json`，
  那需要一条独立 ADR（「契约 schema 外置」），不在本 ADR 范围内。

## 不变量自查

- **C1**（状态只在文件里）：**无影响** —— ACP 会话状态落 `.zelto/sessions/<sessionId>.json`
  （复用 `session-store.ts`），与 Cursor 适配器同口径。
- **C2**（core 零依赖、不 import adapters）：**无影响** —— 新代码全在 `src/adapters/` 与 `src/hook/`；
  `core/ports/executor.ts` 只增加一个**类型字段**，仍是零依赖。
- **C3**（判定确定性）：**不触网、不调模型** ——
  permission 回调走的是 `judgeWriteTargets()` 纯函数；
  ACP 协议层与 stdio 通信都在 `src/adapters/`，不在 `core/policy/`。
- **C4**（append-only 事件流）：**加强** —— permission 回调的每次判定都写 `policy.decision`，
  `harness` 字段记录真实 ACP 来源。
- **C5**（保护域与 anchor 外部化）：**无影响** —— 保护域判定仍在 `judgeWriteTargets()`。
- **C7**（llm 只产草稿）：**无影响** —— ACP adapter 不经过 `llm/`。
- **C9**（写集预约运行时强制）：**加强** —— ACP 路线下写前询问内建，不靠装 hook；
  逐写判定、fail closed 靠「不回答 = 拒绝」与「永不 allow_always」。

## 验收标准

1. `AdapterMeta.capabilities.writeGuard` 必填；三个现有 adapter 各加 `writeGuard: 'hook'`，
   `AcpAdapter` 加 `writeGuard: 'permission'`；
2. `zelto run --adapter acp` 拉起一个 ACP agent 时，**不装任何 hook 配置**
   （`.claude/settings.local.json` / `.cursor/hooks.json` / `.codex/hooks.json` 均不被 zelto 动）；
3. ACP 下 agent 发起 `request_permission` 时，**每次**都有一条 `policy.decision` 事件，
   `harness = acp:<command>`、`runId` 是**本轮**（ADR-130）；
4. **任何情况下不回 `allow_always`**（单测断言）；
5. 越界写入（不在写集 / 保护域 / 逃逸）一律 `reject_once`，原因取自 `judgeWriteTargets` 的 reason；
6. `kind` 不认识且找不到路径/命令字段 → `reject_once`（不放过）；
7. `session/update` 的 `tool_call` 能驱动 `markProgress`（空转超时信号有来源）；
8. `getUsage` 返回 `null`（不谎报 0，ADR-035 口径）；
9. 现有三个 adapter 行为不变 + `npm test` 全绿（本 ADR 是增量）；
10. `@agentclientprotocol/sdk` 只被 `src/adapters/acp/**` import；
    其它位置出现 → `tests/acp-adapter.test.ts` 的依赖作用域断言判非零；
11. `zod` 已加入 `package.json` 的 `dependencies`（SDK 的必需 peer）。

## 落地时发现并修掉的三处「跑起来的不是你说的那个」（2026-11-27）

ADR 写的接口与实现之间有三处缝。它们的共同形状是：**界面看不出问题，
跑起来才发现连的不是那个 agent** —— 这类 bug 最难查，所以逐条钉住。

### 1. `resolveAgentCommand` 不认 ACP —— 命令解析落回 Claude

`resolveAgentCommand` 只认 `cursor-agent`，其它一律落回 `cfg.agent.command`
（默认 `npx claude-code`）。于是 `zelto run --adapter acp` 会**三处不一致**：

- 界面显示 `Agent: npx claude-code`（错的）；
- 预检去查 `where npx`（查的不是真要跑的东西）；
- 而适配器实际起的是 `agent.acp.command`。

**修法**：`resolveAgentCommand` 认 `acp` → 走 `resolveAcpCommand`。
显式覆盖（`--agent`）优先级不变 —— 忽略它会让用户传的参数静默失效。

### 2. ACP 分支忽略显式传入的 `--agent`

`createExecutorAdapter` 的 ACP 分支直接用 `resolveAcpCommand(cfg)`，
把调用方传进来的 `agentCommand` 参数**丢掉了**。
**修法**：与其它适配器统一为「显式覆盖 > adapter 默认值 > 配置」。

### 3. `--adapter` 的取值没有校验 —— 打错字静默落回 Claude

`--adapter acpp`（打错字）会落回默认分支，跑起 Claude，**不报任何错**。
界面正常、流程正常，只是跑的不是你要的 agent。

**修法**：新增 `validateAdapterName()` + `ADAPTER_NAMES` 白名单，
认不出的值**当场报错**并列出可选值。

**共同教训**：`adapter` 决定「跑的是谁」这件事，在本 ADR 之前**散落在三处**
（命令解析、预检、适配器工厂），三处各写一份 → 迟早漂移。
现在由 `resolveAgentCommand` / `resolveAcpCommand` / `writeGuardForAdapter`
三个函数**各自单一来源**，其余地方只调不写。

### 附带修正的两处 ADR 表述

- **验收标准 8**：`getUsage` 的准确口径是「**agent 报了才有，没报就是 null**」——
  ACP v1 的 `usage_update.cost` 字段其实存在（ADR 原文写「没有标准用量字段」不准确）。
  币种非 USD 时**不折算**（折算需要汇率，是「不确定」的来源）。
- **验收标准 2 的边界**：ACP 路线不装 hook，但**预约照取不误** ——
  permission 回调读的就是那份预约。「谁来问」不同，不等于「有没有判据」。

### 一处 ACP 路线独有的 fail closed 闸门（ADR 未写，落地时补）

ACP 的 `kind` 是规范定义的**封闭集合**。落到 `other` 或规范外的值，
意味着这次调用**可能**在写东西，而我们看不出它写什么 ——
这类请求**直接拒绝**，不走 hook 路线的「空目标 = 放行」。

hook 路线下「不认识的工具名」会走「找路径字段」的兜底，找到就判、找不到就放行；
而 ACP 那边「找不到路径」+「不是只读」= **判不出写目标 = 拒绝**。

### 真实 agent 实测（2026-11-27，`cursor-agent acp`）

ADR 写的是「任何 ACP agent」。落地后拿**真实**的 `cursor-agent acp`（2026.09.18-9a7762b）
实测，发现两件 ADR 没写的事：

#### 1. `cursor-agent acp` 存在，但**在 `--help` 里看不见**

它的子命令注册是 `_e.command("acp", { hidden: true })` ——
所以 `cursor-agent --help` 列出 20 个子命令，里面**没有** `acp`。

**这就是「ACP 要不要单独安装」这个问题的答案：不用装，但要知道它被藏起来了。**
只查 `cursor-agent --help` 会得出「不支持 ACP」的错误结论。

bundle 里 ACP 的实现是完整的（`8096.index.js` 有 `session/request_permission`、
`session/new`、`authenticate` 等全套方法）。

#### 2. 协议版本对得上，但**鉴权是独立的关卡**

实测 `initialize` 回包：

```json
{"protocolVersion":1,
 "agentCapabilities":{"loadSession":true, ...},
 "authMethods":[{"id":"cursor_login","name":"Cursor Login",
                 "description":"Authenticate using existing Cursor login credentials. Run 'agent login' first if not logged in."}]}
```

**`protocolVersion: 1`** —— 与 zelto 的 `PROTOCOL_VERSION = 1` 完全一致，
版本闸门（ADR-133 已决的 fail closed）在真实 agent 上**不会误伤**。

但紧接着是第二道关卡：**没登录时 `session/new` 直接返回**
`Authentication required. Please run 'agent login' first, then call authenticate() with methodId 'cursor_login'.`

**ADR 没写这一道**，原实现直接把这句话透传成
「ACP 会话失败：Authentication required」—— 说的是事实，但人不知道该做什么。

**落地补充**（`src/adapters/acp/auth.ts`）：

- `initialize` 回包里的 `authMethods` 记下来；
- 失败时识别「需要登录」，给出**可执行的修法**（登录方式 + agent 自己的说明）；
- 认不出是鉴权问题 → **照原样报错，不猜**。

**zelto 不替用户登录**，这是有意的：

- 登录是浏览器授权流程（`agent login`），弹窗在 agent 子进程里 ——
  zelto 看不见、也点不了；
- 就算能点，也是**替人做凭证授权**（ADR-090 凭证外部化的精神）。

这与 C9 的 fail closed 不冲突：鉴权失败时**根本进不了判定环节**，
没有「静默放行」的可能。

### 登录之后的那一段，尚未在真实 agent 上验证（2026-11-27）

实测到「需要登录」为止 —— 本机 `cursor-agent status` 显示 `Not logged in`，
再往下（真实 `session/prompt` + 真实 `session/request_permission` 往返）**没有实测过**。

原因是登录要用户自己做浏览器授权（zelto 不代劳）。

**但登录方式本身是清楚的**（实测 `cursor-agent models` 的错误原文）：

```
Authentication required. Run 'agent login', pass --api-key/--auth-token,
or set CURSOR_API_KEY/CURSOR_AUTH_TOKEN.
```

三条路：`agent login`（浏览器授权）/ `--api-key` / `--auth-token` /
`CURSOR_API_KEY` / `CURSOR_AUTH_TOKEN` 环境变量（ADR-090 的凭证外部化口径）。

### ⚠️ 关键发现：cursor-agent 把写入路径放在 `toolCall.title` 里（2026-11-27）

**读 cursor-agent 的 bundle 才看清的**（`5072.index.js` 的 `requestApproval` /
`formatOperation`）：

```js
case Write: { const o = e.details.path;
  return { title: e.details.isNewFile ? `Write ${o}` : `Edit \`${o}\``,
           kind: "edit", ... } }
```

也就是说 —— **写入路径在 `title` 里**（形如 ``Edit `src/foo.ts` ``），
`rawInput` 与 `locations` **都是空的**。

**原实现的缺口**：路径提取只认 `rawInput`（候选字段名）与 `locations`。
撞上 cursor-agent → 两个都取不到 → 判定层**拒绝**。

拒绝是安全的（fail closed），但**功能不可用** —— zelto 在真实 cursor-agent 上
会把**每一次写都拒掉**，等于不可用。

**落地补充**（`src/hook/acp.ts` 的 `pickPathFromTitle()`）：

路径提取变成**三档兜底**（先可靠后模糊）：

1. `rawInput` 的候选字段名（结构化，最可靠）
2. `locations`（规范定义）
3. `title`（最模糊，**认死形态**）

`title` 解析的**三条纪律**：

- **只对写类 kind 解析** —— 只读工具的 title 是自然语言描述，
  解析它只会引入误判（只读豁免按类别判，不看路径）；
- **必须先命中白名单动词**（`edit` / `write` / `delete` / `remove` /
  `move` / `rename`）—— 否则「Update the configuration file `config.yaml`」
  这种标题里的反引号内容会被当成路径。
  **反引号不是路径的充分证据**，只是「取值范围」的界定；
- **解析不出就返回 undefined** —— 交回兜底链，最后由判定层拒绝。**绝不猜**。

title 提取出的路径**照样受写集判定约束** —— 不是开后门（有单测钉住）。

### ⚠️ 与 IDE 的登录态**不共用**（2026-11-27 实测，重要）

「ACP 能不能用我 IDE 里那个 Cursor 的额度？」——**不能**，实测：

| | 位置 | 实测 |
|---|---|---|
| IDE | `%APPDATA%\Cursor\User\globalStorage\state.vscdb`（71 GB），含 `cursorAuth` key | **已登录** |
| `cursor-agent` CLI | `%APPDATA%\<Name>\auth.json`（bundle 里的 `getAuthFilePath`） | **不存在 → 未登录** |

**Cursor 的 CLI 与 IDE 是两套登录态。** 这不是 zelto 的问题，是 Cursor 自己的设计。

另外 IDE 里**没有 ACP 实现**（`workbench.desktop.main.js` 里
`agentclientprotocol` / `request_permission` / `session/new` 命中数均为 0）——
`agent_acp` 只是 structured-log 的**分类标签**，不是协议实现。

ACP 的方向是 **zelto → 外部 agent CLI**，不是 zelto → IDE。
IDE 那条路（`cursor desktop`）见 **ADR-091**，闸门至今未开放，且过不了 C9。

**当前已验证 vs 未验证的边界**：

| 环节 | 验证方式 |
|---|---|
| `initialize` 握手 + protocolVersion=1 | ✅ 真实 `cursor-agent acp` 实测 |
| `authMethods` 抽取与错误信息 | ✅ 真实 agent + 单测 |
| 版本不匹配 → fail closed | ✅ 单测（mock agent 报错版本） |
| permission 回调 → 允许/拒绝 | ✅ 端到端（mock ACP agent，真子进程） |
| **真实 agent 的 prompt 往返** | ❌ **未验证**（需先登录） |
| **真实 agent 的 permission 往返** | ❌ **未验证**（需先登录） |

**这不是「已完成」**。登录一次之后应当补测最后两行 ——
尤其是真实 agent 的 `toolCall.kind` 取值是否落在
`src/hook/acp.ts` 的归一化映射表里（ACP 规范的 `kind` 是封闭集合，
但各家 agent 可能塞进 `other`）。

> **注意与 ADR-091 的区别**：`cursor desktop`（驱动 IDE 内的 agent）与
> `cursor-agent acp`（驱动独立 CLI 进程）是**两条不同的路**。
> 前者闸门未开放且过不了 C9；后者今天已可用，只差一次登录。

## 已拍板（2026-11-27）

- **是否引入 `@agentclientprotocol/sdk`** → **引入**（版本 `^2.12.0`，Apache-2.0，纯 ESM，零传递依赖），
  必须把 `zod` 同时加入 `dependencies`。只允许在 `src/adapters/acp/` 里 import；
  其它位置出现判非零。详见上文「依赖（已拍板 2026-11-27）」。
- **`agent.acp.command` 独立字段**（不与 `agent.command` 复用）—— 避免 Cursor 适配器的
  flag 拼装与 `where` 查询误用到 ACP 上。

## 已决（2026-11-27 更新）

- **ACP 版本的向后兼容策略** ——  `initialize` 的 protocolVersion 不匹配时：
  **决定：拒绝（fail closed）**。不降级。违反版本协议的 agent 拒绝建立会话。
- **SDK 的 ACP v2 Preview 入口**（`@agentclientprotocol/sdk/experimental/v2`）是否跟踪：
  **决定：不跟踪**。只挂 v1 稳定入口 `@agentclientprotocol/sdk`。
- **是否借鉴 T3 的 `clientPolicy.ts`**：其路径 canonicalize（符号链接感知、fail closed）与 zelto 现有逻辑相似。
  **决定：借鉴**。在 `src/hook/acp.ts` 的路径判定中参考其思路（符号链接识别、失败即拒绝），
  但不合并为共享模块——路径判定仍留在各自的 hook 层，`core/` 保持 C2 纯洁。
  **（2026-11-27 补记：这条「决定：借鉴」当时只写了字、没落代码。
  下面「T3 值得学的三处」记录了实测出来的差距与修法。）**
- **ACP session 的 checkpoint 能力（若有）** 是否接入 zelto：
  **不在本 ADR 范围内**。当前 zelto 没有 checkpoint，只在切片层做回滚。后续如需接入，另开 ADR。

## 落地期修正（2026-11-27，真实 agent 实测后）

ADR 写于「还没跑过真实 ACP agent」的状态。落地时拿真实 `cursor-agent acp`
（2026.09.18-9a7762b）实测，发现三件 ADR 没写的事。**都是补记，不是推翻**。

### 修正一：cursor-agent 的 `request_permission` 里**没有 `rawInput`**

读 bundle（`5072.index.js` 的 `requestApproval` / `formatOperation`）才看清：

请求体只有 `toolCallId` / `title` / `kind` / `status` / `content` ——
**没有 `rawInput`**。

实测的完整 kind 映射：

| 操作 | `title` | `kind` | `content` |
|---|---|---|---|
| Write | `` Write path`` / ``Edit `path` `` | `edit` | `[{type:"diff", path, oldText, newText}]` |
| Delete | `` Delete `path` `` | **`edit`**（不是 `delete`） | — |
| Shell | `` `command` `` | `execute` | — |
| Mcp | `name: toolName` | `other` | `[{type:"content", content:{type:"text", text:"```json…```"}}]` |
| 未知 | `Unknown operation` | `other` | — |

**后果**：原实现只从 `rawInput` / `locations` 取路径 → 撞上 cursor-agent
两个都取不到 → 判定层**拒绝** → 把每一次写都拒掉。安全，但**功能不可用**。

**修复**：路径提取改成**四档兜底**（先可靠后模糊）：

1. `rawInput` 的候选字段名（结构化）
2. `content` 里的 `diff.path`（**实测 cursor-agent 在这儿**，结构化）
3. `locations`（规范定义）
4. `title`（**实测 cursor-agent 也在这儿**，最模糊）

`title` 解析的**纪律**：只对写类 kind；**必须先命中白名单动词**
（`edit`/`write`/`delete`/`remove`/`move`/`rename`）——
反引号**不是**路径的充分证据，只是「取值范围」的界定。
否则「Update the configuration file `config.yaml`」会被误当成路径。

命令**单独一套解析** —— Shell 的 title **没有动词**
（整个 title 就是反引号包裹的命令），套用动词闸门会把命令整个丢掉 →
拒绝一切 Shell 操作。另需处理 agent 对命令里反引号的转义。

### 修正一之二：只读命令不能被拦（`acp:no-write-target`）

修完路径提取后又暴露一个**更严重**的问题。

实测（同一个探针）：

```
ls -la       -> deny (acp:unknown-tool)   ← 不该拒
cat src/a.ts -> deny (acp:unknown-tool)   ← 不该拒
git status   -> deny (acp:unknown-tool)   ← 不该拒
npm test     -> deny (acp:unknown-tool)   ← 不该拒
rm -rf out   -> deny (slice:s1#writes)    ← 该拒
```

**根因**：`execute` 类别静态分析出「无写目标」时，与「**判不出**写目标」
被混为一谈 —— 两者都走进「空目标 → 拒绝」那一档。

**后果**：agent **连查个目录都做不了**。这不是 fail closed，是**不可用**。

**fail closed 的正确含义是「*判不出来*才拒绝」，不是「*判出来是只读*也拒绝」。**

**修复**：把「空」拆成**三档**：

| 情形 | 判定 | basis |
|---|---|---|
| 只读工具（`kind` ∈ read/search/fetch/think/switch_mode） | 放行 | `acp:read-only` |
| **命令类（`execute`）但静态分析没发现写目标** | **放行** | `acp:no-write-target` |
| 未知类别（`other` 或规范外的值），判不出写目标 | **拒绝** | `acp:unknown-tool` |

第二档的**界线**：必须是「**有命令**且分析后没发现写目标」。
连命令都读不出来（title 形态不对、`rawInput` 没有 command）→ 落到第三档拒绝。

**这条修正对 C9 的影响**：写集预约**仍然照常生效** ——
`rm -rf out` 照样被 `slice:s1#writes` 拦下。只是不再误伤只读命令。

### 修正二：鉴权是**独立于版本协商的第二道关卡**

ADR 只写了版本协商 fail closed。实测发现还有一道：

```
Authentication required. Please run 'agent login' first,
then call authenticate() with methodId 'cursor_login'.
```

**zelto 不代劳登录**（有意）：登录是浏览器授权流程，弹窗在 agent 子进程里，
zelto 看不见也点不了；且那是替人做凭证授权（ADR-090 的凭证外部化精神）。

落地为 `src/adapters/acp/auth.ts`：记下 `initialize` 回包里的 `authMethods`，
失败时给出**可执行的修法**（登录方式 + agent 自己的说明）；
认不出是鉴权问题 → **照原样报错，不猜**。

这与 C9 的 fail closed 不冲突：鉴权失败时**根本进不了判定环节**。

### 修正三：与 IDE 的登录态**不共用**

实测（详见 **ADR-091** 的复核章节）：

| | 位置 | 状态 |
|---|---|---|
| IDE | `%APPDATA%\Cursor\User\globalStorage\state.vscdb`，含 `cursorAuth` | 已登录 |
| `cursor-agent` CLI | `%APPDATA%\Cursor\auth.json`（bundle 的 `getAuthFilePath`） | 不存在 → 未登录 |

**Cursor 的 CLI 与 IDE 是两套登录态** —— 「ACP 用 IDE 的额度」不成立。
这是 Cursor 自己的设计，不是 zelto 的问题。

## 参考

- Agent Client Protocol 规范（Zed）：`https://agentclientprotocol.com/`
- T3 Code `provider-acp`：`https://github.com/pingdotgg/t3code/tree/main/packages/provider-acp`
- T3 Code 的 provider 纪律：`https://github.com/pingdotgg/t3code/blob/main/docs/internals/03_providers.md`
- T3 的 Cursor ACP spawn 参数与启动序列：`apps/server/src/provider/Layers/CursorProvider.ts`
  （`args: [...(apiEndpoint ? ["-e", apiEndpoint] : []), "acp"]`）
- T3 的 Cursor SDK 路线在 Linux 上的 ppid 校验 bug：
  [t3code#41929](https://github.com/pingdotgg/t3code/issues/41929)、
  [#43530](https://github.com/pingdotgg/t3code/issues/43530) ——
  社区给出的绕法恰是「换到 ACP」
- 本仓库：`docs/adr/adr-083-multi-harness-runtime-write-enforcement.md`、
  `src/hook/harness.ts`、`src/hook/pretool.ts`、
  `docs/adr/adr-091-cursor-desktop-bridge-executor.md`
