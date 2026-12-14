# Slice: adr-174-long-project-cost

## 目的

按 ADR-174 §3.5 收口长项目的线性成本：hook 预检不再每次全量、
事件流不再无限增长、worktree 不再每次重装依赖。

## 范围

- `src/hook/`（预检增量缓存：本地轻量、CI 全量、可失效）
- `src/core/events/`（事件归档的读路径：查询跨活动文件与归档文件）
- `src/core/archive/`（归档策略的纯函数：按阈值切分、确定性地搬移）
- `src/cli/commands/shared.ts`（worktree 依赖准备接 junction 共享）
- `src/worktree/`（依赖共享的实现：junction 优先，失败退回重装）
- `tests/adr-174-cost.test.ts`
- `docs/adr/adr-174-parallel-and-long-run-throughput.md`（落地记录）

## 验收标准

1. hook 预检缓存：同一输入（策略哈希 + 路径 + 操作）在本地命中缓存时跳过重复计算；
   CI 环境（检测到 CI 环境变量）强制全量、不读缓存；
   策略哈希或 anchor 变化时缓存自动失效（键里含策略哈希，不做手动作废）。
   缓存不改变任何判定结果 —— 命中与否，结论必须一致。
2. 事件归档：活动事件文件超过阈值时，把旧段搬到归档文件（append-only，
   归档本身不改写已归档内容），事件哈希链保持不变；
   读取/查询接口跨活动文件与归档文件，`zelto events` 与审计核对结果不变。
3. worktree 依赖共享：Windows 上优先用 junction 指向主仓 `node_modules`
   （方向正确、可删除）；创建失败（权限、跨卷等）时退回原来的重装路径并说明原因。
   共享失败不得让切片跑不起来。
4. 三条都不改变判定语义（C3），状态仍只在文件里（C1），归档不删事件（C4）。
5. `zelto check` 通过；快测全绿（除 main 上既有的环境性失败）。

## 设计

- 缓存键 = 策略哈希 + 规范化路径 + 操作；缓存存 `.zelto/` 下的文件，不引入常驻进程。
- 归档是纯函数：给定活动文件内容与阈值，输出「活动段 + 归档段」，搬移只做追加。
- junction 用 `fs.symlinkSync(target, path, 'junction')`，失败时捕获并退回。

## 风险

- hook 缓存若键不完整会给出错误结论：宁可少命中（键过严），不可错命中。
- 归档若破坏哈希链会让审计核对失败：归档保留原始行，不重排、不改写。
- junction 在跨卷或非管理员下会失败：必须退回，不能失败即中止。
