# Slice: adr181-b-cockpit-progress-band

## 目的

在总览页顶部、状态卡之前加一条**进度仪表带**：项目 / 版本 / 切片三层真实计数，
数据全部来自现有聚合响应（`/api/summary`、`/api/plan-coverage`、`/api/pending-actions`），
用 CSS 分段轨道、状态点、里程碑灯做「真实数据游戏化」，并适配手机端。
任何位置都不得合成完成度百分比。

## 范围

要改的（写集，与切片状态文件一致）：

- `src/adapters/web/frontend/app.js`（组装文件：由模块按序拼接生成，改完必须重新生成）
- `src/adapters/web/frontend/**`（ADR-182 拆分后的单职责模块：进度仪表带的实际代码落在对应模块里）
- `src/adapters/web/frontend/styles.css`（样式组装文件）与 `src/adapters/web/frontend/styles/**`
- `tests/web-overview-information-architecture.test.ts`
- `tests/web-cockpit-readability.test.ts`
- `tests/web-mobile-usability.test.ts`
- `tests/acceptance/adr181-b-cockpit-progress-band/acceptance.test.cjs`（验收骨架：把 todo 改成真断言）

只读参考（不得修改）：

- 只读 `scripts/build.mjs`（起跑预检调用它，本片不改构建脚本）
- 只读 `src/adapters/web/api.ts` —— 聚合响应的字段口径
- 只读 `tests/web-cockpit-perf.test.ts` —— 慢接口并发与轮询纪律
- 只读 `docs/adr/adr-181-slice-ownership-governance-and-cockpit-grouping.md` §6、§8、§11 一期口径

## 需求

- 进度放在总览顶部（人已确认）。
- 游戏化必须是真实数据隐喻：计划、盘上、完成、分支产物分开显示，不合成假百分比。

## 设计

在 `viewOverview` 的状态卡之前插入 `renderProgressBand`，只消费已有聚合响应；
样式用纯 CSS 分段轨道 + 状态点 + 里程碑灯，`prefers-reduced-motion` 下关闭过渡。

**前端已按 ADR-182 拆成单职责模块**：`app.js` / `styles.css` 是组装文件（由
模块按序拼接生成，守卫测试要求二者逐字等价）。实际改动写进对应模块，
然后重新生成组装文件；只改组装文件会被守卫测试判红。

## 验收标准

1. **AC-01 位置与口径**：`renderProgressBand` 在 `viewOverview` 中状态卡之前；三层计数全部来自现有聚合响应；任何位置不得出现合成完成度百分比。
2. **AC-02 轻量游戏化与降级**：只用 CSS 分段轨道、状态点、里程碑灯、静态双环 beacon；无 canvas/图表库/SSE/成就持久化；`prefers-reduced-motion` 关闭过渡。
3. **AC-03 手机端**：720px 断点下仪表带单列堆叠、chip/版本卡/按钮触摸目标 ≥44px、无横向滚动；保留现有 `<details>` 展开状态。
4. **AC-04 性能不回退**：不新增 `/api/slices` 重复调用，不新增慢请求；轮询不重叠。
5. **AC-05 测试**：上述结构断言分别落在 `web-overview-information-architecture`、`web-cockpit-readability`、`web-mobile-usability` 中。

## 边界（规格里已定）

- 不做分页、虚拟滚动、SSE、WebSocket、常驻进程。
- 不引入新依赖（无图表库、无框架）。
- 不改服务端 API 聚合文件（服务端字段已在 A 片落地）。

## 起跑前预检

- 命令：`node scripts/build.mjs`

## 验证约定

起跑预检期望：构建成功；测试在隔离 worktree 重跑并以隔离结果为准。
