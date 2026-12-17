# Slice: adr181-d-docs-closeout

## 目的

ADR-181 一期（A/B/C 三片）落地后收尾文档：更新 ADR-181 的一期状态行与
优化方向文档中已闭合的描述。不开新 ADR。

## 范围

要改的（写集，与切片状态文件一致）：

- `docs/adr/adr-181-slice-ownership-governance-and-cockpit-grouping.md`
- `docs/zelto-下一步优化方向.md`

只读参考（不得修改）：

- 只读 `scripts/build.mjs`（起跑预检调用它，本片不改构建脚本）
- 只读 `specs/slices/adr181-a-server-ownership-metadata.md`
- 只读 `specs/slices/adr181-b-cockpit-progress-band.md`
- 只读 `specs/slices/adr181-c-slice-page-from-server-group.md`

## 需求

- 只更新一期状态行与已闭合描述，不新增 ADR、不改已定决策。

## 设计

在 ADR-181 的一期状态行标注 A/B/C 已落地；在优化方向文档对应条目上加「已闭合」，
保留历史说明。

## 验收标准

1. **AC-01**：ADR-181 一期状态行反映 A/B/C 已落地。
2. **AC-02**：优化方向文档中对应条目标记为已闭合，不删除历史说明。
3. **AC-03**：无新 ADR 文件，无决策口径变化。

## 边界（规格里已定）

- 不碰源码与测试目录。

## 起跑前预检

- 命令：`node scripts/build.mjs`

## 验证约定

起跑预检期望：构建成功；文档改动以 diff 自查为准。
