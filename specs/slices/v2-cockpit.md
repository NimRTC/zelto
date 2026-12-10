# Slice: v2-cockpit

## 目的
本切片实现多工作区驾驶舱的核心能力：支持同时挂载多个工作区，按 agent 或工作区维度展示执行进度，通过前端页面与 API 对单个 agent／工作区发起拉闸；并依据 ADR-161 保证工作区之间事件、状态、配置严格互相不可见。同时补齐驾驶舱的两个日常缺口：**执行期间自动提供驾驶舱地址**，以及**把停机原因完整展示出来**（分类、原因、细节、下一步）。

## 范围

要改的（这些是 agent 会去改的文件）：
- `src/core/workspaces/**`
- `src/core/stall/facts.ts`
- `src/adapters/web/api.ts`
- `src/adapters/web/frontend/app.js`
- `src/adapters/web/frontend/styles.css`
- `src/adapters/web/index.ts`
- `src/adapters/web/frontend.ts`
- `src/cli/commands/run-cockpit.ts`
- `src/cli/commands/core-slice.ts`
- `src/cli/commands/info-help.ts`
- `src/cli/commands/catalog.ts`
- `src/cli/commands/completion.ts`
- `tests/run-cockpit-autostart.test.ts`
- `tests/stall-facts.test.ts`
- `tests/web-stall-facts.test.ts`
- `tests/acceptance/v2-cockpit/acceptance.test.cjs`

只读参考（不得修改，agent 只许读）：
- 只读 `src/core/events/**` —— 沿用现有 `.zelto/events/<streamId>/events.jsonl` 事件布局与归档查询方式，作为进度展示与拉闸状态读取的依据；本片只对接，不修改事件流实现
- 只读 `src/core/halt/**`、`src/cli/commands/halt.ts`、`src/adapters/process-tree.ts` —— 前端/API 拉闸需要复用已有的可靠、幂等拉闸机制，本片不自行实现进程终止逻辑
- 只读 `src/core/slice/**`、`src/core/spec-snapshot/**` —— 读取切片状态机对外提供的 slice id 列表与 frozen 状态流转，用于驾驶舱展示与拉闸后的状态反馈；本片不修改这些模块
- 只读 `src/core/stall/types.ts`、`src/core/stall/next-step.ts`、`src/core/stall/classifier.ts` —— 分类枚举与下一步映射是既有实源，本片只读不另立分类表

## 需求

### R1 执行期间自动提供驾驶舱地址（`zelto run`）

人跑 `zelto run`（含 `--parallel`）时，不必另开终端跑 `zelto web`，也能拿到驾驶舱地址。

- 默认在**交互终端**（stdin 与 stdout 都是 TTY）下自动启动驾驶舱，端口由系统分配（`--port 0` 语义），启动时把**真实地址**打印出来。
- 以下情况不启动：`--no-web` 显式关闭；`--json`（stdout 必须是纯 JSON）；`--dry-run`（不起跑）；`--detach`（后台跑）；非交互终端（CI / 管道 / 后台）。
- 驾驶舱随 run 结束而关闭（正常结束、失败、Ctrl+C 都关），**不留后台进程**（C1：无常驻 daemon）。
- 驾驶舱启动失败**不拦**切片执行，只告警并给出原因。

### R2 停机原因完整展示（CLI 与 Web 同一实源）

人看到「停机」时，要能直接知道**为什么停、停在哪一步、花了多少、下一步做什么**，不用自己翻事件流。

- 分类枚举共 10 个（`src/core/stall/types.ts`），每个都必须有**中文名**：权限确认 / 环境失败 / 上下文耗尽 / 认知卡壳 / 计划门禁 / 预算耗尽 / 门禁重试耗尽 / agent 提问 / 人工拉闸 / 配额耗尽。认不出的分类**原样返回**，不吞信息。
- 原因与数字取自该切片**最后一条** `stall.classified` 事件（事件流 append-only，最后一条即现状），包括但不限于：预算的已花 / 上限、自动重试次数、退出码、拉闸理由、提问 id、配额恢复时间、拉闸范围。
- **没有事件可依据时不编数字**：按分类给出兜底原因，细节为空。
- 下一步建议与 `stallNextStep` 的映射一致（不另写一份）。
- 判定逻辑只在 `src/core/stall/facts.ts` 一处实现；CLI（`zelto stall <id>`）与 Web（`/api/stalls`、`/api/summary`、前端）都调它，**不得在 Web 侧另立分类表**（C3）。
- Web 侧展示：`/api/stalls` 每行带 `stallLabel` / `stallSummary` / `stallDetails` / `nextStep`；`/api/summary` 的停机清单带 `stallLabel` / `stallSummary`；前端停机视图以卡片呈现（分类徽标 + 原因 + 细节 + 下一步），概览停机清单带「原因」列，切片徽标 tooltip 用中文名 + 原因。

## 验收标准

1. **AC-01 自动启动的判定**：交互终端下 `zelto run <id>` 默认启动驾驶舱并打印地址；`--no-web`、`--json`、`--dry-run`、`--detach`、非 TTY 任一成立时不启动。验证方式：`tests/run-cockpit-autostart.test.ts` 逐条件断言 `shouldStartCockpit`。
2. **AC-02 驾驶舱随 run 关闭**：run 结束后驾驶舱不再监听（正常结束、失败、Ctrl+C 都关）。验证方式：代码审阅确认 `finally` 中调 `cockpit.stop()`，且 `stop` 幂等；不留后台进程。
3. **AC-03 启动失败不拦执行**：驾驶舱起不来时只告警，切片照常跑。验证方式：代码审阅 `startRunCockpit` 的 catch 分支返回 null；手动用被占用端口复现。
4. **AC-04 分类中文名完整**：10 个分类都有中文名，认不出的分类原样返回，null 返回 null。验证方式：`tests/stall-facts.test.ts`「停机事实：分类名」。
5. **AC-05 原因与细节来自最后一条事件**：预算耗尽展示已花/上限；拉闸展示理由原文；只看最后一条，旧事件的细节不出现。验证方式：`tests/stall-facts.test.ts`「停机事实：原因与细节」。
6. **AC-06 不编数字**：没有事件时按分类兜底，细节为空。验证方式：`tests/stall-facts.test.ts` 对应用例。
7. **AC-07 端点带出完整信息**：`/api/stalls` 每行带中文分类、原因、细节、下一步；`/api/summary` 的停机清单带中文分类与原因；无事件的片只有状态文件计数、没有事件字段。验证方式：`tests/web-stall-facts.test.ts` 起真实服务器发真实请求。
8. **判定不分叉**：CLI 与 Web 都用 `core/stall/facts.ts`。验证方式：代码审阅 `src/cli/commands/info-help.ts` 与 `src/adapters/web/api.ts` 的调用点。

## 设计

### 驾驶舱的自动启动（R1）

- 入口在 `src/cli/commands/run-cockpit.ts`，只有两个函数：
  - `shouldStartCockpit(args)`：纯谓词，不碰进程、不起服务。参数否决优先（`--no-web` / `--json` / `--dry-run` / `--detach` 任一出现即 false），否则看 `process.stdin.isTTY && process.stdout.isTTY`。
  - `startRunCockpit(args)`：谓词为 true 时才 `new WebServer({ port: 0 })` 并 `start()`，返回 `{ url, stop }`；失败只 `console.error` 告警并返回 `null`。
- `core-slice.ts` 的单片 `run` 与 `runParallel` 都在拿到句柄后于 `finally` 调 `await cockpit.stop()`，与 run 同生共死（C1：不留常驻进程）。`stop` 由 `WebServer.stop()` 保证幂等。
- 端口 0 由系统分配，`server.url` 是启动后的真实地址，打印给人看。
- `--no-web` 同步登记进 `catalog.ts` 与 `completion.ts`，保证帮助与补全不漏参数。

### 停机事实的单一实源（R2）

- `src/core/stall/facts.ts` 是唯一判定点，纯函数、只读传入的事件列表（C3：不调模型、不触网）：
  - `stallClassLabel(cls)`：`StallClass` → 中文名 的映射表；未知字符串原样返回，`null` 返回 `null`。
  - `stallFacts(cls, events)`：取**最后一条** `stall.classified`（append-only，最后一条即现状），从 payload 里「取到才显示」地提取已花/上限、自动重试、退出码、拉闸理由、提问 id、配额恢复时间、拉闸范围，组成 `{ label, summary, details, nextStep }`。
  - 无事件可依据时：按分类给兜底原因，`details` 为空 —— 绝不编数字。
  - `nextStep` 复用既有的 `stallNextStep` 映射，不另写一份。
- 两个消费方都只调用它，不各立分类表：
  - CLI：`info-help.ts` 的 `zelto stall <id>` 打印中文名、原因与结构化细节。
  - Web：`api.ts` 的 `/api/stalls` 与 `/api/summary` 在每行附 `stallLabel` / `stallSummary` / `stallDetails` / `nextStep`；前端 `app.js` 只做展示（卡片 = 徽标 + 原因 + 细节 + 下一步）。
- 状态文件里的 `slice.stall`（分类、autoResolved、gateRetries）是计数来源；事件流是原因与细节来源。两者都缺时退回兜底，不互相编造。

### 测试与验收的落地方式

- 单测：`tests/run-cockpit-autostart.test.ts`（逐条件断言谓词）、`tests/stall-facts.test.ts`（分类名 / 最后一条 / 不编数字）、`tests/web-stall-facts.test.ts`（起真实 `WebServer` 发真实请求）。
- 验收：`tests/acceptance/v2-cockpit/acceptance.test.cjs` 逐条对应 AC-01～AC-08；只在临时目录里自造切片与事件流，不依赖未入库的 `.zelto` 本地状态。

## 风险

1. 停机原因依赖 `stall.classified` 事件 payload 的字段名（`spent` / `limit` / `retryCount` 等）。写入方若改字段名，展示会静默退回兜底原因。应对：细节读取一律「取到才显示」，不假设字段必存在；字段名变化时由事件契约（C4）审查兜住。
2. 自动启动驾驶舱与「无常驻 daemon」只隔着一个生命周期约束。应对：驾驶舱只在 run 进程存活期间存在，`finally` 关闭、`stop` 幂等、启动失败不拦执行；不提供任何后台保活。
3. 多工作区（`src/core/workspaces/**`）的部分仍是设计方向，缺少已批准的需求正文。应对：本片的 R1 / R2 已可判定；多工作区能力在本节补齐前不进入实现。
