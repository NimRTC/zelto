# Slice: v2-bin

## 目的
为 `zelto` 命令提供 shell 启动入口 `bin/zelto.sh`，以纯转发方式调用构建产物 `dist/cli/index.js`：参数原样透传、退出码原样返回、stdout/stderr 不追加任何内容，使 CLI 本身的声明（如非 OS 沙箱、无 git 降级提示）不被 bin 层改写。入口路径必须随 cwd 变化而稳定（相对脚本位置推导），且脚本在 git 中具备可执行位。

## 范围
要改的（这些是 agent 会去改的文件）：
- `bin/zelto.sh` —— shell 启动入口（当前实现已存在：Bash 脚本、按脚本位置推导 `dist/cli/index.js`、以 `"$@"` 转发；本片负责修正验收口径并补齐可执行位）。

只读参考（不得修改，agent 只许读）：
- 只读 `dist/cli/index.js` 的构建约定与 `src/cli` —— 入口是构建产物而非源码目录，脚本只转发，不得改写 CLI 行为。

## 需求
来源：已确认需求 `req-1797337970621`（B 类最小路径须经真实命令可达；本片是该入口的 shell 形态）与版本计划切片定义「zelto shell 启动入口，透传子命令退出码」。

- 脚本以 Bash shebang 开头，定位 `dist/cli/index.js` 时以脚本自身位置为准（与当前工作目录无关）。
- 参数（包括空串、含空格参数）以 `"$@"` 形式原样透传；子进程退出码原样成为脚本退出码。
- 脚本自身不向 stdout/stderr 写任何额外文本。

## 验收标准
1. `bin/zelto.sh` 首行是 Bash shebang，且按脚本位置定位 `dist/cli/index.js`；验证方式：读取脚本首行断言以 `#!/usr/bin/env bash` 或 `#!/bin/bash` 开头；另从临时目录以绝对路径及相对路径各运行一次 `bin/zelto.sh --help`，两次均退出 0 且输出与在仓库根直接运行 `node dist/cli/index.js --help` 一致（至少含用法首行）。
2. `bin/zelto.sh` 原样透传全部参数；验证方式：用替身可执行文件替换 `node` 调用不可行时，改以真实 CLI 的可观测行为判定——分别经 `bin/zelto.sh` 与直跑 `node dist/cli/index.js` 执行同一组参数（`--help`、空参数组、`doctor --help`），退出码与 stdout 分别相等。
3. `bin/zelto.sh` 原样返回退出码；验证方式：经脚本与直跑各执行一条必然失败的命令（如不存在的切片查询类命令或非法参数组合，二者先以直跑确认同一非零退出码），断言两路退出码相等且非零；再以 `--help` 断言两路退出码均为 0。
4. `bin/zelto.sh` 不追加额外输出；验证方式：同一组参数两路运行，stdout 与 stderr 分别比对完全相等（允许行尾换行差异以外的零差异；若平台行尾不同则归一化 `\r\n` 后比对）。
5. `bin/zelto.sh` 在 git 索引中记录为可执行文件（模式 `100755`）；验证方式：`git ls-files -s bin/zelto.sh` 输出模式为 `100755`（状态读判据，跨平台有效，不依赖 Windows 文件系统执行位）。
6. 本片变更只落在写集内：`bin/zelto.sh` 在盘上存在且脚本内容包含以 `"$@"` 转发与按脚本位置推导入口的逻辑、不含向 stdout/stderr 打印横幅的命令（状态读判据，ADR-075）。

## 风险
- Windows 下文件系统不保留执行位，`test -x` 在本地不可判；应对：以 git 索引模式为判据（AC5）。
- 脚本用普通调用而非 `exec` 且未透传 `$?` 会丢失退出码；应对：以 `exec` 转发或显式保留退出码，AC3 守住。

## 目录分级（默认授权，ADR-171）

| 目录 | 默认 |
|---|---|
| `interop/**`、`tests/**`、`examples/**`、`tools/**`、`docs/**` | 可写（driver/夹具层） |
| `src/modules/<本片模块>**` | 可写（只限本片所属模块） |
| `src/engine/**` 及其他产品模块 | 只读 |
| `policy/**`、`.zelto/**`、`.github/workflows/**` | 硬保护域（不可授权，C5） |

## 夹具依赖清单

- 夹具：无外部夹具；验收在临时目录运行脚本，不向仓库写入临时文件。

## 起跑前预检

- 命令：`npm run build`（退出码 0 = 通过）
