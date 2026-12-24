# Slice: evolve-daily-loop

## Summary

完成 ADR-187 `zelto evolve daily` 的执行阶段：在独立目录中按人批准的 `approved.json`
与 `specHash` 锚点自动推进 `create → check → freeze → run → gate`，停在 `sign.requested`。

## 背景与依据

ADR-187 已接受：`docs/adr/adr-187-self-evolution-daily-loop.md`（§4 前置 2/3、D5、D6、D7）。
本切片接完 daily 执行阶段，绝不自动签字、自动合并、自动改规格。

## 范围（只读参考 + 写集）

- 只读 `approved.json` —— 人批准的候选与 specHash 锚点，由 daily 读取，本片不改
- 只读 `daily-YYYYMMDD.json` —— 每日幂等进度文件，由 daily 读写，本片不改
- 只读 `specs/slices/evolve-daily-loop.md` —— 本规格自身（冻结后不可改，改走 --refreeze）
- `docs/adr/adr-187-self-evolution-daily-loop.md`
- `src/core/evolve/planner.ts`
- `src/core/evolve/scan.ts`
- `src/core/evolve/approved.ts`
- `src/core/evolve/index.ts`
- `src/cli/commands/evolve.ts`
- `src/cli/commands/catalog.ts`
- `src/cli/commands/index.ts`
- `src/core/events/stream.ts`
- `src/core/audit/trail.ts`
- `contracts/schemas/event-envelope.json`
- `tests/adr-187-daily-loop.test.ts`
- `tests/adr-187-evolve-core.test.ts`
- `tests/acceptance/evolve-daily-loop/acceptance.test.cjs`
- `README.zh-CN.md`
- `docs/zelto-场景功能地图.md`
- `docs/zelto-开工包.md`
- `docs/zelto-技术架构.md`
- `docs/zelto-项目目标.md`

## 需求追溯

- ADR-187 §5 不变量自查（C1/C2/C3/C4/C5/C7/C9）
- ADR-187 §6 验收标准 2/3/4/5/7
- ADR-018（签字不自动合并）
- ADR-056（版本归属按 resolveSliceOwnership 解析）
- ADR-149（事件上链共享原语）

## 设计

纯计算规划器 `core/evolve/planner.ts` 根据批准条目与切片状态决定下一步动作；
`cli/commands/evolve.ts` 只做编排与 IO，调用与人工完全同一条 `zelto create/check/freeze/run/gate`
路径；停在 `sign.requested` 后不触发任何 sign/merge。

## 验收标准

1. `approved.json` 中 1 条通过 `specHash` 校验的条目，daily 自动走到 `sign.requested`，
   期间 `spec.frozen` 的哈希与批准锚点逐字节一致。
2. 同一天重复触发两次，`daily-YYYYMMDD.json` 幂等，不产生重复 `spec.frozen` / `run.started`。
3. 篡改已批准切片规格后重跑：产出 `evolve.spec_drift`，该片不执行，其余片不受影响。
4. 连续由 evolve actor 发起的 `sign.approved` / `merge.completed` / `version.integrated` 均为 0。
5. `pnpm test`（含 `arch-guard` 与 `event-contract-parity`）全绿。