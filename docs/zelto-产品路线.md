# zelto 产品路线

> 版本: v0.1 · 最后更新: 2026-12-13
> 关联文档: `docs/zelto-项目目标.md`（定位与目标）、`docs/zelto-下一步优化方向.md`（0.8.0 优化清单）、
> `AGENTS.md`（硬约束与负向清单）

---

## 1. 定位

zelto 是 **多 Agent 编程工作流管控层**：不替代编码 Agent（Cursor / Claude Code / OpenCode），
而是给它们套上**隔离工作区、变更门禁、全链路追溯**。

一句话：**Agent 是执行工人，zelto 是工长 + 门禁 + 审计员。**

不做什么（与 `AGENTS.md` 负向清单一致）：

- 不做模型推理、代码补全、独立编码 Agent
- 不做完整 GUI / IDE
- 不做常驻 daemon、集群调度、Agent 农场
- 不做一键批准、自动合并
- 不重造 agent 编排引擎

---

## 2. 分层原则

| 层 | 放什么 | 约束 |
|---|---|---|
| `core/` | 确定性判定、状态机、事件流、策略引擎、审计 | C2：零第三方依赖；C3：不调模型、不触网 |
| `adapters/` | MCP、GitHub/GitLab、通知、executor、Web 驾驶舱 | 可以触网、可以调外部进程；不得把判定搬进来 |
| `llm/` | 规格、澄清、复盘草稿 | C7：只产草稿，不参与判定 |
| `cli/` | 命令入口 | 与 Web 驾驶舱共用同一接口 |

**判定永远在 core；入口与集成永远在 adapter。**

---

## 3. 路线（并入 0.8.0 版本计划）

本路线**不另开版本**，增量并入现有 0.8.0 计划（`plan-1796816917341`）。
已有切片不重复立项：

- 已覆盖：多工作区驾驶舱、规格自动分解、契约演进、命令补全、架构 guard、
  hook 缓存、版本归属展示、签字评审证据、拉闸、事件流。
- 本路线新增：MCP 入口、审计导出、通知适配、策略模板包。

### 3.1 新增切片（本路线）

| 切片 | 模块 | 写集 | 优先级 | 说明 |
|---|---|---|---|---|
| `mcp-server-entry` | MCP Server（对外） | `src/adapters/mcp/**`、`src/cli/commands/mcp.ts`、`src/cli/commands/catalog.ts`、`tests/acceptance/mcp-server-entry/` | P0 | 对外暴露只读查询与会话/评审提交；合并等高风险动作只提申请，判定仍走门禁 |
| `audit-export` | 审计导出 | `src/core/audit/**`、`src/cli/commands/audit.ts`、`src/cli/commands/catalog.ts`、`tests/acceptance/audit-export/` | P1 | 事件流导出为 JSON / 结构化日志；只读，不改事件 |
| `notify-webhook` | 通知适配 | `src/adapters/notify/**`、`src/cli/commands/notify.ts`、`src/cli/commands/catalog.ts`、`tests/acceptance/notify-webhook/` | P1 | Webhook / IM 通知；只读事件流、只发消息，不改状态 |
| `policy-pack-templates` | 策略模板包 | `policy/fixtures/**`、`src/core/policy/**`、`src/cli/commands/policy-pack.ts`、`src/cli/commands/catalog.ts`、`tests/acceptance/policy-pack-templates/` | P1 | 内置 TDD / 安全扫描 / 发版门禁模板；只组合已有判定类型，不引入任意钩子 |

### 3.2 优先级顺序

1. `mcp-server-entry`（增长入口）
2. `policy-pack-templates`（差异化核心）
3. `audit-export`（追溯闭环）
4. `notify-webhook`（集成）

---

## 4. 明确不做 / 远期

| 条目 | 处置 | 理由 |
|---|---|---|
| 集群调度、常驻调度器、Agent 农场 | 不做 | C1：无常驻 daemon、无内存状态 |
| 单会话 CPU / 内存配额 | 不做 | 平台相关、需原生 API；只保留时间与 token 预算 |
| COW 快照 / 轻量克隆 | 不做 | git worktree 已足够 |
| 多人会签、角色权限、SSO、集中审计 | 远期（独立形态） | 与「一个人 + 一组 agent」定位冲突 |
| 「一键同意 / 驳回」 | 不做 | 负向清单；只允许人显式签字 |
| MCP 直接合并 | 不做 | ADR-018：合并必须 `zelto merge` 显式执行 |
| 流程包市场 / 社区分享 | 远期 | 先有内置包与用户 |
| 流程包任意前置/后置钩子 | 限缩 | 钩子只能在 core 之外执行；判定保持确定性（C3） |

---

## 5. 验收口径

每个新增切片必须满足：

1. 写集内改动，越界由 hook 当场拒绝（C9）
2. 有可判定的验收测试（`tests/acceptance/<slice>/`）
3. 判定逻辑在 `core/`（C3）；adapter 只做入口与集成
4. 不新增常驻进程、不引入数据库（C1）
5. 不触碰 `tests/acceptance/**` 中其他切片的文件
