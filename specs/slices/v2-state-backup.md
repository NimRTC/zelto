# Slice: v2-state-backup

## 目的
新增 `zelto state` 命令：把 `.zelto` 状态导出为可校验的备份 bundle（目录清单 + 每文件 sha256 清单），支持带完整性校验的恢复与搬迁（恢复到任意其它绝对路径后仍可离线校验一致），为单人单机用户的状态备份/恢复/搬迁提供命令面。bundle 只存相对路径，清单可独立校验（`verify`），校验不过拒绝恢复且不产生半成品。

## 范围
要改的（这些是 agent 会去改的文件）：
- `src/cli/commands/state-backup.ts` —— `state backup/restore/verify` 命令实现（新建文件）。
- `src/cli/commands/catalog.ts` —— 新增 `state` 条目文案。
- `src/cli/commands/index.ts` —— 追加本命令文件的导入一行（命令注册必需的最小接线；此文件须在冻结前加入本片写集）。

只读参考（不得修改，agent 只许读）：
- 只读 `src/cli/commands/**`（除写集三文件外）—— 仿照既有命令的参数解析、退出码与 `--help` 约定。

## 需求
来源：已确认需求 `req-1797337970621` F 类（`.zelto` 状态备份/恢复/搬迁：打包导出、恢复校验、路径无关性验证）。

- `zelto state backup --out <dir>`：把当前仓 `.zelto` 复制到目标目录，生成 备份清单文件（manifest 加 json 扩展名）（格式版本、相对路径清单、每文件 sha256、文件总数与总字节数）。
- `zelto state verify --from <dir>`：只读校验 bundle 清单与实际文件摘要是否一致，报告通过/不匹配清单。
- `zelto state restore --from <dir>`：先完整校验，全部通过才把 bundle 内容恢复到当前仓 `.zelto`；目标 `.zelto` 已存在时拒绝（退出非零）除非显式 `--force`；校验失败拒绝恢复。

## 验收标准
1. 导出完整：对含已知文件的临时 `.zelto` 运行 `backup --out`，断言目标目录含全部源文件副本与 备份清单文件（manifest 加 json 扩展名），清单中每文件 sha256 与源文件实算一致、相对路径无绝对路径成分；验证方式：子进程运行后逐文件比对摘要。
2. 路径无关：把 bundle 复制到另一绝对路径后运行 `verify --from`，断言通过（退出 0）；验证方式：`robocopy`/文件复制到新临时目录后子进程校验。
3. 校验抓篡改：篡改 bundle 中任一文件一个字节后运行 `verify`，断言退出非零且报告指出该文件不匹配；删除任一清单内文件同样判定失败；验证方式：两组子进程断言。
4. 恢复闭环：`verify` 通过的 bundle 经 `restore` 恢复到空目标仓的 `.zelto` 后，逐文件内容与原始一致；验证方式：子进程恢复后递归比对文件内容。
5. 拒绝半成品恢复：对校验失败的 bundle 运行 `restore`，断言退出非零且目标 `.zelto` 未被创建/未被改动；目标已存在且未带 `--force` 时同样拒绝、原内容不变；验证方式：两组子进程断言（运行前后哈希）。
6. 命令可发现：`zelto --help` 列出 `state`，`zelto state --help` 退出 0 且含 `backup`/`restore`/`verify`；验证方式：子进程运行断言。
7. 确定性清单：同一源目录连续导出两次（到不同目标），两份 备份清单文件（manifest 加 json 扩展名） 内容深相等（无时间戳等易变字段或时间字段被规范化）；验证方式：解析两份清单深相等断言。
8. 本片变更只落在写集内（状态读，ADR-075）：改动仅写集三文件（`index.ts` 须已加入写集），既有命令帮助与路由不破坏（`zelto doctor --help` 仍退出 0）。

## 风险
- bundle 若混入事件流中仍在写入的文件可能瞬时不一致；应对：导出时逐文件读失败即整单失败、退出非零，不产出残缺清单。
- `restore --force` 覆盖现有状态具破坏性；应对：默认拒绝覆盖（AC5），强覆盖须显式参数。

## 目录分级（默认授权，ADR-171）

| 目录 | 默认 |
|---|---|
| `interop/**`、`tests/**`、`examples/**`、`tools/**`、`docs/**` | 可写（driver/夹具层） |
| `src/modules/<本片模块>**` | 可写（只限本片所属模块） |
| `src/engine/**` 及其他产品模块 | 只读 |
| `policy/**`、`.zelto/**`、`.github/workflows/**` | 硬保护域（不可授权，C5） |

## 夹具依赖清单

- 夹具：无外部夹具；源 `.zelto` 树由验收测试在临时目录构造。

## 起跑前预检

- 命令：`npm run build`（退出码 0 = 通过）
