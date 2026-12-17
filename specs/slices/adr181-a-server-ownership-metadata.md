# Slice: adr181-a-server-ownership-metadata

## 目的

实施 ADR-181 一期（展示分组）的**服务端一半**：`/api/slices` 的 `SliceSummary`
纯加法携带归属元数据 `group`（类别、序位、版本、计划状态），
并让行序来自版本计划数组位置，而不是 `updatedAt`。
前端消费它的那一半在后续切片里做。

## 范围

要改的（写集，与切片状态文件一致）：

- `src/adapters/web/api.ts`
- `tests/web-slices-cockpit.test.ts`
- `tests/acceptance/adr181-a-server-ownership-metadata`

只读参考（不得修改）：

- 只读 `scripts/build.mjs`（起跑预检调用它，本片不改构建脚本）
- 只读 `src/core/slice/ownership.ts` —— 唯一归属判据 `classifySliceOwnership`
- 只读 `src/core/version/plan.ts` / `src/core/version/store.ts` —— 版本计划顺序与状态
- 只读 `docs/adr/adr-181-slice-ownership-governance-and-cockpit-grouping.md` §6、§8、§11 一期口径

## 需求

- `/api/slices` 允许纯加法字段（人已确认）；不改事件契约、不改状态 schema、不改 `SliceData`。
- 分类只复用 `classifySliceOwnership`，不另写一套判据。

## 设计

在 `api.ts` 的 `slices()` 聚合里，为每个 `SliceSummary` 附加 `group`：
分类来自 `classifySliceOwnership`，序位来自版本计划数组位置；排序在服务端完成。

## 验收标准

1. **AC-01 归属元数据**：`SliceSummary` 携带 `group`，含 `key/category/reason/source/planId/planStatus/version/branch/order.group/order.slice`。分类抛出异常时保留 `unknown`，不得伪装成 `unassigned`。
2. **AC-02 服务端序位**：计划内切片按 `planId + version + slices[]` 数组位置排序，与 `updatedAt` 无关；非计划类别按固定类别序 + 现有稳定顺序。
3. **AC-03 测试**：`tests/web-slices-cockpit.test.ts` 断言字段齐备、分类失败保留 `unknown`、反转时间戳后行序不变。

## 边界（规格里已定）

- 不碰前端（后续切片）。
- 不改 schema、事件类型、状态文件结构。
- 不新增慢接口、不引入 WebSocket/SSE、常驻进程。

## 起跑前预检

- 命令：`node scripts/build.mjs`

## 验证约定

起跑预检期望：构建成功；测试在隔离 worktree 重跑并以隔离结果为准。
