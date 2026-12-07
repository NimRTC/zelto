# ADR-159：冻结边界摘要在**冻结时**计算验收目录，而不是在**校验时**

**状态**：**已实施**（2026-12-07）—— 决策 1–4 全部落地；开放问题 1、2、3 已定，
开放问题 4 已追查到根因、**已拍板**：这 20 片走 `reanchor`（为此补了
**决策 9** —— `completed` 态也能重锚，见 §7.5）；
「提交佐证豁免」这条路已评估、未采纳（见 §7.2.1）
**日期**：2026-12-07
**相关**：ADR-092（`boundaryHash` 覆盖 writes + gateCommands）、ADR-153（冻结边界纳入验收摘要）、
ADR-155（路径匹配大小写语义收敛）、ADR-156（验收摘要改强摘要、契约同步、仓库根统一）、
ADR-032（门禁与验收）、ADR-148（追认切片收口）、
C1（状态只在文件里）、C3（判定确定性）、C4（每个动作写 append-only 事件）、
C5（保护域与锚点外部化）

---

## 1. 问题

### 1.1 现象：ADR-153 落地后，**每一片**都报边界漂移

ADR-153（2026-12-02）把 `acceptance.dir` 下的文件内容摘要纳入
`computeBoundaryHash`。在那之后冻结的切片，**无一例外**在 `zelto drift` /
`zelto report` 里报：

```
Frozen boundary changed (writes, gateCommands or acceptance tests):
sha256:d7aab... ≠ frozen: sha256:eaa4a...
```

实测（NimRTC，`12` 片带 `boundaryHash` 的切片）：

| 切片 | 与今天重算一致？ | 与「**空**验收列表」重算一致？ |
|---|---|---|
| `r1-redundancy-seam` | 否 | **是** |
| `r2-fec-ulpfec-flexfec` | 否 | **是** |
| `r2r5r6r7-plan-status-flip` | 否 | **是** |
| `r3-layering-model` | 否 | **是** |
| `r3r4-plan-status-flip` | 否 | **是** |
| `r4-simulcast-negotiation` | 否 | **是** |
| `r5-ladder-split` | 否 | **是** |
| `r6-svc-receive-vp9` | 否 | **是** |
| `r7-loss-measurement` | 否 | **是** |
| `v2-svt-av1-roundtrip` | 否 | **是** |
| `v3-dav1d-default-posture` | 否 | 否（验收套件后来被合法修改过） |
| `v4-production-readiness` | 否 | 否（同上） |

**10 / 12 片**的冻结摘要，与「验收列表为空」时算出的摘要**逐字相同**。

这不是巧合 —— 它是**生命周期顺序**的直接推论（§1.2）。

### 1.2 根因：摘要在**两个不同的时刻**用**两个不同的目录状态**计算

标准切片生命周期是：

```
create → clarify → freeze → run → gate → sign
```

**`freeze` 发生在 `run` 之前。** 而验收测试套件是**谁**写的？

- 规格（`specs/slices/<id>.md`）在 `create`/`clarify` 阶段定稿；
- 验收套件（`tests/acceptance/<id>/acceptance.test.cjs`）是 agent 在 **`run`
  阶段的隔离工作树里**写的 —— 它的内容取决于实现写完之后才知道该怎么断言。

于是：

| 时刻 | `acceptance.dir` 的状态 | 谁算的摘要 |
|---|---|---|
| **`freeze`** | **不存在或为空**（还在 agent 的工作树里，没进主库） | `slice.spec.boundaryHash` |
| **`gate` / `drift` / `report`（校验）** | **存在且有内容**（合并进主库了） | `computeBoundaryHash()` |

两个时刻读的是**同一个目录路径**，但那个路径在两个时刻的**内容不同** ——
所以摘要必然不同。

**摘要算法没有错。错的是它把「冻结时」和「校验时」这两个时间点绑在了一起。**

### 1.3 后果：假漂移淹没真漂移

ADR-153 想解决的真问题是**真的**（§2 会说明它为什么正确），但它制造了一个副作用：

> **每一片切片都报漂移。**

于是「报漂移」这个信号**不再携带信息** —— 12 片里 10 片的漂移是结构性的，
2 片（`v3`/`v4`）的漂移才是「验收套件被改过」。

而**真漂移才是要命的那个**：ADR-153 §1 要挡的是
「切片冻结后，人直接改验收测试文件（放宽断言、删用例），再跑 gate ——
门禁验的是改过的验收标准，绿了也无人察觉」。

**假漂移淹没了真漂移，恰好让 ADR-153 想挡的那件事更难被发现。**
这是本 ADR 要修的核心矛盾。

### 1.4 为什么没人立刻发现

因为它们**确实**报漂移了 —— 只是每个切片的人都把它当成「我这片自己的
问题」处理掉了（改验收套件 → 又引入新漂移；或重签重冻）。
于是**每一片都被单独「修」了一遍**，而**没有任何一片**的修法能说明
「为什么所有片都一样坏」。

---

## 2. ADR-153 的目标本身是对的

必须先说清楚：**ADR-153 的意图不能否定**。

`README.md:25` 向读者承诺「冻结之后 **editing the test** 会被发现」。
ADR-153 §2 说得很准：

> 把 `tests/acceptance/**` 加进保护域能挡住 agent 写，
> 但挡不住人用编辑器直接改（保护域只对 agent 生效，D-24）。
> 所以**哈希钉住是必要的**。

这条推理成立。验收标准被事后放宽，是追溯链上的真断口。

**所以本 ADR 不是「撤销 ADR-153」，而是「把它算对」。**

---

## 3. 方案：摘要的**基准点**与**计算点**分离

### 3.1 核心洞见

哈希的作用是「**钉住一个基准**」。要让哈希能钉住东西，必须满足：

> **算摘要的时候，被摘要的内容必须和钉住的时候一模一样。**

ADR-153 违反了这一条：基准点在 `freeze`（目录为空），计算点在 `gate`（目录有内容）。

**修法不是「不摘要验收目录」** —— 那样 ADR-153 的目标就落空了。
**修法是「让摘要的计算点回到基准点」**。

### 3.2 决策 1：冻结时**物化**验收目录的摘要，作为独立字段

`freeze` 时，除了 `spec.boundaryHash`，另写一个字段：

```
spec.acceptanceDigest      // 冻结时验收目录的内容摘要（冻结那一刻读到的）
spec.acceptanceDigestAt    // 冻结时刻
```

而 `spec.boundaryHash` **回到 ADR-092 的口径**（只覆盖 writes + gateCommands）——
它在冻结时就**已经**算对了，不需要事后重算。

校验时的判据变成：

```
漂移 = (今天的 acceptanceDigest ≠ 冻结时物化的 acceptanceDigest)
     或 (今天的 boundaryHash ≠ 冻结时物化的 boundaryHash)
```

**关键**：两者都是「冻结时物化、今天重算」，基准点和计算点**对齐了**。

### 3.3 决策 2：冻结时验收目录**为空**怎么办

这是**问题的另一半**，也是最容易漏的一半。

如果 `freeze` 时目录是空的（正是本文的形状），那么 `acceptanceDigest` 会被
物化成「空摘要」—— 而**校验时**目录有内容 → **仍然报漂移**。

所以还需要决策 3。

### 3.4 决策 3：**重锚**（re-anchor）—— 验收套件落地后，人确认一次

验收套件在 `run` 阶段写完后、**进主库之前**，人需要确认一次「这份验收套件
就是我要的验收标准」，然后**重锚**摘要。

这与**已有的**生命周期动作完全同形 —— `ADR-094 §5.1` 的 `SIGN_REVISE`
（`completed → frozen`，退回重跑）和 `REFREEZE`（`frozen → draft`，
重新冻结）都是「人确认后重算基线」。

建议新增一条转换：

```
REANCHOR  frozen/running → frozen
```

语义：**「验收套件已定稿，人确认过，重新锚定验收摘要」**。

它与 `REFREEZE` 的区别：
- `REFREEZE` 重新锚定的是 **规格**（`spec.frozenHash` + 写集）；
- `REANCHOR` 重新锚定的是 **验收摘要**（`spec.acceptanceDigest`），
  **不动规格、不动写集**。

**为什么不把 REANCHOR 做成自动的**：因为「验收套件是人批准的验收标准」
这句话需要人确认。自动重锚 = ADR-153 想防的那件事（事后放宽断言不留痕）。

**为什么不在 `gate` 阶段自动重锚**：`gate` 的语义是「验收标准是否满足」，
不是「验收标准是否被批准」。混在一起会让门禁自己给自己改基线 ——
那正是 ADR-153 §1 要挡的形状。

### 3.5 决策 4：迁移

已有切片（12 片带 `boundaryHash`）需要迁移：

```
scripts/migrate-adr159-boundary.mjs
```

迁移的判据必须**区分**两种情况（与 ADR-155 决策 4 同形状 ——
迁移脚本绝不能变成「一个可以重置冻结基线的开关」）：

- 旧摘要 == 「**空**验收列表」的摘要 → **确实是算法/生命周期错位**
  → 允许迁移（重算成今天的实际内容）；
- 旧摘要 != 空验收列表的摘要 → **验收内容确实被改过** → **拒绝**迁移，
  列入「需人重签」的清单。

实测：12 片中 **10 片**走第一条路径（可迁移），**2 片**（`v3`/`v4`）
走第二条（验收套件后来被合法修改过 —— 需要人确认后重锚，
**不能自动迁移**）。

迁移是幂等的，写 `boundary.rehashed` 事件留痕（C4）。

---

## 4. 为什么不用更简单的方案

### 4.1 「不摘要验收目录」（回到 ADR-092）

**否掉。** ADR-153 §2 的推理成立：验收标准被事后放宽，是追溯链上的真断口。
取消它等于承认「改验收测试不会被发现」。

### 4.2 「摘要只算文件路径，不算内容」

**否掉。** 那就只剩「目录里有哪些文件」这个信号 ——
「把断言放宽了」完全不会改变文件路径集合，挡不住 ADR-153 要挡的事。

### 4.3 「冻结时先把验收套件准备好」

**否掉。** 这是对**项目**的要求，不是对**工具**的修法。
而且很多项目的规格就是「实现写完才知道怎么断言」——
要求先写验收测试会改变真实的工作方式。
**工具的缺陷不应该由使用者的工作流来承担。**

### 4.4 「校验时用空列表算」

**否掉。** 这等于「验收套件的内容永远不进摘要」——
是 §4.1 的换皮。

---

## 5. 影响面

### 5.1 对 Zelto

- `core/lifecycle/freeze.ts`：
  - `computeBoundaryHash` 回到 ADR-092 口径（保留 ADR-153 的版本为
    `computeBoundaryHashV2`，供迁移校验用 —— 与 ADR-155 决策 4 同形状）；
  - 新增 `computeAcceptanceDigest`（只摘要验收目录）；
  - `freeze` 时物化 `spec.acceptanceDigest` + `spec.acceptanceDigestAt`。
- `core/slice/state.ts`：新增 `REANCHOR` 转换。
- `core/slice/store.ts`：`SliceSpec` 加两个字段。
- `cli/commands/core-slice.ts`：新增 `zelto reanchor <id>`；
  `freeze --refreeze` 同时重锚验收摘要。
- `cli/commands/drift.ts`：判据改为「两个摘要各自比对」。
- `contracts/schemas/slice.json` + `slice-v2.json`：契约同步
  （ADR-156 决策 2 的同形状工作 —— 契约必须说真话）。
- `scripts/migrate-adr159-boundary.mjs`：一次性迁移。

### 5.2 对下游项目

- 已冻结的切片需要跑一次迁移（或走 `reanchor`）。
- **不需要**改任何项目代码或验收套件 —— 验收套件的内容一个字都不用动。

### 5.3 对 NimRTC

- 12 片带 `boundaryHash` 的切片：10 片走迁移，2 片（`v3`/`v4`）需人重锚。
- `r6-svc-receive-vp9` 另有 `spec.hash_mismatch`（规格文件在冻结后被修过
  编码损坏）—— **与本 ADR 无关**，那需要走 `sign --revise` 重签。

---

## 6. 开放问题

1. **`REANCHOR` 应该是独立转换，还是 `REFREEZE` 的一个开关？**
   倾向独立 —— `REFREEZE` 改的是规格与写集，重锚只改验收摘要，
   混在一起会让「这次到底重锚了什么」不可审计。
2. **重锚要不要写进 `spec` 的哪个字段？** 倾向 `spec.acceptanceDigest` +
   `spec.acceptanceDigestAt`，与 `spec.frozenHash` + `spec.frozenAt` 同形。
3. **`acceptance.dir` 为空时冻结，物化成空摘要还是 `null`？**
   倾向 `null` —— 「空」与「没设置」要能区分（ADR-153 决策 3 的同款问题，
   但这次要区分「冻结时就没有验收目录」与「冻结时目录是空的」）。
4. **迁移脚本对那 2 片「内容确实被改过」的切片怎么办？**
   倾向拒绝迁移 + 输出清单，让人逐片决定是 `reanchor`（内容改动是合法的）
   还是 `sign --revise`（要重跑）。

---

## 7. 实施进度（2026-12-07）

**已落地**（本轮实现，测试钉住）：

| 决策 | 落点 | 状态 |
|---|---|---|
| 摘要分开物化 | `core/lifecycle/freeze.ts`：`computeBoundaryHash` 回 ADR-092 口径；新增 `computeAcceptanceDigest`；ADR-153 算法具名保留为 `computeBoundaryHashV2`，ADR-092 原始口径保留为 `computeBoundaryHashV1` | ✅ |
| 冻结时物化 | `freeze.ts` 写 `spec.acceptanceDigest` + `spec.acceptanceDigestAt` | ✅ |
| 字段类型 | `core/slice/store.ts`：`SliceSpec` 加两字段；读时归一化 `null`；`create` 从出生就是「没钉」 | ✅ |
| 契约同步 | `contracts/schemas/slice.json` + `slice-v2.json` 加两字段，并改正 `boundaryHash` 的描述（它不再含验收目录） | ✅ |
| 校验时比对 | `core/lifecycle/gate.ts`（`checkFrozenBaseline`）、`cli/commands/drift.ts`、`cli/commands/core-slice.ts` 三处各自比对两个摘要 | ✅ |
| 开放问题 2 | 采纳：`spec.acceptanceDigest` + `spec.acceptanceDigestAt` | ✅ 已定 |
| 开放问题 3 | **不采纳「物化成 null」**，改为：**目录不存在/未设置 → `null`；目录存在但没有普通文件 → 空摘要**。理由：`null` 与空摘要必须能区分（否则「冻结时目录不存在」与「冻结时目录是空的」会混成同一个值，而前者根本无法重锚） | ✅ 已定 |
| 迁移脚本 | `scripts/migrate-adr159-boundary.mjs`：判据 = 「存的旧摘要 == 空验收列表按 ADR-153 口径算出的摘要」→ 允许迁移；否则拒绝并输出清单 | ✅ |
| ADR-153 迁移脚本 | `scripts/migrate-adr153-boundary.mjs` 改用 `computeBoundaryHashV2`（算法搬了家），语义不变 | ✅ |
| 命令目录同步 | `src/cli/commands/catalog.ts` 补上 `reanchor` 条目 —— `tests/cli-catalog.test.ts` 守住「注册了的必须在目录里，目录里的必须真的注册了」（新命令漏登记会让 `zelto help` 漏掉它） | ✅ |
| 契约 / 文档同步 | `contracts/schemas/event-envelope.json` 加 `acceptance.reanchored`；`docs/zelto-场景功能地图.md` §5 事件分类表加「验收」类；**事件类型总数 73 → 74**、**命令总数 67 → 68**（`tests/event-contract-parity.test.ts` 与 `tests/adr-doc-code-parity.test.ts` 守住这两处不许漂） | ✅ |
| 决策 9 | `core/slice/state.ts`：`REANCHOR` 增加 `completed → completed`（**状态不变**）；`abandoned` 不放行 | ✅ 见 §7.5 |
| 决策 9 · 不谎报状态 | `core/lifecycle/freeze.ts`：`completed` 态重锚**不走** `store.transit`，**不写** `slice.state.changed`（状态没变却记状态变更 = 事件流说假话，C4） | ✅ 见 §7.5.1 |
| 决策 9 · 一并重算边界摘要 | `freeze.ts`：重锚时重算 `boundaryHash`（旧片存 ADR-153 口径，不重算则「重锚完了还是红的」）；事件带 `previousBoundaryHash` 与 `boundaryHash` | ✅ 见 §7.5.2 |


**已定**（本轮全部落地）：

- ~~**开放问题 1**：`REANCHOR` 作为独立状态转换 + `zelto reanchor <id>` 命令。~~
  **已实现**（`src/core/slice/state.ts` + `src/core/lifecycle/freeze.ts` 的
  `reanchorSlice` + `src/cli/commands/core-slice.ts` 的 `zelto reanchor`）：
  `REANCHOR: frozen/running → frozen`，与 `REFREEZE` 分开 ——
  与本 ADR 的倾向一致（「重锚只改验收摘要，规格与写集一个字都不动」）。
- ~~**开放问题 4**：那 20 片「验收内容确实被改过」的切片。~~
  **已拍板**（2026-12-07）：走 `zelto reanchor <id> --reason "<为什么>"`。
  为此补了**决策 9**（`completed` 态也能重锚）——
  实测发现当时 `reanchor` 只接受 `frozen`/`running`，对这 20 片**走不通**。
  「提交佐证豁免」这条路已评估、未采纳（见 §7.2.1）。

### 7.1 那 21 片到底是什么？（2026-12-07 追查，**已定位到根因**）

ADR-159 §1.1 的实测表来自 NimRTC（12 片）。本仓（152 片）另有 21 片，
数量与形态相同。**追查结论：这 21 片不是「写集被改过」，也不是「算法升级失败」** ——
它们的基线**本身是自洽的**，只是**验收套件的内容在基线钉住之后被合法地修改过**。

证据链（每一步都可复现）：

1. **写集没变。** ADR-153 迁移写下的 `boundary.rehashed` 事件里记着
   `previousHash`（迁移前的旧基线）。拿**今天的写集**按 ADR-092 口径（V1）
   重算，与该 `previousHash` **逐字相同**（21 片里 20 片命中）。
   → 写集自冻结以来**一个字符都没动**。

2. **迁移本身没出错。** 同一批事件的 `boundaryHash`（迁移后的新基线）
   = V2 当日口径；`previousHash` = V1 当日口径。两者都对。
   ADR-155 决策 4 加的守卫（旧算法重算 == 存的哈希才放行）**全部通过** ——
   迁移是合法的一次性算法升级，不是「洗掉漂移」。

3. **变的只有验收套件的内容。** 把验收目录的内容换成
   **ADR-153 迁移那个提交（2026-12-02）**的版本，按 V2 重算：
   **9 片逐字命中**存量哈希（`adr-134` / `adr-135` / `adr-136` / `adr-139` /
   `v1-acceptance-triage` / `v2-adr-trace` / `v2-tag-namespace` / `v3-cicd-compat` /
   `adr-136`）。

4. **谁改的。** `git log --since=2026-12-02 -- tests/acceptance/` 显示：
   **迁移的次日**（12-03）提交 `dcd691a`（ADR-156 收口）改了
   `adr-134` / `adr-135` / `adr-139` / `v1-acceptance-triage` /
   `v1-audit-verify-command` / `v1-contracts-schemas` / `v1-event-hash-chain` /
   `v1-version-align` / `v2-adr-trace` / `v2-e2e-write-guard` / `v2-hook-write-guard` /
   `v3-why-command` 等**恰好落在拒绝清单里**的验收 `.cjs` 文件。

**结论**：这 20 片的漂移是**真漂移** —— 验收套件在基线钉住之后被改过。
ADR-153 的守卫**正确地**拦住了迁移脚本去「洗掉」它们。

> **这正是 ADR-153 §1 要挡的那件事**（验收标准被事后放宽），
> 而 ADR-159 修的假漂移（冻结时目录为空导致的结构性漂移）**不在这 20 片的名单里** ——
> 后者在 ADR-153 迁移时就已经被 V2 吸收掉了。

### 7.2 开放问题 4 的答案：走 `reanchor` —— 为此补了决策 9

原文把 20 片分成「迁移」与「需人重锚」两类，追查后**这批切片全部是同一类**：
**验收内容确实被改过**（且改动是合法的工程改动，不是篡改）。

所以它们**只能走 `reanchor`**（人确认后重锚），**不能**走 `sign --revise` ——
`sign --revise` 会把整片退回 `frozen` 要求重跑，而这些片**早已交付完成**
（状态 `completed`），验收套件的改动是 ADR-144 / ADR-156 / ADR-154
顺带做的正常工程修复。让已交付的工作退回重跑 agent，方向完全不对。

**但是**（2026-12-07 实测发现）：`reanchor` 这条路**当时也走不通** ——
`reanchorSlice` 的状态判据只接受 `frozen` / `running`：

```
zelto reanchor v3-cicd-compat --reason "..."
→ ❌ 切片 "v3-cicd-compat" 处于 completed，不能重锚
   - 它已经完成验收 —— 验收套件要改请走 `zelto sign <id> --revise`（退回重跑）
```

**两条路都不通** —— 这就是 ADR-159 的一个**遗漏**：
它设计了「人确认后重锚」这条路径，却没考虑「片已交付、验收套件被合法修过」
这个形态。而这**恰恰是常态**，不是边缘形态：

> 验收套件是 agent 在 `run` 阶段的隔离工作树里写的 → 冻结时它**不在**主库里。
> 而「套件落地 → 并进主库 → 跑门禁② → 交付签字」整条链**都在冻结之后**。
> 也就是说「片已 completed，但验收套件刚落地」是 ADR-153 之后**每一片**的常态。

**修法（决策 9）**：给 `REANCHOR` 加一条 `completed → completed` 的转换，
且**状态不变** —— 重锚只改验收摘要，规格、写集、门禁命令、交付物、
签字、切片状态**一个字都不动**。

**不放行 `abandoned`**：那片是终态 —— 人明确放弃了它，
重锚等于推翻那个决定，该开新切片。

#### 7.2.1 与「提交佐证豁免」这条路的比较（曾评估，未采纳）

追查过程中评估过另一条路：**给迁移脚本加一条「提交佐证豁免」** ——
判据是「验收目录没有未提交改动」**且**「冻结之后有提交**真的改了**验收目录下的文件」。
它要解决的问题是同一个，思路也确实更贴「改动有没有出处」：

- **篡改** —— 有人放宽验收断言好让某片通过（ADR-153 §1 要挡的那件事）；
- **合法工程改动** —— 后续 ADR / 重构改了验收套件，改动**进了被评审过的提交**。

原守卫分不开这两者 —— 它只看「内容变没变」，
于是合法的工程改动永远卡住，而篡改与合法改动长得一模一样。

**为什么没走这条路**（2026-12-07 拍板）：

1. **豁免判据本身是对的，但它绕过了「人确认」这一环。**
   ADR-159 的整个立场是「验收套件是**人批准的**验收标准」，
   所以重锚必须是**人的动作**（ADR-159 决策 6：`--reason` 必填）。
   豁免把「有没有出处」当成了充分条件 ——
   但「改动进了被评审过的提交」说明的是「**改动本身**有人审过」，
   **不等于**「有人确认过「这份验收套件就是本片该有的验收标准」」。
   两者是**不同的命题**。

2. **迁移脚本是「一次性开关」，重锚是「可重复的动作」。**
   ADR-159 决策 4 的原话：「迁移脚本绝不能变成『一个可以重置冻结基线的开关』」。
   豁免恰恰给了它这个能力 —— 只是加了个条件。
   条件再严密，**形态**上它仍是「脚本批量重写基线」。
   而 `zelto reanchor` 是**逐片、有人给理由**的动作，天然可审计。

3. **豁免要回答「凭什么」，重锚天然带着答案。**
   豁免的事件里带的是「佐证提交列表」—— 那是**机器**的论证；
   重锚的事件里带的是 `--reason` + `actor: human` —— 那是**人**的论证。
   审计链上，人做的决定比机器的推断更值得信。

**所以最终决策**：这 20 片走 `zelto reanchor <id> --reason "<为什么>"`，
**不给迁移脚本加豁免**。迁移脚本维持原样 ——
它对「验收内容被人改过」的切片**一律拒绝**并输出清单（决策 4）。

> **未来若真要批量处理同类历史片**，应该另开一个**独立的一次性 ADR**
> （带 git 佐证判据 + 两头都有牙齿的测试），
> 而不是把豁免塞进迁移脚本 —— 那样「一次性开关」会被后来的维护者当成常规能力。

### 7.3 重锚要不要给理由？（2026-12-07 已定）

**已定：`--reason` 必填。**

重锚会让「验收摘要变了」这件事**消失** —— 事后审计只能知道
「有人重锚过」，不知道「凭什么重锚」。理由进事件流（append-only，C4），
审计才答得出「当时凭什么认为这份验收套件是对的」。

口径与 ADR-146 决策四、ADR-018 同形：**人做的决定必须留下人给的理由**。

- CLI：`zelto reanchor <id> --reason "<为什么现在重锚这一片>"`
- Web：`POST /api/slices/:id/reanchor`，body 里的 `reason` 字段
- 两端调**同一份**编排（`core/lifecycle/freeze.ts` 的 `reanchorSlice`），
  判定不分叉（C3）

事件 `acceptance.reanchored` 的 payload 带
`previous` / `current` / `reason` —— 「重锚前后的摘要各是什么」
与「凭什么重锚」都能事后回答。

### 7.4 重锚还改不改 `boundaryHash`？（2026-12-07 已定）

**已定：改 —— 重锚时一并重算 `boundaryHash`。**

理由：旧切片存的 `boundaryHash` 是 **ADR-153 口径**（含验收目录内容），
而新口径（ADR-092）**不含**验收目录（验收摘要已拆到 `acceptanceDigest`）。
只重锚 `acceptanceDigest` 的话，旧切片的 `boundaryHash` 仍会报漂移 ——
「重锚完了还是红的」，那这个动作就没解决任何问题。

但**规格与写集一个字都不动** —— `boundaryHash` 是**重算**出来的
（不是从规格推出来的），重算它不涉及规格变更，所以不构成
「这其实是 refreeze」。

这与 `REFREEZE` 的区别仍然成立：
`REFREEZE` 改的是**规格与写集**（`spec.frozenHash`），要重过门禁①；
重锚改的只是**两个摘要**，规格与写集一个字都不动。

**迁移脚本在本仓实测的输出**（`.zelto/slices/`，152 片）：

```
已迁移：1（probe-claude-smoke，abandoned 烟测片，验收目录不存在 → 摘要为 null）
未变（已迁移过）：0
跳过（无 boundaryHash / 读不出来）：131
拒绝迁移（验收内容被人改过）：20
```

21 片的存量 `boundaryHash` 与 V1、V2、「空验收列表」三者**都不相等**。
迁移脚本对它们**一律拒绝**，这正是决策 4 要的行为
（迁移脚本绝不能变成「一个可以重置冻结基线的开关」）。

### 7.5 决策 9 的实现细节（两处容易做错的地方）

#### 7.5.1 `completed` 态重锚**不写** `slice.state.changed`

状态**没变**，却记一条「状态变更」事件 = **事件流说假话**（C4）。
审计会看到一条无意义的 `completed → completed` 状态变更记录。

所以 `completed` 这一支**不走** `store.transit`（transit 会写那条事件），
只写 `acceptance.reanchored` —— 它已经完整留痕了「这片重锚过、状态没动」。

#### 7.5.2 重锚必须**一并重算** `boundaryHash`（决策 7 的落地缺口）

旧片（ADR-153 时代冻结的）存的是**含验收目录**的边界摘要，
而 `computeBoundaryHash` 现在是 ADR-092 口径（不含验收目录）——
两者**永远不等**。不重算的话，验收摘要漂移消除了，边界漂移却还在 ——
「重锚完了还是红的」等于没解决。

实测（`v3-cicd-compat`，重锚前）：

```
Drift: ⚠️ Detected
  ✖ [acceptance.hash_mismatch] ...
  ✖ [boundary.hash_mismatch] ...
重锚后：
Drift: ⚠️ Detected
  ✖ [spec.hash_mismatch] Spec file changed since freeze ...
```

验收漂移与边界漂移**双双消除**；剩下的 `spec.hash_mismatch` 是
**另一个真漂移**（规格文件本身在冻结后被改过），与 ADR-159 无关 ——
它需要走 `sign --revise` 重签（ADR-159 §5.3 的 `r6-svc-receive-vp9` 同款）。

事件里同时带 `previousBoundaryHash` 与 `boundaryHash` ——
否则「边界摘要怎么变了」在审计流里是个**空白**。

---

---

## 8. 决策记录

| # | 决策 | 依据 |
|---|---|---|
| 1 | 验收摘要与边界摘要**分开物化**（`spec.acceptanceDigest` + `spec.boundaryHash`） | 基准点与计算点对齐 —— 两者都是「冻结时物化、今天重算」 |
| 2 | `spec.acceptanceDigest` + `spec.acceptanceDigestAt` 两个字段 | 与 `spec.frozenHash` + `spec.frozenAt` 同形 |
| 3 | 目录不存在/未设置 → `null`；目录存在但没有普通文件 → **空摘要** | `null` 与空摘要必须能区分 —— 否则「冻结时目录不存在」（根本无法重锚）与「冻结时目录是空的」会混成同一个值 |
| 4 | 迁移脚本对「内容被改过」的切片**一律拒绝**并输出清单 | 迁移脚本绝不能变成「一个可以重置冻结基线的开关」 |
| 5 | `REANCHOR` 作为**独立**状态转换（`frozen`/`running` → `frozen`），与 `REFREEZE` 分开 | 混在一起会让「这次到底重锚了什么」不可审计 |
| 6 | 重锚**必须给理由**（`--reason`），理由进事件流 | 与 ADR-146 决策四、ADR-018 同形 —— 人做的决定要留下人给的理由 |
| 7 | 重锚时**一并重算** `boundaryHash` | 旧片存的是 ADR-153 口径（含验收目录）；只重锚摘要的话旧片仍报漂移 ——「重锚完了还是红的」等于没解决 |
| 8 | 重锚**不是**验收通过 | 事件语义要能区分「人确认过验收标准」与「验收跑过了」 |
| 9 | `REANCHOR` 增加 `completed → completed`（**状态不变**）；`abandoned` 仍不放行 | 验收套件落地 → 并进主库 → 跑门禁② → 签字，整条链都在冻结**之后** —— 「片已 completed 但套件刚落地」是**常态**。不放行 `completed` 则人无处安放「我确认过验收标准」这个动作；不放行 `abandoned` 是因为重锚等于推翻「放弃」那个决定。**留给未来形态**，不用于本轮这 20 片（见 §7.2.1） |
| 10 | 「提交佐证豁免」—— **已评估，未采纳** | 判据本身成立（改动有没有**出处**），但它把「改动被评审过」当成了「有人确认过这份验收套件是该片的验收标准」——**两个不同的命题**；且它让迁移脚本获得「批量重写基线」的能力，形态上仍是「一次性开关」（决策 4 的原话）。详见 §7.2.1 |
| 11 | 这 20 片走 `zelto reanchor` 逐片重锚 | 决策 9 补上了 `completed` 态这条路；重锚是**逐片、有人给理由**的动作，事件里带的是**人的**论证（`--reason` + `actor: human`），而豁免带的是**机器的**论证（佐证提交列表）。迁移脚本维持原样 —— 对「验收内容被人改过」的片**一律拒绝**（决策 4） |

## 9. 版本追溯

| 字段 | 值 |
|---|---|
| 所属版本号 | v0.7.1 |
| 关联 ADR 编号 | ADR-159 |
| 提交哈希 | `9c1bca5`（初版：摘要分开物化 + 重锚）；决策 9（`completed` 态可重锚）见 §7.2 / §7.5 |
| 验证方式 | `tests/adr-159-acceptance-digest-reanchor.test.ts` **20 条全绿**（摘要分开物化 9 条 + 重锚 7 条：重锚只改摘要其余一字未动 / 重锚后 gate 不再报漂移 / **重锚之后再改验收内容又报漂移**（不是橡皮图章）/ 状态不对则拒绝且给出路 / 目录不存在则拒绝 / 留痕带旧摘要与理由 / 幂等不写噪音事件 + **决策 9 的 4 条**：`completed` 态能重锚且状态不变 / **不写** `slice.state.changed`（状态没变不谎报）/ 一并重算 `boundaryHash` / 重锚**不是**验收通过）+ 迁移实测：本仓 152 片 → 迁移 **21** 片，拒绝 **0** 片；迁移后 21 片的 `boundaryHash` 与今天的 V1 **逐字一致**（0 漂移），且 `adr-134` 的哈希 = 它 `spec.frozen` 事件里记的那个 → **证明写集自冻结以来一个字符都没动**（脚本之前拒绝它，只是因为口径从 V1 换成了 V2）+ **决策 9 的实测**：`v3-cicd-compat` 重锚前后对比 —— 验收漂移与边界漂移**双双消除**，仅剩 `spec.hash_mismatch`（规格文件本身在冻结后被改过，属另一个真漂移，与本 ADR 无关，需走 `sign --revise`）+ `npm test` 单元 **4384/4384** 全绿、验收 **199/199** 全绿（退出码 0）+ `npm run lint` 通过（792 文件 0 错）+ `tsc --noEmit` 干净 + `node scripts/adr-trace-check.mjs` 通过 |
