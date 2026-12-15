# Slice: v2-doctor-cli

## 目的
把 v2-doctor-core 的预检判定接线进 `zelto doctor`：CLI 层采集七类事实（Node/git 版本、四 executor、hook 状态、LLM key、`.zelto` 可读性、驾驶舱暴露面），与 core 报告合并输出；人阅读文本逐项呈现修复命令；`--json` 的 stdout 只含一个可解析的 JSON 文档且字段稳定；git 缺失/老版本明示降级而不崩溃；退出码遵循既有 doctor 口径（error→1，其余→0）。同时更新 catalog 中 doctor 的摘要/参数说明。命令注册与路由已存在，本片只更新 catalog 文案并保证不破坏路由。

## 范围
要改的（这些是 agent 会去改的文件）：
- `src/cli/commands/doctor.ts` —— 采集事实、合并输出、退出码。
- `src/cli/commands/catalog.ts` —— 仅更新 doctor 条目的 summary/detail 文案。

只读参考（不得修改，agent 只许读）：
- 只读 `src/core/health/**`（含 v2-doctor-core 新增判定）—— 只调用，不修改。
- 只读 `src/adapters/**`（executor/LLM 探测）、`src/hook/preflight.ts` —— CLI 层可 import adapters 采集事实。
- 只读 `src/cli/commands/index.ts` —— 确认 doctor 的导入与路由接线现状。

## 需求
来源：已确认需求 `req-1797337970621` B 类与 v2-doctor-core 的等级/退出码口径。

- 人读输出：七类检查逐项呈现名称、等级、证据；缺失/降级项同屏给出修复命令。
- `--json`：stdout 为单个 JSON 文档（沿用既有 `DoctorReport` 形状：level + checks[]，每项含 id/title/level/details），无诊断文本混入 stdout。
- git 缺失或 <2.38：报告降级（warn）且命令正常结束，不抛 ENOENT。

## 验收标准
1. `zelto doctor` 人读输出覆盖七类检查项（Node、git、四 executor、hook、LLM key、`.zelto`、驾驶舱 token 风险），每类有明确等级行；验证方式：在仓库根运行构建产物 `zelto doctor`，断言输出包含七类关键词且每类至少一行等级标记（`ok`/`warn`/`error` 对应符号或文本）。
2. `zelto doctor --json` 的 stdout 可被 `JSON.parse` 解析为单个文档，含 `level` 与 `checks`，每项含 `id`/`title`/`level`/`details`；验证方式：两次运行均解析成功，字段集合一致，stdout 去除首尾空白后以 `{` 开头、`}` 结尾且无第二文档。
3. 退出码口径：正常环境（无 error 项）退出 0；验证方式：运行 `zelto doctor` 与 `zelto doctor --json` 均断言退出码 0（本机 Node≥22、git 为降级时亦只 warn 不 error）。
4. git 缺失不崩溃：以屏蔽 git 的 PATH（或等效注入）运行 `zelto doctor --json`，断言退出码为 0/1 之一且 JSON 可解析、git 检查项为 warn 且证据含降级与修复信息；验证方式：子进程以受限 PATH 运行并做 JSON 断言（平台不支持 PATH 屏蔽时允许跳过单项并在测试中注明）。
5. LLM key 不泄漏：设置一个已知测试 key 环境变量后运行 `zelto doctor` 与 `--json`，断言两路输出均不含该完整 key 子串、仅可能含掩码；验证方式：子串断言（环境变量缺失时该项跳过并注明）。
6. catalog 与帮助：`zelto --help` 输出列出 `doctor`；`zelto doctor --help` 退出 0 且输出含 `doctor` 与 `--json`；catalog 中 doctor 的 detail 含 `--json`；验证方式：三路运行/读取断言。
7. 只读：运行 `zelto doctor` 前后仓库文件哈希（排除构建产物目录）不变；验证方式：对 `.zelto` 目录与既有健康检查涉及文件做运行前后哈希比对（或在临时仓副本中比对）。
8. 本片变更只落在写集内：改动文件仅 `src/cli/commands/doctor.ts`、`src/cli/commands/catalog.ts`（状态读判据，ADR-075）；且既有四项健康检查（build-lock、deps、worktree、events）仍出现在 `--json` 的 checks 中。

## 风险
- `--json` 被日志污染（既有 build-lock 等检查不得在 json 模式写 stdout）；应对：验收 AC2 以解析+首尾断言守住。
- 采集事实时 spawn git 失败未捕获会崩溃；应对：统一错误捕获后按缺失降级（AC4）。

## 目录分级（默认授权，ADR-171）

| 目录 | 默认 |
|---|---|
| `interop/**`、`tests/**`、`examples/**`、`tools/**`、`docs/**` | 可写（driver/夹具层） |
| `src/modules/<本片模块>**` | 可写（只限本片所属模块） |
| `src/engine/**` 及其他产品模块 | 只读 |
| `policy/**`、`.zelto/**`、`.github/workflows/**` | 硬保护域（不可授权，C5） |

## 夹具依赖清单

- 夹具：无外部夹具；git 屏蔽与测试 key 由验收测试自身构造。

## 起跑前预检

- 命令：`npm run build`（退出码 0 = 通过）
