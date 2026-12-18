# Slice: adr182-frontend-module-split

## 目的

把驾驶舱前端从两个巨型文件拆成按职责划分的多个源文件，
让并行切片各有写集、让 agent 不必在数千行里找位置。
依据 `docs/adr/adr-182-frontend-module-split.md`（本片即其执行）。

## 范围

要改的（写集，与切片状态文件一致）：

- `src/adapters/web/frontend/**`（含拆出的各模块与 `styles/` 子目录）
- `src/adapters/web/frontend-assets.ts`
- `tests/web-frontend-syntax.test.ts`
- `tests/acceptance/adr182-frontend-module-split/acceptance.test.cjs`

只读参考（不得修改）：

- 只读 `scripts/build.mjs`（起跑预检调用它，本片不改构建脚本）
- 只读 `docs/adr/adr-182-frontend-module-split.md` §3 的拆分结构与两条纪律
- 只读 `src/adapters/web/frontend.ts`（嵌入方式不变）

## 需求

- 纯结构迁移：**拼接结果与旧文件逐字等价**，前端行为一行都不许变。
- 依赖单向：`src/adapters/web/frontend/core.js` 不依赖视图模块；视图之间不互相引用。
- 顺序固定：`frontend-assets.ts` 用显式清单拼接，不靠目录扫描。
- 分隔符：JS 模块用 `\n;\n`，避免模块边界上的 ASI 粘连；**CSS 模块用 `\n`**
  （CSS 里顶层孤立的 `;` 是无效语句，浏览器解析器会丢弃紧随其后的整条规则
  —— 实测 `#content { display: grid }` 因此被丢，待办面板跑到页面顶部）。
- 不引入 bundler、框架、TypeScript 前端。

## 设计

1. 按 `app.js` 现有章节注释的天然边界切成 8 个模块。
2. `frontend-assets.ts` 改为 `APP_MODULES.map(readAsset).join('\n;\n')`。
3. `styles.css` 同理拆进 `styles/` 子目录，但拼接用 `join('\n')`（见上：CSS 不能有孤立 `;`）。
4. `tests/web-frontend-syntax.test.ts` 改为「每个模块单独可解析 + 拼接结果可解析」。

## 验收标准

1. **AC-01 逐字等价**：拆分后的拼接结果与拆分前的 `app.js` / `styles.css` 内容一致（忽略模块分隔符）。
2. **AC-02 语法有效**：每个模块单独可被解析，拼接结果也可被解析。
3. **AC-03 依赖单向**：`src/adapters/web/frontend/core.js` 不引用任何视图模块；视图模块之间无互相引用。
4. **AC-04 行为不变**：既有前端测试（`web-slices-cockpit`、`web-overview-information-architecture`、`web-mobile-usability`、`web-cockpit-perf`）全部保持通过。

## 边界（规格里已定）

- 不改前端行为、不改 API 契约、不改事件类型、不改状态文件结构。
- 不动 `core/`；全在 `adapters/web/`。
- 不做 ADR-182 §8 里「改成多文件加载」的备选方案（仍拼接内嵌）。

## 起跑前预检

- 命令：`node scripts/build.mjs`

## 验证约定

起跑预检期望：构建成功；测试在隔离 worktree 重跑并以隔离结果为准。
迁移后 `app.js` 应消失（或只剩极小的入口），文件大小棘轮的基线随之清理。
