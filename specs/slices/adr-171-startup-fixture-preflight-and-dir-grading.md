# Slice: adr-171-startup-fixture-preflight-and-dir-grading

## 目的

实施 ADR-171（`docs/adr/adr-171-startup-fixture-preflight-and-dir-grading.md`）：
**起跑前对规格点名的外部夹具做预检，并把支持目录默认授权写进规格模板**，
把 B1 类「跑 90 分钟才撞到夹具 bug」提前到第 0–2 分钟。

## 背景

实测（NimRTC B1，2026-12-10）：规格点名 `examples/demo-p2p/**` 二进制为
视频源，但夹具不在写集内、起跑前无预检，agent 跑约 90 分钟才撞墙。
同时支持目录（driver/夹具层）与产品目录同等严格，扩写集要事后人工谈判。

相关既有机制：写集真源为 `slice.writes`，`create --from-spec` 从规格
「范围」章节解析（`src/core/spec/scope.ts`）；`zelto answer` 续跑前已接
`syncWriteSet`（`src/cli/commands/write-set-sync.ts`）；保护域硬编码（C5）。

## 范围

要改的：

- `src/core/spec/skeleton.ts` —— 规格模板/骨架增加目录分级默认段、「夹具依赖清单」段与 preflight 声明段
- `src/core/spec/scope.ts` —— 夹具结构化声明解析（文件级路径 + 可写/只读标注）
- `src/core/lifecycle/freeze.ts` —— freeze 时校验：可写夹具必须在写集内、只读夹具必须显式标只读、夹具落保护域拒绝冻结
- `src/cli/commands/core-slice.ts` —— `zelto run` 起跑前强制执行规格声明的 preflight 烟雾命令，失败拒绝起跑并写事件
- `src/cli/commands/write-set-sync.ts` —— amendment 通道同步核对（预检漏检后扩写集再 resume）
- `tests/adr-171-fixture-preflight.test.ts`（**新增**）—— 分级/预检用例

只读参考（**不得修改**）：

- 只读 `docs/adr/adr-171-startup-fixture-preflight-and-dir-grading.md` —— 规则真源（已决策）
- 只读 `src/hook/**` —— 判定内核与保护域定义
- 只读 `AGENTS.md` —— 硬约束 C1–C9 与负向清单

## 需求

- 无（验收口径见下；源问题见 ADR-171 §1 与用户诉求：答案可持久化已由 ADR-170 覆盖，
  本片只管起跑前预检与事前授权分级）。

## 验收标准

1. **目录分级落地** —— 验证方式：单测断言模板/骨架默认段包含分级表：
   `interop/**`、`tests/**`、`examples/**`、`tools/**`、`docs/**` 可写，
   本片模块 `src/modules/<模块>/**` 可写，其他 `src/**` 只读。
   代码不自动把整个支持目录塞进写集——写集仍逐文件声明，freeze 时校验一致性（见第 3 条）。
2. **硬保护域不可授权** —— 验证方式：单测断言 `policy/**`、`.zelto/**`、
   `.github/workflows/**` 永不出现在默认写集，且即便规格误写也在 freeze/check 被拒（C5）。
3. **夹具依赖清单到文件级** —— 验证方式：单测断言模板段要求逐个声明外部进程/文件并标注可写性，
   示例形态含 `夹具：demo-p2p 二进制 (examples/demo-p2p/**) —— 可写` 这类文件级条目，不只有大类目录。
4. **起跑前预检强制执行** —— 验证方式：规格声明 preflight 烟雾命令（如 demo-p2p 最小会话断言帧计数 > 0）；`zelto run` 起跑前由 zelto 确定性执行，失败拒绝起跑、写事件并给出可读原因；未声明 preflight 时不强制（只按存在性校验），但骨架模板必须有该段。
   > **为什么这条不能省**：这是 Z2 的病灶本身——撞墙时刻必须前移到第 0–2 分钟；纯文字靠 agent 自觉会复发。

5. **夹具声明与写集一致性由代码校验** —— 验证方式：freeze 时断言可写夹具在写集内、只读夹具显式标只读、夹具落保护域拒绝冻结（C5）。
6. **amendment 通道闭环** —— 验证方式：单测断言预检漏检走提问（ADR-170 持久化通道）后，
   人 `zelto set --field writes` 扩写集、`answer`/resume 续跑时 bundle 与预约同步到新写集
   （复用既有 `syncWriteSet`，缺预约 fail closed，C9）。
7. **不自动扩写集** —— 验证方式：单测断言模板分级不自动填充任何写集条目（支持目录大口子路径不得自动进 `slice.writes`，除非规格逐文件声明），不包含除本片模块外的产品 `src/**`，不触发自动合并之类负向清单行为。
8. **现有单测全绿、`npm test` 全绿、`npm run lint` 通过。**
9. **不越界** —— 改动路径全部落在写集内；`docs/adr/adr-171-*.md` 正文不得改动。

## 边界（规格里已定）

- 不改 hook 判定内核与保护域清单；不放宽 C9（缺预约仍 fail closed）；
- 不改事件类型清单（若需新事件/结构化字段，另走契约 ADR）；
- 不引入第三方依赖（C2）；判定只读文件、确定性（C3）；
- B1 demo-p2p 本体修复不在本片，已批准走独立切片（只限该文件两处改动）。本片只读 `examples/demo-p2p/demo-p2p.cpp` —— 作为夹具清单示例参考，不改它。

## 已定事项（人已确认）

1. 目录分级落模板文字层 + 代码校验，不自动填充大口子写集；夹具清单结构化声明、freeze 校验一致性。
2. 预检：规格声明烟雾命令，`zelto run` 起跑前强制执行，失败拒绝起跑。
3. B1 demo-p2p 只限 `examples/demo-p2p/demo-p2p.cpp` 两处修改，已批准走独立切片（不在本片）。
