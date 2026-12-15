# Slice: v2-halt-resume-cli

## 目的
把 v1 的拉闸快照核心接线到 CLI：`zelto halt` 在处置活着的 agent 运行后，为每个被打断的切片写入一份可校验的拉闸快照（执行位置、会话、stdout/stderr 尾部证据，复用 `core/halt` 的 `captureHaltSnapshot`，原子落盘）；`src/cli/commands/resume-guard.ts` 新增续跑规划守卫：基于 `core/lifecycle` 的 `planResume` 汇总事实并返回「从快照续跑 / 全量重跑 + 逐条理由」，默认倒向全量重跑，只读不写状态。真正的 `zelto resume` 命令处理器不在本片写集内，本片只提供其消费的规划接口与 halt 侧落盘。

## 范围
要改的（这些是 agent 会去改的文件）：
- `src/cli/commands/halt.ts` —— 拉闸处置后采集并落盘 halt 快照，输出中报告快照落点。
- `src/cli/commands/resume-guard.ts` —— 新增续跑规划导出函数（不改变既有 `installResumeGuard` 行为）。

只读参考（不得修改，agent 只许读）：
- 只读 `src/core/halt/**`（`captureHaltSnapshot`/`readHaltSnapshot`/`judgeResume`）、`src/core/lifecycle/resume.ts`（`planResume`）—— 只调用，不修改快照格式与判定规则。

## 需求
来源：已确认需求 `req-1797337970621` H 类（halt 保存可恢复快照含执行位置/会话/输出尾部证据；resume 优先从卡点续跑，不安全时明确说明并回退全量重跑）与 v1-halt-snapshot-core 既有判据。

- 快照落盘走 core 的原子写；读不回或摘要对不上按「无可用快照」处理，不猜测。
- 规划守卫只读：不启动 agent、不改切片状态、不写事件；结论必须带逐条理由。
- 进程存活未知或会话续接能力未知时按不安全处理（默认全量重跑）。

## 验收标准
1. halt 落盘快照：构造一个带活会话记录（`status: running`、存活 pid 可注入/可跳过真实进程）的场景调用 halt 的快照采集路径，断言快照目录下该切片的快照文件存在且可被 `readHaltSnapshot` 读回、摘要校验通过；验证方式：以临时 `.zelto` 目录运行导出函数后读盘断言（真实进程依赖项按测试平台跳过并注明）。
2. 无活运行时 halt 不伪造快照：空场景下运行 `zelto halt`（临时仓）断言不新建任何 halt 快照文件、退出 0；验证方式：子进程运行后枚举快照目录断言为空。
3. 规划守卫对「无快照」判全量重跑：对不存在快照的切片调用规划函数，断言结论为 `full-rerun`、`sessionId` 为 null、`summary` 含「全量重跑」且理由非空；验证方式：临时仓注入后调用断言。
4. 规划守卫不写状态：调用前后切片文件与事件文件内容哈希不变（规划只读）；验证方式：调用前后递归哈希比对。
5. 规划守卫满足全部安全事实时才判从快照续：以可控事实（可续状态、进程已死、会话可真续、工作目录存在、无 run 结论、快照为当轮）调用规划/判定链，断言结论 `resume-from-snapshot` 且 `sessionId` 等于快照中的会话 id；任一事实改为不安全（如进程存活未知）则回退全量重跑；验证方式：两组注入断言。
6. 既有行为无破坏：`installResumeGuard` 仍可导入且签名不变；`zelto halt --help` 与 `--list` 行为不变（退出 0）；验证方式：导入断言 + 子进程运行断言。
7. 本片变更只落在写集内（状态读，ADR-075）：改动仅 `halt.ts`、`resume-guard.ts`，交付物在盘且可导入。

## 风险
- 真正的 resume 命令处理器不在本片写集内：本片不能改它，规划接口先行落点，处理器接线须另片；应对：AC 只断言规划接口与 halt 落盘，不断言 resume 命令行为变化。
- 跨进程场景下 agent 输出尾部不在 halt 进程内：快照如实记录可得字段（会话/位置），输出尾部为空亦为事实不伪造；应对：AC1 只断言快照可读回与摘要通过。

## 目录分级（默认授权，ADR-171）

| 目录 | 默认 |
|---|---|
| `interop/**`、`tests/**`、`examples/**`、`tools/**`、`docs/**` | 可写（driver/夹具层） |
| `src/modules/<本片模块>**` | 可写（只限本片所属模块） |
| `src/engine/**` 及其他产品模块 | 只读 |
| `policy/**`、`.zelto/**`、`.github/workflows/**` | 硬保护域（不可授权，C5） |

## 夹具依赖清单

- 夹具：无外部夹具；临时仓与会话记录由验收测试自身构造。

## 起跑前预检

- 命令：`npm run build`（退出码 0 = 通过）
