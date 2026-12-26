# ADR-189：跨后端改绑（zelto rebind）—— 配额墙之后「换一个人来做同一件事」

- **状态**：已接受（Accepted，2026-12-27 实施并随 PR 提交）
- **日期**：2026-12-27
- **相关**：ADR-142（配额墙不可自动恢复）、ADR-133（ACP / adapter 选择）、ADR-035（预算闸门）、
  ADR-190（交接单）
- **关联约束**：C1、C3、C6

---

## 1. 摘要

`usage_limit` 与 `cognitive_stuck` 有一个共同点：**同一个后端再试一次不会变好**。
ADR-142 决策六据此把服务端配额定为「不可自动解决」—— 这是对的，重试只会再撞一面墙。

但「同一个后端不能重试」不等于「这件事只能停着等人」。多窗口并行时的真实做法是：
**把这一片交给另一个后端继续**。写集、基线、验收判据全都不变，变的只有「谁来写」。

`zelto rebind` 把这件事记成一条**一次性、留痕、不自动执行**的指令。

## 2. 动机与实证

| 现状 | 位置 | 缺的是什么 |
|---|---|---|
| 配额墙被识别为独立分类，且不可自动恢复 | `src/core/stall/classifier.ts`、`src/core/stall/usage-limit.ts` | 认得墙，但**没有换路的动作** |
| `cognitive_stuck` 是 `attempts>=2` 的兜底标签 | `src/core/stall/classifier.ts` | 认得「钻牛角尖」，但没有「换个人接着想」的凭据 |
| `--adapter` 能选后端 | `src/cli/commands/core-slice.ts`（`zelto run`） | 只能由人当场敲；跨窗口接手时信息丢了 |

也就是说：zelto 已经有「换后端」的能力，缺的是**把换后端这件事记下来、
让下一个窗口/下一条命令能照着执行**。没有这一步，换后端就只是人脑子里的一次操作，
事件流里看不出「这一轮到底是换了后端，还是原地又试了一遍」。

## 3. 决策

### 决策一：改绑是「指令」，不是「历史」

`.zelto/rebind/<sliceId>.json`，一个切片同时只有一份待消费的改绑（C1）。
历史（谁改过几次、谁消费的）在事件流里：`rebind.created` / `rebind.consumed`。
指令可以被覆盖，历史不能被覆盖 —— 两者不该放同一个文件。

### 决策二：一次性，且**真的起跑了才销账**

`zelto run` 在没有 `--adapter` 时读改绑记录，用一次即写 `consumedAt` + `consumedByRun`。
销账点在**适配器造好、runId 已定之后**：之前还有 worktree、写集预约、agent 命令探测
这些会失败的步骤。若在「决定用谁」时就销账，那些步骤一失败，人手里唯一的那次改绑就
白烧了 —— 而下一轮会静默回到旧后端，界面完全看不出来。

### 决策三：`--adapter` 永远赢

命令行是**这一刻**人的意志，比盘上一条昨天的指令新。改绑只在「人没指定」时生效。
同理，`consumedAt !== null` 的记录不再生效 —— 否则「换过一次」会悄悄变成「以后都换」。

实现上把结果写回同一个 `adapterType` 变量，而不是再引一个 `effectiveAdapter`：
`run` 内部有四处按它取后端（agent 命令、harness、写集守卫、适配器工厂）。
留两个变量，迟早有一处忘了改 —— 于是「表面换了后端，实际还按旧后端装钩子」，
**判定静默失效**，这是最坏的一种错。

### 决策四：建的时候不猜

`zelto rebind` 建之前校验四项，任一不过就拒绝：

| 校验 | 理由 |
|---|---|
| `to` 必须在合法后端名单里 | 名单来自 `EXECUTOR_KINDS`（adapters 侧），**由 CLI 传给 core**（C6：core 不 import adapters） |
| `from` 不能等于 `to` | 换到同一个后端不算换人，直接 `zelto run` |
| `reason` 必须是封闭集合（`usage_limit` / `cognitive_stuck` / `manual`） | 写「别的原因」应该先开一个原因 |
| 已有指向别处的未消费改绑 → 拒绝 | 两条指令同时存在，下一轮到底听谁的说不清；要改先 `clear` |

### 决策五：不自动建、不自动切

「换到哪」是人的决定：可能另一条线正在改同一批文件，也可能那个后端的额度同样见底。
机器能确定的是「配额墙不会自己消失」，不能确定「换谁合适」。

因此 `zelto rebind` 只记录与校验；`zelto run` 只消费一条已经存在的人工指令。
`isAutoResolvable('usage_limit') === false` **保持不变**（ADR-142 不动）。

## 4. 影响面

| 文件 | 改动 |
|---|---|
| `src/core/rebind/types.ts` | 新增：记录类型、原因封闭集合 |
| `src/core/rebind/store.ts` | 新增：`.zelto/rebind/` 落盘（切片 id 校验、原子写） |
| `src/core/rebind/plan.ts` | 新增：建时校验 + `resolveRunAdapter`（谁赢的规则） |
| `src/cli/commands/rebind.ts` | 新增：`zelto rebind <id> --to ... / list / show / clear` |
| `src/cli/commands/core-slice.ts` | `run` 在缺省 `--adapter` 时消费改绑；起跑后销账 + 写事件 |
| `src/adapters/agent-command.ts` | 导出运行时名单 `EXECUTOR_KINDS`（`ExecutorKind` 由它派生） |
| `tests/adr-189-rebind.test.ts` | 新增：校验、一次性、`--adapter` 优先 |

## 5. 明确不做的事

- 不自动建改绑（不知道换谁合适）；
- 不改切片状态、写集、基线 —— 只换执行者；
- 不做「按 token 余额自动挑后端」（那需要读额度，属外部事实，且会把决定权从人手里拿走）；
- 不新增 codex 适配器：`ExecutorKind` 仍是 `claude-agent` / `claude-agent-sdk` /
  `cursor-agent` / `acp`。要接新后端，先有适配器，再有名单。
