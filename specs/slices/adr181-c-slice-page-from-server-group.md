# Slice: adr181-c-slice-page-from-server-group

## 目的

切片页只消费服务端 `group` 做默认分组与排序，删掉前端按 id 正则猜版本的
`groupLabelOf`；物理根信息降为行内徽标；整理行动队列与归档口径。

## 范围

要改的（写集，与切片状态文件一致）：

- `src/adapters/web/frontend/app.js`
- `tests/web-slices-cockpit.test.ts`
- `tests/acceptance/adr181-c-slice-page-from-server-group`

只读参考（不得修改）：

- 只读 `scripts/build.mjs`（起跑预检调用它，本片不改构建脚本）
- 只读 `src/adapters/web/api.ts` —— `group` 字段口径（A 片已落地）
- 只读 `src/core/slice/ownership.ts` —— 唯一归属判据
- 只读 `docs/adr/adr-181-slice-ownership-governance-and-cockpit-grouping.md` §6、§8、§11 一期口径

## 需求

- 前端只消费服务端的 `group`，不在前端重算归属。
- `frozen` 仍是待执行，不是归档。

## 设计

切片视图按 `group.key` 分组、按 `group.order` 排序；删除 `groupLabelOf`；
行动队列去重并封顶 8 条；过滤状态写入 hash。

## 验收标准

1. **AC-01 不再猜归属**：切片页默认按服务端 `group` 分组；源码中不存在按 id 正则推版本的逻辑（`groupLabelOf` 删除）；物理根信息降为行内徽标。
2. **AC-02 行动队列不重复**：`frozen` 留在所属组的待执行行；「需要我处理」行动队列最多 8 条；行动项在工作地图里不重复成完整表格；`completed/abandoned` 才进归档。
3. **AC-03 点击定位**：版本里程碑点击跳切片页并预置 `group` 过滤；过滤状态写入 hash。
4. **AC-04 测试**：`tests/web-slices-cockpit.test.ts` 结构断言覆盖上述行为。

## 边界（规格里已定）

- 不改服务端 API 聚合文件。
- 不改样式表（样式在 B 片；本片只动行为与结构）。
- 不改 schema、事件契约。

## 起跑前预检

- 命令：`node scripts/build.mjs`

## 验证约定

起跑预检期望：构建成功；测试在隔离 worktree 重跑并以隔离结果为准。
