# ADR-157：写集冲突判定从准入期前移到合并期

**状态**：**已决**（2026-12-04）· **已实施**（提交 `76fb9cd`；决策 1–9 全部落地，状态行 2026-12-15 核对更正）
**日期**：2026-12-04
**决策人**：人（2026-12-04 拍板：§6 决策六/七/八/九）
**相关**：ADR-019（版本内并行改为阶段化执行：依赖分层 + 写集冲突降级）、
ADR-012（并行协调：写集重叠 / 工件冲突）、
ADR-107（共享只追加文档不算硬冲突）、
ADR-056（版本级分支：跨版本冲突判定按路径）、
ADR-116（ADR 每号只有一个家）、
`src/core/pathspec/index.ts`（路径判定唯一落点）、
`src/core/sched/batch.ts`（`planExecutionPhases` 阶段划分）、
`src/core/sched/engine.ts`（`Scheduler.admit` 并行准入）、
`src/core/sched/merge.ts`（`MergePlanner` 合并计划）、
`src/cli/commands/merge-executor.ts`（合并执行）、
C3（判定必须确定性）、C4（append-only 事件流）、C9（写集预约运行时强制）

---

## 1. 问题

### 1.1 病灶：公共文件让整个执行阶段退化成串行

当前写集冲突判定是**路径级**的，唯一实现落在 `core/pathspec/`：

```ts
// src/core/pathspec/index.ts
export function pathsOverlap(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.endsWith('/') && b.startsWith(a)) return true;
  if (b.endsWith('/') && a.startsWith(b)) return true;
  // …glob 形态比较…
}
```

判定结果决定「两片能不能同时开工」，落在两个地方：

- `core/sched/engine.ts` 的 `Scheduler.admit()` —— 运行期准入，**硬拦**（`blockedBy`）；
- `core/sched/batch.ts` 的 `planExecutionPhases()` —— 阶段划分，**把冲突的两片排成先后两个阶段**。

只要两片的写集落在同一个**代码路径**上（ADR-107 只把「具体 `.md`」降级为软冲突），
它们就进不了同一个阶段。于是：

```
v1-turn-tls-trust          →  src/engine/**, src/plugins/**, docs/api/engine_api.md
v1-install-tree-video-deps →  cmake/**, src/modules/nvcodec/**, docs/api/engine_api.md
```

（ADR-107 §0 的真实案例）两片代码面完全不相干，只因共享一个文档文件，
在 ADR-107 之前整批 abort；ADR-107 之后代码面不相干就能并行。

**剩下的病灶是同一形状的更硬版本**：两片都碰 `src/core/types.ts`、
`src/engine/src/engine.cpp` 这类**公共模块**。ADR-107 救不了（那是代码路径），
于是两片被强制排成先后两个阶段 —— **整个阶段的并行度塌成 1**。

### 1.2 为什么这件事伤的是核心价值主张

「高速并行」是 zelto 的 G2（`docs/zelto-项目目标.md` §2.1）：

> **G2 | 高速并行 | 规划确认后，zelto 把切片拆成互不冲突的写集，并行拉起多个 agent**

而「拆成互不冲突的写集」这一步恰恰在**有公共模块的项目上失效** ——
中大型项目里 `types.ts` / `index.ts` / `engine.cpp` 这类公共文件几乎必然存在，
几乎必然被多片碰到。**越是大项目、越是值得并行，越是被公共文件卡住。**

`docs/zelto-项目目标.md` §2.3 自己写了这条底线：

> **并行度算错了，「高速」就是伪命题** —— 不是跑得不够快，
> 而是 N 个 agent 里有两个在抢同一批文件，结果整批 abort，一个都没跑成。

现状是「整批不跑」的温和版本（降级为串行）：批次不停摆，但那一组失去并行。

### 1.3 现有的精细化尝试及其边界

代码库里已经有**两套**比路径更细的分类，但都只覆盖「文件性质」，不覆盖「改动位置」：

| 机制 | 粒度 | 现状 |
|---|---|---|
| `core/sched/artifact.ts` 的工件类别 | 路径模式 → 类别（`type_definition` / `api_contract` / …） | 只用于**报告**（`detectArtifactConflicts`），不参与「能不能并行」 |
| ADR-107 的只追加文档 | 具体 `.md` 文件 | 已用于准入与阶段划分（软冲突） |

而 `core/sched/merge.ts` 的 `findWriteSetOverlaps()` 是第三份按路径的粗判 ——
它是 `MergePlanner` 判 `manual` 策略的依据（合并期已经能拿到两侧产物，却仍在按路径估算）。

**三处口径不统一**：批次阶段划分用 `writeSetsConflict().hard`，
工件报告用 `severityForCategory()`，合并计划用 `findWriteSetOverlaps()`。
ADR-107 §2 已经指出过这个病灶（「同一 codebase 里有正确想法与错误行为并存」），
本 ADR 是把它收口。

---

## 2. 为什么不能在准入期做更精细的判定

「在同一个文件里找不同位置就放行」（hunk 级判定）这条路**走不通**，
理由有三层，每一层都独立成立。

### 2.1 时序：准入时不存在 hunk

`Scheduler.admit()` 决定「现在能不能开跑」，那一刻 agent **还没写任何东西**。
hunk 是「改动的位置」，只有产物存在时才有。判据与被判对象之间有**时序错位**：
要判 hunk 得先让它跑完，而那时并行已经发生了，判定不再有意义。

### 2.2 C9：运行时守卫是路径级的，不是意图级的

C9 规定写集预约**运行时强制**，靠 PreToolUse 钩子逐写判定。钩子拿到的是
agent 的**工具调用**（写哪个路径、新内容是什么），拿不到「agent 想改哪几行」的意图。
agent 一次写文件是一次整体写入 —— 新文件全文里**没有**「我只改了这两行」的标记。

退一步说：就算钩子能做三方 diff 算出 hunk，也无法区分
「agent 改了这两行」与「agent 重写了整个文件但恰好这两行文本没变」。

**更重要的是**：C9 保护的是「这片不能写别人的文件」，
本 ADR 讨论的是「两片能不能同时跑同一批文件」。**两者是不同的边界**，
放宽后者**不触碰**前者（见 §3.4）。

### 2.3 语义：hunk 不重叠 ≠ 改动兼容

这是最关键的一层。git 的文本级合并只看行，不看语义：

```
// 基线
function handle(req) { return parse(req); }

// A 改「函数前」
function handle(req, opts) { return parse(req); }   // ← 加了参数

// B 改「函数后」
function handle(req) { return parse(req, {strict: true}); }  // ← 加了第二参数
```

两处**不同位置**，git 能干净合并 —— 合出来的代码**编译不过**。
A 加的参数 B 没传，B 加的参数 A 没处理。

所以「不同位置 → 可并行」的判据把**真冲突**（同一处改）、
**语义不兼容**（不同处改但互相影响）、**真兼容**（不同处改且互不影响）
三件事混成两件。现有实现的路径级粗判**宁可误报不可误放**，方向是对的；
hunk 级判定会引入**漏报**（把语义不兼容当成可并行），
而漏报比误报更糟 —— 它把问题从「串行一点」变成「合出坏代码」。

### 2.4 那正确的判据在哪：合并期

唯一的例外是：**合并期有两侧产物**，真冲突可以被**实测**。

zelto 目前把「真冲突」在准入期用保守近似**提前拦掉**了 —— 用一个无信息的近似，
换取一个「不会合出坏代码」的保证。既然合并期能拿到真信息，
就应该在合并期问真问题。

**实测可行性已验证**（git 2.49.0，本机）：

```console
$ git merge-tree --write-tree master side
0564df7f1c29df8e97ee73f6e2a79c0d920e1164
100644 a40da32bb6b17007b1ee7f927bf97f59d2984ce5 1	f.txt
100644 a6dd08f381cbb17fe96e3d7ec900d82c908089a3 2	f.txt
100644 bb67aa2d7407700cd6ebbed654b4ed6fdb2f1bab 3	f.txt

Auto-merging f.txt
CONFLICT (content): Merge conflict in f.txt
EXIT=1
```

- **退出码 0 = 干净合并**（不同位置改同一文件 → 实测确认可合，见 §2.3 反例的镜像情形）；
- **退出码 1 = 有冲突**，stdout 里的 stage 三元组直接给出冲突文件；
- 追加 `--name-only` 时 stdout 第二行起就是冲突文件名清单。

注意它**不碰**工作区、索引与 ref（只往对象库写不可达的 tree 对象），
是纯只读预演。

---

## 3. 方案

### 3.1 决策一：合并期加真冲突预演（`merge-tree`）

合并每一片之前，先做一次三方合并预演：

```
目标分支 tip  +  切片分支 tip  →  merge-tree --write-tree
   ├─ 退出码 0 → 干净，继续真实合并
   └─ 退出码 1 → 冲突文件清单 → 写 merge.conflict 事件 → 跳过该片
```

预演失败**不阻断**后续片片的合并 —— 冲突是这一片的问题，不是整批的问题。

### 3.2 决策二：准入期硬拦收窄到「一定撞」的类别

准入期不再按「同路径」一律硬拦，收窄为**按工件类别**分级：

| 类别 | 准入期 | 理由 |
|---|---|---|
| `type_definition` | **硬拦** | 两片同时改类型定义 → 合出来的类型系统自相矛盾，git 也救不了 |
| `api_contract` | **硬拦** | 同上，契约层 |
| `schema` / `config` | warning | 合并期实测兜底 |
| `test_fixture` | warning | 合并期实测兜底 |
| 其它代码路径 | **放行**（记 info） | 合并期实测兜底 |

硬拦的那两类**恰好就是「两片都在改同一份契约」** ——
它们在语义上本来就该串行，所以收窄不损失任何安全性。

**分级的真源已有**：工件类别的映射与严重度在
`core/sched/artifact.ts`（`BUILTIN_MAPPINGS` + `severityForCategory()`）——
`type_definition` / `api_contract` → `error`，`schema` / `config` → `warning`，
`test_fixture` / `documentation` → `info`。

本 ADR **不新造一套分类**，而是让阶段划分与准入**用上这份已有真源**。
这正是 ADR-107 §2 指出过的病灶（「同一 codebase 里有正确想法与错误行为并存」）
的收口 —— 与 ADR-027 §3.5「四处执行点共用同一套标准」同一条纪律。

> ⚠️ **一处需要实施时确认的边界**：`artifact.ts` 的类别是**按路径模式**判的
> （`**/types.ts`、`**/api/**` …），不是按「这个文件在语义上是契约」。
> 所以「硬拦」实际拦的是**路径形态上是类型定义 / API 契约的路径**。
> 一片改 `src/core/types.ts` 会被硬拦；一片改 `src/core/engine.hpp`（普通代码）
> 会被放行 —— 即使后者在语义上同样重要。
>
> 这是**有意的保守偏差**：路径形态是**确定性可判的**（C3），
> 而「语义上是不是契约」需要模型判断（违反 C3）。
> 宁可多放行（合并期实测兜底），不可多误拦（并行度白塌）。

### 3.3 决策三：合并计划不再按路径估算冲突

`core/sched/merge.ts` 的 `findWriteSetOverlaps()` 改为按工件类别定级，
不再因为「有路径重叠」就判 `manual` 策略。
`manual` 只在实测冲突后触发。

### 3.4 决策四：C9 的运行时边界**不动**

写集预约、PreToolUse 钩子逐写判定、运行后 git 审计 —— **一条都不改**。

本 ADR 放宽的是「两片能否同时跑」，不是「每片能写什么」。
每片依然只能写自己规格声明的路径；两片同时写同一个公共文件时，
**两个 agent 都会写同一个文件**（各自在自己的 worktree 里），
合并期由 `merge-tree` 实测兜底。

> ⚠️ 这是本 ADR 最需要人确认的一条（§6.3）。
> 它意味着「公共文件被两片同时改」从「被挡住」变成「允许跑、合并期判定」。

### 3.5 决策五：合并期冲突的处置

- 冲突片：**跳过**，写 `merge.conflict` 事件（含冲突文件清单），
  其余片**继续合并**；
- 目标工作区保持合并前的可构建状态（现有 `git merge --abort` 行为不变）；
- 该片的产物**留在 worktree 里**，不删不改 —— 人可以手工解决后重跑。

---

## 4. 被否决的方案

### 4.1 hunk 级冲突判定（准入期或合并期都做）

**否决**。理由见 §2.1 / §2.2 / §2.3 —— 时序不允许、C9 拿不到意图、
且会把「语义不兼容」误判为「可并行」（漏报）。

### 4.2 只做「准入期收窄」，不加合并期预演

**否决**。这是**危险方向**：放宽准入而不加合并期兜底 = 真冲突直接漏到主干。
§3.1 与 §3.2 是同一个机制的两半，**实施顺序不可颠倒**（见 §8）。

### 4.3 让切片作者声明「我只改这个文件的这一段」

**否决**。这是 ADR-107 §4.3 已经拒过一次的方案：不信任不可验证的声明，
且冲突检查发生在 agent 开跑之前。

### 4.4 把冲突判定完全交给 git，zelto 不再判

**否决**。zelto 的价值恰恰是「把上下文变成**可判定的约束**」——
全交给 git 就是退回「事后审计器」形态（`docs/zelto-项目目标.md` §2.6 明确否定）。

### 4.5 只在合并期报错，不改准入期

**否决**。准入期的串行化**本身是成本**（并行度塌陷）。
不改准入期，本 ADR 的收益为零。

---

## 5. 影响面

| 方案 | 动什么 | zelto 侧 | 契约 | 硬约束 |
|---|---|---|---|---|
| §3.1 合并期预演 | `core/git/facts.ts`（新增 git 事实）+ `cli/commands/merge-executor.ts` | 有改动 | 事件 `details` 扩展（见 §7） | C3/C4/C9 不破 |
| §3.2 准入期收窄 | `core/pathspec/`、`core/sched/batch.ts`、`core/sched/engine.ts` | 有改动 | 无 | C3 不破（判定仍是纯计算） |
| §3.3 合并计划改级 | `core/sched/merge.ts` | 有改动 | 无 | C3 不破 |

**新增依赖**：无。`core/` 零第三方运行时依赖不变（C2）；
`git` 是 Node 内置的子进程调用，`core/version/write-set-reconciliation.ts` 已有先例。

---

## 6. 决策六/七/八（2026-12-04 已拍板）

本节三项原本是待决项，已由人拍板（2026-12-04）。每项保留「选项」与「拍板理由」，
理由要能独立成立 —— 半年后回看时不必重新推一遍。

### 6.1 决策六：git ≥ 2.38（`--write-tree` 与 `--name-only` 同批引入），不达标则 fail closed 退回

**版本事实（已核对 git 官方文档与 2.38 release notes）**：
`git merge-tree --write-tree` 与 `--name-only` **同在 git 2.38 引入**（2022-10-02）。
2.38 之前只有 `--trivial-merge` 模式 —— 那正是我们要避开的：

> **trivial-merge 遇到冲突时退出码仍是 0。**
> 不检查版本就调 `merge-tree` 的工具，在老 git 上拿到的不是「报错」，
> 而是**一个自信的「合并是干净的」的错误答案**。

所以版本下限定 **2.38**，`--name-only` 与 `--write-tree` 一并可得，
**不需要两条降级路径**（原先设想的「2.40 才有 `--name-only`」是错的，已更正）。

- **选项 A**：要求 git ≥ 2.38，用 `--write-tree` + 解析 stdout 的 stage 三元组取冲突文件。
- **选项 B**：要求 git ≥ 2.40，直接用 `--write-tree --name-only`，解析更简单。
- **选项 C**：两者都支持，运行时探测。

**拍板：选项 A 简化版 —— git ≥ 2.38，固定用 `--write-tree --name-only`**。

理由：`--name-only` 的输出就是冲突文件名清单（每行一个），
比解析 stage 三元组（`<mode> <oid> <stage>\t<path>`）更简单也更不容易解析错。
既然两者同在 2.38 引入，就没有理由再留一条「老版本降级解析」的分支。

> ⚠️ **实施时必须显式核对 git 版本**，不能靠「调了没报错」来判断 ——
> 2.38 以下的 `--trivial-merge` **不报错**，它给出一个错的干净结论。

**降级路径必须 fail closed**：git 版本低于 2.38 → **退回现行路径级硬拦**
（`writeSetsConflict().hard` 口径，即本 ADR 实施前的行为），
而不是「放行但不检测」。

理由同 ADR-119「缺省拒绝」与 ADR-121 的 fail closed 纪律：
**判不了 ≠ 判为安全**。降级到旧口径 = 少并行度，不降级 = 真冲突漏到主干，
两害相权取其轻。

**版本探测的落点**：`core/git/facts.ts` 新增 `gitSupportsMergeTree()`。
git 版本是**纯 git 事实**（一条 `git --version` 子进程调用），与该文件既有判据同性质。
注意探测结果应**按进程缓存**（同一轮里问一次就够），
避免每次合并都起一个子进程 —— 该文件已有 `BranchIndex` / `refTree` 的缓存先例。

### 6.2 决策七：git 事实进 `core/git/facts.ts`，判定进 `core/sched/merge.ts`

- **选项 A**：`core/git/facts.ts` + `core/sched/merge.ts`。
- **选项 B**：全部进 `core/sched/merge.ts`。
- **选项 C**：全部进 `cli/commands/merge-executor.ts`。

**拍板：选项 A** ——
`core/git/facts.ts` 的定位就是「纯 git 事实判定，CLI 与 Web 共用的一份」
（见该文件头注释），`merge-tree` 预演正是 git 事实；
而「冲突是否阻断、是否放行这一片」是**判定**，属 `core/sched/`（C3：只读文件 + 纯计算）。

C2 满足：`core/` 不 import `adapters/`；
`core/git/` 已在 core 内且已被 `core/version/write-set-reconciliation.ts` 使用，有先例。

C3 满足：`merge-tree` 预演是**纯计算**（只读 git 对象库，不调模型、不触网），
同样的输入永远给同样的结论。

### 6.3 决策八：冲突片跳过，同 phase 其它片继续合并

- **选项 A**：冲突片跳过，同 phase 其它片**继续合并**。
- **选项 B**：冲突片跳过，同 phase 其它片**也跳过**（现有 `executePhase` 的行为 ——
  冲突分支里 `return` 会退出整个 phase 的循环）。
- **选项 C**：冲突即整批中止。

**拍板：选项 A**。
理由：冲突是**这一片**的问题，别的片与它无关 ——
与 ADR-019 §2.3「明明有一个切片可以跑，却一个都没跑」的判断同源。
选项 B 是现状，现状的问题正是「一片冲突拖死整批」。

**须同时明确的三件事**（实施时不得省略）：

1. **已合入的片不回滚**。`git merge --abort` 只回滚**那一次**失败的合并，
   同 phase 里先前已成功合入的片**留在目标分支上**。
   这是本决策的必然推论 —— 不是新加的宽容，是「不回滚」这一既有事实。
2. **`merge.conflict` 事件必须记清「已合入哪些片」**（字段 `mergedSoFar`），
   否则事后看到「一半合了、一半没合」会不知道分界在哪。
3. **退出码语义**：本决策不改变「有冲突则合并失败」的总体结论 ——
   `zelto merge` 仍以失败结束（人必须介入），
   但**已合入的部分不被回退**，且日志与事件必须把「哪些进了、哪些没进」写清。

### 6.4 决策九（补充）：§3.4 的 C9 边界确认

§3.4 的「C9 运行时边界不动」经确认成立，并补一条判据以免实施时走偏：

**「两片能否同时跑同一批文件」与「每片能写哪些文件」是两个独立的边界。**
本 ADR 只放宽前者。后者（写集预约 + PreToolUse 钩子逐写判定 + 运行后 git 审计）
**一条都不改**：

- 两片同时写公共文件时，**两个 agent 各自只能写自己规格声明的路径**；
- 公共文件若**不在**某片的写集里，那片的 agent 写它照样被 hook 当场拒绝；
- 跑完后的 git 审计照常核对「实际改动 ⊆ 写集」。

**验收时必须逐条比对**（§9 验收标准 5），
不能只看「hook 还在」—— 要看**判定结果**与实施前一致。

---

## 7. 契约变更

**事件类型集合不变**（不新增事件类型）。

`merge.conflict` 事件的 `details` 扩展一个字段：

| 字段 | 类型 | 含义 |
|---|---|---|
| `detectedBy` | `"merge-tree" \| "merge"` | 冲突是在**预演**里发现，还是在**真实合并**里发现 |
| `mergedSoFar` | `string[]` | 冲突发生时，同一 phase 里**已经合入**的切片 id（决策八要求） |

现有 `merge.conflict` 字段保持不变（`phase` / `sliceId` / `files` / `resolution` / `message` / `target`）。
`contracts/schemas/event-envelope.json` 的事件类型枚举**不动**。

> 为什么事件类型不变：预演冲突与真实冲突在追溯链上是**同一件事**
> （「这两片合不到一起」），只是发现得早。分成两种类型会让审计时多一次分支。

### 7.1 预演的具体命令与输出解析

```
git merge-tree --write-tree --name-only <target-tip> <slice-tip>
```

- **退出码 0** → stdout 第一行是合并结果的 tree OID → **干净**，继续真实合并。
- **退出码 1** → stdout 第一行是 tree OID，其后每行是**冲突文件名** → 有冲突。
- **其它退出码** → git 自己都跑不动（典型：128 = 无共同祖先）
  → **按「判不了」处理**，fail closed 走路径级硬拦的口径（见 §6.1 的降级纪律）。

> ⚠️ **必须显式关掉 `--messages` 还是保留？** —— 保留默认行为。
> stdout 的信息段（`Auto-merging …` / `CONFLICT (content): …`）对人有用，
> 但**解析时不能依赖它在固定位置** —— 只有「第一行是 OID、其后是冲突文件名」是稳定的契约。
> 文件名可能被 `core.quotePath` 加引号（路径含非 ASCII 时），
> 解析时应带 `-c core.quotePath=false`（该文件既有判据已统一用这个开关）。

### 7.2 预演与真实合并的一致性

预演用的是 `ort` 策略（与 `git merge` 同一套），
所以「预演干净 → 真实合并干净」是**同一份代码路径的两次运行**，
不是两套近似实现。

但仍有一处**不可消除的差异**：预演用的是**分支 tip**，
真实合并用的是**分支 tip + 工作区状态**。若工作区有未提交改动，
两者结论可能不同 —— 现有 `executeMergePlan` 的前置守卫已经要求
目标工作区干净（否则跳过自动合并），这条守卫继续有效，
**预演在守卫之后执行**，从而两者看到的是同一个状态。

### 7.3 预演的成本

每片一次 `git merge-tree` 子进程调用。真实项目里一片合并涉及几十到几百个文件，
`merge-tree` 走 ort 策略，实测在中等仓库上是**几十毫秒量级** ——
相对于合并本身（`git merge` + 提交 + 事件写入）可忽略。

**不做批量优化**：先用最简形态（每片一次调用）落地，
若实测成为瓶颈再优化（`merge-tree --stdin` 支持一次算多组合并，
但那个是 git 2.41+ 的能力，与 §6.1 的 2.38 下限冲突 —— 不进本期范围）。

---

## 8. 实施顺序（**不可颠倒**）

```
第 1 步：合并期 merge-tree 预演落地（§3.1）+ 事件扩展（§7）
        → 验证：真实冲突被预演捕获，且不误报
第 2 步：准入期收窄（§3.2）+ 合并计划改级（§3.3）
        → 验证：公共文件的切片进同一阶段、并行度实测上升
```

**反过来做会出事**：先做第 2 步（放宽准入）而不做第 1 步 = 真冲突漏到主干。
实施阶段的工程师看到「准入期放宽」很可能觉得那是更容易的一半 ——
所以本 ADR 把这条写死，实施时不得颠倒。

---

## 9. 验收标准

1. **真冲突被预演捕获**：两片改同一文件同一处 → 预演退出码 1，
   `merge.conflict` 事件带 `detectedBy: 'merge-tree'` 与冲突文件清单，
   目标工作区保持合并前状态。
2. **不误报**：两片改同一文件**不同处**（实测可干净合并）→ 预演退出码 0，
   正常合入，**不**产生 `merge.conflict`。
3. **并行度真的上升**：公共文件（如 `src/core/types.ts`）不再让两片进不同阶段 ——
   `planExecutionPhases` 对公共文件的分组结果可断言。
4. **硬拦类别仍在**：`type_definition` / `api_contract` 的重叠**仍然**准入期硬拦
   （`Scheduler.admit` 返回 `blocked`，`blockedBy` 非空）。
5. **C9 未被触碰**：写集预约、PreToolUse 钩子、运行后审计的判定结果与实施前逐条一致；
   两片同时写公共文件时，**各自仍只能写自己规格声明的路径**。
6. **fail closed**：git 版本低于 2.38 → 退回路径级硬拦（不是「放行但不检测」）；
   `merge-tree` 以其它退出码失败（如 128 无共同祖先）→ 同样退回路径级硬拦。
7. **确定性**：同一份输入（切片集合 + git 事实）两次跑得到同一份冲突结论（C3）。
8. **冲突可追溯**：`merge.conflict` 事件写进 append-only 事件流，
   事后可查「哪两片撞了、撞在哪个文件、是不是预演发现的、已合入了哪些片」（C4）。
9. **版本探测有牙齿**：临时把探测结果改成「支持」而实际用老 git 的
   `--trivial-merge` 跑，**必须**被验收测试抓住（不能靠「没报错」判断支持）。

---

## 10. 关联但**不在本 ADR 范围**的两件事

### 10.1 「只追加面」判据的扩展

ADR-107 把「共享只追加文档」降级为软冲突，只认 `docs/` 下与根级的**具体 `.md`**。
把这个口子扩到代码面（「都往同一个 `types.ts` 追加不同段」）需要先解决
**「这文件是只追加的」的客观证据从哪来** —— ADR-107 §4.3 已拒过「作者声明」这条路。

可能的证据载体（人批准的计划 / 版本内历史 diff 全是纯追加 / 显式登记表）
各自对应不同的契约面变更，**规模不小于一份独立 ADR**。
本 ADR **不**碰这一块：等本 ADR 落地、跑过真实版本、拿到并行度实测数字之后，
再判断它是否仍是主要瓶颈。

### 10.2 「大公共模块」的治理

「五片共写一份契约文件」的根因是**架构问题**，不是调度问题 ——
拆文件救不了（拆了还是五片要改），正确的做法是**声明依赖**让它们进同一阶段，
并在规划期就暴露「这五片碰同一份契约」。

这属于**规划期的实践纪律**，落在 `docs/zelto-场景功能地图.md` 的规划层章节
与 `zelto arch check` 的架构护栏，**不由 ADR 管**（ADR 定的是工具行为，
管不了人怎么切模块）。

---

## 11. 实施落点清单

供实施切片拆写集用（本 ADR 本身不改代码）。

| # | 落点 | 动作 | 属第几步 |
|---|---|---|---|
| 1 | `src/core/git/facts.ts` | 新增 `gitSupportsMergeTree()`（版本探测，按进程缓存）+ `mergeTreePreview()`（跑 `merge-tree --write-tree --name-only`，返回 `{ clean, files, treeOid, error }`） | 第 1 步 |
| 2 | `src/core/sched/merge.ts` | 新增「冲突是否阻断」判定（按工件类别分级：`type_definition` / `api_contract` 硬拦，其余放行）+ 改 `findWriteSetOverlaps()` 不再直接判 `manual` | 第 2 步 |
| 3 | `src/core/pathspec/index.ts` | 路径判定仍是**唯一落点**；新增「按工件类别定级」的入口（复用 `core/sched/artifact.ts` 的 `BUILTIN_MAPPINGS` 与 `severityForCategory`） | 第 2 步 |
| 4 | `src/core/sched/batch.ts` | `planExecutionPhases()` 的分组判据从 `writeSetsConflict().hard` 改为新的分级口径 | 第 2 步 |
| 5 | `src/core/sched/engine.ts` | `Scheduler.admit()` 的 `blockedBy` 判据同上；软重叠仍记 `sched.admitted` | 第 2 步 |
| 6 | `src/cli/commands/merge-executor.ts` | 合并每片前调预演；冲突 → 写 `merge.conflict`（`detectedBy: 'merge-tree'` + `mergedSoFar`）→ **跳过该片，继续下片**（决策八） | 第 1 步 |
| 7 | `src/core/events/stream.ts` + `contracts/schemas/event-envelope.json` | 事件类型**不变**；`merge.conflict` 的 details 加两个字段 | 第 1 步 |
| 8 | `tests/` | 新增 `tests/merge-tree-preview.test.ts`（预演真/假冲突、版本降级、退出码非 0/1）+ 更新 `tests/execution-phases.test.ts` / `tests/merge.test.ts` | 两步各自 |

**注意第 3 项**：工件类别分级的判据**已有真源** ——
`core/sched/artifact.ts` 的 `BUILTIN_MAPPINGS` 与 `severityForCategory()`。
ADR-107 §2 指出过「同一 codebase 里有正确想法与错误行为并存」，
本项就是让**阶段划分、准入、合并计划三处**用上同一份真源（ADR-027 §3.5 的「四处共用同一套标准」纪律）。

---

## 12. 编号说明

现有最新为 ADR-156，本文取 **157**（按 ADR-116「每号只有一个家」，157 未被占用）。
家在 `docs/adr/adr-157-write-set-conflict-judgment-moves-to-merge-time.md`。

---

## 版本追溯

| 字段 | 值 |
| --- | --- |
| 所属版本号 | v0.7.1 |
| 关联 ADR 编号 | ADR-157 |
| 提交哈希 | `76fb9cd` |
| 验证方式 | 已回填：`tests/merge-tree-preview.test.ts` 11 条 + `tests/adr-157-admission-narrowing.test.ts` 16 条 + `tests/merge-executor.test.ts` ADR-157 断言 3 条 + `tests/merge.test.ts` / `tests/scheduler.test.ts` / `tests/execution-phases.test.ts` / `tests/adr-047-agent-failure-unsticks-slice.test.ts` / `tests/adr-107-shared-doc-write-set.test.ts` / `tests/admit-command.test.ts` / `tests/batch-review.test.ts` / `tests/parallel-run.test.ts` 回归全绿 + **ADR-047 冲突解冻**回归（切片从 `running` 僵死状态恢复可走「非关卡路线」）、`tsc --noEmit` 无错、lint 通过、adr-trace-check 通过、check:encoding 通过 |
| 提案阶段实测记录 | git 行为实测（本机 git 2.49.0）：`merge-tree --write-tree` 退出码 0 = 干净 / 1 = 冲突，stdout 给 stage 三元组与冲突文件；追加 `--name-only` 直接给文件名清单；**不同位置改同一文件实测退出码 0**（20 行文件、两侧分别改首行与末行 → 干净合并）；版本事实核对 git 官方文档与 2.38 release notes（`--write-tree` 与 `--name-only` **同在 2.38 引入**） |
