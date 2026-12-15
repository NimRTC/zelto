# ADR-170 · 监督进程死亡后按 session-id 恢复登记 agent 提问

**状态**：**已实施**（2026-12-10 决策；实现见 `src/core/question/recovery.ts` 与 `tests/adr-170-question-recovery.test.ts`，状态行 2026-12-15 核对更正）
**日期**：2026-12-10
**决策者**：人（「按照你的建议继续」）
**相关**：ADR-013（agent 提问回路）、ADR-129（runId/任务文件）、
ADR-130（续跑 runId 归属）、ADR-139（resume 守卫重装）、ADR-140（ACP 会话续跑）、
ADR-047（agent 失败解卡）、ADR-053（死切片 reap）、C1（状态只在文件里）、
C4（append-only 事件流）、C9（写集预约强制）

---

## 1. 病灶（实测，NimRTC B1 切片，2026-12-10）

B1 规格要求 Chrome 与 NimRTC 音视频双向。agent 跑通 ICE+DTLS、音频双向、
artifact 齐全后撞到墙：`examples/demo-p2p/demo-p2p.cpp` 第 787 行在
`engine.open()`（第 819 行）之前读 `engine.video_source()`，该成员只在
`open()` 填充，故恒为 null → `video_fps` 恒 0 → 视频一帧未发；接收侧另有
SSRC 问题（jitter buffer 以 ssrc=0 建，Chrome 真实 SSRC 不被接受）。

根因在 NimRTC demo-p2p，不在 zelto。但 zelto 侧流程缺陷让问题暴露并放大：

- 监督进程此前已因输出管道截断退出；
- agent 按规格停下来以 `<<<ZELTO_QUESTION` 提问，**从未登记进待答队列**；
- 提问与后续答复一起丢失，切片最终以「进程已死 / dead」收场，无人能答。

## 2. 代码核实（与口头描述的出入）

待答队列**本身已经持久化**，无需新建通道：

- `.zelto/questions/` 的 `QuestionStore.raise()` 落盘问题记录
  （`src/core/question/`、`src/cli/commands/question.ts:177-204`）；
- 同步写 `question.raised` 事件（C4）；`zelto ask` 只读该队列。

丢失点在**登记时机**，不在队列：

- 问题只在收尾 `finishRun` 里登记——`detectQuestion()` 解析适配器
  `getOutput(sessionId)` 的末尾标记（`src/cli/commands/question.ts:182-183`，
  调用点 `src/cli/commands/run-finish.ts:365-368`；前台路径
  `core-slice.ts` 与并行路径 `parallel-executor.ts` 同样在收尾检测）。
- 监督进程路径（`src/cli/commands/supervisor.ts`）在 agent 退出后等到
  `finishRun` 才间接检测；若监督在 `finishRun` 之前死（输出管道截断
  即此形态），标记永远没被解析、没进队列。
- 无 `agent_question` 停机分类 → `src/core/stall/reap.ts` 不排除该切片 →
  按死切片处理（ADR-053 的排除条件恰好被绕过）。

另：孤儿 agent 的 `reattach` 已存在（P0-2，`zelto resume` 按
`agentSessionId` 反查进程表 + `supervisor.ts --reattach`），但它接管的是
**还活着**的 agent；本病灶是 agent 已以问题收尾退出、监督没走到登记，
reattach 覆盖不到。

## 3. 决策（已确认：退出边界登记 + 恢复扫描兜底 + 补齐输出持久化）

### 决策一：退出边界登记前移

agent 进程退出后、任何收尾步骤（门禁、审计、签字）之前，先登记提问并挂起。
登记点必须前移到所有可能失败/中断的收尾步骤之前——现状登记在
`finishRun` 的提问回路阶段（步骤 4），排在记账、写集审计之后；
任一前置步骤异常或监督在此之前死亡，提问都会丢。本片把登记提到收尾最前，
并保证登记本身永不抛（失败只记录，不阻断后续收尾对该事实的处理）。

### 决策二：恢复扫描兜底（三入口前置）

在 `stall --reap`、`zelto resume`、`zelto ask` 三个入口之前，先按
**持久化的 session-id** 重读适配器输出，补跑与收尾同构的登记逻辑：

- 输入只读文件（任务文件里的 `sessionId`、会话文件输出），纯确定性解析（C3）；
- 命中标记 → `QuestionStore.raise()` + `question.raised` 事件 +
  `suspendSliceForQuestion`（`agent_question`），与正常路径完全同构；
- 幂等：同一 `runId`+问题内容已登记过则不重复登记（以已落盘的
  question 记录 / 事件流判重，不靠内存）；
- 无标记 → 不改变任何状态（不编造问题）。

理由：提问丢失的本质是「注册动作只有一个执行时机」。解法是让注册成为
**可重放的派生动作**——任意时刻凭落盘输出都能重新推导，不需要在 agent
活着时抢时间登记。

### 决策三：补齐输出持久化缺口（恢复扫描的前提）

核查四个 adapter 的 `getOutput()`：`claude-agent` / `cursor-agent` / `acp`
都能从会话文件读回历史输出；**只有 `claude-agent-sdk` 只读进程内内存**，
监督进程一死输出无处可恢复——对它做恢复扫描是假修复。

故本片必须给 SDK 路线的输出增量落盘到会话文件
（`src/adapters/claude-agent-sdk/index.ts` + `src/adapters/session-store.ts`），
与其他 adapter 对齐。落盘只存文本输出，不改变判定（C7 不变）。

### 不做：运行中轮询提前登记

标记是 agent 回复的结尾，运行中截获半截标记会误登记，且 agent 可能在标记
后继续输出，竞态难收拾。退出边界登记 + 恢复扫描已覆盖全部死亡形态
（监督死在登记前、死在收尾中、agent 被杀），没有窗口留空。

## 4. 影响与不做什么

- 改：登记点前移（监督进程退出边界）、恢复扫描三入口（reap/resume/ask 前置）、
  SDK adapter 输出增量落盘；可能需核对任务文件 session-id 落盘时机。
- 不改：提问协议（`core/question/protocol.ts`）、队列格式、事件类型清单。
- 不引入：仅活在内存的提问状态（C1）；不碰模型判定（C7）。

## 5. 已定事项

1. 触发点：`stall --reap`、`zelto resume`、`zelto ask` 三入口前置恢复扫描（已确认）。
2. 不做运行中轮询提前登记（理由见 §3 末）。
3. B1 的 demo-p2p 越界授权（`examples/demo-p2p/demo-p2p.cpp` 一行重排序 +
   RX SSRC 修复）属另一仓/另一片，不在本 ADR 范围；人已批准收窄方案：
   只限该文件两处改动、不扩到 `src/**`，走独立小切片并声明 preflight 烟雾。
