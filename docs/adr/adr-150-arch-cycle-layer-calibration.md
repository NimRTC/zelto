# ADR-150：架构护栏的「环」判据要区分**层内互依**与**真成环**

**状态**：**已决**（2026-12-01）—— 分两步走：**第一步**（方案一）已落地解封 v6；**第二步**（方案三，zelto 侧引入「层」概念）另写 ADR-151
**日期**：2026-12-01
**决策人**：人（2026-12-01 拍板：**先方案一解封 v6，再另写 ADR 做方案三**；「层」由**工具推断**定）
**相关**：ADR-027（架构护栏按 `policy.yaml` 的 `arch:` 段定级）、ADR-048（护栏须对着覆盖全仓的基线设计判）、
ADR-063（设计的确定性修正 `zelto design patch`）、ADR-066（测试引用不是架构耦合）、
ADR-068（`zelto policy arch` 编辑器与 `validate --update`）、ADR-073（偏离按设计范围裁剪）、
ADR-116（ADR 每号只有一个家）、ADR-138（工具脚本不构成架构耦合）、
ADR-151（zelto 侧引入「层」概念：层由工具推断，环判据改口径乙）、
C1（状态只在文件里）、C3（判定必须确定性）、C5（保护域与锚点外部化）

---

## 1. 背景

### 1.1 病灶：v6 的版本交付被一条**与 Gate A 无关**的依赖成环拦住

2026-12-01 收口 nimrtc-v14 的 Gate A（A1–A8，8/8）时：

```console
$ zelto version deliver v6
❌ 版本 v6 的架构护栏未通过 —— 状态保持 in_progress
   依赖成环×1（deny）
   设计：dsg-1795166053036「NimRTC v1.4 端到端连通性增强架构设计」
```

**Gate A 的五片没有一片制造了这条环。** 逐片核对其写集（根 `.zelto/slices/`）：

| 切片 | 写集是否碰 `src/core/**` 或 `src/plugins/**` |
|---|---|
| `v1-gm-srtp-backend` | 只碰 `src/plugins/include/nimrtc/plugins/srtp_backend.hpp`（一个**公开头**，非 `plugin_registry.cpp`） |
| `v1-gm-srtp-negotiation` | 否（`src/third_party/gmssl/**`、`src/modules/dtls/backends/**`） |
| `v1-gm-srtp-profile` | 否（`src/engine/**`、`src/modules/dtls/**`、`src/modules/transport/**`） |
| `v1-video-pipeline-collaborator` | 否（`src/engine/**`、`tools/check_engine_layering.py`） |
| `v1-audio-pipeline-collaborator` | 否（`src/engine/**`、`tools/check_engine_layering.py`） |

### 1.2 事实一：成环只有**一条**边，来自一个**早于 v6 全部工作**的提交

`main` 上 `core → plugins` 的边**总共一条**：

```cpp
// src/core/src/plugin_registry.cpp:68
#include <nimrtc/plugins/video_codec.hpp>
```

引入它的提交：

```
05896285  Thu Nov 26 17:54:07 2026 +0800
feat(codec): the tree moves onto the split codec seam, and the DXVA decoder stops lying (#181)
父提交 f1ee0f05（Nov 26 14:31）**不含**这条边
```

`git log -S` 在 `main`、`version/v6` 上都只命中这一个提交。

### 1.3 事实二：这条边**在 v5、v6 的基点里都不在**，是后来追主干时进来的

逐 ref 核实树内容（`git show <ref>:src/core/src/plugin_registry.cpp`）：

| ref | 含 `#include <nimrtc/plugins/video_codec.hpp>` | PR #181 是其祖先？ |
|---|---|---|
| `f1ee0f05`（PR #181 的父提交） | 否 | — |
| `598c46e9`（`version/v5` 的 tip，Nov 28 03:47） | **否** | **否** |
| `8da3f739fe`（`version/v6` 的基点，Nov 30 12:03） | **否** | **否** |
| `main` 的 tip | 是 | 是 |
| `version/v6` 的 tip | 是 | 是 |

`version/v5` 与 `main` 的 merge-base 是 `e3da72d1`（Nov 25 21:10）；
`version/v6` 基点与 PR #181 的 merge-base **也是** `e3da72d1`。
即 **v5 与 v6 基点都从 PR #181 之前的 `e3da72d1` 分出来**。

那这条边怎么进 v6 的？—— **追主干时进来的**：

```
69865c1a  Tue Dec 1 05:29:03  Merge branch 'main' into version/v6: A1 的成果回流到版本分支
          ^1 = f75b6db4（Nov 30 19:07，无该边）
          ^2 = 5ad6eacf（Dec 1 04:47，含该边）   ← 边从 main 侧进来
2c24370b  Tue Dec 1 05:30:50  Merge branch 'main' into version/v6
```

**v5 从未追过主干**（它交付于 Nov 28 09:48，`version.delivered` 事件在案），
所以它到交付那一刻都还没有这条边 → 整图无环 → 护栏通过。

**结论**：同一个项目、同一份设计（`dsg-1795166053036`）、同一份 `policy.yaml`，
交付结果相反。差别只在「版本分支在交付前有没有把 `main` 追进来」——
**那是 git 事实，不是设计能控制的**。换句话说：**今天拦住 v6 的这条环，
是主干的历史带进来的，不是这个版本做出来的。**

### 1.4 事实三：项目自己的权威分层工具**明确允许**这个方向

nimrtc-v14 有自己的分层守卫 `tools/check_engine_layering.py`（CI 强制跑，
`ci.yml` 里的 `Check the engine's layering against ADR-025` 与
`Self-test the engine-layering guard` 两步）。它的规则是：

```python
# The header prefixes that are always allowed: the stable type layer, the
# plugin seams, and the engine's own public headers.
ALWAYS_ALLOWED = frozenset({"core", "plugins", "engine"})
```

即 **`core` / `plugins` / `engine` 是同一个「稳定类型层」，三者互相 include 是设计允许的**。

对照 `main` 上实际的 include 图（`src/**` 下 4234 个 C/C++ 文件，按**文件数**去重）：

| 方向 | 文件数 | 指令数 |
|---|---|---|
| `plugins → core` | **39** | 50 |
| `engine → core` | **31** | 56 |
| `engine → plugins` | 35 | 115 |
| **`core → plugins`** | **1** | 1 |

**39 + 31 对 1**。若 `core ↔ plugins` 真是架构违规，它该是 39 处违规而不是 1 处。
那一处在 `plugin_registry.cpp` 里是有理由的：registry 头只前置声明，
`dynamic_cast` 到拆开的 codec 工厂类型需要完整类型（文件注释写明：
「The `dynamic_cast` is the honest test」）。

### 1.5 事实四：这次拦人的不是「环」，是「**环判据缺省 deny**」

nimrtc-v14 的 `policy/policy.yaml` 的 `arch:` 段只配了两类：

```yaml
arch:
  - kind: missing_dependency
    action: ask
    basis: "policy.yaml#prototype-phase"
  - kind: undeclared_dependency
    action: ask
    basis: "policy.yaml#prototype-phase"
```

`cycle` **没有配** → `core/arch/guard.ts` 的 `actionOf()` 缺省 `deny`
（`rule?.action ?? 'deny'`）→ 出现即拦住 `version deliver`。

而 ADR-027 §3.1 早就把 `cycle` 定为**可逐类配置**的硬偏离（默认 deny，可改 ask/allow），
§3.5 列了四处执行点，§7 验收标准第 3 条就是「`cycle: allow` 时，有环 →
`--strict` 退出码 0，但报告里环的条目仍在」。
**配置通道一直存在，只是这个项目没有用它。**

### 1.6 事实五：`cycle` 判据在概念上**混淆了两件不同的事**

`core/arch/report.ts` 的 `findCycles()` 在**跨模块边**上找环：

```typescript
const crossEdges = actualEdges.filter((e) => !sameSlice(e.from, e.to));
const cycles = findCycles(crossEdges);
```

但「跨模块」这个粒度是**设计定的**，不是代码定的：
设计把 `src/core/**` 划成模块「核心基础层 (core)」，
把 `src/plugins/**` 划成「插件层 (plugins/hw)」，
于是「同一层内部的互依」在图上就长成了「环」。

按 ADR-066（测试引用被测对象是测试的本职，不构成架构耦合）与
ADR-138（工具脚本读被操作对象是脚本的本职，不构成架构耦合）的**同一条判据**：

> **引用某个东西是「这件事的本职」，就不构成架构耦合。**

`core` 引用 `plugins` 的**类型**（`IVideoEncoderFactory` 等）来注册插件，
是「注册表的本职」；`plugins` 引用 `core` 的**基础类型**
（`api_version.hpp` / `bytes.hpp` / `error.hpp`）是「插件 seam 的本职」。
两者互依，**不构成架构分层违规**。

但当前 `cycle` 判据**分不清**这一层与真正的环：

- **真环** = A 依赖 B、B 依赖 A，**且 A、B 处在不同的架构层**（分层被绕过了）；
- **假环** = A 依赖 B、B 依赖 A，**且 A、B 本来就是同一层**（分层没被绕过，只是被画细了）。

**当前的判据把两者当成同一件事**，且对假环用 `deny` —— 这就是病灶的根。

### 1.7 事实六：解封这条环之后，**v6 还有别的门**

在 v6 的工作目录上跑整图扫描（`zelto arch check --root .zelto/version-worktrees/v6 --json`），
偏离按 kind 统计：

| kind | 数量 | 当前动作 | 是否拦交付 |
|---|---|---|---|
| `unmapped_file` | 17 | `deny`（缺省） | **否**（ADR-073 §3.2 按设计范围裁剪后不在范围内） |
| `missing_dependency` | 11 | `ask` | 否 |
| `conditional_dependency` | 10 | 软偏离 | 否 |
| `undeclared_dependency` | 1 | `ask` | 否 |
| **`cycle`** | **1** | `deny`（缺省） | **是 ← 唯一拦交付的一条** |

契约演进检查（ADR-036）无基线、跳过（nimrtc-v14 没有 `contracts/schemas/`）。
**所以这条环是版本交付门上的唯一拦路项**；但解封它之后，
`version deliver` 还要跑 `.zelto/config.yaml` 里的 `build` + `test` 两步验收
（Windows + MSVC + CMake + ctest，`timeoutSec: 3600`）——那是**时间成本**，不是拦路项。

---

## 2. 决策（待拍板）

### 2.1 决策一：**先解决口径，不解决这一次拦截**

本 ADR **不**把「为了 v6 能交付，把 `cycle` 改成 `ask`」当作最终解 —— 那是治标。
真正要拍板的是：

> **「环」这件事，判据应该是「图上成环」，还是「分层被绕过」？**

| 口径 | 含义 | `core ↔ plugins` 的结论 |
|---|---|---|
| **口径甲（现状）** | 模块图上有环就是环 | 真环 → 拦 |
| **口径乙（分层口径）** | 只有**跨架构层**的环才是环；同层内的互依不算 | 不是环 → 不拦 |

选口径乙的前提是「层」有个**可判定的定义**。
现在的设计里没有「层」这个概念（`DesignModule` 只有
`name` / `description` / `filePatterns` / `dependencies`），所以口径乙需要新增概念
—— 那是**契约变更**（设计契约面），必须另写 ADR。

### 2.2 决策二：三个候选方案

#### 方案一：项目侧放开（`policy.yaml` 加 `cycle: ask`）

**做法**（用 ADR-068 提供的编辑器，锚点由人显式重锚）：

```console
$ zelto policy arch add cycle --action ask \
    --basis "nimrtc-v14#stable-type-layer" \
    --guidance "core / plugins / engine 是同一层（tools/check_engine_layering.py 的 ALWAYS_ALLOWED）；层内互依不算架构违规"
$ zelto policy validate --update     # 锚点是人的决定（C5），命令只提示、不自动改
```

- ✅ **立刻解封 v6**，且**不动 zelto 一行代码**
- ✅ 走的是 ADR-027 §3.1 早就定好的可配置通道，**契约零变更**
- ✅ `ask` 不是 `allow`：环仍进报告、仍标注待确认，证据不丢（ADR-027 §3.2）
- ✅ 改动进 `policy.yaml` + `policy/lock.json`，**受 C5 锚点审计**，事后说得清「当时按什么标准拦的」
- ⚠️ **对所有环一起放开**，不区分「层内互依」与「真分层违规」——真环从此不再拦（只标注）
- ⚠️ `policy/**` 在 `protect-policy` 保护域里（C5）：**人**改可以，**agent** 改会被 hook 拦（预期行为）
- ⚠️ 锚点哈希变了 → 策略失配可检出；`lock.json` 当前锚点
  `sha256:e78ac6c5…`（`lockedAt: 2026-11-30T03:19:58Z`）会变，**旧值留在 git 历史里**（C5 的审计要求）

#### 方案二：设计侧合并模块（把 `core` 与 `plugins/hw` 并成一个模块）

**做法**：改 `dsg-1795166053036` 的模块划分，让 `core` 与 `plugins/hw` 成为**一个**模块
（如同 `engine` 把 `src/engine/**` 一起圈住），依赖成环随之消失。

- ✅ **口径乙的自然落地**：`core ↔ plugins` 本来就是同一层，画细了才成了「环」
- ✅ 不改 `policy.yaml`，**不碰 C5 锚点**
- ✅ 报告里的「依赖成环」条目直接消失（不是被降级，是真的没有了）
- ⚠️ **改的是已确认设计**（`status: confirmed`）→ 走 ADR-063 的修正通道
- 🔴 **实测：ADR-063 的 `zelto design patch` 表达不了「合并模块」**——
  它支持改某模块的 `filePatterns` / `dependencies`（`--path` / `--dep`）
  和**新增**一段模块（`--add-module`），但**没有删除/改名模块段的能力**
  （`ModulePatch` 只有 `module` / `filePatterns?` / `dependencies?` / `add?`）。
  若只 `--add-module` 一个覆盖 `src/core/**` + `src/plugins/**` 的新模块，
  **旧的两个 `###` 段还在、还认领同一批文件** → 不是消除环，而是**多出一条
  `ambiguous_module`（归属歧义）**。**合并模块需要新增设计修正能力**
  （删段/改名段），否则只能手改正文 —— 而手改正文会踩 ADR-063 §2.3 记的那个坑
  （`body` 是真源、`modules` 是快照）。
- ⚠️ 合并后模块变少 → 报告粒度变粗 → **其它偏离的归类也会变**
  （例如「未声明依赖」会改挂在合并后的大模块上）

#### 方案三：zelto 侧引入「层」概念（口径乙的通用解）

**做法**：给设计契约加一个可选的「层」归属，环检测**只在跨层边上**做；同层内的互依不算环。

- ✅ **根治**：口径在工具层统一，不再靠每个项目各自放开
- ✅ 与 ADR-066 / ADR-138 的「本职不构成耦合」判据同源，是它的推广
- ✅ **有现成的落点**：`report.ts` 已经有 `scope`（一个模块的文件模式若**完全包含**
  另一个模块的全部文件，就把后者收进前者的 scope）与 `sameSlice()`（scope 相交 = 内部，不是跨模块）
  —— 这已经是「层级」的雏形，只是目前只用来**排除**「组 → 成员」这种**单向**包含，
  **没有处理「双向互依」**（`core` 与 `plugins/hw` 谁也不包含谁，所以落进 `crossEdges`）
- ⚠️ **契约变更**（`DesignModule` 加字段 + 设计正文模板加字段 + 环检测判据）
  → 必然要写 ADR（本 ADR 的后继）
- ⚠️ 「层」由谁定？设计者定 → 还是人写设计时的一道新负担；
  工具推 → 判据就不确定了（违反 C3）
- ⚠️ 影响面**大**：环检测在 `core/arch/report.ts`，四处执行点共用（ADR-027 §3.5）

### 2.3 决策三：无论选哪个，**判据都不能只看「图上成环」就 deny**

本 ADR 的**硬约束**：任何方案落地后，「层内互依」与「真分层违规」
必须能被**区分**并**分别可见**。理由：

- 现状是「一律 deny」→ 假环拦住了人，真环也被淹没在噪声里；
- 只改成「一律 ask」→ 真环不再拦，等于把门拆了；
- 正确形态是「**同层互依 → 不算环（或 ask）；跨层成环 → 仍 deny**」。

### 2.4 决策四：**不动 zelto 的默认**（fail closed 保持）

无论选哪个方案，`core/arch/guard.ts` 的 `actionOf()` 缺省 `deny` **不改**。

理由：ADR-027 §3.1 定的就是「缺省 deny（fail closed）」，
改缺省等于**全局放宽所有项目**的门禁 —— 那不是某一个项目的问题。
本问题应由**项目侧**显式放开（方案一）或**设计侧**修正（方案二）解决。

### 2.5 决策五：本 ADR **不改任何东西**

按项目规矩（`AGENTS.md`：「需要改 schema / 加依赖 / 动不变量 → 停下来，写 ADR 提案」），
本文只落**提案**。方案一、二、三任一落地都要**另开一次动手**，
且方案二、三涉及契约变更，要**另写 ADR**。

### 2.6 决策六（2026-12-01 拍板）：**先方案一解封，再另写 ADR 做方案三**

人已拍板：

> **先方案一解封 v6，再另写 ADR 做方案三（治标 + 治本，两步走）。**

理由（与 §2.1 一致）：方案一是治标，但**代价为零**（zelto 侧一行不改）、
**立刻解封**（v6 卡在交付门上）、**证据不丢**（`ask` 不删条目）。
口径的问题留给方案三单独解决 —— 那才是根治。

**同时拍板：「层」由工具推断**（§5 未决项 1）。
这一条比 ADR-150 原稿的「倾向显式声明」**更激进**，理由与代价见 §2.7
（**后更正为：同日改判为「设计显式声明」** —— 见 ADR-151 §2.2.1 与 ADR-152 留档）。

### 2.7 决策七（2026-12-01 拍板，后更正）：**「层」由工具推断 → 后改判为「设计显式声明」**

ADR-150 §5 未决项 1 原写「倾向：显式声明」，理由是「工具推断 = 判据不确定（违反 C3）」。
人拍板选**工具推断**，当时的约束是：

> **推断必须确定性**（C3）—— 同样的输入必须得出同样的分层结论，
> 且结论要**能被人复核**（给出推断依据，不能是黑箱）。

也就是说，推断的代价不是「允许不确定」，而是**把推断过程暴露出来**。

**后更正（2026-12-01，同日）**：核查发现，「推断 = 违反 C3」这个前提**本身是错的** ——
推断可以做到确定性（纯函数判据 + 暴露依据，实测见 ADR-151 §2.2.1）。
人据此**改判为「设计显式声明」**，理由是：推断的阈值是**没有理论依据的人工旋钮**，
而显式声明把判断交给人、且**判断错了可查可改**。

**最终落地**：`docs/adr/adr-151-design-layer-contract-and-cycle-calibration.md`（显式声明，已落地）；
推断路留档于 `docs/adr/adr-152-layer-inference-cycle-criterion.md`（未采纳，无代码）。

### 2.8 决策八（2026-12-01 核查后修正）：**方案一无法满足本 ADR 的决策三**

§2.3 的硬约束要求「同层互依 → 不算环；跨层成环 → 仍 deny」。
**核查发现方案一做不到这一点**：

`ArchGuardRule`（`src/core/policy/types.ts:44`）**只按 `kind` 配**：

```typescript
export interface ArchGuardRule {
  kind: ArchDeviationKind;   // 只有 kind，没有「哪一条环」这一维
  action: Decision;
  basis: string;
  guidance?: string;
}
```

`judgeArchGuard`（`src/core/arch/guard.ts:73`）按 `kind` 汇总计数，
**不看具体是哪条环**。所以 `cycle: ask` 会把**所有**环一起降级 ——
真的分层违规从此也不再拦，只是不拦而已。

这**印证了方案三的必要性**：ADR-150 想要的口径，只有 zelto 侧改才拿得到。
方案一的价值在于**立刻解封**，不在于它实现了决策三。

---

## 3. 影响面

| 方案 | 动什么 | zelto 侧 | 契约 | 硬约束 |
|---|---|---|---|---|
| 一 | nimrtc-v14 的 `policy/policy.yaml` + `policy/lock.json` | **零改动** | 不变 | C1/C3/C4 不破；C5 锚点**按设计更新**（这正是它的用途） |
| 二 | nimrtc-v14 的设计正文 + `plan` 覆盖口径 | 可能需要「合并模块」的修正能力（契约面） | 视实现而定 | 同上 |
| 三 | zelto 的 `contracts/schemas/`（设计契约）+ `core/arch/report.ts` + `core/arch/guard.ts` + `core/design/types.ts` | 有改动 | **变更** → 必另写 ADR | 同上 |

---

## 4. 验收标准

1. 同一份代码、同一份设计、同一份策略 → **同一个退出码**（C3 确定性）。
2. 落地后 `zelto arch check --strict` 与 `zelto version deliver v6`
   的结论**一致**（ADR-027 §3.5 要求的「四处执行点共用同一套标准」）。
3. 若选方案一：`policy.yaml` 的 `cycle` 规则带 `basis` 与 `guidance`；
   `lock.json` 的锚点哈希更新；**旧的锚点哈希在 git 历史里可查**（C5 的审计要求）。
4. 若选方案一：**真环**（不是 `core ↔ plugins` 那种）仍然可见 ——
   报告里环的条目仍在（ADR-027 §7 验收标准 3 的口径）。
5. 落地后 v6 的 `version deliver` 能跑完，且**不**因此放宽写集预约、
   保护域、事件流任何一条（C9 / C5 / C4）。
6. 若选方案二：`core` 与 `plugins/hw` 合并后**不产生新的 `ambiguous_module`**，
   且设计正文与 `modules` 快照**两处一致**（ADR-063 §3.3）。

---

## 5. 未决项

1. **「层」由谁定**（方案三的前提）：设计里显式声明，还是工具推断？
   工具推断 = 判据不确定（违反 C3）；设计里声明 = 给人加一道新负担。
   ~~**倾向**：显式声明，且缺省「每个模块自成一层」（= 现状），显式声明才放宽。~~
   **→ 2026-12-01 已拍板：工具推断**（见 §2.7）。约束是「推断必须确定性 + 推断依据要暴露」。
   判据设计见 **ADR-151**。
2. **方案二是否值得为它做「删段/改名段」的设计修正能力**：
   若 `design patch` 长期不支持结构性修改，方案二就只能手改正文 ——
   而 ADR-063 §2.3 已记录「手改 JSON / 正文会让 `body`（真源）与 `modules`（缓存快照）不一致」。
   **→ 2026-12-01 核查实证**：`--add-module` 合并 `core` + `plugins/hw` 实测得到
   **49 → 50 个模块段**，原有 49 段全部仍在、仍各自认领文件 → 造出新的 `ambiguous_module`，
   **成环并未消除**。方案二在本轮**已被排除**（人选了方案一 + 方案三）。
3. **真环的现有存量**：切到口径乙之后，nimrtc-v14 里**是否还有其它真环**？
   本次只确认了 `core ↔ plugins` 一条（`cycles` 数组长度 1）；
   其余 48 个模块的跨层边尚未逐一核对。
4. **「追主干」这件事本身要不要管**：v6 是因为 `Merge branch 'main' into version/v6`
   才继承了那条例外的历史。**追主干是版本推进的正常动作**，
   不该因此把主干遗留的分层问题算到版本头上 —— 但现行判据算不出这个区别。
   这条比「环 vs 层」更根本，是否单独立项待定。
5. **（新增）方案一期间真环不再拦**：§2.8 已确认 `cycle: ask` 对所有环一视同仁。
   在 ADR-151 落地之前，nimrtc-v14 的真分层违规**只会被标注、不会被拦**。
   这是「先解封」的已知代价，由 ADR-151 收口。

---

## 5bis. 方案一的落地记录（2026-12-01）

按 §2.6 拍板，方案一**已在 nimrtc-v14 落地**：

```console
$ zelto policy arch add cycle --action ask \
    --basis "nimrtc-v14#stable-type-layer" \
    --guidance "core / plugins / engine 属同一稳定类型层（tools/check_engine_layering.py 的 ALWAYS_ALLOWED）；层内互依不构成架构分层违规，跨层成环仍需处理。"
$ zelto policy validate --update
```

**落地前的实测基线**（`zelto arch check --root .zelto/version-worktrees/v6 --strict --json`）：

| kind | 数量 | 动作 | 是否拦 |
|---|---|---|---|
| `cycle` | 1 | `deny`（缺省） | **是 ← 唯一拦交付的一条** |
| `unmapped_file` | 17 | `deny`（缺省） | 否（ADR-073 §3.2 按设计范围裁剪后不在范围内） |
| `missing_dependency` | 11 | `ask` | 否 |
| `undeclared_dependency` | 1 | `ask` | 否 |

**落地后**：`cycle` 变为 `ask`，`blocked` 从 `true` 变 `false`，
`version deliver v6` 越过架构护栏，进入 build / test 验收步骤。

**锚点变更**（C5，锚点是人的决定）：

| | 值 |
|---|---|
| 旧锚点 | `sha256:e78ac6c585d1fc34c6ae343fd38f002122b2031f8faf0280656da16af3d86170` |
| 新锚点 | `sha256:1aea6e283912c3aab972bea464a6d6e7976300bd960fbac3fa7636379d3ee49d` |

旧锚点**保留在 git 历史里**（nimrtc-v14 `67441cd5` 的父提交中可查），事后说得清
「当时按什么标准拦的」。

**核查中发现的一处偏差**（已记入 §2.8）：本 ADR §2.3 的硬约束
「同层互依 → ask；跨层成环 → 仍 deny」**方案一实现不了** ——
`ArchGuardRule` 只按 `kind` 配，没有「哪一条环」这一维。

---

## 6. 编号说明

现有最新为 ADR-149，本文取 **150**（按 ADR-116「每号只有一个家」，150 未被占用）。
家在 `docs/adr/adr-150-arch-cycle-layer-calibration.md`。

---

## 版本追溯

| 字段 | 值 |
| --- | --- |
| 所属版本号 | v0.7.1 |
| 关联 ADR 编号 | ADR-150 |
| 提交哈希 | `64b1ac8`（提案落盘）/ 方案一落地见下方「落地提交」 |
| 落地提交 | 方案一（nimrtc-v14 侧）：`67441cd5`（`chore(policy): cycle 成环改为 ask`）；zelto 侧：本文转「已决」的提交 |
| 验证方式 | [git 事实逐条复核（`git show <ref>:src/core/src/plugin_registry.cpp` 逐 ref 核对 include、`git log -S` 定位引入提交、`git merge-base --is-ancestor` 核实祖先关系）+ `zelto arch check --root .zelto/version-worktrees/v6 --json` 实测偏离分布（cycles 数组长度 1）+ `zelto version deliver v6` 实测拦截输出 + 方案一落地后复测（`cycle` 转 `ask`、`blocked` 转 `false`、deliver 越过护栏进入 build/test）+ 方案二不可行性实测（`patchDesignBody` 实跑 `--add-module`：模块段 49 → 50，`ambiguous_module` 新增）+ `ArchGuardRule` 只按 `kind` 配的源码复核（`src/core/policy/types.ts:44`、`src/core/arch/guard.ts:73`）+ `node scripts/adr-trace-check.mjs` 通过 + `npm run lint` 通过 + `npm run check:encoding` 通过] |
