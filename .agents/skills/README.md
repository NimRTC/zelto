# Vendored skills — Matt Pocock skills（精选子集）

本目录只收**流程类** skill，作为底层 agent（Claude Code / Cursor 等）在
`zelto run` 的隔离 worktree 内的操作参考；Zelto 的写集守卫、门禁、事件流
始终在外层兜底，skill 不参与任何判定（C3/C7）。

## 来源与授权

- 上游：<https://github.com/mattpocock/skills>
- 钉定的上游提交：`4cf254eb8ad1036500595515332f8b3030c25cce`
- 授权：MIT License（`Copyright (c) 2026 Matt Pocock`），全文见同目录
  `mattpocock-skills-LICENSE.txt`。按 MIT 条件，副本/实质性部分必须保留
  上述版权声明与许可证声明——本目录满足该条件；Zelto 本体仍是其自身
  根目录 `LICENSE`（Copyright Runshine）。
- 引入方式：按需挑文件复制，未整仓 vendor。

## 收录清单（3 个）

| Skill | 说明源路径 | 为何收录 |
|---|---|---|
| `tdd` | `skills/engineering/tdd/`（含 `tests.md`、`mocking.md`） | 红-绿重构流程、好测试标准、反模式，纯流程无判定主张 |
| `diagnosing-bugs` | `skills/engineering/diagnosing-bugs/`（含 `scripts/hitl-loop.template.sh`） | 难 bug 的诊断纪律：先建可判红的反馈环、脱敏、最小化复现 |
| `handoff` | `skills/productivity/handoff/` | 会话交接文档压缩，纯文档生成 |

## 明确不收录（与 Zelto 红线冲突，已在 ADR-118 裁决）

- `code-review`（原样）：双轴 LLM 并行判定违反 C3/C7；Zelto 已有确定性
  等价实现 `zelto spec-check`（Spec 轴）+ `arch check`（Standards 轴）。
- `implement-spec` / `implement`：subagent 并行 + 自行 merge，违反
  ADR-018「签字不自动合并」与写集预约守卫（C9）。
- `retro`：建议 reviewer agent 自行改规则，违反 C5（策略锚点外部化在
  `policy/lock.json`，agent 不得运行时改规则）。
- `grill-with-docs` / `grilling` / `domain-modeling`：ADR-118 §6 D7 已拍板
  按 B，不引入结构化追问环节（仅落地词汇表 JSON 版，不得运行时自维护）。
- `to-spec` / `to-tickets` / `triage` / `wayfinder` 等：属规划层形态，
  Zelto 有自己的 `require → design → plan → freeze` 流程与其契约，引入会
  形成第二套真源。

## Zelto 护栏覆盖声明（冲突时 Zelto 优先）

skill 文本与 Zelto 约束冲突时，**一律以 Zelto 为准**，包括但不限于：

1. 不写 `.zelto/**`、`policy/**`、`contracts/**` 等保护域（C5）；
2. 不绕过写集守卫；不在预约外写文件（C9，PreToolUse 逐写判定 + git 审计兜底）；
3. 不以 LLM 输出作为门禁/判定结论（C3/C7）—— 判定只认 `policy.yaml`、
   确定性代码与事件流（C4）；
4. 不自动合并、不把 `--push` 挂在签字上（ADR-018）；合并须显式 `zelto merge`；
5. 规格未写明的行为停下来问人，不按直觉补全。

`diagnosing-bugs` 要求展示命令/产物前脱敏（`<REDACTED>`），与 Zelto
凭据配置一致，从其规定。
