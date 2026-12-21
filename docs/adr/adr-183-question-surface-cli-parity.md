# ADR-183：问答面与 CLI 对齐 —— 按问题 id 回答，而不是「一片只能答一条」

**状态**：已采纳（2026-12-21 补写；实现已于此前落地）
**日期**：2026-12-17 发现缺陷 / 2026-12-21 补写文档
**相关**：ADR-084（执行闸门与续跑）、ADR-130（续跑归属）、
ADR-139（续跑前重装守卫）、ADR-147（网页动作确认层）、
ADR-170（监督进程死亡后的提问恢复）、ADR-181（切片归属治理）

**关联约束**：C1、C3、C4、C9

---

## 1. 摘要

驾驶舱的「回答 agent 提问」一度只能按**切片**提交，请求体里没有问题 id。
于是同一片有两条待答问题时，后端只能拒绝：

> 切片 "…" 有 2 个待答问题，无法确定回答哪一个

而 CLI `zelto answer <qid> "<text>"` 本来就是按 qid 寻址、能答。同一个问题，
终端里能答、网页上答不了 —— 这就是本 ADR 要消掉的差距。

## 2. 问题的本质

`POST /api/slices/:id/answer` 的请求体只有 `{answer, loc}`：

- 后端 `answerQuestion()` 拿到切片后列出**全部**待答问题，
  多于一个就直接拒绝 —— 拒绝是对的（不能猜），但**能力缺失**是真的。
- 叠加因素：agent 重跑时会把同一个问题再问一次，旧问题不被标记，
  于是一片上堆两条内容相同的问题，**两条都答不了**。

两条独立的缺陷：

| # | 缺陷 | 判据 |
|---|---|---|
| 1 | 一片多条待答问题时网页无法回答 | 请求体无 qid，后端只能拒绝 |
| 2 | 同一会话的同一问题被登记两次 | `raise` 前不判重（ADR-170 已有判据但只用在恢复扫描） |

## 3. 决策

### 3.1 前端必须带 `questionId`，后端按 qid 精确定位

- 每张问题卡片提交时带**被点击那一条**的 `q.id`
  （`doAnswer(sliceId, questionId, input, btn)`）。
- 后端 `answerQuestion(sliceId, answer, loc, questionId?)`：
  - 给了 `questionId` → 按 id 精确读，且校验**归属**（`q.sliceId === sliceId`）
    与**状态**（`pending`）；
  - 没给且该片**恰好一条** pending → 按切片模糊匹配（向后兼容旧客户端）；
  - 没给且多于一条 → 仍然拒绝，并把全部 qid 列出来。

模糊匹配是**兼容层**，不是主路：新增客户端一律带 qid。

### 3.2 答案的落盘归续跑进程，Web 侧不先写

有可续会话时，Web 侧只做定位与裁决，**不先写** `questions.answer`：

- 先写答案再 spawn `zelto answer`，CLI 会读到「已答」而拒绝（缺陷）；
- 由续跑进程（CLI）写答案与 `question.answered` 事件，追溯链只有一条。

续跑是 `detached` + `unref` 的子进程（与 `run --detach` 同一纪律）：
HTTP 请求不等它，驾驶舱退出后 agent 还能跑完。

### 3.3 同一会话的同一问题只登记一次

`detectQuestion` 在 `raise` 之前用 `isAlreadyRegistered`
（判据 = 会话 id + 类型 + 问题正文，全部是已落盘的字段，C3 纯计算）：

- 已登记且 `pending` → 返回原记录，不新增；
- 已登记且已答 → 返回 `null`（不能把切片挂回一条已答的问题，否则永远解不开）。

### 3.4 重复问题标 `superseded`：**未做**

ADR 原文提到的「把内容相同的旧问题标 superseded」会改
`QuestionStatus` 契约（`pending | answered` → 增加新状态），
是**契约变更**，需要单独决策与 schema 修订。本次不夹带。

现状已由 §3.3 的判重覆盖主要病灶（同会话不再重复登记）；
跨会话的同文问题仍各自登记 —— 那是两条不同会话的独立事实，不应合并。

## 4. 不做的

- **不在 Web 侧续跑**：不调 `adapter.resume()`，不把长任务挂在 HTTP 请求上。
- **不动 `QuestionStatus` 的取值**（见 §3.4）。
- **不让模糊匹配当主路**。

## 5. 影响面

| 文件 | 改动 |
|---|---|
| `src/adapters/web/api.ts` | `answerQuestion` 增加 `questionId` 形参；按 qid 精确定位 + 归属/状态校验；`resumeAnswerInBackground` |
| `src/adapters/web/router.ts` | 解析请求体里的 `questionId`；resumable 时后台续跑而不是先落盘 |
| `src/adapters/web/frontend/actions.js` | `doAnswer` 带 `questionId`；问题卡片的提交按钮传 `q.id` |
| `src/cli/commands/question.ts` | `detectQuestion` 用 `isAlreadyRegistered` 判重 |
| `src/core/question/recovery.ts` | 判重判据（ADR-170）复用到普通登记路径 |
| `tests/question-dedup.test.ts` | 判重：同会话不重复、已答不返回、跨会话各自登记、无标记不登记 |

## 6. 不变量自查

- **C1**：问题仍是 `.zelto/questions/<id>.json` 一个文件一条 —— 无内存队列 ✓
- **C3**：定位与判重都是读文件 + 纯比较，不调模型、不触网 ✓
- **C4**：回答仍写 append-only 的 `question.answered` 事件，由**一个**进程写 ✓
- **C9**：续跑前仍重装守卫（ADR-139），拿不到预约就 fail closed ✓

## 7. 验收

1. 一片两条待答问题时，点第二条卡片上的提交按钮，答的是**第二条**（不是第一条）。
2. 请求体不带 `questionId` 且只有一条 pending 时仍能答（旧客户端不坏）。
3. 不带 `questionId` 且多条 pending 时，错误信息列出全部 qid。
4. `questionId` 不属于该片 → 拒绝并说明。
5. 同一会话的同一问题检测两次，队列里只有一条。
6. 有可续会话时答案由续跑进程落盘，Web 不先写（事件流里只有一条
   `question.answered`，且来自 CLI 进程）。
