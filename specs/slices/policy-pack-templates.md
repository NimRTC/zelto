# Slice: policy-pack-templates

## 目的
提供**流程包**能力：把一组策略规则与门禁命令组合成可复用的模板包
（TDD、安全扫描、发版门禁），由 `zelto policy-pack` 命令列出、预览并应用到项目策略。
流程包只是策略规则 + 门禁命令的模板，**不得引入任意前置/后置钩子**：
判定仍由确定性规则完成（C3），保护域不可被模板覆盖（C5）。

## 范围

要改的（这些是 agent 会去改的文件）：
- `src/core/policy/templates/**` —— 内置流程包模板（TDD / security / release），随代码分发
- `src/core/policy/**` —— 模板解析与应用逻辑（纯计算，不触网）
- `src/cli/commands/policy-pack.ts` —— `zelto policy-pack list|show|apply` 命令入口
- `src/cli/commands/catalog.ts` —— 登记新命令
- `tests/acceptance/policy-pack-templates/acceptance.test.cjs` —— 验收测试

只读参考（不得修改，agent 只许读）：
- 只读 `src/core/policy/engine.ts`、`src/core/policy/shadowed-rules.ts` —— 既有规则模型
- 只读 `policy/policy.yaml`、`policy/lock.json` —— 策略真源与锚点（C5：锚点外部化；保护域内，本片不得写）
- 只读 `src/core/gate/**` —— 门禁命令的既有形态

## 需求

### R1 内置流程包
至少三个：`tdd`（先写验收测试再实现）、`security`（secret 扫描 + 依赖审计命令）、
`release`（发版前全量测试 + 契约检查）。

### R2 列出与预览
`zelto policy-pack list` 列出可用包；`zelto policy-pack show <name>` 打印该包会新增/修改的规则与门禁命令，
不落盘。

### R3 应用
`zelto policy-pack apply <name>` 把模板合并结果打印到 stdout（YAML），
带 `--output <path>` 时才写文件，且拒绝写入保护域（C5：`policy/**`、`.zelto/**` 等）。
**不直接改 `policy/policy.yaml`**；冲突时显式列出并拒绝生成提案。
人审阅提案后自行合并进策略，并重新确认 `policy/lock.json` 锚点（C5：策略变更需重新锚定）。

### R4 不越权
模板不得新增「覆盖保护域」的规则；不得包含任意 shell 钩子，只允许门禁命令。

## 验收标准

1. **AC-01 内置包齐全**：list 输出包含 tdd / security / release。验证方式：`tests/acceptance/policy-pack-templates/acceptance.test.cjs`。
2. **AC-02 预览不落盘**：show 前后策略文件不变。
3. **AC-03 应用输出提案**：apply 在 stdout 输出合并结果，`policy/policy.yaml` 不变，且重复 apply 幂等；`--output` 指向保护域时拒绝写入。
4. **AC-04 冲突拒绝**：与现有规则冲突时列出冲突并退出非零，不输出提案。
5. **AC-05 锚点**：apply 后提示人合并并重新锚定；未锚定时门禁拒绝开跑。
6. **AC-06 保护域**：模板中不含覆盖保护域的规则。验证方式：验收测试扫描模板内容 + policy 引擎判定。

## 不包含
- 不做流程包市场 / 社区分发（远期）
- 不做任意钩子执行

## 风险
1. 模板若引入任意执行能力，等于绕过 C3。应对：模板 schema 只允许已知规则类型与门禁命令。
2. 自动覆盖已有策略会悄悄改变判定。应对：冲突即拒绝，锚点必须人重新确认。
