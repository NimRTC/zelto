# Slice: v2-contract-evolution

## 目的
版本 v1 — 契约演进检查强化（模块 契约演进检查强化）

## 范围
- `src/core/contract/**`
- `src/cli/commands/contract.ts`
- `contracts/schemas/**`

## 验收标准

1. 契约变更被正确识别：对比同一份 schema 的 baseline 与 candidate 时，字段增删、类型变更、必填性变更、枚举收缩等都被判成对应的变更类型；验证方式：`zelto contract check --baseline <ref> --candidate <ref>` 对每种变更各给一条结构化结果（`{ path, kind, breaking }`）。
2. 破坏性变更产生明确事件：出现删除字段、收紧类型、新增必填项这类破坏性变更时，事件流追加 `contract.breaking` 事件（含变更清单）；验证方式：跑完 check 后 `zelto events <id>` 能读到该事件。
3. 门禁反馈：存在破坏性变更时命令以非零退出码结束，并打印人可读的变更摘要；验证方式：故意改坏一个 schema，`npm test` 或 `zelto contract check` 失败且摘要点名具体字段。
4. 非破坏性变更不误报：新增可选字段、放宽枚举等通过，退出码 0；验证方式：对应用例。

## 风险

- 变更类型判定不全：以 `contracts/schemas/**` 为真源，先覆盖四类，其余按实际遇到的变更补。
- JSON Schema 语义复杂（allOf/anyOf/$ref）：第一版只对拍平后的属性路径做判定，遇到无法解析的构造时宁可判「不可判定」并提示人，不静默放行。
