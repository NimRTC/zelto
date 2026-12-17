# Slice: adr181-ownership-cockpit-progress-band

## 目的

实施已接受的 [ADR-181](../docs/adr/adr-181-slice-ownership-governance-and-cockpit-grouping.md) **一期（展示分组）**，
并加入用户已确认的“真实数据游戏化”进度仪表带：
让切片页按服务端判定的归属类别与序位展示，不再由前端按 id 猜版本；
让总览在状态卡之前常驻展示项目/版本/切片三层真实计数，不合成假百分比。

## 背景

当前切片页把物理根作为默认分组，前端 `groupLabelOf` 从 id 正则反推版本，
与 `classifySliceOwnership` 两套口径并存；“需要我处理”同时出现在行动层和版本组，
`frozen` 被误归入归档。筛选项过多且 chip 计数与表体口径不一致。
计划数组本来有序，但前端只把它用来显示一列文字，丢弃了计划→版本→切片顺序。

进度数据已由现有接口提供：`/api/summary`（开发切片状态分布、基线）、
`/api/plan-coverage`（计划/盘上/完成/分支产物分列计数）、
`/api/pending-actions` 与 `/api/slices`（待处理与下一步动作）。
复用这些聚合，不新增慢接口、不引入 WebSocket/SSE、不做常驻 daemon。

## 范围

要改的（写集，与切片状态文件一致）：

- `src/adapters/web/api.ts`
- `src/adapters/web/frontend/app.js`
- `src/adapters/web/frontend/styles.css`
- `tests/web-slices-cockpit.test.ts`
- `tests/web-overview-information-architecture.test.ts`
- `tests/web-cockpit-readability.test.ts`
- `tests/web-mobile-usability.test.ts`
- `docs/adr/adr-181-slice-ownership-governance-and-cockpit-grouping.md`
- `docs/zelto-下一步优化方向.md`
- `tests/acceptance/adr181-ownership-cockpit-progress-band/acceptance.test.cjs`（`spec draft` 已加入写集）

只读参考（不得修改）：

- 只读 `docs/adr/adr-181-slice-ownership-governance-and-cockpit-grouping.md` 的 §6、§8、§11 一期口径（仅在上面写集副本中更新一期状态行）
- 只读 `src/core/slice/ownership.ts` —— 唯一归属判据
- 只读 `src/core/version/plan.ts` / `src/core/version/store.ts` —— 版本计划顺序与状态
- 只读 `src/adapters/web/index.ts` / `src/adapters/web/frontend.ts` —— 静态资源装配
- 只读 `tests/web-cockpit-perf.test.ts` —— 慢接口并发与轮询纪律

## 需求

- 已接受 ADR-181 一期：按五分类展示归属分组；服务端给类别、序位、组计数与锚点；前端只消费；不改 schema/事件契约。
- 用户确认：归属沿用 ADR-181 一期；允许 `/api/slices` 响应纯加法字段；进度放在总览顶部；游戏化必须是真实数据隐喻，不合成假百分比。

## 验收标准

1. **AC-01 服务端归属元数据**：`/api/slices` 的 `SliceSummary` 纯加法携带 `group`，含 `key/category/reason/source/planId/planStatus/version/branch/order.group/order.slice`。分类复用 `classifySliceOwnership`，分类异常保留 `unknown`，不得把错误伪装成 `unassigned`。验证方式：新增/更新 API 单测断言字段与分类失败保留 `unknown`。
2. **AC-02 服务端序位**：计划内切片按 `planId + version + slices[]` 数组位置排序，与 `updatedAt` 无关；非计划类别按固定类别序 + 现有稳定顺序。验证方式：单测反转时间戳后行序不变。
3. **AC-03 前端不再猜归属**：切片页默认按服务端 `group` 分组，源码不得存在按 id 正则推版本的逻辑；物理根信息降为行内徽标。验证方式：`web-slices-cockpit` 结构断言 + 桌面浏览器检查。
4. **AC-04 行动队列不重复**：`frozen` 留在所属组的待执行行；“需要我处理”行动队列最多 8 条，行动项在工作地图里不重复成完整表格；`completed/abandoned` 才进归档。验证方式：结构测试与浏览器桌面检查。
5. **AC-05 仪表带位置与口径**：总览状态卡之前插入进度仪表带；项目/版本/切片三层计数全部来自现有聚合响应；计划、盘上、完成、分支产物分开显示，任何位置不得出现合成完成度百分比。验证方式：`web-overview-information-architecture` 与 browser 检查。
6. **AC-06 点击定位**：版本里程碑点击跳切片页并预置 `group` 过滤；行动卡直达详情/回答/签字；过滤状态写入 hash。验证方式：浏览器桌面检查与结构断言。
7. **AC-07 轻量游戏化与降级**：只使用 CSS 分段轨道、状态点、里程碑灯、静态双环 beacon；无 canvas/图表库/SSE/成就持久化；`prefers-reduced-motion` 关闭过渡。验证方式：结构守卫与浏览器检查。
8. **AC-08 手机端**：720px 断点下仪表带单列堆叠、chip/版本卡/按钮触摸目标 ≥44px、无横向滚动；保留现有 `<details>` 展开状态。验证方式：`web-mobile-usability` 与 390px 浏览器视口检查。
9. **AC-09 性能不回退**：不新增 `/api/slices` 重复调用，不新增慢请求；慢接口仍并发补位，轮询不重叠。验证方式：`npm run test:quick`、`tests/web-cockpit-perf.test.ts` 全绿。
10. **AC-10 硬约束**：不改 `core/`、`contracts/schemas/**`、事件枚举与 `tests/acceptance/**` 的通用骨架说明；不引入新依赖；所有改动在写集内；`npm run build`、`npm run lint`、`npm test` 通过。验证方式：门禁②与 `git diff --name-only`。
11. **AC-11 门禁与停止点**：验收骨架中的 todo 全部替换为真断言；门禁通过后切片停在 `待签字`，agent 不自动签字、不自动合并、不自行启动驾驶舱作为交付前置。验证方式：`zelto gate`、`zelto inbox`、事件流检查。

## 边界（规格里已定）

- 不新写 ADR；仅更新 ADR-181 一期状态行与优化方向文档中已闭合描述。
- 不改 `SliceData`、schema、事件类型、状态文件结构；不持久化成就/经验/连胜。
- 不把计划数、盘上数、完成数、分支产物数合成一个百分比。
- 不做分页、虚拟滚动、SSE、WebSocket、常驻进程、自动签字、自动合并。
- 不碰 `core/policy/**`、`core/gate/**`、`core/sched/**`。

## 已定事项（人已确认）

- ADR：沿用已接受的 ADR-181，不开新 ADR。
- 只读 `scripts/build.mjs` —— 起跑预检调用它，本片不改构建脚本。
- API：允许 `/api/slices` 纯加法字段，不改事件契约与状态 schema。
- 进度位置：总览顶部新增进度仪表带，默认可见三层摘要。
- 游戏化：真实数据游戏化（状态小队、进度轨道、脉冲焦点、里程碑点亮），数字按多口径并排。
- 流程：正式切片；冻结后由 agent 在隔离 worktree 实现；门禁通过后停在待签字。

## 起跑前预检

- 命令：`node scripts/build.mjs`

## 验证约定

起跑预检期望：构建成功；测试在隔离 worktree 重跑并以隔离结果为准。
