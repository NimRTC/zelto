# Slice: v2-doctor-core

## 目的
在 `src/core/health` 落地 Doctor 安装/运行预检的纯判定核心：把 Node 版本、git 版本、四种 executor CLI 可用性、hook failClosed、LLM key 就绪（脱敏）、`.zelto` 可读性、驾驶舱 token 风险七类事实聚合为确定性的检查项结论（等级 + 证据 + 修复命令），向 CLI 层提供一份与既有 `DoctorReport` 兼容的报告。本片只做 core 判定，不接线命令（接线在 v2-doctor-cli）。

## 范围
要改的（这些是 agent 会去改的文件）：
- `src/core/health/**` —— 新增 preflight 判定模块；既有 `doctor.ts` 的仓库健康检查不得被删除或改变语义（只允许追加导出/聚合入口）。

只读参考（不得修改，agent 只许读）：
- 只读 `src/core/health/doctor.ts` —— 复用既有 `CheckLevel`/`DoctorCheck`/`DoctorReport` 形状与汇总纪律。
- 只读 `src/hook/preflight.ts`、`src/adapters/agent-command.ts`、`src/adapters/llm/probe.ts` —— 事实口径参考；core 不得 import adapters（C2），事实由调用方注入。

## 需求
来源：已确认需求 `req-1797337970621` B 类（doctor 扩为安装/运行预检：Node 版本、git 版本含 <2.38 降级提示、四 executor 可用性、hook 安装状态含 Cursor failClosed、LLM key 脱敏、`.zelto` 可读性；缺项给出修复命令与退出码口径）。

- 判定纯函数化：输入是调用方读来的事实（版本号字符串、可用性布尔、已脱敏的 key 状态、枚举结论），同输入同输出，不读盘、不调模型、不触网（C3）。
- 等级与既有 doctor 一致：`ok`/`warn`/`error`，汇总取最差；退出码口径由 CLI 层按「error→1，其余→0」映射，本核心只产出等级与建议退出码字段供其消费。
- git 缺失或 <2.38 是降级（warn + 修复命令 + current-dir 降级形态说明），不是 error；Node 低于 engines 下限与 `.zelto` 不可读是 error。

## 验收标准
1. Node 版本判定：注入 `v22.0.0` 与当前 `process.version` 均判 ok 且证据含该版本号原文；注入 `v20.0.0` 判 error 且修复文本含 `22`（下限）；验证方式：纯函数三组注入断言等级与文本。
2. git 版本判定：注入 `2.49.0` 判 ok 且无降级字样；注入 `2.37.0` 判 warn、证据含「降级」或 `degraded` 且修复文本含 `2.38`；注入「缺失」判 warn 且不抛异常；验证方式：三组注入断言。
3. executor 聚合：四种 executor（acp、claude-agent、claude-agent-sdk、cursor-agent）逐项产出结论，缺失项等级 warn 且修复文本非空（可执行命令形态，含命令名）；验证方式：注入「两可用两缺失」断言四项标识与等级逐项相符。
4. hook failClosed 判定：注入 Cursor 已强制（enforced）判 ok；注入未强制（not-enforced）判 error 且修复文本指向启用 failClosed；注入未安装（not-installed）判 warn；验证方式：三组注入断言。
5. LLM key 只呈现脱敏状态：输入为已脱敏展示串时输出原样保留该掩码、绝不出现任何完整 key 原文；输入未就绪时判 warn 且修复文本说明配置方式；验证方式：注入掩码 `***abcd` 断言输出含该掩码且不含构造的完整 key 子串，再注入未就绪断言等级。
6. `.zelto` 可读性：注入可读判 ok；注入不可读/损坏判 error 且修复文本非空；验证方式：两组注入断言。
7. 驾驶舱 token 风险：注入非回环暴露判 warn 且提示含「回环」或 `--host`；注入回环判 ok；验证方式：两组注入断言。
8. 汇总与退出码口径：全 ok 时汇总 ok 且建议退出码 0；存在任一 error 时汇总 error 且建议退出码 1；仅 warn 时汇总 warn 且建议退出码 0（与既有 doctor「error→1、warn/ok→0」一致）；验证方式：三组注入断言汇总等级与建议退出码。
9. 纯洁性与确定性：`src/core/health` 新增代码不 import `adapters/`、不发起网络请求、不调用模型（源码扫描断言）；同组事实连续判定两次结果深相等；验证方式：扫描导入语句 + 双跑深相等。
10. 本片变更只落在写集内：交付物在盘上可导入，既有 `runDoctor` 健康检查仍可调用且结论形状不变（状态读，ADR-075）。

## 风险
- core 不得 import adapters（C2）：executor/LLM/hook 事实必须由 CLI 层采集后注入，本片不得自行 spawn 探测；应对：事实接口以纯数据定义，AC9 扫描守住。
- 既有 doctor 健康检查与新增 preflight 若汇总口径不一致会出现双退出码；应对：复用同一汇总函数与同一退出码映射（AC8）。

## 目录分级（默认授权，ADR-171）

| 目录 | 默认 |
|---|---|
| `interop/**`、`tests/**`、`examples/**`、`tools/**`、`docs/**` | 可写（driver/夹具层） |
| `src/modules/<本片模块>**` | 可写（只限本片所属模块） |
| `src/engine/**` 及其他产品模块 | 只读 |
| `policy/**`、`.zelto/**`、`.github/workflows/**` | 硬保护域（不可授权，C5） |

## 夹具依赖清单

- 夹具：无外部夹具；全部事实由验收测试注入。

## 起跑前预检

- 命令：`npm run build`（退出码 0 = 通过）
