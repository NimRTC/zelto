# ADR-182：前端脚本拆成多个源文件 —— 让并行切片各有可写集，让 agent 不必在 5000 行里找位置

**状态**：提案（待确认）
**日期**：2026-12-17
**相关**：ADR-072（Web 驾驶舱）、ADR-093（前端脚本为独立源文件）、
ADR-109（驾驶舱 VPN 可达与手机端）、ADR-174（并行与长跑吞吐）、
ADR-181（切片归属治理与驾驶舱按归属分组）
**关联约束**：C1、C2、C3、C5、C9

---

## 1. 摘要

ADR-093 把前端脚本从模板字符串迁成独立源文件，解决了「两层转义」的结构问题。
但迁出来之后，整个驾驶舱前端仍集中在两个文件里：

| 文件 | 现状（2026-12-17） |
|---|---|
| `src/adapters/web/frontend/app.js` | 5145 行 / 264 KB |
| `src/adapters/web/frontend/styles.css` | 1627 行 / 47 KB |

这个体量已经造成两类可观测的代价：

1. **并行切片无法各有写集** —— 任何两片要动前端（例如 ADR-181 的「进度仪表带」与
   「切片页消费服务端分组」）都写同一个 `app.js`，写集必然重叠，只能串行。
2. **agent 在长文件里定位成本高** —— 实测多轮 agent 在 `app.js` 上长时间只读不写
   （Read/Grep 数十次、零 Edit），最终被拉闸。小文件让 Edit 更准、更快。

本 ADR 提议：把 `app.js` 与 `styles.css` 按**页面/职责**拆成多个源文件，
仍保持零依赖、无 bundler 的 vanilla JS，由 `frontend-assets.ts` 按固定顺序读入并拼接。

---

## 2. 问题的本质

ADR-093 §4.2 的边界是「服务端只读包内写死的相对路径」。当前实现正是：

```ts
function readAsset(name: string): string {
  const path = join(here, 'frontend', name);
  ...
}
export function renderAppJs(): string { return readAsset('app.js'); }
export function renderStyles(): string { return readAsset('styles.css'); }
```

「单文件」不是 ADR-093 的要求，只是当时的形态。ADR-093 §5 明确写了
**不引入前端构建工具**，但不是「不许有多个源文件」。所以拆分与 ADR-093 相容。

真正的问题是：**一个 5000 行的文件同时是「一个写集单位」和「一个上下文单位」**。
这两件事在切片并行时互相冲突。

---

## 3. 决策

### 3.1 按页面/职责拆分，而不是按行数

`app.js` 的结构（现有章节注释已给出天然边界）：

```
app.js
├── 公共层：URL 状态、HTTP、DOM 帮手、连接状态、顶栏高度
├── 总览视图（viewOverview、概况共享取数、慢聚合记忆槽）
├── 切片页（分组、表体、行动队列）
├── 详情/待办就地详情
├── 度量/停机/策略/预算/全链
├── 复盘视图（ADR-175）
├── 网页动作确认层（ADR-147）
└── 油门（冻结/门禁/开跑/续跑，ADR-084/086）、路由与轮询
```

提议的目标结构：

```
src/adapters/web/frontend/
├── core.js       公共层：URL 状态、HTTP、DOM 帮手、格式化
├── overview.js   总览视图 + 进度仪表带
├── slices.js     切片页（分组、表体、行动队列）
├── detail.js     详情 / 待办就地详情
├── ops.js        度量、停机、策略、预算、全链
├── debrief.js    复盘视图
├── actions.js    确认层 + 油门（冻结/门禁/开跑/续跑）
├── router.js     路由与轮询、连接状态、顶栏
└── styles/
    ├── base.css
    ├── overview.css
    ├── slices.css
    └── ...
```

具体切分边界最终以实现为准，但两条纪律固定：

- **依赖单向**：`core.js` 不依赖任何视图文件；视图之间不互相引用（只共享 `core.js`）。
- **顺序固定**：`frontend-assets.ts` 用一份显式清单按序拼接，不靠目录扫描
  （扫描会把顺序变成文件系统细节，同一份代码在不同机器上拼出不同的脚本）。

### 3.2 嵌入方式不变

`frontend.ts` 仍把拼接结果内嵌进 `<script>` / `<style>`（ADR-093 §4.2 边界不变）。
`frontend-assets.ts` 改成：

```ts
const APP_MODULES = ['core.js', 'overview.js', 'slices.js', /* ... */] as const;
export function renderAppJs(): string {
  return APP_MODULES.map((m) => readAsset(m)).join('\n;\n');
}
```

分隔符用 `\n;\n` 而不是裸换行：模块边界上若有「末尾表达式没有分号」，
拼接后会和下个模块的首行粘在一起（ASI 的经典坑）。

**CSS 例外**：`styles/` 下的样式模块用 `join('\n')`，不加 `;`。
CSS 没有 ASI，而顶层孤立的 `;` 是一条无效语句 —— 浏览器解析器会把它
连同**紧随其后的整条规则**一起丢弃（实测：`#content { display: grid }`
被丢，待办面板从右栏跑到页面顶部）。JS 的分隔符不能照搬到 CSS。

### 3.3 构建与测试

- `build-dist.mjs` 的 `ASSET_DIRS` 已按**目录**复制（`cpSync` recursive），
  新增子目录（含 `styles/`）自动跟随，无需改构建结构。
- `tests/web-frontend-syntax.test.ts` 的判据从「单文件逐字相同」改为
  「每个模块单独可解析 + 拼接结果可解析」，并保留「读不到就抛错」的断言。

### 3.4 迁移顺序（行为零变化）

1. 纯搬迁：按结构切开，不改任何一行行为；拼接结果与旧 `app.js` **逐字等价**
   （用一个一次性脚本比对，不进仓库）。
2. 全部既有测试通过（`web-slices-cockpit`、`web-overview-information-architecture`、
   `web-mobile-usability`、`web-cockpit-perf`、`web-frontend-syntax` 等）。
3. 之后才让 ADR-181 的 B/C 片各自只写自己的模块。

---

## 4. 不做的

- **不引入 bundler / 框架 / TypeScript 前端**（ADR-093 §5 仍然有效）。
- **不改前端行为**：第 1 步是纯结构迁移，鼠标点下去的效果一行都不许变。
- **不动 `core/`**：本改动全在 `adapters/web/`。
- **不改 API 契约、事件类型、状态文件结构**。

---

## 5. 影响面

| 文件 | 改动 |
|---|---|
| `src/adapters/web/frontend/*.js` | 新增：从 `app.js` 按职责拆出 |
| `src/adapters/web/frontend/styles/*.css` | 新增：从 `styles.css` 拆出 |
| `src/adapters/web/frontend-assets.ts` | 改为按清单拼接多个模块 |
| `tests/web-frontend-syntax.test.ts` | 改为逐模块 + 拼接结果校验 |
| `tests/web-*.test.ts` | 读取入口从单个 `app.js` 改为拼接后的结果（或逐模块） |
| `scripts/build-dist.mjs` | 无需改动（按目录复制） |
| `package.json` | 无需改动（资源目录已包含） |

**不涉及**：`core/`、schema、事件类型、任何判定路径、API 契约。

---

## 6. 不变量自查

- **C1**：状态只在文件里 —— 静态资源是**包内容**，不是运行时状态 ✓
- **C2**：`core/` 零第三方依赖、不 import `adapters/` —— 改动全在 `adapters/web/` ✓
- **C3**：判定不触网、确定性 —— 前端是展示层，不参与判定 ✓
- **C5**：保护域与锚点外部化 —— 读文件路径写死，不可被配置覆盖 ✓
- **C9**：写集预约运行时强制 —— 拆分后各片写集更小，预约粒度更细 ✓

---

## 7. 收益与代价

| 收益 | 代价 |
|---|---|
| ADR-181 B/C 等前端切片可各有写集、并行 | 一次性结构迁移，需确保拼接结果逐字等价 |
| agent 在数千行文件中定位的成本显著下降 | 测试读取入口要跟着改 |
| 签字时 diff 更聚焦（一片只动一个小文件） | 模块边界要一次想清楚，否则会拆出循环依赖 |

---

## 8. 待确认

1. 拆分粒度：上表的 8 个模块是否合适，还是更粗（4 个）或更细？
2. 样式是否一起拆（`styles/` 子目录），还是先只拆 JS？
3. 是否按本 ADR 立即执行，还是等 A/C 两片跑完再做（避免改到正在被写的文件）？

---

## 9. 备选方案

| 方案 | 为什么不选 |
|---|---|
| 维持单文件，靠 `--parallel` 阶段降级串行 | 并行度受限，且长文件对 agent 仍然不友好 |
| 改成 `<script src="/app.js">` 多文件加载 | 需要服务端新增静态路由；可以后续做，但不是解决写集冲突的必要条件（拼接内嵌即可） |
| 引入 esbuild 打包 | 引入依赖与构建链，违背 ADR-093 的「无构建步骤」 |
| 只拆 `app.js` 不拆 CSS | 若样式改动频繁，仍会撞写集；但可以作为第一步 |
