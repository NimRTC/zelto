# Slice: v2-completion-help

## 目的

本切片优化 Zelto CLI 的 help 输出与命令补全能力：让用户能通过 `zelto completion --shell <bash|zsh|fish|powershell>` 生成并安装可重复的补全脚本，且这些脚本具备对 slice id 的上下文感知动态补全；同时让 `zelto --help` 与子命令帮助信息的层级、参数说明更清晰可读。生成与安装过程幂等、不破坏用户现有 shell 环境；在此基础上，优化 `catalog` 命令与 slice 相关的展示，使 slice id 的补全和数据来源保持一致。

## 范围

要改的（这些是 agent 会去改的文件）：
- `src/cli/commands/completion.ts`
- `src/cli/commands/catalog.ts`
- `src/cli/index.ts`
- `scripts/completion.mjs`

只读参考（不得修改，agent 只许读）：
- 只读 `src/core/slice/**` —— 本片需要读取 slice id 列表的对外接口，用于补全脚本与 catalog 展示，不得改动切片状态机的实现
- 只读 `src/core/spec-snapshot/**` —— 本片需要了解规格快照对外暴露的数据形态，以便 help 与补全中展示 slice 相关状态，不得改动快照逻辑
- 只读 `src/cli/commands/architecture.ts` —— 仿照其 help 输出与命令注册结构，使本片新增的 help/补全行为与现有 CLI 风格一致

## 需求

无（本片没有关联的需求条目，验收标准需人补齐后再确认规格）。

## 验收标准

1. `zelto completion --shell bash`、`--shell zsh`、`--shell fish`、`--shell powershell` 四种 shell 的补全脚本均可生成，且输出到 stdout；验证方式：运行上述四条命令，检查退出码为 0，stdout 非空且包含该 shell 对应的补全语法特征（如 bash 的 `complete -F`、zsh 的 `#compdef`、fish 的 `complete`、PowerShell 的 `Register-ArgumentCompleter`）。
2. 补全脚本可根据当前工作区激活的 slice id 列表生成动态补全候选；验证方式：创建一个包含已知 slice id 的临时工作区，生成 bash 补全脚本并检查脚本内容中包含该 slice id 或其获取来源的引用；在无 slice 的目录下生成的脚本不包含硬编码的过期 slice id。
3. `zelto completion --install` 可将生成的补全脚本安装到当前用户 shell 配置中，且重复安装不产生重复条目；验证方式：在隔离的 HOME 目录下运行 `zelto completion --shell bash --install` 两次，检查 `~/.bashrc` 中相关条目只出现一次。
4. 安装过程不破坏用户现有 shell 环境；验证方式：安装前在 `~/.bashrc` 中写入一行哨兵注释，安装后该注释仍存在且位置不变，补全相关条目追加在文件末尾。
5. `zelto --help` 输出更新为清晰的层级结构，列出所有子命令及其一句话说明，`completion` 与 `catalog` 子命令包含 `--shell` 等选项说明；验证方式：运行 `zelto --help`，检查输出包含 `completion`、`catalog` 条目，且 `completion` 条目下可见 `--shell` 选项说明。
6. `zelto completion --help` 输出包含 `--shell`、`--install` 选项的用途说明，并列出支持的 shell 列表；验证方式：运行 `zelto completion --help`，检查上述选项说明与 shell 列表均出现。
7. `zelto catalog` 对 slice 的展示与补全脚本使用的 slice id 列表来源一致，即展示的是当前工作区可用的 slice id，而非过期的硬编码列表；验证方式：在包含已知 slice id 的工作区运行 `zelto catalog`，检查输出中出现该 slice id；在无 slice 的工作区运行，输出不报错且不展示伪造的 slice id。
8. `scripts/completion.mjs` 提供可重复执行的补全生成入口，幂等且不依赖一次性状态；验证方式：对同一工作区连续运行两次该脚本，两次 stdout 输出一致，且均不带时间戳、随机数等易变内容。
9. 补全脚本生成逻辑对 slice id 中的特殊字符（如连字符）做正确转义，不破坏所在 shell 的语法；验证方式：创建一个含连字符 slice id 的工作区并生成 bash 补全脚本，用 `bash -n` 检查脚本语法通过。

## 风险

- 不同 shell 的补全脚本语法差异大，生成模板可能在某一种 shell 下出现语法错误；应对：在验收中逐 shell 跑语法检查（如 `bash -n`、`zsh -n`），并在实现时为每种 shell 单独维护模板与转义逻辑。
- 动态 slice id 的获取若直接扫描工作区目录，可能与切片状态机的权威列表不一致；应对：只读调用 `src/core/slice/**` 暴露的 slice id 查询接口，禁止自行猜测路径或硬编码。
- `--install` 修改用户 shell 配置文件有破坏用户环境的隐患（重复追加、覆盖用户内容等）；应对：追加前检查是否已存在相同条目，所有修改追加到文件末尾，不重写整个配置文件。
- `catalog` 命令同时被「架构 guard 自动化」模块的写集覆盖，本片改动时需只改 slice 展示相关部分，避免涉足架构检查逻辑；应对：改动范围严格限定在本片写集的 `src/cli/commands/catalog.ts` 内，只调整 slice 展示相关输出，不触碰 arch check 逻辑。
- 生成补全脚本时 slice id 若含引号或特殊符号，可能导致脚本注入或语法错误；应对：对 slice id 统一做 shell 转义，并在验收中加入含特殊字符 slice id 的语法检查用例。
