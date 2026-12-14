# Slice: adr-174-plan-signals

## 目的

按 ADR-174 §3.6 / §3.7 / §3.8 把「计划期就能看到的风险」提前暴露：
合并顺序按实测冲突预演排出、跨版本冲突进计划输出、
亲和上下文带上前序片的对外接口摘要。三条都只读、不改准入。

## 范围

- `src/core/sched/merge-plan.ts`（合并序预演的排序算法，纯计算）
- `src/cli/commands/merge.ts`（`merge plan` 里调用预演并写 `merge.planned`）
- `src/core/sched/cross-version.ts`（跨版本冲突的结构化输出）
- `src/cli/commands/execution-plan.ts`（版本计划确认页与 `version start` 计划输出接警告）
- `src/core/sched/affinity-context.ts`（前序片接口摘要的确定性提取）
- `src/core/parallel/`（摘要提取的纯函数，如需要）
- `tests/adr-174-plan-signals.test.ts`
- `docs/adr/adr-174-parallel-and-long-run-throughput.md`（落地记录）

## 验收标准

1. `zelto merge plan` 在有多片待合并时，用 `git merge-tree --write-tree` 两两预演，
   排出预估冲突最少的合并序；预演结果（每对的冲突文件数）写进 `merge.planned` 事件。
   `--plan` 预览输出里多一列「预估冲突」。预演只读，不合并任何东西。
2. 跨版本冲突（两个版本碰同一批文件）以**警告**形式出现在版本计划确认页与
   `version start` 的计划输出里；不阻断（与 D5-B 一致），`--strict` 时阻断。
3. 亲和上下文（`buildAffinityContext`）带一份前序片的「对外接口摘要」：
   从冻结规格与已合入 diff 确定性提取导出符号/接口；提取不了就明说「无摘要」，
   不猜。它仍是只读建议（C7），不参与准入与门禁判定。
4. 三条都不引入模型调用或网络访问（C3）；新增事件/字段若改变契约，同步更新计数与文档。
5. `zelto check` 通过；快测全绿（除 main 上既有的环境性失败）。

## 设计

- 预演排序：先按依赖拓扑得到合法序，再用 merge-tree 两两预演冲突数做局部优化
  （稳定排序，结果确定性；同一输入同一输出）。
- 跨版本冲突只是「呈现位置」的变化：同一个检出函数，多两个调用点。
- 接口摘要只从文件内容确定性提取（正则/语法片段），不调模型；提取失败返回 null 并说明原因。

## 风险

- merge-tree 预演对大型仓库是 O(n²) 次 git 调用：只在 `merge plan` 显式请求时做，
  默认计划路径不跑；超过阈值时只预演相邻对并说明「部分预演」。
- 摘要可能不完整：宁可说「无摘要」，也不给一份会误导的摘要。
