# ADR-173：版本交付的架构护栏要问「**这条偏离是谁做的**」，而不是「现在有没有偏离」

**状态**：**已采纳（Accepted）**，已实施
**日期**：2026-12-11（提案）／2026-12-11（拍板）
**决策人**：项目负责人（2026-12-11 批准 §5 的建议，见 §5 的定稿结论）
**实施**：`src/core/arch/attribution.ts`、`src/core/git/facts.ts`（`rangeChangedPaths`）、
`src/core/arch/report.ts`（`Deviation.evidenceFiles`）、`src/cli/commands/ai-pipeline.ts`、
`src/core/lifecycle/gate.ts`、`src/cli/commands/version-ship.ts`；测试 `tests/adr-173-arch-attribution.test.ts`
**相关**：ZD-065（版本交付被主干带进来的历史依赖成环拦住）、
ADR-160（越界判据要问「谁写的」而不是「现在脏不脏」—— **本文是同一判据的第二个落点**）、
ADR-162（规格漂移要**归因**，冻结钉不住就拒绝 —— 同源判据）、
ADR-150（环判据区分层内互依与真成环）、ADR-151（设计契约引入「层」）、
ADR-027 §3.1（`cycle` 可逐类配置，缺省 deny）、ADR-073 §3.2（偏离按设计范围裁剪）、
ADR-056（版本级分支与交付门）、ADR-157（合并期预演：「判不了 ≠ 判为安全」）、
ADR-156（判不了 ⇒ 判为安全是禁忌）、ADR-116（ADR 每号只有一个家）、
`src/core/arch/guard-wiring.ts`（护栏接线，本文的判定入口）、
`src/core/arch/report.ts`（偏离的产生地）、`src/cli/commands/ai-pipeline.ts`（交付门）、
C1（状态只在文件里）、C3（判定必须确定性）、C4（append-only 事件流）、C9（写集预约运行时强制）

---

## 1. 问题：交付门分不清「这个版本做的」与「主干本来就有的」

### 1.1 病灶

`zelto version deliver` 的架构护栏扫的是**版本工作目录**（`codeRoot`，
版本分支的检出），判的是**整张图**：

```typescript
// src/cli/commands/ai-pipeline.ts
const archGuard = await loadWholeGraphGuard({ designRoot: process.cwd(), scanRoot: codeRoot });
const designVerdict = designGuard(archGuard);
if (designVerdict.verdict.blocked) { /* 状态保持 in_progress，退出 1 */ }
```

而版本分支的树上**同时有两种东西**：

1. 这个版本自己的切片写出来的代码；
2. **追主干时合进来的主干历史**（`Merge branch 'main' into version/<label>`）。

护栏看的是合并后的结果，**两者在它眼里没有区别**。于是主干上早就存在的一条偏离，
会让一个什么错都没做的版本交不出来。

### 1.2 实测代价（nimrtc-v14，2026-12-01）

v6 收口 Gate A（A1–A8，8/8 全部签字通过、代码已在 `origin/main`），
`zelto version deliver v6` 报：

```
❌ 版本 v6 的架构护栏未通过 —— 状态保持 in_progress
   依赖成环×1（deny）
   设计：dsg-1795166053036「NimRTC v1.4 端到端连通性增强架构设计」
```

拦住交付的成环，整条边**只有一条 include**：

```cpp
// src/core/src/plugin_registry.cpp:68
#include <nimrtc/plugins/video_codec.hpp>
```

它是 `05896285`（PR #181，2026-11-26 17:54）引进来的 —— **早于这个版本五天**，
且**不是这个版本引入的**。本文 §3 用 git 事实逐条验过这件事**是可判定的**。

### 1.3 判据问错了问题（与 ADR-160 同一个形状）

ADR-160 修的是写集审计：「越界判据该问**谁写的**，而不是**现在脏不脏**」。
本文是**同一条判据的第二个落点**：

| | 问题形式 | 实际读的东西 | 后果 |
|---|---|---|---|
| ADR-160 前 | 「本片造成越界了吗」 | 共享主区此刻脏不脏 | 别人的在途改动被算成本片越界 |
| **本文前** | 「这个版本造成偏离了吗」 | 版本分支此刻有没有偏离 | 主干继承来的偏离被算成版本越界 |
| ADR-160 后 | 「按归属认领本片的改动」 | 预置脏基线 + 提交归属 | 假红灯消失，真越界照拦 |
| **本文后** | 「按归属认领版本的改动」 | **主干锚点**（见 §2） | 继承偏离与自造偏离分开呈现 |

ADR-162 也是同源：规格漂移**先归因**（谁改的、有没有 commit 佐证），再决定拦不拦；
而不是只比哈希然后一律说「被篡改」。三份 ADR 共享同一条纪律：

> **判定之前先归因**。不归因的判定会把「别人做的事」和「你做的事」混成一个数。

---

## 2. 方案：按**文件归属**归因，锚点是**钉住的**主干 tip

### 2.1 判据

一条偏离（`Deviation`）归因到版本，当且仅当**产生它的代码里有文件是这个版本改过的**。
形式化：

```
产生偏离的文件集 F(dev)  = 这条偏离涉及的文件（见 §2.2）
版本自己的改动集 C(version) = git rev-list <versionTip> ^<trunkTip> -- <每个 f ∈ F(dev)>
归因 = inherited  当且仅当  ∀ f ∈ F(dev)：C(version) 在 f 上为空
归因 = own        否则
```

一句话：**`git rev-list <versionTip> ^<trunkTip> -- <path>` 为空 ⇒ 这个版本没碰过这个文件。**

### 2.2 `F(dev)` 怎么取 —— 已经现成

`core/arch` 的偏离本来就带着产生它的文件：

| 偏离 | 文件集从哪来 | 现状 |
|---|---|---|
| `undeclared_dependency` / `conditional_dependency` | `ModuleEdge.files` | 已有（`report.ts` 的 detail 里还截了前 3 个给人看） |
| `cycle` | 环上每条边的 `ModuleEdge.files` 并集 | `cycles` 只存模块名，需要把边上的文件带上（§6 影响面） |
| `missing_dependency` | 无「产生文件」—— 是「缺失」，没有代码可归因 | 见 §5 开放问题 3 |
| `unmapped_file` | `dev.to` 就是路径 | 已有 |
| `ambiguous_module` | detail 里引用的路径 | 已有（`fileFromDetail` 已经在用了） |
| `unknown_module` / `unverifiable_dependency` / `empty_module` / `layer_peer_dependency` | 软偏离或设计侧问题，不参与交付拦截 | — |

### 2.3 锚点必须是**钉住的**主干 tip —— 这是本文实测出来的一条硬要求

「主干」有四种取法，**三种会在真实数据上给出错答案**。以下全部是 nimrtc-v14 v6 实测：

锚点定义：`versionTip = a672607a`（`version/v6` 的 tip，PR #207 的第二父）；
`trunkTip@delivery = 866a26f5`（PR #207 的第一父 = 交付那一刻的主干 tip）。

| 取法 | `engine_media.cpp`<br>（版本**确实**改过） | `plugin_registry.cpp`<br>（主干带来的） | 结论 |
|---|---|---|---|
| **`^<钉住的主干 tip@交付>`** | **1** ✅ | **0** ✅ | **两个都对** |
| `^main`（移动的 ref） | **0** ❌ | 0 ✅ | 把版本自己的活判成继承 → **fail open** |
| `<merge-base(main, versionTip)>..<versionTip>`，现在算 | **0** ❌ | 0 ✅ | 同上（v6 已并入主干，merge-base 塌到版本 tip 自己） |
| `<merge-base>..<versionTip>`，交付当天算 | 1 ✅ | 0 ✅ | 当天对，**事后重跑就错** |

为什么「交付当天用 merge-base」也不够：`merge-base(main, versionTip)` 是**随时间移动的**。
今天 `git merge-base main a672607a` 已经返回 `a672607a` 自己（v6 早被合进 main），
于是区间为空、**所有偏离都被判成继承** —— 那等于把门拆了。

所以本文要求：**锚点必须被钉住并留下证据**，不能每次现算。
钉在哪里见 §5 开放问题 2（倾向：交付判定产出里记 `{versionTip, trunkTip}`，
并写进 `version.delivered` 事件的 payload —— C4 说事件是追溯的唯一证据载体）。

顺带一条纪律：**取不到锚点 ⇒ 判成 `own`（拦）**，不判 `inherited`。
这与 ADR-157 §6.1 / ADR-156 同一条：判不了不能落到「放行」那一侧。

### 2.4 归因结果**必须可见**，不是静默吞掉

ADR-150 决策三已经定过同一条纪律（「不算环」不等于「悄悄放过」）。
本文照抄：判为 `inherited` 的偏离**照样出现在报告里**，只是标注
「这条来自主干（`<sha>` 引进），不是这个版本做的」，并**不计入交付拦截**。

交付门的输出形状（示意）：

```
❌ 版本 v6 的架构护栏未通过 —— 状态保持 in_progress
   依赖成环×1（deny）—— 本版本引入
   设计：dsg-1795166053036「…」

ℹ️  以下偏离来自主干（不算这个版本的账）：
   依赖成环×1  主干 05896285 引进（2026-11-26），本版本未改动相关文件
```

人看到的是**两行分开的数**，而不是一个混起来的「依赖成环×2」。

---

## 3. 事实基础（全部实测，命令与输出可复现）

### 3.1 这条环不是这个版本做的

| # | 判据 | 命令 | 结果 |
|---|---|---|---|
| 1 | 这条 include 是谁写的 | `git blame -L '/video_codec.hpp/,+1' a672607a -- src/core/src/plugin_registry.cpp` | `05896285`（2026-11-26 17:54） |
| 2 | 它写的时候在主干上吗 | `git merge-base --is-ancestor 05896285 866a26f5` | 是（退出码 0） |
| 3 | 版本自己的提交碰过这个文件吗 | `git rev-list a672607a ^866a26f5 -- src/core/src/plugin_registry.cpp` | **空**（0 个提交） |
| 4 | 对照：版本确实改过的文件 | 同一区间查 `src/engine/src/engine_media.cpp` | 命中 `4df5b30b`（1 个提交） |
| 5 | 两侧这份文件一样吗 | `git diff --quiet 866a26f5 a672607a -- src/core/src/plugin_registry.cpp` | 一样（退出码 0） |
| 6 | 版本自己一共几个提交 | `git rev-list --count a672607a ^866a26f5` | 4 个（不含合并）／7 个（含合并） |

**第 3 与第 4 行是本文的关键**：同一个命令、同一个区间，
**该命中的命中、不该命中的不命中** —— 判据不是「永远返回空」的摆设。

### 3.2 §2.3 那张锚点表的四个数字怎么来的

```console
$ git rev-list --count a672607a ^866a26f5 -- src/engine/src/engine_media.cpp   # 1
$ git rev-list --count a672607a ^866a26f5 -- src/core/src/plugin_registry.cpp  # 0
$ git rev-list --count a672607a ^main      -- src/engine/src/engine_media.cpp  # 0  ← 错
$ git merge-base main a672607a                                                 # a672607a 自己（塌了）
$ git merge-base --is-ancestor 4df5b30b main; echo $?                          # 0（版本自己的活已在主干上）
```

最后一行是「为什么 `^main` 不行」的根因：**版本的活一旦被合进主干，
`^main` 就把版本自己的代码判成「主干继承」** —— 而这个判定恰恰发生在交付**之后**，
也就是最容易被重跑的时候。

---

## 4. 为什么不是其它几条路

### 4.1 被否决：把 `cycle` 改成 `ask` / `allow`（项目侧整类放开）

这是 nimrtc-v14 实际用的解封手段（`67441cd5`），**有效但钝**：
它把**所有**环一起放开，真成环从此不再拦。
ADR-150 已明确否掉这条，本文不重开。而且它没解决本条的问题 ——
下次换个 kind（比如 `undeclared_dependency` 也缺省 deny 的项目），
同样的「主干遗留拦住版本」会再发生一次。**治的是症状。**

### 4.2 被否决：让设计把两个模块合并成一层（ADR-150 方案二）

实测不可行（ADR-150 §2.6）：`patchDesignBody` 实跑 `--add-module` 时模块段
49 → 50，反而新增 `ambiguous_module`。而且它解决的是「环 vs 层」，
不是「谁的环」。

### 4.3 被否决：交付前要求人「先把主干修好」

把一个版本能不能交付，绑在**主干历史**能不能被改写上。
主干上那条 include 有正当理由（registry 注册插件是它的本职），
它本来就不该被修（ADR-151 §3 + ADR-066/ADR-138 同源判据）。
要求人修一个不该修的东西，是把判据的错误转嫁给人。

### 4.4 被否决：只在 `--skip-arch-guard` 之类的开关后面放行

等于把「判据分不清」变成「人手工关掉护栏」。护栏一旦能被顺手关掉，
它就不再是护栏（与「签字不自动合并」同一条纪律的反面）。

---

## 5. 开放问题（已拍板）

> 2026-12-11：项目负责人批准了以下各项的**建议选项**。结论即定稿，实施按此执行。

**1. 「版本改了设计」算不算版本自己做的？** → **算版本自己的。**
`inherited` 的充分条件里必须包含「设计文件也不在版本改动集里」。
实施注记：设计文件住在 `.zelto/design/<id>.json`，实测**被 gitignore**（nimrtc：`.zelto/`），
版本区间里查不到它 —— 所以「查不到」按 `own` 处理（fail closed），
只在它确实可查且未被改动时才判 `inherited`（`attributeDeviations` 的 `designFile` 选项）。

**2. 锚点钉在哪？** → **(a) 交付判定当场取主干 tip，写进事件 payload，事后重跑优先用已记的锚点。**
实施：`version.accepted` / `version.delivered` 的 payload 里写
`archAttribution: { versionTip, trunkTip, anchorSource, … }`；
`resolveAttributionAnchor` 先读已记的 `trunkTip`，没有才现算。
注意：区间上界必须是**合并前**的目标分支 tip（合并提交包含版本自己的提交，
拿它当上界会把版本的工作全部排除 —— 实测确认，已在 `version-ship.ts` 里记下原因）。

**3. `missing_dependency` 这种「没有产生文件」的偏离怎么归因？** → **一律算 `own`（保守）。**
它的 `evidenceFiles` 是空数组，归因遇空数组判 `own`，并给出理由。
（「按设计文件归因」因问题 1 的实施注记而无法可靠进行，故取更保守的第一选项。）

**4. 已交付的历史版本要不要补记锚点？** → **不补记**，当次起生效
（照抄 ADR-159 §7.2.1 / ADR-160 的先例：不自动修历史）。

**5. 拦还是只提示？** → **不计入 `blocked`，但强制可见。**
`inherited` 的偏离从拦截结论里移除，同时在交付输出里单独列出、并写进事件的计数
（`archAttribution.inherited`）。

### 5.1 实施中核实出的一处事实修正（§3.1 第 3 行）

复核时发现：`git rev-list a672607a ^866a26f5 -- src/core/src/plugin_registry.cpp`
**返回 1 个提交**（`69865c1a`「Merge branch 'main' into version/v6」），不是 0。
原表格里的 0 实际来自**排除合并提交**的查询。
那个合并只是把**主干的 blob** 带进版本分支（合并里这份文件与其第二父完全相同，
blob 都是 `210652e0`）—— 合并「碰过」文件不等于**版本改过**它。
所以判据显式使用 `--no-merges`（`rangeChangedPaths`），并在注释里记下这条实测。
§2.3 的锚点结论不受影响（在真实仓库上复核：`plugin_registry.cpp` → untouched，
`engine_media.cpp` → changed）。

---

## 6. 影响面（实施记录）

| 落点 | 实际改了什么 |
|---|---|
| `src/core/arch/types.ts` | `Deviation` 加 `evidenceFiles: string[]`（空数组 = 无产生文件，归因判 own） |
| `src/core/arch/report.ts` | 每类偏离都填 `evidenceFiles`；`cycle` 经 `cycleEdgeFiles` 取环上每跳的边文件并集 |
| `src/core/git/facts.ts` | 新增 `rangeChangedPaths`：`--no-merges --name-only -z --no-renames` + `:(literal)` pathspec，三态（changed / untouched / undeterminable） |
| `src/core/arch/attribution.ts` | 新增归因层：`attributeDeviations` → `own` / `inherited`，锚点缺失 / 无证据 / 脏工作树一律 own |
| `src/core/arch/guard-wiring.ts` | `designGuard` 返回裁剪后的全部偏离；`SliceGateGuard` 带出 report 与 guardRules |
| `src/core/arch/index.ts` | 导出归因判据 |
| `src/cli/commands/ai-pipeline.ts` | 交付门分开呈现；锚点解析与钉值复用；`archAttribution` 写进 `version.accepted` |
| `src/core/lifecycle/gate.ts` | 切片门禁同口径归因（锚点 = 切片 tip / `baseCommit`） |
| `src/cli/commands/version-ship.ts` | `version.delivered` 记录 `{versionTip, trunkTip}`（trunkTip 取**合并前**的 HEAD） |
| `tests/adr-173-arch-attribution.test.ts` | 归因判据直测：该命中的命中 / 不该命中的不命中 / 锚点错则翻成 own / 拿不到锚点判 own |

**不改的东西**：`HARD_DEVIATION_KINDS`、`actionOf()` 的缺省 `deny`（ADR-027 §3.1 保持）、
`core/policy/` 的任何默认。本文只改**归因**，不改**定级**。

**约束自查**：
C1（只读 git + 既有事件，不新增状态文件）✓
C2（`core/arch` 只用 Node 内置、不 import `adapters/`；`git()` 已在 `core/git/facts.ts`）✓
C3（`git log/rev-list` 是本地只读，判定是纯比较，不调模型、不触网）✓
C4（锚点写 append-only 事件）✓
C5（保护域不动）✓

---

## 7. 实施之后的边界

- 已实施：交付门与切片门禁的**归因**。定级规则一字未动。
- 不据此改动 `policy.yaml` 或护栏默认。
- ZD-065 的处置**已由方案一（项目侧 `cycle: ask`）完成**；本文是「下次别再靠钝刀」的机制，
  不是 v6 的补救。

---

## 8. 版本追溯

| 字段 | 值 |
| --- | --- |
| 所属版本号 | 未排版本（架构/判定机制的修正，随主干走） |
| 关联 ADR 编号 | ADR-173 |
| 提交哈希 | `3cc6923`（实施提交，2026-12-11） |
| 验证方式 | `tests/adr-173-arch-attribution.test.ts`（12 个用例，含反证）；真实仓库复核：nimrtc v6 锚点下 `plugin_registry.cpp` → untouched / `engine_media.cpp` → changed；全量 `npm test` 255/255 通过 |
