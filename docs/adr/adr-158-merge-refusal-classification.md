# ADR-158：合并拒绝要分类 —— 两层归因、逐片粒度、给出修法与一键修

**状态**：**已接受并实施**（2026-12-04）—— 决策 1–9 拍板，四个开放问题已决，实施完成
**日期**： 2026-12-04
**相关**：ADR-018（签字不自动合并）、ADR-056（多版本并行）、ADR-057（弃用切片不挡交付）、
ADR-071（空操作合并）、ADR-121（版本上下文里解析不出归属就停下）、
ADR-147（驾驶舱走 CLI 进程 + 结构化输出）、ADR-157（写集冲突判定前移到合并期）、
C1（状态只在文件里）、C3（判定确定性）、C4（每个动作写 append-only 事件）

---

## 1. 问题

### 1.1 「拒绝」是一个字，不是几个字

`zelto merge` 现在有 **10 条互不相同的拒绝路径**，但从调用方（尤其是 Web 驾驶舱）
看得见的东西只有**一个自由文本字段**。

`MergeResult.error`（`src/cli/commands/merge-output.ts:37`）是 `string | null`。
驾驶舱在 `src/adapters/web/api.ts:2283` 只能把它整个吞下来当 `reason` 显示。

后果：**驾驶舱无法区分「该去签字」与「该去解冲突」** —— 它只知道「失败了」。
人看到「合并失败」，得自己回到终端重跑一遍才知道到底卡在哪。

而这 10 条路径的**排查方向完全不同**：

| # | 拒绝路径 | 代码位置 | 人该做什么 |
|---|---|---|---|
| 1 | 切片 id 不存在 | `merge.ts:280` | 拼错 id 了 |
| 2 | 没有已批准的签字 | `merge.ts:301` | **去签字** |
| 3 | 归属歧义（命中多个版本计划） | `merge.ts:341` | **说清归哪个版本** |
| 4 | 归属解析不出来 | `merge.ts:355` | **说清归哪个版本** |
| 5 | 同批切片归属不同目标 | `merge.ts:385` | 分开合 |
| 6 | 既无分支、产物也不在目标 | `merge.ts:464` | 产物到底在哪 |
| 7 | 目标工作区脏 | `merge-executor.ts:552` | **去提交** |
| 8 | 真冲突（预演命中） | `merge-executor.ts:988` | **去解冲突** |
| 9 | 真实合并失败 | `merge-executor.ts:1007` | 看 stderr |
| 10 | 计划里的片一片都没合进去 | `merge.ts:657` | 看上面几条 |

「没签字」「工作区脏」「真冲突」「归属解析不出来」这四类，**分别对应四个完全不同
的下一步动作**，而今天它们的输出形态**完全一样**。

### 1.2 更糟的是：粒度是「整批」，不是「逐片」

`merge.ts:301` 的签字门是**整批**判的：

```ts
const unapproved = ids.filter((id) => !approvedSliceIds.has(id));
if (unapproved.length > 0) {
  // 整批拒绝 —— 已签的那几片也被连坐
```

一个批次里 5 片，4 片签了 1 片没签 → **整批拒绝** → 人必须自己数哪片没签。
而带 id 的路径里每一片的签字状态本来就在手里（`slices.get(id)?.state`），
只是没被单独拎出来。

### 1.3 拒绝时**一条事件都不写** —— 追溯链有个洞

C4 写的是「**每个动作**写 append-only 事件」。但合并被拒时：

- 签字门拒绝（`merge.ts:301`）→ 发生在 `merge.planned` 之前 → **零事件**
- 归属解析失败（`merge.ts:341`）→ 同上 → **零事件**
- 工作区脏（`merge-executor.ts:552`）→ 同上 → **零事件**

事件类型枚举里（`src/core/events/stream.ts:60-64`）只有
`merge.completed` / `merge.planned` / `merge.phase_complete` / `merge.conflict` /
`merge.stale_base` —— **没有一个记「这次合并被拒了，因为什么」**。

后果：事后审计翻事件流，看到的是「这个切片签了字，但没有任何合并记录」。
人分不清它是「合过但记录丢了」还是「压根没合过」。**追溯链断在这里**。

这与 ADR-157 §7 开的口子是一致的 —— 那边为了区分「冲突」与「找不到分支」，
在 `merge.conflict` 事件里加了 `detectedBy` 字段（`merge-executor.ts:921`），
但**拒绝**（根本没开始合）仍然没有任何事件。

### 1.4 已经有一个「按码分类」的先例，但只在驾驶舱内部

`src/adapters/web/api.ts:2574` 的 `artifactMissReasonFor` 已经把一个扁平的
`false` 拆成了四种可行动的事实：

```
'not-merged-yet' | 'branch-missing' | 'misplaced' | 'unknown' | null
```

**驾驶舱里已经这么干了，CLI 侧没有。** 而两处都判「产物在不在目标上」这件事 ——
判据漂移的风险是现成的。

---

## 2. 目标与非目标

### 目标

1. 拒绝**可分类**：每个拒绝都要落到一个**稳定的原因码**上。
2. 分类**两层**：先分「谁该动手」，再分「动什么」。
3. 粒度**逐片**：一个批次里每片各自一个码。
4. 每条拒绝**带修法**：说清该敲哪条命令。
5. 能一键修的**给一键修**（在明确边界内自动修）。
6. 拒绝**要留痕**（C4）。

### 非目标

- 不改变**任何判定**。今天哪些路拒绝、哪些路放行，本 ADR 一律不动。
  （C3；也避免与已落地的 ADR-157 打架）
- 不新增合并能力、不放宽任何门禁。
- 不动 `merge.conflict` 的既有语义（ADR-157 的 `detectedBy` 保留）。

---

## 3. 方案

### 决策一：两层归因 —— 先分「谁该动手」，再分「动什么」

单层分类有个致命问题：「真冲突」和「工作区脏」放在一起看是同一类（都是
「合并没成」），但**排查方向完全不同**：

- 真冲突 → 人要**解冲突**（选一边、改代码）
- 工作区脏 → 人要**提交**（改都不用改，提交就行）

而「没签字」「归属说不清」是另一类：它们不是「合并失败」，是**合并根本没资格开始**。

所以分两层：

**第一层 —— 谁该动手（`actor`）**：

| 层值 | 含义 | 覆盖的码 |
|---|---|---|
| `human` | **人要动手**才能继续 | 未签字、归属说不清、脏工作区、缺产物 |
| `system` | **git 事实**挡住了，不靠人改代码就能过 | 真冲突、分支不存在 |
| `none` | 不是拒绝 —— 是「没什么可合」 | 没有待合并切片 |

**第二层 —— 具体码（`code`）**：细到能给出**一条具体命令**。

### 决策二：原因码表（`code`）—— 稳定契约

| `code` | `actor` | 人话（CLI 默认输出） | 修法 |
|---|---|---|---|
| `slice-not-found` | `human` | 切片不存在 | 核对 id |
| `not-signed` | `human` | 没有已批准的签字 | `zelto sign <id> --approve` |
| `ownership-ambiguous` | `human` | 归属歧义（命中多个版本计划） | `--plan <plan-id>` 消歧 |
| `ownership-unresolved` | `human` | 归属解析不出来 | 说清归哪个版本 |
| `target-divergent` | `human` | 同批切片归属不同目标 | 分批合 |
| `branch-missing` | `system` | 分支不存在（本地与远端都没有） | 查产物去哪了 |
| `artifacts-missing` | `system` | 既无分支、产物也不在目标 | 查产物去哪了 |
| `worktree-dirty` | `human` | 目标工作区有未提交改动 | `git commit` 或 `git stash` |
| `merge-conflict` | `system` | 真冲突 | 解冲突 |
| `merge-failed` | `system` | 真实合并失败 | 看 stderr |
| `nothing-to-merge` | `none` | 没有待合并的切片 | —— |
| `invalid-strategy` | `human` | `--strategy` 传了非法值 | 改用合法的策略名 |
| `plan-build-failed` | `system` | 构建合并计划失败 | 看报错（依赖成环等） |
| `no-slices-merged` | `system` | 计划有切片，但一片都没合进去 | 看每片的拒绝原因 |

**（前 11 个是 2026-12-04 初稿；后 3 个是同日补的）** ——
补的原因是**按真实代码核对**（`src/cli/commands/merge.ts` 的 17 处 `return 1`）：
这 3 类拒绝是**真实存在的**，初稿的码表里没有对应码 ——
若不补，它们就落不到任何码上，而 ADR-158 的目标第一条正是
「每个拒绝都要落到一个**稳定的原因码**上」。

| 码 | 对应的真实拒绝点 |
|---|---|
| `invalid-strategy` | `merge.ts:255`（子命令用法错误时列策略）与 `merge.ts:537`（`--strategy` 覆盖值非法） |
| `plan-build-failed` | `merge.ts:519`（`buildMergePlan` 抛错 —— 依赖成环等） |
| `no-slices-merged` | `merge.ts:661`（计划里有切片，但一片都没合进去 —— D-11 修过的「假成功」） |

**为什么 `no-slices-merged` 归 `system` 而不是 `human`**：
它的**成因**通常在下面每片各自的拒绝里（`not-signed` / `worktree-dirty` / …），
本身是一个**汇总性**的结论，不是需要人单独处理的一种卡点。
归 `human` 会让驾驶舱把它显示成一个可一键修的按钮项 ——
但它没有单一修法（要看每片为什么）。

**为什么 `invalid-strategy` 归 `human`**：
它是**参数写错**，人改一下就好 —— 与 `slice-not-found` 同族（都是「你给的输入不对」）。

**为什么要有 `actor`**：它是驾驶舱分色与分组的依据 —— `human` 的给按钮，
`system` 的给文件清单与 diff 入口，`none` 的不该显示成红色错误。

**为什么码要稳定**：码进 `--json` 输出 = **进契约**。前端不许解析人话
（ADR-147 决策十二的同一纪律）。码一改，前端就瞎 —— 所以它必须是**显式版本化**的。

### 决策三：逐片粒度 —— `refusals` 是数组

`MergeResult` 增一个字段：

```ts
/** 逐片的拒绝原因（逐片粒度 —— 一个批次里每片各自一个码） */
refusals: Array<{
  sliceId: string;
  code: RefusalCode;
  actor: 'human' | 'system' | 'none';
  /** 人话（给人看） */
  message: string;
  /** 修法：该敲的命令（人能自己修的才有） */
  remedy?: string;
  /** 一键修：驾驶舱能直接调的端点（人能自己修的才有）
   *
   * **判别联合**（2026-12-04 拍板）—— 字段名是 `type` 不是 `kind`：
   * 自由字符串让拼写错误（「sgin」）编译期发现不了，而漏改一个 switch 分支
   * 同样编译不过。前端的 `default` 分支可以明确报「未知动作」。
   * 同族先例：`core/pending/types.ts` 的 `PendingItem`。
   */
  remedyAction?: MergeRemedyAction;
  /** 冲突类的证据：哪些文件撞了 */
  files?: string[];
}>;
```

**为什么是数组而不是把码塞进 `error`**：`error` 是自由文本，
塞进码就等于**让人去解析字符串** —— 那正是 ADR-147 决策十二要消除的东西。

**为什么 `error` 保留**：它是**人话摘要**（第一行），给人看的。
`refusals` 才是给机器看的。两者并存不矛盾 —— 一个是给眼睛的，一个是给代码的。

### 决策四：修法（`remedy`）—— 说清该敲哪条命令

每条可行动拒绝都要给一条**能直接粘贴执行**的命令：

- `not-signed` → `zelto sign <id> --approve`
- `worktree-dirty` → `git -C <targetDir> commit -m "..."`（或 `git stash`）
- `ownership-ambiguous` → `zelto merge <id> --plan <plan-id>`
- `merge-conflict` → `git -C <targetDir> merge --abort` + 手改文件

**为什么不给「一键修」给全部码**：有些拒绝**不该**被自动修掉 ——
比如 `ownership-unresolved`（要人说清归属）、`merge-conflict`（要人选一边）。
自动解冲突 = 替人做决定 = 违反「签字不自动合并」的精神。

### 决策五：一键修 —— 只在**明确且安全**的四类，且按可逆性分确认

给驾驶舱一个「一键解决」按钮，但**只对这几类**开放：

| 码 | 一键修 | 可逆？ | 要二次确认？ | 为什么 |
|---|---|---|---|---|
| `not-signed` | 调签字端点（`sign --approve`） | ❌ | **要** —— 但走**签字自己的**四项确认闸门 | 签字本来就是**人**的动作；闸门已在（D-48） |
| `worktree-dirty` | `git stash`（**不**自动 commit） | ✅ | **不要** | stash 可逆；自动 commit 会把人的半成品变成历史 |
| `ownership-ambiguous` | 用 `--plan <plan-id>` 重跑 | ✅ | **不要** | 参数是**人给的**，不是猜的 |
| `ownership-unresolved` | 用 `--target <branch>` 重跑 | ✅ | **不要**（但 `target` 值要人挑） | 值是参数，不能猜 |

**为什么 `worktree-dirty` 只 stash 不 commit**：自动 commit = 替人签字。
zelto 的立身之本是「不替你签字」—— 自动提交同理。
stash 是**可逆**的（`git stash pop`），而 commit 不是。

**为什么「签字」的一键修必须走签字自己的闸门**：签字**已经有**确认机制，
绕开它就是倒退 —— CLI 侧 `sign --approve` 先跑四项确认（D-48：
追溯链未断 / 验收真跑过本片 / 改动在写集内 / 产物真落地），
Web 侧 `approveSign` 服务端重算四项、前端传的 `clientChecks` 只当凭据
（ADR-072 §5.2）。所以驾驶舱**直接调签字端点**，
让端点自己的闸门去判，而不是驾驶舱替人弹个框然后直接签。

**为什么 `stash` 不确认**：ADR-147 已经确立「动主干 / 打不可变 tag 的事必须两步」
的纪律。`stash` 两样都不沾（不动分支、不打 tag、`git stash pop` 能完整撤销）。
为它加确认框是摩擦通胀，且会稀释确认框的严肃性。

**为什么不给 `merge-conflict` 一键修**：解冲突是**判断**，不是**操作**。
自动选一边 = 替人做技术决策。ADR-018 的精神延伸。

#### 决策五补遗一：签字一键修需要 `signId` —— 没有就**不给**这个动作

签字端点认的是**签字请求的 id**（`signId`），不是切片 id。

而「片还没发起过签字」时**没有** `signId` 可指 —— 此时给一个
`{ type: 'sign', sliceId }` 的一键修，驾驶舱点了会得到一个说不清的失败
（端点收到一个不存在的 id）。**比没有按钮更糟**。

所以：**没有待签请求时不给 `sign` 一键修**，只留命令
（`zelto sign <id> --approve`），让人自己发起签字。

判据在 `core/merge/refusal.ts` 的 `buildRefusal` —— 不是各调用点自己判断。
CLI 侧负责把待签请求的 id 找出来（`SignManager.list('pending')`），
塞进 `RefusalContext.signId`。

#### 决策五补遗二：`stash` 只暂存**挡路的那些** —— 裸 stash 会制造损坏

合并守卫（`executeMergePlan` 的前置守卫）**豁免**了一批路径：

- zelto 自己管理的规格副本（`specs/slices/**`）—— 追溯链的**出处**；
- 还全是 todo 的验收骨架（`tests/acceptance/**`）；
- 待合分支没动过的 zelto 运行时状态（`.zelto/**`）；
- 只有 `-dirty` 标记 / 指针未变的 submodule。

而裸 `git stash`（不带 pathspec）会把**这些也一起卷进去** ——
规格副本没了（追溯链断在这里）、状态文件没了（运行时的账没了）。
**那不是「解开卡点」，是制造新的损坏。**

所以一键修走 `git stash push -- <path>...`，**逐路径**暂存，
判据与合并守卫**同一批 predicate**。

**未跟踪文件不暂存**：暂存它等于把人写的东西从工作区拿走
（`git stash pop` 之前工作区里没有它，人会以为文件丢了）。
只**报告**、不动它，让人自己决定（删 / 提交 / 改名）。

#### 决策五补遗三：`stash` 是**独立子命令** —— `zelto merge stash`

暂存是**独立的动作**，与合并无关 —— 暂存完不一定要马上合。

挂在 `zelto merge --stash` 上会让人以为「合并时顺便暂存」——
那就变成**自动**改动人的工作区了，走出「显式」这条底线。

所以是独立子命令：`zelto merge stash <id...>`，驾驶舱的
`POST /api/merge/stash` 调它。

**它放在签字门之前**：暂存**不合并任何东西** —— 它只是把挡路的改动挪开。
签字门管的是「能不能合」，与「能不能挪」无关。把两个不相关的门串在一起，
会让人以为「没签字就不许暂存」—— 而暂存恰恰是**为签字前清场**用的。

### 决策六：拒绝要写事件（C4）—— 新增 `merge.refused`

新增事件类型 `merge.refused`，payload 至少含：

```json
{
  "code": "not-signed",
  "actor": "human",
  "sliceIds": ["v1-a", "v1-b"],
  "target": "version/v1",
  "remedy": "zelto sign v1-a --approve",
  "message": "..."
}
```

**C4**：每个动作写 append-only 事件 —— 合并被拒也是一个动作，
今天它不写事件是**漏**，不是「不需要」。

**为什么只写一条（不是每片一条）**：一次拒绝是一个**动作**，
逐片的差别放 payload 的 `sliceIds` 里。事件量与实际动作数对齐。

**为什么事件类型要新增**：`merge.conflict` 语义是「合并过程中撞了」，
复用它会把「压根没开始合」记成「合的时候冲突了」——
事后审计分不清「冲突」与「没签字」。这是**不同的事实**，必须是不同的事件。

**契约影响**：事件类型枚举在 `src/core/events/stream.ts` 与
`contracts/schemas/event-envelope.json` 两处 —— 两处都要改（它们本来就要求同步）。

### 决策十：**两种输出模式同一套记账** —— 记账与呈现分开

**2026-12-05 实施时补上的一条**（实施前的一版把 `refuse()` 嵌在
`if (asJson)` 里，这里记下为什么那样是漏的）。

初版实现里，每处拒绝点长这样：

```ts
if (asJson) {
  await refuse('not-signed', { sliceId: id });
  printMergeJson(out.result);
  return 1;
}
console.error('...');
return 1;                    // ← 这一条：既不记账，也不写事件
```

后果：**人话模式（默认路径）一条拒绝都不留**。
既不往 `refusals` 数组里记，也不写 `merge.refused` 事件。

**为什么这是漏，不是「人话模式不需要分类」**：

- C4 写的是「**每个动作**写 append-only 事件」——
  「合并被拒」是绝大多数人**实际遇到**的路径，而人话模式是**默认**路径
  （绝大多数人跑 `zelto merge` 不加 `--json`）。那条链断在**最常走的那条路上**；
- 事后审计翻事件流，看到的是「这个切片签了字，但没有任何合并记录」，
  人分不清它是「合过但记录丢了」还是「压根没合过」—— **正是本 ADR §1.3 要修的那个洞**；
- 「输出模式是给人看的还是给机器看的」不该影响「有没有留痕」。
  **记账与呈现必须分开**：记账（`refusals` 数组 + 事件）**无条件**做，
  呈现（人话怎么写、`--json` 怎么打）由各调用点自己决定。

**实施形态**：新增 `refuseAndPrint(code, context, extra, humanLines?)` ——
先无条件记账，再按模式决定怎么呈现。`humanLines` 让各调用点保留自己
带上下文的措辞（比模板更贴切），没给就退回码的人话。

**顺带修掉的一个自相矛盾**：初版还有一处 `_fail()` 辅助函数被定义但**从未调用**
—— 那是「人话模式也要能记账」的半成品残留，留着会让下一个人以为有人话路径。

### 决策七：人话按码渲染 —— 一处渲染，多处复用

CLI 的默认（非 `--json`）输出改成**按码渲染**：同一码给出同一人话，
不再各处各写一句。渲染函数放 `core/`（判定与呈现分离，CLI 与驾驶舱共用）。

**为什么放 `core/`**：`core/` 里已有同族先例 ——
`core/pending/types.ts` 的 `PendingItem` 带 `action` 字段，
`core/pending/collect.ts` 与驾驶舱共用同一份判定。
本 ADR 是同一件事的合并侧版本。

**实现落点**：`core/merge/refusal.ts` 的 `formatRefusals()` ——
终端里怎么呈现一条拒绝。CLI 侧（`src/cli/commands/merge.ts` 的
`printRefusals()`）调它。

**终端不按 actor 分色** —— 终端是单色的（或只有有限粗体）。
分色是**视觉**手段，而终端里可靠的分法是**结构**：
谁该动手写在**最前面**。

所以：驾驶舱有颜色，它用颜色；CLI 没颜色，它用**顺序和标记**。
两边**结论一样**（人打开就先看到「哪件要我动手」），**手段不一样**。

**各调用点给的上下文是补充，不是取代**：
调用点原本各写一句人话（带现场信息，如「以下切片没有已批准的签字」），
那些**保留**，但**按码渲染在前** —— 否则又变成「各处各写一句人话」，
那正是本 ADR 要消除的漂移。

### 决策八：驾驶舱按码分色 + 一键修按钮

`src/adapters/web/api.ts` 的 `merge()` 改成读 `refusals` 而不是解析 `error`：

- `actor === 'human'` → 显示「该你动手」+ 修法按钮
- `actor === 'system'` → 显示冲突文件清单 + diff 入口
- 有 `remedyAction` → 显示「一键解决」按钮

**为什么不再解析 `error`**：`api.ts:2283` 现在拿 `run.reason` 当最终答案 ——
而 `run.reason` 来自 `cli-actions.ts` 的 `extractError(data)`，
读的是 `error` 字段（自由文本）。这条链正是 ADR-147 要断的「解析人话」。

**实现落点**：

- `src/adapters/web/router.ts`：`/api/merge` 与 `/api/merge/preview` 把
  `refusals` **透传**给前端（原先只给 `error` 人话）；
- `src/adapters/web/frontend/app.js`：`renderMergeRefusals()` 按 `actor`
  **分组分色**（`human` → 橙 / `system` → 红 / `none` → 中性），
  每条给出**码**（看得见 —— 人报障时会报码）、**片 id**、**人话**、
  **文件清单**、**修法命令**；
- 一键修按钮**只认服务端给的 `remedyAction`** —— 前端不自己判断
  「能不能一键修」。那会让两层各有一套判据。

**前端不预判「谁能动手」**：服务端给的 `actor` 就是判据
（`core/merge/refusal.ts` 的归因表）。前端只负责按它分色、分组、摆按钮。

### 决策九：**不**改任何判定 —— 与 ADR-157 的边界

本 ADR 只加**分类与呈现**。今天拒的就拒、放的放。

**特别地**：ADR-157 已决，**实施已在工作区落地**（`core/pathspec/index.ts` 的
`writeSetsConflictGraded` + `core/sched/artifact.ts` 的 `contractPathsOverlap`，
四处调用点同步收窄）。本 ADR 不碰那部分 —— 两者的边界是：

- ADR-157：冲突**怎么判**（准入期硬拦 → 合并期 `merge-tree` 预演）
- 本 ADR：冲突**怎么呈现**（哪个码、给什么修法）

**实施顺序建议**：ADR-157 先落地（判据变了），本 ADR 后落地（呈现跟着判据走）。
否则本 ADR 要按「准入期硬拦」的老口径写码表，ADR-157 落地后又要改一遍。

---

## 4. 四个开放问题的倾向与理由

**以下四条已于 2026-12-04 拍板** —— 保留倾向分析与理由，
作为**为什么这么定**的记录（实现时按「已决」执行，不是按「倾向」）。

| # | 开放问题 | 已决 |
|---|---|---|
| 1 | 码表要不要进 `contracts/schemas/`？ | **要，用薄 schema**（只约束 enum，结构留在 TS 类型） |
| 2 | `remedyAction` 的形状？ | **TS 判别联合**（`type` 字段，不用自由 `kind` 字符串） |
| 3 | 一键修要不要二次确认？ | **按可逆性分**（`stash` 直接修；签字走签字自己的闸门） |
| 4 | ADR-157 与本 ADR 的实施顺序？ | **ADR-157 先、本 ADR 后**（ADR-157 已落地） |

### 开放问题 1：码表要不要进 `contracts/schemas/`？

**已决：要，但用「薄 schema」而不是独立契约文件。**

三个选项的对比：

| 选项 | 好处 | 代价 |
|---|---|---|
| **A. 不进 schema**（只进 `--json` 输出） | 改动最小 | 码表**没有牙齿** —— 改了码没人知道，只有前端静默瞎掉 |
| **B. 独立 schema 文件**（`contracts/schemas/merge-refusal.json`） | 契约最正式 | 新增一个 contracts 文件 = 契约面变更更大；且 `output-*.json` 那套是**通用输出契约**，合并 refusals 是**领域**契约，混进去不合适 |
| **C. 薄 schema**（推荐） | 有牙齿 + 改动可控 | 需要在 `contracts/schemas/` 加一个文件 |

**倾向 B/C 之间的 C**，理由是**「有没有牙齿」比「放哪个文件」重要**：

事件类型已经有**三方对账**的先例（`tests/event-contract-parity.test.ts`：
schema enum ↔ 代码 `EVENT_TYPES` ↔ 审计摘要表，三者任一漂移就红）。
合并拒绝码应该享受同等级的约束 —— 否则「改了码忘了改前端」会**静默**发生
（前端按老码分色，新码落到 default 分支）。

具体做法（最小可行）：
- 在 `contracts/schemas/` 加 `merge-refusal.json`，定义 `code` 的 **enum**（11 个值）
  与 `actor` 的 enum（3 个值）—— **只约束枚举，不约束结构**；
- 结构（`refusals` 数组的元素形状）留在 TypeScript 类型里
  （`core/` 的类型已经是真源，schema 再抄一遍就是第二份真源）；
- 加一个测试：**schema 的 enum ↔ 代码里的 `RefusalCode` 联合类型**必须一致。

**为什么不抄结构**：`contracts/schemas/slice.json` 那种全量结构 schema 是给
**外部消费方**用的（`core/contracts/registry.ts` 的 `validate()` 会拿它校验数据）。
合并 refusals 没有外部消费方 —— 唯一的消费方是同仓的驾驶舱，它直接用 TS 类型。
抄一份结构 = 两份真源 = 迟早漂移。

### 开放问题 2：`remedyAction` 的具体形状？

**已决：借用 `PendingItem` 已有的「语义字段」模式，不要自造 `kind` 字符串。**

三个选项：

| 选项 | 形状 | 评价 |
|---|---|---|
| **A. `{ kind: string, payload }`**（本文暂定） | 自由字符串 | `kind` 是**字符串常量表** → 前端要写 `if (kind === 'sign')` —— 字符串拼错了**编译期发现不了** |
| **B. 判别联合**（推荐） | `{ type: 'sign', sliceId }` \| `{ type: 'stash', dir }` \| `{ type: 'merge-with-plan', sliceId, planId }` | TS 判别联合：加一种动作要同时改**类型**与**所有 switch** —— 漏一处就编译不过 |
| **C. 复用 `PendingItem` 的既有字段** | `{ draftKind?, versionAction? }` 那套 | 但 refusals 的动作与 pending 的动作**不是一回事**（pending 是「下一步做什么」，refusal 是「怎么解开这个卡点」），硬塞进同一套会混淆 |

**倾向 B**。理由：

1. **仓库已有这个模式的先例** —— `core/pending/types.ts` 的 `PendingItem` 用的正是
   判别联合（`draftKind?: 'require' | 'design' | 'plan'`、
   `versionAction?: 'deliver' | 'ship' | 'adopt' | 'status'`），
   注释明写「前端不许从 `action` 那句人话里反推」。
   本 ADR 是同一件事在合并侧的另一份，**就该用同一种形状**。

2. **B 有编译期牙齿，A 没有**。A 的 `kind: string` 允许前端写 `'sgin'`（拼错）
   而 TS 不报错 —— 运行时才发现按钮不出现。

3. **B 让「前端要实现几种动作」变成穷举**。前端 `switch (remedyAction.type)`
   的 `default` 分支可以明确报「未知动作」，而不是默默不显示按钮。

**具体取值集合**（2026-12-04 拍板，实施时按此）：

```ts
export type MergeRemedyAction =
  | { type: 'sign'; sliceId: string }
  | { type: 'stash'; targetDir: string }
  | { type: 'merge-with-plan'; sliceId: string; planId: string }
  | { type: 'merge-with-target'; sliceId: string; target: string };
```

最后那个 `merge-with-target` 是给 `ownership-unresolved` 用的 ——
`UnresolvedOwnershipError` 已经建议了 `--target version/<label>` 与 `--target main`
两种修法（`core/version/branch.ts:314-318`），那两个**具体值**应该由人挑，
所以它带 `target` 字段而不是自动决定。

### 开放问题 3：一键修要不要二次确认？

**已决：要 —— 但分两类，且「签字」那一类必须走既有的四项确认闸门，不另造机制。**

三个选项：

| 选项 | 行为 | 评价 |
|---|---|---|
| **A. 一律不确认** | 点一下直接修 | 「签字」这种动作不确认 = 违反 zelto 的立身之本（不替人签字） |
| **B. 一律确认** | 所有一键修都弹确认框 | 对 `stash`（可逆）来说是多余摩擦 —— 而且**确认框本身会训练人无脑点确认** |
| **C. 按可逆性分**（推荐） | 可逆 → 直接修；不可逆 → 确认 | 与仓库既有纪律一致 |

**倾向 C**，具体分界：

| 码 | 动作 | 可逆？ | 处理 |
|---|---|---|---|
| `worktree-dirty` | `git stash` | ✅ 可逆（`git stash pop`） | **直接修**，不确认 |
| `not-signed` | `sign --approve` | ❌ 不可逆（`--revoke` 是另一次动作，且会留痕） | **必须走签字自己的确认闸门** |
| `ownership-ambiguous` | `--plan` 重跑 | ✅（只是换参数重试） | **直接修** |
| `ownership-unresolved` | `--target` 重跑 | ✅ | **直接修**（但 `target` 值要人挑，不能猜） |

**为什么「签字」不能只弹个确认框就完事** —— 这是本问题最要紧的一点：

签字**已经有**自己的确认机制，绕开它就是倒退：

- CLI 侧 `sign --approve` 先跑**四项确认闸门**（D-48：追溯链未断 / 验收真跑过本片 /
  改动在写集内 / 产物真落地），不过就拦下；`--force` 是显式出口且会留痕
  （`src/cli/commands/gate-sign.ts:668-693`）；
- Web 侧 `approveSign` 同样**服务端重算**四项，前端传的 `clientChecks`
  只**当凭据**、不作数（ADR-072 §5.2，`src/adapters/web/api.ts:1631-1644`）。

所以「一键修 = 签字」的正确做法是：**驾驶舱直接调签字端点**，
让签字端点自己的闸门去判 —— 而不是驾驶舱替人弹一个「确定要签吗」然后直接签。
前端传的 `clientChecks` 照样要带（当凭据），缺了就该被拒。

**为什么 `stash` 不确认**：ADR-147 已经建立了「会动主干 / 打不可变 tag 的事必须两步」
的纪律（合并与交付都是先预览再确认）。`stash` 两样都不沾 —— 它不动分支、
不打 tag、且 `git stash pop` 能完整撤销。为它加确认框是**摩擦通胀**，
而且会稀释确认框的严肃性（点多了就成肌肉记忆）。

**为什么驾驶舱已有「两步」基建可复用**：`src/adapters/web/frontend/app.js` 的
`openDraftReasonModal` 与合并预览弹层就是现成的确认层基建 ——
`remedyAction` 的实现可以直接挂上去，不必另写。

### 开放问题 4：ADR-157 与本 ADR 的实施顺序？

**已决：ADR-157 先，本 ADR 后 —— 也就是本文默认的顺序，不用改。**

三个选项：

| 选项 | 说明 | 评价 |
|---|---|---|
| **A. ADR-157 先**（推荐） | 先把判据落地，本 ADR 按新判据写码表 | 码表一次写对；且 ADR-157 **已经在工作区落地**了 |
| **B. 本 ADR 先** | 先把分类与呈现立起来，判据后改 | 码表要按「准入期硬拦」的老口径写一遍，ADR-157 落地后**再改一遍** —— 两遍改同一个码表 = 两处漂移的机会 |
| **C. 一起做** | 一个切片里同时落两边 | 判据与呈现同时变，出问题时**分不清**是判据变了还是呈现变了 |

**倾向 A**，而且理由已经变成事实：**ADR-157 的实施已经在工作区落地了**
（`core/pathspec/index.ts` 的 `writeSetsConflictGraded`、
`core/sched/artifact.ts` 的 `contractPathsOverlap`、
`engine.ts` / `batch.ts` / `merge.ts` 三处调用点同步收窄）。

**这次落地顺带暴露了一件事**（值得写进本 ADR，因为它影响码表的形状）：

ADR-157 收窄准入期硬拦后，**ADR-047 的两条用例红了** ——
它们断言「活着的切片仍然占着写集」，用的路径是普通代码
（`src/other/**` × `src/other/x.ts`）。

那两条用例的**本意**不是「什么路径算冲突」，而是「**死切片不占写集**」
（ADR-047 §2.4）—— 判据是「这个切片还活着吗」，与「碰的路径重不重」正交。
所以修法是：把用例的路径换成**契约路径**（`types.ts`，ADR-157 下仍然硬拦），
**并补一条用例钉住 ADR-157 的新语义**（普通代码路径重叠不再挡准入）。

这件事对本 ADR 的直接影响：**码表里要能表达「准入期放行、合并期实测」这个状态**。
`merge-conflict` 这个码覆盖的是「合并期实测撞了」，但**准入期那一层**
（两片碰同一个普通文件，现在被**允许**并行跑）今天**没有任何拒绝** ——
因为它压根不拒绝。所以码表不需要为它加码。

**但反过来说**：`deferred_write_overlap` 这个 **warning**
（`core/sched/batch.ts` 里 ADR-157 新加的那条）是**人应该看见的** ——
「这两片碰了同一批文件，合并时会实测判定」。它属于**批次审核**的输出，
不是合并的输出 —— 所以它不进本 ADR 的码表，
但驾驶舱在显示批次审核结果时该把它显示出来。

---

## 5. 已决的开放问题（汇总）

**2026-12-04 全部拍板**（与 §4 的倾向一致 —— 拍板时逐条核对了理由）：

1. **码表要不要进 `contracts/schemas/`？** → **要**，用薄 schema
   （只约束 `code` / `actor` 的 enum），结构留在 TS 类型里。
2. **`remedyAction` 的形状？** → **判别联合**（TS 判别联合），
   复用 `PendingItem` 的既有模式，不用自由 `kind` 字符串。
3. **一键修要不要二次确认？** → **按可逆性分**。
   `stash` 直接修；`签字` **走签字自己的四项确认闸门**（D-48 / ADR-072 §5.2），
   不另造确认机制。
4. **实施顺序？** → **ADR-157 先、本 ADR 后** ——
   ADR-157 已落地，本 ADR 按新判据写码表。

---

## 6. 验证方式

（提案阶段为空 —— 实施后回填）

## 7. 版本追溯

| 字段 | 值 |
|---|---|
| 所属版本号 | v0.7.1 |
| 关联 ADR 编号 | ADR-158 |
| 提交哈希 | （待回填） |
| 验证方式 | [落地阶段：新增 `src/core/merge/refusal.ts`（码表 + 归因 + 人话 + 修法 + 一键修，**零第三方依赖、纯查表、确定性**）+ `contracts/schemas/merge-refusal.json`（**薄 schema** —— 只约束 `code`/`actor` 的 enum，结构留在 TS 类型里）+ `MergeResult.refusals` 字段（**逐片粒度**）+ `src/cli/commands/merge.ts` 全部拒绝点接线（17 处 `return 1` 中逐片产出码）+ 新增事件 `merge.refused`（**契约 enum 两处同步**：`contracts/schemas/event-envelope.json` ↔ `src/core/events/stream.ts` 的 `EVENT_TYPES` ↔ `src/core/audit/trail.ts` 的摘要表 —— 三方对账由 `tests/event-contract-parity.test.ts` 守住）+ `src/adapters/web/api.ts` 的 `merge()` 改读 `refusals`（不再解析 `error` 人话）+ **补 3 个码**（`invalid-strategy` / `plan-build-failed` / `no-slices-merged` —— 按真实源码核对发现初稿 11 码不够用，不补则这 3 类真实拒绝落不到任何码上）+ 文档同步（事件类型数 72 → **73**，4 处计数 + 1 处事件清单）+ 验证：`tests/adr-158-refusal-classification.test.ts` **22 条全绿**（码表 ↔ 薄 schema 逐项对账 / 每个码有归因有人话 / 归因分界 / 一键修按可逆性分确认 / 逐片粒度）+ `tests/acceptance/merge-refusal/merge-refusal.test.ts` **6 条全绿**（**真实 CLI 进程** —— `--json` 真的有 `refusals` 数组 / 每条带码与归因 / 拒绝真的写 `merge.refused` 事件 / `error` 仍保留为人话摘要）+ `tests/event-contract-parity.test.ts` 5 条全绿 + `tsc --noEmit` 干净 + lint 通过 + adr-trace-check 通过 + check:encoding 通过] |
