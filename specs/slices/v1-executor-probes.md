# Slice: v1-executor-probes

## 目的
为 `doctor` preflight 补齐 `adapters` 层探测能力：对四种 executor CLI（`claude-agent`、`claude-agent-sdk`、`cursor-agent`、`acp`）做可用性探测；对已落地能力依赖的事实（MCP、notify、LLM key 等）做只读健康/存在性探测，并保证 LLM key 在输出中脱敏。本片只新增或最小调整写集内的 adapters 代码，不重构既有实现。

## 范围
要改的（这些是 agent 会去改的文件）：
- `src/adapters/agent-command.ts`
- `src/adapters/index.ts`
- `src/adapters/process-tree.ts`
- `src/adapters/claude-agent/**`
- `src/adapters/claude-agent-sdk/**`
- `src/adapters/cursor-agent/**`
- `src/adapters/acp/**`
- `src/adapters/llm/**`
- `src/adapters/mcp/**`
- `src/adapters/notify/**`

只读参考（**不得修改**，agent 只许读）：
- 无

## 需求
无。

## 验收标准
1. 本片所有新增或修改代码只落在写集路径内；验证方式：`git diff --name-only` 输出与写集路径比对，不包含任何写集外文件。
2. 为 `claude-agent`、`claude-agent-sdk`、`cursor-agent`、`acp` 四种 executor CLI 提供可用性探测；验证方式：分别伪造四种 CLI 为「存在且 0 退出」「不存在」「存在但非 0 退出 / 无执行权限」三类环境，调用探测结果能区分可用与不可用，且不会启动交互式 agent 会话。
3. 已落地能力只读探测覆盖 MCP、notify 与 LLM key 的存在/健康事实；验证方式：构造有配置与无配置/依赖两种环境，调用探测函数能得到存在/缺失/健康状态，并在探测前后对比配置目录或状态文件哈希，确认探测过程没有写入。
4. LLM key 在探测输出中脱敏；验证方式：设置已知测试 key 后运行探测，捕获 stdout、stderr 与调试日志，原始 key 不出现，只出现掩码形式。
5. 不重构既有实现；验证方式：`git diff` 显示对既有 adapter 代码只做新增导出或最小兼容修改，既有对外函数签名无破坏性变更，既有相关测试不需要改动逻辑即可继续运行。
6. 探测能力从 `src/adapters/index.ts` 统一暴露，供 doctor preflight 后续接入；验证方式：在 `src/adapters/index.ts` 相关导入/导出测试中 import 新探测能力并断言可调用。

## 风险
- 需求未补齐：当前没有已批准的需求正文，验收口径可能在需求补齐后变化。应对：只实现设计上下文中明确写出的四种 executor 探测与已落地能力只读探测，不扩大到未提及的功能。
- 可用性探测误判：CLI 虽在 PATH 中，但可能因权限、动态库缺失或版本命令非零退出而不可用。应对：把「命令存在」与「命令可执行」分开判断，探测命令非 0 退出时返回不可用并附带原因。
- 探测副作用：执行 `--version`/`--help` 等轻量命令也可能触发遥测或写入配置。应对：在受控临时 HOME/环境变量下执行，禁止在 probe 路径启动 agent 会话；必要时在 `agent-command.ts` 增加超时与进程树清理。
- LLM key 泄露：key 可能出现在原始命令输出、错误栈或调试日志中。应对：所有 probe 出口统一执行掩码，任何调试路径都不打印原始 key。
- 越界改动 doctor 入口或未列入写集的模块。应对：本片只产出 `src/adapters` 层可调用函数，doctor preflight 的接入行为留给后续切片。

## 目录分级（默认授权，ADR-171）

| 目录 | 默认 |
|---|---|
| `interop/**`、`tests/**`、`examples/**`、`tools/**`、`docs/**` | 可写（driver/夹具层） |
| `src/modules/<本片模块>/**` | 可写（只限本片所属模块） |
| `src/engine/**` 及其他产品模块 | 只读 |
| `policy/**`、`.zelto/**`、`.github/workflows/**` | 硬保护域（不可授权，C5） |

说明：分级只是模板默认值，代码不自动把整个目录塞进写集 —— 写集仍逐文件声明；
夹具要写进本片改动边界的，在下面「夹具依赖清单」逐个声明并标可写。

## 夹具依赖清单

- 夹具：<名称>（`<文件级路径>`）—— 可写（本片视频发送路径依赖它）
- 夹具：<名称>（`<文件级路径>`）—— 只读

## 起跑前预检

- 命令：`<最小烟雾命令，例如 demo-p2p 起一个最小会话并断言视频帧计数 > 0，退出码 0 = 通过>`

