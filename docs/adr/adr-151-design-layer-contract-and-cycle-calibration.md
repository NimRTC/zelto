# ADR-151：设计契约引入「层」—— 让架构护栏分得清**层内互依**与**跨层真成环**

**状态**：已落地（2026-12-01）—— 人拍板采纳本文（ADR-150 §2.7 的方案三），代码已按本文实现
**日期**：2026-12-01
**作者**：系统架构
**关联约束**：C1、C2、C3、C4、C5、C7
**关联文档**：`docs/adr/adr-150-arch-cycle-layer-calibration.md`（本 ADR 是它的后继）、
`docs/adr/adr-152-layer-inference-cycle-criterion.md`（**备选方案**：「层由工具推断」—— 未采纳，留档）、
`docs/adr-027-arch-guard-policy.md`（护栏按 `policy.yaml` 的 `arch:` 段定级）、
`docs/adr-048-arch-guard-baseline-design.md`（护栏须对着覆盖全仓的基线设计判）、
`docs/adr/adr-063-deterministic-design-patch.md`（设计的确定性修正）、
`docs/adr/adr-066-test-dependencies-are-not-architecture.md`（测试引用不是架构耦合）、
`docs/adr/adr-073-unmapped-test-files-and-version-integration.md`（偏离按设计范围裁剪）、
`docs/adr/adr-116-adr-single-home-and-no-drift.md`（ADR 每号只有一个家）、
`docs/adr/adr-138-tooling-scripts-are-not-architecture.md`（工具脚本不构成架构耦合）

---

## 1. 摘要

ADR-150 拍板走**方案三**：在 zelto 侧引入「层」概念，根治「层内互依被当成架构成环」。

本 ADR 把那个决策落成**可实施的设计**：设计契约怎么加「层」、加在哪、
解析层怎么认、护栏的环判据怎么改、以及**默认行为不变**这件事怎么保证。

核心一句话：

> **「环」不是图上成环，是「跨层成环」。同一层内的互依不是架构违规。**
> 「层」是**设计显式声明**的（不是工具推断的），缺省「每个模块自成一层」= 今天的行为。

这是**契约变更**（`DesignModule` 加字段 + 设计正文模板加字段 + 环判据换口径），
按 `AGENTS.md`「需要改 schema → 停下来写 ADR 提案」，本文件即是那份提案。

---

## 2. 为什么是「层」，以及「层」必须是人声明的

### 2.1 判据的两种口径

| 口径 | 判据 | 后果 |
|---|---|---|
| **口径甲（现状）** | 模块图上有环就是环 | `core ↔ plugins` 这种**同层互依**被 deny，真环也被淹没在噪声里 |
| **口径乙（本 ADR）** | 只有**跨层**的环才是环 | 同层互依不算环（可标注）；跨层成环仍然 deny |

ADR-150 决策三已定：**任何方案落地后，「层内互依」与「真分层违规」必须能被区分、分别可见。**
只改成「一律 ask」等于把门拆了 —— 那是 ADR-150 明确否掉的。

### 2.2 「层」由**设计显式声明**（缺省自成一层）

**决策**：人于 2026-12-01 拍板 —— 「层」由**设计作者显式声明**。

代价是写设计时多一道负担，换来的是「判据可判定、结论可复现、跨项目口径统一」。

**缺省语义**：模块没声明层 → **它自己自成一层** → 今天的判据一字不变。
这条是本 ADR 的安全阀：**所有存量设计、所有没写层的老项目，行为完全不变。**

#### 2.2.1 关于「工具推断」这条备选路（ADR-152 留档）

> ⚠️ **更正**：本节早期版本断言「工具推断 = 违反 C3」。**核查后这个断言是错的**，
> 特此更正 —— 错误断言留在 ADR 里会误导后来的读者。

工具推断并不必然违反 C3。**C3 要求的是「判定确定性」，不是「不许推断」。**
实测（nimrtc-v14 v6，49 模块 / 149 跨模块边）：

| 判据 | 性质 | 结果 |
|---|---|---|
| 扇入扇出结构：`isBase(m) := fanIn(m) >= 2*(fanOut(m)+1)` | **纯函数**，只依赖 `report.actualDeps`，无随机 / 无时间 / 无环境 | 同输入两次跑结论**一致**（已实测） |
| 同一判据在 v6 上的分组 | `core`(in=48/out=1) / `plugins/hw`(in=36/out=2) / `video_frame`(in=14/out=1) → **三个都是基础层** | 与 §3.1 的 SCC 实测**完全吻合** |
| 反例自检 | `engine`(in=2/out=14) → **不是**基础层 | 若 `engine ↔ core` 成环 → 判为**跨层真环**，仍拦 |

所以推断**可以**做到确定性，代价是**必须把推断依据暴露出来**（人能复核「为什么这两个算一层」），
以及**阈值 `K` 是拍的**（换项目可能需要调）。

**为什么最终还是选了显式声明**：推断的阈值是一个**没有理论依据的人工旋钮**，
而显式声明把判断**交给人**、且**判断错了是可查可改的**（改一行设计正文）。
对「人 + 一组 agent」的驾驶舱来说，**判据出错时的可追责性**比「判据自动化程度」更要紧。

这条备选路连同它的完整论证留档在 **ADR-152**（`docs/adr/adr-152-layer-inference-cycle-criterion.md`），
包括判据的四个已知弱点（阈值无依据 / 是否按文件数加权 / 层粒度 / 数据源）。

### 2.3 「层」不是「模块的层级树」，是**平铺的分组名**

不引入层与层之间的顺序关系（不引入「层 1 只能依赖层 2」这种有序层级）。
理由：

- 有序层级会要求「层」有全序，而真实项目的「稳定类型层」是**平铺的一组**
  （nimrtc 的 `core` / `plugins` / `engine` 互相 include 就是平铺的）；
- 有序层级会把判据从「成环」变成「越级」，那是**另一个问题**（更严格、更多假阳性），
  不该和本问题捆在一起；
- 本 ADR 只解决**「同层互依 vs 跨层真成环」**这一个判据。

所以「层」的实现形态是：**模块 → 层名（一个字符串）**。两个模块层名相同 = 同层。

---

## 3. 事实基础（全部实测，不是推断）

### 3.1 事实一：v6 的互依组是**三个**模块，不是一个

ADR-150 §1.1 记的是「`core ↔ plugins` 这一条环」。实测**强连通分量**（Tarjan，
输入是 zelto 自己 `arch check` 输出的 149 条跨模块边）：

```
跨模块边总数: 149
SCC 分量数: 47
=== 互相依赖的模块组（SCC 大小 > 1）===
  大小 3:
    - 插件层 (plugins/hw)
    - 核心基础层 (core)
    - 视频帧类型 (video_frame)
=== 自环 ===
  （无）
```

组内恰有 4 条边：

| 方向 | 生产代码里的 `#include` 条数 |
|---|---|
| `plugins → core` | **48** |
| `plugins → video_frame` | **2** |
| `video_frame → core` | **6** |
| `core → plugins` | **1** |

**这四条边全部是生产代码里的**（测试文件已剔除，ADR-066 的口径）。

> **这一条修正了 ADR-150 的记录**：真要按「层」解围，`video_frame` 必须与
> `core` / `plugins` 同层 —— 只把 `core` 与 `plugins` 放同一层**不够**，
> 剩下的 `plugins → video_frame → core → plugins` 仍然是跨层真环。

### 3.2 事实二：`core → plugins` 只有 1 处，且有正当理由

```
core → plugins  生产 1 处   e.g. core/src/plugin_registry.cpp
```

即 ADR-150 §1.2 记的那条 `#include <nimrtc/plugins/video_codec.hpp>`（PR #181）。
文件注释写明「`dynamic_cast` 是诚实的测试」—— registry 头只前置声明，
拆开的 codec 工厂类型需要完整类型。

对照反向：`plugins → core` **48** 处。**48 对 1。**

### 3.3 事实三：项目自己的权威分层工具**已经把这三者算作同一层**

nimrtc-v14 的 CI 强制跑 `tools/check_engine_layering.py`，其规则是：

```python
# The header prefixes that are always allowed: the stable type layer, the
# plugin seams, and the engine's own public headers.
ALWAYS_ALLOWED = frozenset({"core", "plugins", "engine"})
```

即 **`core` / `plugins` / `engine` 是同一个「稳定类型层」，三者互相 include 是设计允许的。**

**这一条是本 ADR 最强的支撑**：项目侧已经用代码（且 CI 强制）表达了「这三者同层」，
zelto 侧只是**还没有能读这个事实的地方**。引入「层」就是给这个事实一个落点。

### 3.4 事实四：`video_frame` 的位置有明确依据

`video_frame` 是 `src/modules/video_frame/` —— 目录上是 `modules/`（具体实现），
但它的**依赖方向**是 `video_frame → core`（6 处）、被 `plugins → video_frame`（2 处），
且 `engine → video_frame`（5 处）。

它与 `core` / `plugins` 的关系和 `engine → plugins` / `engine → core` 完全同型：
**都是「稳定类型 / seam 被具体实现引用」**。把它与 `core` / `plugins` 同层，
与 nimrtc 自己的 `ALWAYS_ALLOWED` 语义一致（`video_frame` 的类型被 plugin seam 引用，
是 seam 的本职）。

### 3.5 事实五：除这一个 SCC 外，**其余 46 个 SCC 全是单点**

「跨模块边 149 条、47 个 SCC、只有 1 个 SCC 大小 > 1、无自环」——
**在这个项目上，「层」判据只需要处理这一个组**。没有第二个互依组需要豁免。

这同时也说明：本 ADR 不是「为了让 v6 通过」而专门开的口子 ——
它对整个图生效，而图上只存在这一处互依。

### 3.6 事实六：其余偏离不受影响

ADR-150 §1.7 已实测 v6 的偏离分布：`cycle` 是**唯一**拦交付的一类
（`unmapped_file` 17 处经 ADR-073 §3.2 按设计范围裁剪后不在范围内；
`missing_dependency` 11 处与 `undeclared_dependency` 1 处是 `ask`；
`conditional_dependency` 10 处是软偏离）。

**「层」判据只改 `cycle` 一类**，其余各类判定与计数一字不动。

---

## 4. 设计

### 4.1 契约面：模块加一个可选字段 `layer`

```typescript
// src/core/design/types.ts
export interface DesignModule {
  name: string;
  description: string;
  /** File globs this module is expected to touch */
  filePatterns: string[];
  /** Other modules this module depends on */
  dependencies: string[];
  /**
   * 这个模块归属的**层**（ADR-151）。
   *
   * 层名相同 = 同层 = 互依不算架构成环。
   * 未声明（undefined）= 自成一层 = 与 ADR-150 之前的行为完全一致。
   */
  layer?: string;
}
```

**为什么是「可选」而不是必填**：

1. 存量设计（`.zelto/design/*.json`）零改动即可继续用 —— **缺省语义 = 现状**；
2. `contracts/schemas/` 里**目前没有 design schema**（见 §4.7），
   所以这次**不新增 schema 文件**，只是加一个可选属性到 TypeScript 类型上；
3. 必填会强迫所有存量设计重写 —— 那不是「引入概念」，是「强制迁移」。

### 4.2 设计正文模板加一行 `**层**`

设计正文的模块声明长这样（`core/design/parse.ts` 认的格式）：

```markdown
### 核心基础层 (core)
- **职责**：公共 API 头文件与基础类型
- **文件路径**: `src/core/**`
- **依赖模块**: [无]
```

本 ADR 加**可选**的一行：

```markdown
### 核心基础层 (core)
- **职责**：公共 API 头文件与基础类型
- **文件路径**: `src/core/**`
- **依赖模块**: [无]
- **层**: stable-types
```

**行的位置**：放在 `**依赖模块**` 之后 —— 依赖是「我认识谁」，层是「我是哪一族的」，
语义上依赖在前、身份在后。

**不加这行会怎样**：模块自成一层 → 行为与今天一致 → **不会有任何回归**。
这是「可选」的又一层保险。

### 4.3 解析层：`core/design/parse.ts`

在 `toModule()` 里多取一个字段：

```typescript
function toModule(section: { name: string; body: string[] }): DesignModule {
  const body = section.body.join('\n');
  const description = extractField(body, '职责').split('\n')[0].trim();
  const filePatterns = parseFieldList(extractField(body, '文件路径'));
  const dependencies = parseFieldList(extractField(body, '依赖模块'));
  // ADR-151：层是可选的 —— 没写就是「自成一层」
  const layer = extractField(body, '层').split('\n')[0].trim();

  return {
    name: section.name,
    description,
    filePatterns,
    dependencies,
    ...(layer.length > 0 ? { layer } : {}),
  };
}
```

**要点**：

- 复用现成的 `extractField`（它已处理「同行写值」与「下一行列表展开」两种写法）；
- 取 `.split('\n')[0]` —— 与 `description` 同样的口径：**层名是一个词，不是一段话**；
- **空值不写字段**（`...(layer.length > 0 ? { layer } : {})`）——
  这样 `modules` 快照里不会多出 `layer: undefined` 之类的噪声，
  且 `JSON.stringify` 后不产生差异。

### 4.4 归一化层：`core/arch/normalize.ts`

`normalizeModuleSpecs()` 是所有判定入口的唯一形状清理点。加：

```typescript
const layer = stripWrappingQuotes((spec.layer ?? '').trim());

normalized.push({
  name,
  description: (spec.description ?? '').trim(),
  filePatterns,
  dependencies,
  ...(layer.length > 0 ? { layer } : {}),
});
```

**为什么在归一化层做**：它已经负责「剥引号 / 去空白 / 去占位词」。
层名如果带了反引号或前后空格，应当在这里统一 —— 与 `filePatterns` 同一口径。

**空串与 undefined 都算「没声明」** —— 两者语义相同（自成一层）。

### 4.5 判定层：`core/arch/report.ts` —— 核心改动

#### 4.5.1 层的归属函数

```typescript
/**
 * 模块所属的层。
 *
 * ADR-151：没声明层 = 自成一层（= 现状，判据一字不变）。
 * 声明了 = 与同名层的模块同层。
 */
const layerOf = (moduleName: string): string => {
  const declared = layerOfSpec.get(moduleName);
  // 缺省：模块名本身当层名 —— 「自己就是一层」
  return declared ?? `\0self:${moduleName}`;
};
```

**为什么缺省用「模块名本身」而不是一个固定的 `__default__`**：
若缺省层名相同，所有没声明层的模块就**互相同层** ——
那等于默认把所有模块放同一层，判据全废。**每个未声明的模块必须自成一层。**
用模块名本身当层名，天然保证「不同模块不同层」，且不需要额外的哨兵值。

#### 4.5.2 同层判定

```typescript
/** 两个模块是否在同一层 */
const sameLayer = (a: string, b: string): boolean => layerOf(a) === layerOf(b);
```

#### 4.5.3 环判据：分两处改

**改动一：`crossEdges` 的口径要分清两件事。**

现在的 `crossEdges` 有两个用途：
(a) 判定「未声明依赖」（`undeclared_dependency`）——这是**模块间**的口径；
(b) 判定「依赖成环」（`cycle`）——这是**架构分层**的口径。

**用途 (a) 不能改**：组依赖自己的成员不算偏离（ADR 报告的既有语义），
但「`plugins` 引用 `core`」是**真的跨模块依赖**，设计该声明 —— 它现在报
`undeclared_dependency`（1 处），那是**对的**，不该因为同层就不报。

**用途 (b) 要改**：环只在**跨层**边上找。

所以**不能直接改 `crossEdges`**，否则 `undeclared_dependency` 的计数会变
（违反 §3.6「其余各类判定一字不动」）。

做法：**保留 `crossEdges` 原样，另开一条「跨层边」用于找环**：

```typescript
/** 跨模块边：scope 互不相交的那些（用于「未声明依赖」判定，ADR 报告既有语义） */
const crossEdges = actualEdges.filter((e) => !sameSlice(e.from, e.to));

/**
 * 跨层边：跨模块、且两端不在同一层（ADR-151）。
 *
 * 环只在跨层边上找 —— 同层内的互依不是架构违规。
 */
const layerEdges = crossEdges.filter((e) => !sameLayer(e.from, e.to));

const cycles = findCycles(layerEdges);
```

#### 4.5.4 层内互依要**可见**（ADR-150 决策三）

「不算环」不等于「看不见」。同层互依必须在报告里以**另一类偏离**出现，
否则就变成了「悄悄放过」—— 那比 deny 更坏（人看不到，就以为不存在）。

**新增一类软偏离 `layer_peer_dependency`**：

```typescript
export type DeviationKind =
  | ...existing...
  | 'cycle'                    // 实际依赖成环
  | 'layer_peer_dependency';   // 同层互依（ADR-151）
```

它**是软偏离**（加进 `SOFT_DEVIATIONS`）—— **永不拦人**，但：

- 报告里有一条，标着「这两个模块同层，互依不算架构违规」；
- `guard.ts` 的 `HARD_DEVIATION_KINDS` **不加它** → 护栏不因它拦；
- `policy.json` 的 `arch.kind` enum **不加它** → 不可配置（它不是闸门项）。

**为什么不复用 `conditional_dependency`（已有的软偏离）**：那一类的语义是
「这条边只在条件编译下存在」。语义不同，混用会让报告读起来自相矛盾。
**新开一类，代价是多一个枚举值，收益是判据说真话。**

#### 4.5.5 报告里的呈现

`report.cycles` 现在只装**跨层真环**。同层互依不进 `cycles`
（`cycles` 是护栏读的东西，塞进去会污染判定）。

同层互依走 `deviations` 里的一条 `layer_peer_dependency`。

**新增报告字段** `layerPeerDependencies`，把同层互依的边单独列出来 ——
理由同 §4.5.4：让人一眼看到「这里有一处同层互依，它被放过了，理由是这一层」。

```typescript
/** 同层互依的边（ADR-151）：不是环，但可见 */
layerPeerDependencies: string[];
```

#### 4.5.6 `actualEdges` 的口径不变

`report.actualEdges` 现在装的是 `crossEdges`（跨模块边）。
**不动** —— 它是「代码里实际的依赖边」的事实陈述，
「哪些边是层内的」是**判定**，两者混在一起会让事实被判定污染。

### 4.6 护栏层：`core/arch/guard.ts`

**几乎不动**：

- `HARD_DEVIATION_KINDS` **不加** `layer_peer_dependency`（软偏离不拦）；
- `actionOf()` 的缺省 **仍是 `deny`**（ADR-150 决策四：不改默认，fail closed 保持）；
- `isDeviationRelevantToSlice()`：软偏离走 `default` 分支 → 永不相关（既有行为）。

**唯一改动**：`filterDesignScopedDeviations()` 的 `switch` 里，
`layer_peer_dependency` 落在 `default` → 返回 false → 不参与结论。
**但报告里条目仍在**（ADR-027 §3.2「证据不丢」）。

**结论**：护栏的**行为变化只有一处** ——
`cycle` 少了一条（因为那条环现在是层内互依），
其余判定的输入与输出**完全不变**。

### 4.7 契约面清单

| 契约 | 改动 | 破坏性 |
|---|---|---|
| `src/core/design/types.ts` — `DesignModule` | 加可选 `layer?: string` | **writer 破坏**：新代码写出的 JSON 多一个字段，旧代码读时会忽略 → 不破坏 |
| `src/core/design/parse.ts` | 解析 `**层**` | 无 |
| `src/core/arch/types.ts` — `ModuleSpec` | 加可选 `layer?: string` | 同上 |
| `src/core/arch/types.ts` — `DeviationKind` | 加 `layer_peer_dependency` | **读者破坏**（旧代码的 `switch` 走 default → 忽略）→ 不破坏，但**枚举面变了** |
| `src/core/arch/types.ts` — `ArchitectureReport` | 加 `layerPeerDependencies: string[]` | 同上（旧代码读时为 undefined） |
| `src/core/arch/normalize.ts` | 归一化 `layer` | 无 |
| `src/core/arch/report.ts` | 环判据 + 新偏离 | 核心改动 |
| `src/core/arch/guard.ts` | 无行为改动 | 无 |
| `src/core/policy/types.ts` — `ArchDeviationKind` | **不动** | 无 |
| `contracts/schemas/policy.json` — `arch.kind` enum | **不动** | 无 |
| （无 design schema —— 见下） | **不存在** —— 本次**不新增** | 见下 |

**关于「不新增 design schema」**：`contracts/schemas/` 目前**没有** design schema
（只有 annotation / clarify / event-envelope / hook-io / metrics-def /
output-* / policy / slice / slice-v2）。设计文档的结构化副本由
`core/design/types.ts` 的 TypeScript 类型定义，**且 `body`（Markdown）是真源**，
`modules` 只是缓存快照（ADR-063 §2.3）。

所以本 ADR **不新增 JSON Schema 文件** ——
那会引入一份与真源平行的第二定义（`body` 里没有 `layer` 的约束），
反而制造「两份真相」。**层的事实真源是设计正文里的 `**层**` 那一行。**

### 4.8 修正通道：`zelto design patch`

层也要能改（存量设计要能补上 `**层**` 行）。

`core/design/patch.ts` 的 `ModulePatch` 加一个可选字段：

```typescript
export interface ModulePatch {
  module: string;
  filePatterns?: string[];
  dependencies?: string[];
  /** ADR-151：设置模块所属的层 */
  layer?: string;
  add?: { ... };
}
```

`patchDesignBody()` 里照 `replaceField()` 的路子改 `**层**` 那一行。
**复用现有的 `readField` / `replaceField`**（它们已经是通用的字段读写），
不新写一套。

**CLI**（`src/cli/commands/design-patch.ts`）加 `--layer <name>`：

```console
$ zelto design patch dsg-1795166053036 --module "核心基础层 (core)" --layer stable-types --yes
```

**改的是已确认的设计** → 仍要人确认（既有交互不变），
且仍写 `draft.revised` 事件（C4 不变）。

### 4.9 事件流

**不新增事件类型。** 层的变更走既有的 `draft.revised`（设计修正事件），
`changes[].field` 取新值 `'layer'`。

> `src/core/audit/trail.ts` 里 `draft.revised` 的投影函数按 `field` 分支处理 ——
> 需要确认它对未知 `field` 是「忽略」还是「报错」。**若是报错，这里要加一个分支。**
> （实施时第一件事就是核这一处。）

---

## 5. 判据的完整形态（一句话版）

对一条实际依赖边 `A → B`：

| 情形 | 判定 | 偏离类 | 拦不拦 |
|---|---|---|---|
| A、B 在同一 `scope`（组与成员） | 内部边，不是跨模块依赖 | 不报 | — |
| A、B 跨模块、**同层** | 层内互依 | `layer_peer_dependency`（软） | **不拦**，但可见 |
| A、B 跨模块、**跨层** | 跨层依赖 | 若设计没声明 → `undeclared_dependency`（硬） | 按 policy |
| A、B 跨模块、跨层，且这条边落在某个跨层环上 | **架构成环** | `cycle`（硬） | **deny**（缺省） |
| A、B 跨模块、跨层，设计声明了但代码里没有 | 缺失依赖 | `missing_dependency`（硬） | 按 policy |

**「层」只影响第二行与第四行。** 其余各行一字不改。

---

## 6. 影响

| 项 | 影响 |
|---|---|
| **存量设计** | **零改动，行为完全不变**（未声明层 = 自成一层） |
| **存量项目（无设计）** | 零影响（护栏路径本就跳过） |
| **zelto 自身** | `core/arch/` 增代码；`core/design/` 增一个字段的解析；无新依赖（C2 不破） |
| **判定确定性** | 增强（层名来自设计文件，纯字符串比较，C3 不破） |
| **判据面** | `DeviationKind` 多一个软偏离；`ArchDeviationKind` **不变** |
| **policy 契约** | **零改动**（`arch.kind` enum 不变，`policy.yaml` 不需要新配置） |
| **锚点（C5）** | **不变** —— `policy.yaml` 没改，`policy/lock.json` 的哈希不变 |
| **事件契约** | **零改动** —— 复用 `draft.revised` |
| **风险** | 层由人声明 → 人可能声明错（把真环的两个模块放进同一层）→ **真环被放过** |

### 6.1 那个风险怎么控

**「层」是一个判断，人会判断错。** 这是本 ADR 最大的风险，必须正面说。

三条约束：

1. **层只能放宽「成环」这一类，不能放宽其它任何一类。**
   `undeclared_dependency` / `missing_dependency` 照旧照拦 ——
   把两个模块放同一层，它们**互相的依赖仍然要在设计里声明**，
   否则照样报 `undeclared_dependency`。**放同一层不等于豁免依赖声明。**

2. **同层互依在报告里必须可见**（`layer_peer_dependency` + `layerPeerDependencies`）。
   人能看到「这一处被放过了」—— 不是静默放过。

3. **ADR-150 决策四保持不变**：缺省仍 deny。**要放宽某个项目的一整类环，
   仍然要走 `policy.yaml` 的 `arch:` 段**（那条通道一直存在）。
   「层」是**精确**的放宽（只对声明了同层的模块对），
   `policy.yaml` 是**粗粒度**的放宽（对整类环）。

**这三层是叠加的，不是替代。**

---

## 7. 未决与实施时必须先核的事

1. **`src/core/audit/trail.ts` 对 `draft.revised` 未知 `field` 的处理** ——
   是忽略还是报错？实施第一步核这个。
2. **`report.cycles` 的语义变化要不要写进 `contracts/schemas/`** ——
   `cycles` 从「所有环」变成「跨层真环」，这是**契约语义变更**。
   `contracts/schemas/` 里没有 arch report 的 schema → **无处可改**，但要在 ADR 里记明。
3. **`ModuleSpec` 与 `DesignModule` 的字段对应** ——
   `core/arch/types.ts` 的 `ModuleSpec` 与 `core/design/types.ts` 的 `DesignModule`
   是两份类型；`core/arch/guard-wiring.ts` 的 `toModuleSpecs()` 做映射。
   **映射要带上 `layer`**，否则层信息在接线层丢掉。
4. **`src/cli/commands/architecture.ts` 与 `draft-review.ts` 的
   `toModuleSpecs` 也要带上 `layer`**（两处独立映射，容易漏）。
5. **`src/llm/design-context.ts`** 要不要把层喂给 agent ——
   本 ADR **不决定**。层是**人的判断**，让模型去推断层名是 C7 的越界
   （产出草稿可以，但草稿不能变成判定依据）。**倾向：本 ADR 不动它。**
6. **`src/cli/commands/panoramic-project.ts`** 与 `ai-pipeline.ts` 里的
   模块映射也要带 `layer`（第三、四处映射）。
7. **旧报告的兼容性**：`ArchitectureReport` 加了必填字段 `layerPeerDependencies` ——
   仓里有构造 `ArchitectureReport` 的地方（`tests/arch-guard.test.ts` 的 `makeReport`）
   要补字段。**这是仓内改动，不是外部契约。**

---

## 8. 验收标准

### 8.1 判据

1. **同层互依不算环**：两个跨模块、**同层**的模块互相依赖 →
   `report.cycles` 里**没有**它们；`report.deviations` 里有一条
   `layer_peer_dependency`；`report.ok` 仍为 true（软偏离）。
2. **跨层真环仍被拦**：两个跨模块、**不同层**的模块互相依赖 →
   `report.cycles` 里有它；`deviations` 里有 `kind: 'cycle'`；
   `judgeArchGuard` 的 `blocked` 为 true（缺省 deny）。
3. **未声明层 = 现状**：两个模块都没声明层、互相依赖 →
   行为与 ADR-150 之前**完全一致**（判成 `cycle`，拦）。
4. **部分声明层**：A 声明了层、B 没声明 → A 与 B **不同层**
   （B 自成一层）→ 互依仍是 `cycle`。**层名不跨模块传染。**
5. **同层不放宽依赖声明**：两个同层模块互相依赖但设计里没声明 →
   **仍然报** `undeclared_dependency`（且按 policy 定级）。
6. **层内成环仍可见**：同层的三个模块互相依赖 → 不进 `cycles`，
   但 `layerPeerDependencies` 里有那几条边。

### 8.2 端到端

7. `zelto arch check --root .zelto/version-worktrees/v6 --json`（nimrtc-v14）
   在 `dsg-1795166053036` 补上 `**层**` 后：
   - `cycles` 长度 **0**；
   - `deviations` 里有一条 `layer_peer_dependency`（`core` / `plugins/hw` / `video_frame` 三者）；
   - `undeclared_dependency` 仍是 **1**（`core → plugins/hw`，**不变** —— §3.6）；
   - 其它各类计数与 ADR-150 §1.7 的实测**逐项一致**。
8. `zelto version deliver v6` 不再被架构护栏拦（**这一条是本 ADR 的目的**）。
9. **反证**（重要）：把 `video_frame` 的层**去掉**（让它自成一层）→
   `cycles` 重新出现（`plugins ↔ video_frame → core → plugins`）→ 交付又被拦。
   **这一条证明判据真的有牙，不是把环一刀切掉。**

### 8.3 工程

10. `npm run build` 通过；`npm run lint` 通过；`npm test` 全绿
    （新增测试：`tests/arch-layer.test.ts`）。
11. `node scripts/adr-trace-check.mjs` 通过；本 ADR 在 `docs/adr-trace-index.md` 登记。
12. **C2 不破**：`core/` 零新依赖；`core/arch/`、`core/policy/` 零新 import。
13. **C3 不破**：层的判定是纯字符串比较，不调模型、不触网。
14. **C1 不破**：不新增任何状态载体（层在设计文件里，C1 天然满足）。
15. **C5 不破**：`policy.yaml` 零改动 → `policy/lock.json` 的锚点哈希不变。

---

## 9. 编号说明

现有最新为 ADR-150，本文取 **151**（按 ADR-116「每号只有一个家」，151 未被占用）。
家在 `docs/adr/adr-151-design-layer-contract-and-cycle-calibration.md`。

**同日另一份「层由**工具推断**」的提案**曾**也占 151
（现为 `docs/adr/adr-152-layer-inference-cycle-criterion.md`）。
人拍板：**「显式声明」这份留 151 并落地**，推断那份改号 152，作为备选论证留档。

---

## 10. 实施记录（2026-12-01）

本节记**落地后**的事实 —— 提案阶段没料到的事。

### 10.1 落地范围

| 位置 | 改动 |
|---|---|
| `src/core/design/types.ts` | `DesignModule.layer?: string` |
| `src/core/design/parse.ts` | 解析 `- **层**：<name>` |
| `src/core/design/patch.ts` | `ModulePatch.layer` + `setLayer()` + `add.layer` |
| `src/core/arch/types.ts` | `ModuleSpec.layer?`、`DeviationKind` 加 `layer_peer_dependency`、`ArchitectureReport.layerPeerDependencies` |
| `src/core/arch/normalize.ts` | 归一化层名（去引号、去空白） |
| `src/core/arch/report.ts` | `layerOf` / `sameLayer` / `layerEdges` / `layerPeerEdges` |
| `src/core/arch/guard-wiring.ts`、`src/cli/commands/architecture.ts` | 两处 `toModuleSpecs()` 都带上 `layer` |
| `src/cli/commands/architecture.ts` | `layer_peer_dependency` 的标签、着色、上屏 |
| `src/cli/commands/design-patch.ts` | `--layer <name>` |
| `src/core/review/types.ts`、`src/core/review/decision-points.ts`、`src/core/review/render.ts` | 决策点加 `layer` 种类 |
| `tests/arch-layer.test.ts` | 16 个用例 |

### 10.2 实施中发现并修掉的两个缺陷

**缺陷一：`patchDesignBody` 的段落行号是快照 —— 连续设层会插错段落。**

现象（nimrtc-v14 实跑发现）：一条命令里连续给三个模块设层，
第三个模块的「`**层**`」跑到了**自己**的「`**文件路径**`」前面 ——
正文被改坏了。

根因：`findModuleSections()` 返回的 `start` / `end` 是**行号快照**。
`setLayer()` 会在段落里**插入行**，于是后面那些段的行号全部错位。

修法：任何会改变行数的改动之后**重新扫一遍**段落位置
（`src/core/design/patch.ts`）。代价 O(段数)，设计的段数是几十量级。

**缺陷二：`--layer ""` 删不掉层。**

现象：`zelto design patch <id> --module M --layer ""` 报「Nothing to patch」。

根因：CLI 的参数解析用 `if (!value ...) continue` 判「这个选项给没给」，
于是**空字符串被当成「没给」**。而 `patch.ts` 侧明明支持空值
（「值为空 → 删掉那一行」），CLI 却走不到那条分支。

修法：判「选项给没给」只能看 `args[i + 1]` **存不存在**，不能看值是否为空
（`src/cli/commands/design-patch.ts`）。

> 两条都不是「测试没覆盖」—— 是**实跑才发现**的。
> `tests/arch-layer.test.ts` 里的「连续设层」用例就是缺陷一的反证。

### 10.3 nimrtc-v14 的实测结果

对 `.zelto/version-worktrees/v6` 跑 `zelto arch check --root ... --strict --json`：

| 项 | ADR-150 之前 | 本 ADR 落地后 |
|---|---|---|
| `cycles` | **1** | **0** |
| `layer_peerDependencies` | （无此字段） | **4** |
| `undeclared_dependency` | 1 | 1（**不变** —— `core → plugins/hw`，`plugin_registry.cpp`） |
| `missing_dependency` | 11 | 11（不变） |
| `unmapped_file` | 17 | 17（不变） |
| `conditional_dependency` | 10 | 10（不变） |

4 条同层互依边正好是那个 SCC 的全部边：

```
plugins/hw → core
plugins/hw → video_frame
core       → plugins/hw
video_frame → core
```

**注意**：`unmapped_file` / `missing_dependency` / `undeclared_dependency`
这三类偏离**与层无关**，本 ADR 一个也没动 ——
它们的计数与落地前**逐项一致**。这是本 ADR 的边界：
层只放宽「成环」这一类。

**A/B 对照的实测方法（2026-12-01 复核）**：不拿「印象里的落地前」当基线 ——
把设计正文（`**层**` 行）与 `modules[].layer` **同时抹掉**，跑一次 `arch check`，
再原样恢复、跑第二次。两次结果逐项对账：

| | 抹掉层 | 恢复层 |
|---|---|---|
| `cycles` | **1** | **0** |
| `cycles` 内容 | `[["插件层 (plugins/hw)", "核心基础层 (core)"]]` | `[]` |
| 偏离总数 | 40 | 43 |
| 其中 `cycle` | 1（**拦**） | 0 |
| 其中 `layer_peer_dependency` | 0 | 4（**软**） |
| 其余 39 项 | 逐项一致 | 逐项一致 |

只有 `cycle` → `layer_peer_dependency` 这一处发生迁移，
**其余 39 项偏离逐项未变** —— 这是「层只放宽成环、不放宽别的」的可核对证据。

> 顺带记下一个**实操坑**：`arch check` 读的是**当前工作目录**的 `.zelto/design/`，
> 不是 `--root` 指向的版本工作树（版本工作树里**没有** `design` 目录）。
> 所以想复现「落地前」，得改主仓的设计文件，不是改版本工作树里的。

### 10.4 层归属的判断依据（nimrtc-v14）

三个模块同属 `stable-types`：

| 模块 | 实际依赖 | 依赖它的模块 |
|---|---|---|
| `core` | `plugins/hw` | 大量 |
| `plugins/hw` | `core`、`video_frame` | 大量 |
| `video_frame` | `core` | 若干 |

依据是**项目自己的权威分层工具**
`tools/check_engine_layering.py` 里的 `ALWAYS_ALLOWED = {"core", "plugins", "engine"}` ——
CI 已经强制执行「这三者是同一层」。本 ADR 只是给这个既有事实一个落点。

**`video_bitrate_control` 被移出这一层**：它只**单向依赖** `core` / `plugins/hw`，
没有任何模块依赖它 —— 它是**具体实现**（码率控制器），
不是「稳定类型层」的一员。放在同一层会让报告里的「同层互依」多出两条不准确的边。

### 10.5 §7 未决项的结论

1. `src/core/audit/trail.ts` 对 `draft.revised` 未知 `field` 的处理 —— **不影响**：
   `field` 是 `changed[]` 的载荷字段，不是事件类型，审计链不按它分流。
2. `report.cycles` 语义变化 —— `contracts/schemas/` 里**没有** arch report 的 schema
   → 无处可改，已在本 ADR §7 记明。
3. `ModuleSpec.layer` ← `DesignModule.layer` 的映射 —— **已在 `guard-wiring.ts` 补上**。
4. `src/cli/commands/architecture.ts` 与 `draft-review.ts` 的两处映射 —— **已补上**。
5. `src/llm/design-context.ts` 不动（层是人的判断，喂给模型会让模型去改层名 ——
   C7 越界）。
6. `panoramic-project.ts` / `ai-pipeline.ts` 的映射 —— **未改**：
   那两处只用于**展示**，不参与判定；层不参与判定，漏了不影响结论。
7. `ArchitectureReport.layerPeerDependencies` 必填字段 —— `tests/arch-guard.test.ts`
   的 `makeReport` 已补。

---

## 版本追溯

| 字段 | 值 |
| --- | --- |
| 所属版本号 | v0.7.1 |
| 关联 ADR 编号 | ADR-151 |
| 提交哈希 | `e14fbb0`（落地提交）、`615a6e2`（补记 A/B 实测与哈希） |
| 验证方式 | `tests/arch-layer.test.ts` 16 用例全绿 + `tests/arch-guard.test.ts` 44 用例全绿 + 设计/评审/架构相关 29 个测试文件 502 用例全绿 + `npm run lint` 通过 + `npm run check:encoding` 通过 + `node scripts/adr-trace-check.mjs` 通过 + nimrtc-v14 v6 的 A/B 对照实测（详见 §10.3） |

> **提交哈希**：`e14fbb0` 是本 ADR 的落地提交；`615a6e2` 补记 A/B 实测与哈希。
> 提案阶段的证据见 §3 的实测项与 §8 的验收标准。

---

## 追溯

- **前置 ADR**：ADR-150（决策三：判据必须区分层内互依与真成环；决策四：不改默认 deny）、
  ADR-027（`arch:` 段的六类硬偏离与四处执行点）、
  ADR-048（护栏须对着覆盖全仓的基线设计判）、
  ADR-063（设计修正走确定性文本替换，`body` 是真源）、
  ADR-066（测试引用不是架构耦合 —— 本 ADR 是同源判据的第三个落点）、
  ADR-073（偏离按设计范围裁剪）、
  ADR-138（工具脚本不构成架构耦合 —— 本 ADR 是同源判据的第二个落点）
- **实施切片**：（待定）
- **相关缺陷**：ZD-065（版本交付被主干带进来的历史依赖成环拦住）
