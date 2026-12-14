# Slice: gate-pipeline-parallel

## 目的

让并行批次的**门禁②**不再在批次末尾串行执行，而是每片 agent 一结束就开始验，
从而把阶段墙钟从 `max(agent) + Σ(gate)` 压到约 `max(agent + gate)`。

当前 `executeSlicesParallel` 的 Phase 6 是逐片 `for` 循环，
每片 `await autoGateAfterRun(st.id)`。N 片的门禁时间线性相加，
在长项目里常常比 agent 本身还长。

## 范围

- `src/cli/commands/parallel-executor.ts`
  - Phase 5/6 的收尾：把「写集审计 → 状态回写 → 门禁② → 签名请求」挂到
    每片自己的 promise 上（agent 结束即开始），或阶段内并发跑门禁。
  - 拉闸 / 预算 / 提问 / 失败的片**依旧不进门禁**，语义不变。
- `tests/parallel-run.test.ts`（或新建）：门禁并发行为的回归用例。

## 验收标准

1. 两片以上并行、门禁耗时可观测时，批次总时长显著小于
   「agent 全部结束 + 门禁逐个串行」之和（测试用可控延时断言）。
2. 每片的门禁仍在该片**自己的 worktree** 里执行，口径与手动 `zelto gate` 一致。
3. 被拉闸、被预算闸门拦下、停机、提问的片**不进门禁**，不发签名请求
   （与现有行为逐条一致）。
4. 一片门禁失败不影响其它片门禁继续跑；最终小结仍逐片报告通过与否。
5. 写集审计（`enforceWriteSet`）仍在门禁**之前**，且失败片同样审计
   （不因并发化而漏掉兜底）。
6. 并发数受批次并发上限约束（若该切片未落地，则本片先并发门禁但暂不引入上限，
   并在设计里写明）。
7. `npm test` 全绿、`npm run lint` 通过、`tsc --noEmit` 干净。

## 设计

### 现状

```
Phase 5: Promise.allSettled(每个 agent 跑完)
Phase 6: for (片) { 审计; transit; 门禁; 签名 }
```

### 目标

```
每片: agent 跑完 → 审计 → transit → 门禁 → 签名   （在同一个 promise 里）
Phase 5': Promise.allSettled(每片的上面整条流水线)
```

### 为什么可以并发

- 每片在自己的 worktree 里跑门禁，构建产物、测试产物互不重叠。
- 构建锁（`scripts/build-lock.mjs`）的根取自**脚本自身位置**，
  不是 cwd（`scripts/test.mjs` 的 `root` 就是这么算的）——
  每个切片 worktree 有自己的一份锁，门禁之间**不互抢同一把锁**。
  这一点已核对，不是假设。
- 门禁的输入是 agent 留下的现场，agent 一结束现场就定稿，不依赖别的片。

### 不该并发的部分

- 签名请求与状态迁移仍要串行写事件（事件流是 append-only 的单文件）？
  不需要 —— 事件追加有锁（ADR-149 统一追加），并发追加是安全的。
  但**小结输出**仍集中打印，避免多进程输出交错。

### 收尾顺序（不能换）

仍保持 ADR-129 二的顺序：先落事实（`run.finished` / `run.aborted`），
再改任务文件，最后释放预约。并发化只改变「各片之间并行」，
不改变「单片内部的顺序」。

## 风险

- 门禁并发会同时跑 N 个构建/测试，机器压力大；需要 `maxConcurrency` 时
  由调用方限制（与 ADR-174 §2.3 联动）。
- 进度输出交错：收尾阶段的日志要逐片缓冲，最后统一打印。
- 现有的「门禁失败 → 不签名」路径必须在并发下仍然逐片成立。
