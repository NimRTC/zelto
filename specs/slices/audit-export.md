# Slice: audit-export

## 目的
在事件流（C4，append-only）之上提供**审计导出**能力：把某个切片、版本或整个项目的事件导出为
可对接 SIEM / 工单系统的结构化数据（JSON / JSONL），并支持按时间与类型过滤。
导出是**只读**操作：不修改、不裁剪、不重排事件。

## 范围

要改的（这些是 agent 会去改的文件）：
- `src/core/audit/**` —— 导出逻辑（纯计算 + 文件读取，C3）
- `src/cli/commands/audit.ts` —— `zelto audit export` 命令入口
- `src/cli/commands/catalog.ts` —— 登记新命令
- `tests/acceptance/audit-export/acceptance.test.cjs` —— 验收测试

只读参考（不得修改，agent 只许读）：
- 只读 `src/core/events/stream.ts`、`src/core/events/chain.ts` —— 事件读取与链校验的既有接口
- 只读 `src/core/audit/trail.ts`、`src/core/audit/baseline-snapshot.ts`、`src/core/audit/attribution.ts` —— 既有审计读取逻辑，导出应复用而不是重写

## 需求

### R1 按范围导出
`zelto audit export --slice <id>`、`--version <label>`、`--all` 三种范围，至少一种必选。

### R2 结构化输出
默认输出 JSONL（每行一条事件 envelope，原样保留）；`--format json` 输出单个 JSON 数组。
字段至少包含：事件时间、类型、归属键、摘要字段。不丢字段、不臆造字段。

### R3 过滤
支持 `--since <ISO>`、`--until <ISO>`、`--type <event-type>`（可重复）。

### R4 只读与链状态
导出只读；`--verify` 时附带链校验三态（ok / broken / no-chain，ADR-105），
不因断链而拒绝导出，但必须在输出头标注状态。

### R5 不导出敏感内容
默认不导出 `credential` 类事件的明文载荷；导出元数据与脱敏占位。

## 验收标准

1. **AC-01 范围选择**：三种范围各自可用；都不给时报用法错误。验证方式：`tests/acceptance/audit-export/acceptance.test.cjs`。
2. **AC-02 原样保留**：导出行数与事件文件行数一致，字段逐一相同（--all 无过滤时）。验证方式：验收测试逐行比对。
3. **AC-03 过滤**：since/until/type 过滤结果正确，边界含端点。
4. **AC-04 只读**：导出前后事件文件哈希不变。验证方式：验收测试对比哈希。
5. **AC-05 链状态**：`--verify` 输出带三态；断链时仍导出并标注。
6. **AC-06 脱敏**：credential 类事件不含明文。

## 不包含
- 不做远端上传 / 对象存储归档（远期）
- 不做事件压缩（由现有事件流归档切片负责）

## 风险
1. 导出时若顺手「整理」事件顺序，会破坏追溯证据。应对：原样输出，只过滤不改写。
2. 敏感信息泄露。应对：默认脱敏 + 验收测试守住。
