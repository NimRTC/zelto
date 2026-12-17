# Slice: adr183-question-answer-ui-v2

## 目的

修驾驶舱「回答提问」回路的阻断性缺陷，让 UI 与 CLI 的能力对齐：
按**问题条**回答、续跑顺序正确、提问挂起时给的是「去回答」而不是「续跑」。

审计结论来自 2026-12-17 的问答 UI 审计（只读参考 `docs/zelto-下一步优化方向.md` 第 11 项）。

## 范围

要改的（写集，与切片状态文件一致）：

- `src/adapters/web/api.ts`
- `src/adapters/web/router.ts`
- `src/adapters/web/frontend/app.js`
- `tests/web-cockpit-actions.test.ts`
- `tests/acceptance/adr183-question-answer-ui-v2/acceptance.test.cjs`

只读参考（不得修改）：

- 只读 `scripts/build.mjs`（起跑预检调用它，本片不改构建脚本）
- 只读 `src/cli/commands/question.ts` —— CLI 侧的答案语义（续跑、写集守卫重装、门禁）
- 只读 `src/core/question/store.ts` / `src/core/question/types.ts` —— 问题记录与状态
- 只读 `src/adapters/web/cockpit-roots.ts` —— 多根解析

## 背景：审计出的三条阻断缺陷

1. **一片多个待答问题时 UI 永远答不了。** 前端只提交切片 id，不提交 `questionId`；
   `api.ts` 在 `pending.length > 1` 时直接拒绝。
2. **自动续跑在 UI 里结构性失败。** 驾驶舱先把答案写进问题记录（`questions.answer`），
   再后台 spawn `zelto answer <qid> "<text>"`；而 CLI 发现问题已是 `answered` 就报错退出。
   页面却提示「已在后台续跑」。
3. **`agent_question` 挂起时「续跑」按钮是错误动作。** `resume` 不回答问题，只把切片退回
   frozen、清掉停机分类，之后没有任何 UI 路径能续上那个会话。

## 需求

- 前端提交答案时必须带 `questionId`；服务端按 qid 精确定位问题。
- 仅在恰好一条 pending 时允许按切片模糊匹配（向后兼容旧客户端）。
- 后台续跑不得出现「先记答案、再让 CLI 拒绝」的顺序错误。
- 提问挂起的切片，UI 的主动作是「去回答」，不是「续跑」。
- 不改问题记录 schema、不改事件类型（`superseded` 机制另行走 ADR，不在本片）。

## 设计

- `api.ts`：`answerQuestion` 接受可选 `questionId`；给了就按 qid 找，没给且只有一条才按切片。
- 续跑顺序：答案的落盘由 CLI 进程负责（spawn `zelto answer` 前不写 `questions.answer`），
  或者 spawn 失败时把已写的答案回滚。实现择一，但必须有测试证明续跑真的发生了。
- `router.ts`：`POST /api/slices/:id/answer` 解析并透传 `questionId`。
- `app.js`：`doAnswer` 携带被点击卡片的问题 id；提问挂起的切片渲染「去回答」。

## 验收标准

1. **AC-01 按条回答**：一片有两条 pending 时，带 `questionId` 的请求只回答指定那条，另一条仍是 pending；不带 qid 时仍返回「无法确定回答哪一个」。
2. **AC-02 续跑顺序**：带会话的问题回答后，后台 `zelto answer` 不会因「已答」而拒绝；测试断言续跑命令确实被调用且不会先写答案。
3. **AC-03 去回答按钮**：`stall.class === 'agent_question'` 的切片，UI 渲染的主动作是回答入口，而不是 `resume`。
4. **AC-04 测试**：`tests/web-cockpit-actions.test.ts` 覆盖上述三条，且不再靠「不带 `zeltoSessionId`」绕开续跑路径。

## 边界（规格里已定）

- 不做版本目录根的提问路由（另开切片，涉及多根 store）。
- 不做 superseded 机制（契约变更，需 ADR）。
- 不改 schema、事件类型、状态文件结构。
- 不引入 WebSocket/SSE、常驻进程。

## 起跑前预检

- 命令：`node scripts/build.mjs`

## 验证约定

起跑预检期望：构建成功；测试在隔离 worktree 重跑并以隔离结果为准。
