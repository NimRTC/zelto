# ADR 追溯登记表

本表登记直推 main 的修复所对应的 ADR 版本追溯结果，供版本一致性检查模块参考。
「追溯状态」与 `scripts/adr-trace-check.mjs` 的校验结果一致：脚本通过（退出码 0）
时对应行为「已回填」；脚本报缺失（退出码非零）时不应为「已回填」。

## 追溯登记表

| ADR 编号 | 标题 | 所属版本号 | 提交哈希 | 验证方式 | 追溯状态 |
| --- | --- | --- | --- | --- | --- |
| ADR-102 | agent 占位符剥离 | v0.7.0 | c6e8aea3dbebe543de6f8d64ecc49b0e4f11165f | [git show --stat 抽查 + 人工复核] | 已回填 |
| ADR-103 | submodule 离线同步 | v0.7.0 | e90949c3db9a9024024cb27bf56620bf05990286 | [git show --stat 抽查 + 人工复核] | 已回填 |
| ADR-104 | sign-review 作用域证据 | v0.7.0 | cf467264e444c7e007a3af4f3d844d5f1075ca58 | [git show --stat 抽查 + 人工复核] | 已回填 |
| ADR-110 | 版本 tag 命名空间按计划寻址 | v0.7.1 | 06eefe9a469ce636f0c9bf2683c39cc30f913af2 | [git show --stat 抽查 + 人工复核] | 已回填 |
| ADR-111 | 基线切片与开发切片分开计数 | v0.7.1 | a9a870232023c27efdd58e32b6e007c87f358669 | [git show --stat 抽查 + 人工复核 + 隔离跑受影响测试全绿] | 已回填 |
| ADR-113 | 触发的 tag 名 == 实际发布版本 | v0.7.1 | 9861f74306d1349a492ff0a447033d8bb1c48466 | [git show --stat 抽查 + 人工复核] | 已采纳 |
| ADR-144 | 已落地产物登记表（验收排除表单一真源） | v0.7.1 | 4ea04dfdf1f5690c48ca4644048f370316a24a72 | [迁移前后逐套件豁免面比对零丢失 + 9 份验收测试全绿 + 守门测试 7 个用例全绿 + npm test 全绿 + npm run lint 通过] | 已回填 |
| ADR-145 | 总览信息架构收敛（关键信息前置，清单明细折叠） | v0.7.1 | 0f3d53adfff8b12fbdf75be32748197accbef150 | [实机实测总览页 5257px → 1354px + 行为测试直接断言 rankPending/groupPending 输出 + 变异测试（改回 bug 形状，7 个用例里 5 个变红）+ 结构守卫 23 个用例全绿 + npm test 全绿（3983 用例 0 失败）+ 199 个验收测试全绿 + npm run lint 通过] | 已回填 |
| ADR-146 | 规划草稿的「作废」语义（已实现的活不留假待办） | v0.7.1 | 7faf35af7095ffbc269c71ef12b7fb88c2d3bb64 | [实机实测两条草稿离开待办 + `draft.discarded` 事件载荷核对 + 终态守卫三类动作实测 + 事件契约三方对账（69 种）+ npm test 全绿（exit 0）+ npm run lint 通过 + 编码检查通过] | 已回填 |
| ADR-147 | 驾驶舱待办的网页操作面（待办不再只是人话命令） | v0.7.1 | 38d2f7ea9f644f53e836e8bb91699be4b16160fd | [实机实测驾驶舱总览渲染出「交付…」「❄ 冻结」按钮 + 交付预览显示确切 tag（`plan-1795507341754/v2`）+ 预览只读性核对（git 状态零变化）+ 六个新端点 403/415/405 防线实测 + 新守卫 `tests/web-cockpit-pending-actions.test.ts` 19 个用例全绿 + npm test 全绿（4036 用例 0 失败）+ npm run lint 通过 + 编码与凭据扫描通过] | 已回填 |
| ADR-148 | 追认命令（retro）—— 把「代码已落地但没走流程」的切片收口 | v0.7.1 | 7c3dd13 | [tests/retro.test.ts 17 个用例全绿 + npm test 全绿（3900 单测 + 199 验收，0 失败）+ npm run lint 通过 + 实机追认 adr-140-acp-session-continuation 成功 + 追认时命令先拒绝并指出写集路径笔误 + 审计链校验 OK] | 已回填 |
| ADR-149 | 事件写入的单一真源（hook 与 adapter 都必须上链） | v0.7.1 | 687d60a | [实现阶段：`tests/event-chain-unified.test.ts` 13 条验收标准 / 18 个用例全绿 + 并发是真并发（6 个独立 node 进程各写 4 条共 24 条，runSeq 互不相同、prevHash 严格串联、verifyChain 判 ok）+ **测试有牙齿**（临时去掉锁后同一用例 24 条掉到 21 条，hook 锁测试同时红）+ 全量 npm test（单元 4073 通过 0 失败 + 验收 199 通过 0 失败）+ npm run lint 通过 + adr-trace-check 通过 + 架构护栏实测「声明依赖 = 实际依赖 = src/core/events」+ 历史 10 片断链不补链但带断点时间可区分] | 已回填 |
| ADR-150 | 架构护栏的「环」判据要区分层内互依与真成环 | v0.7.1 | 64b1ac8（提案）/ 方案一落地见 [nimrtc-v14 `67441cd5`](https://github.com/) | [提案阶段：git 事实逐条复核（逐 ref 核对 `plugin_registry.cpp` 的 include、`git log -S` 定位引入提交 `05896285`、`git merge-base --is-ancestor` 核实 v5/v6 基点都不含该边）+ `zelto arch check --root .zelto/version-worktrees/v6 --json` 实测 cycles 长度 1 + `zelto version deliver v6` 实测拦截 + adr-trace-check 通过 + lint 通过。**拍板后**（方案一已落地）：`zelto policy arch add cycle --action ask` + `policy validate --update` 重锚（`e78ac6c5…` → `1aea6e28…`，旧锚点在 git 历史可查）+ 复测 `cycle` 转 `ask`、`blocked` 转 `false`、`version deliver v6` 越过架构护栏进入 build/test + 方案二不可行性实测（`patchDesignBody` 实跑 `--add-module`：模块段 49 → 50、`ambiguous_module` 新增、成环未消除）+ 方案一无法满足 ADR-150 §2.3 的源码复核（`ArchGuardRule` 只按 `kind` 配，`src/core/policy/types.ts:44`、`src/core/arch/guard.ts:73`）] | 已回填 |
| ADR-151 | 设计契约引入「层」—— 让架构护栏分得清**层内互依**与**跨层真成环** | v0.7.1 | `e14fbb0` | [落地阶段：`tests/arch-layer.test.ts` **16 用例**全绿 + `tests/arch-guard.test.ts` 44 用例全绿 + 设计/评审/架构相关 29 个测试文件 502 用例全绿 + `npm run lint` 通过（我的文件零告警）+ `npm run check:encoding` 通过 + adr-trace-check 通过 + **nimrtc-v14 v6 的 A/B 对照实测**（把设计正文的 `**层**` 行与 `modules[].layer` 同时抹掉跑一次、再恢复跑第二次：`cycles` 1 → **0**（落地前为 `[["插件层 (plugins/hw)","核心基础层 (core)"]]`），`cycle` 1 → 0，迁移为 `layer_peer_dependency` 4（**软**，永不拦），**其余 39 项偏离逐项未变** —— 证明「层只放宽成环」；反例自检：`engine` 不在 `stable-types` 层 → 若 `engine↔core` 成环仍判跨层真环、仍 deny）+ **文档一致性修正**：ADR-151 §2.2 早期断言「工具推断 = 违反 C3」经核查为**错误断言**（实测推断判据是纯函数、两次跑结论一致）已更正并指向 ADR-152 留档] | 已落地 |
| ADR-152 | zelto 侧引入「层」概念 —— 层由**工具推断**，环判据改口径乙（**未被采纳，留档**） | v0.7.1 | （未落地，无代码） | [提案阶段：扇入扇出实测（`zelto arch check --root .zelto/version-worktrees/v6 --strict --json` → 49 模块 / 149 跨模块边）+ 判据可行性只读实测（`core` in=48/out=1 与 `plugins/hw` in=36/out=2 同为基础层 → 环判为「同层互依」；`engine` in=2/out=14 非基础层 → 反例自检通过）+ ADR-150 §2.8 的源码复核 + adr-trace-check 通过 + lint 通过。**同日人拍板改走「设计显式声明」路线（ADR-151），本文改号 152 留档，未落地任何代码]** | 未采纳 |
| ADR-157 | 写集冲突判定从准入期前移到合并期（合并期 `merge-tree` 实测 + 准入期硬拦收窄） | v0.7.1 | （已实施，提交待回填） | [提案阶段：git 行为实测（本机 git 2.49.0 —— `merge-tree --write-tree` 退出码 0 = 干净 / 1 = 冲突，stdout 给 stage 三元组与冲突文件；追加 `--name-only` 直接给文件名清单；**不同位置改同一文件实测退出码 0**（20 行文件、两侧分别改首行与末行 → 干净合并））+ 版本事实核对 git 官方文档与 2.38 release notes（`--write-tree` 与 `--name-only` **同在 2.38 引入**，非 2.40）+ 现有三处口径不一致的源码复核（`core/pathspec/index.ts` `pathsOverlap` / `core/sched/batch.ts` `planExecutionPhases` /`core/sched/engine.ts` `Scheduler.admit` / `core/sched/merge.ts` `findWriteSetOverlaps`）+ ADR-107 既有口径复核 + 路径引用逐条核对（无断链） + adr-trace-check 通过 + check:encoding 通过] | **已落地（2026-12-04）**：[第一步（合并期预演）`tests/merge-tree-preview.test.ts` 9 条 + `tests/merge-executor.test.ts` ADR-157 分组 3 条（冲突在真实合并**之前**被捕获、目标分支保持合并前状态；决策八：冲突片跳过、同批次其它片继续合并；不冲突的片不被误报）+ 第二步（准入期收窄）`tests/adr-157-admission-narrowing.test.ts` 16 条（契约层成对判定 7 种组合 / 阶段划分并行度真的上升 / 批次冲突报告契约层→error、普通代码路径→warning）+ 回归：`tests/merge.test.ts`、`tests/scheduler.test.ts`、`tests/execution-phases.test.ts`、`tests/adr-047-agent-failure-unsticks-slice.test.ts`、`tests/adr-107-shared-doc-write-set.test.ts`、`tests/admit-command.test.ts`、`tests/batch-review.test.ts`、`tests/parallel-run.test.ts` 按新语义更新 + **ADR-047 语义冲突处置**（两条「活着仍占写集」用例换成契约路径 `types.ts` + 补一条钉住新语义「普通代码路径重叠不再挡准入」，该文件 9 条全绿 —— ADR-047 §2.4 的判据是「切片还活着吗」，与「路径重不重」正交，所以是**用例**要跟着改，不是实现要回退）+ 落地后实测 git 行为复验（同一文件改同一行 → 退出码 1 报冲突；改不同行 → 退出码 0 干净合并且两边改动都保留）+ 全量自查：单元 4301/4302、验收 277/277、`tsc --noEmit` 干净、lint 通过、adr-trace-check 通过、check:encoding 通过（唯一失败为 `adr-143-startup-phase` 计时敏感用例，单独跑 17/17 通过，与本 ADR 无关）] |

> **ADR-110 不在脚本的受检范围内** ——
> `scripts/adr-trace-check.mjs` 的 `ADR_PREFIXES` 只列了 `adr-102` / `adr-103` / `adr-104`，
> 那是**脚本**的固定清单（改它是脚本的契约面变更）。
> 这一行是**人手工登记**的：ADR-110 的哈希已在 ADR 文档里回填并人工复核过。
> 若将来要把 ADR-110 纳入脚本受检，需要同步改 `ADR_PREFIXES` —— 那是一次独立的决定。

> **ADR-111 同样是手工登记**，且它的提交哈希有一处**需要人知道的事实**：
> 它的代码落在 `a9a8702` 里 —— 那是 ADR-110 的一次**整工作区 `git add`**，
> 把 ADR-111 的 5 个文件一起扫进了 ADR-110 的提交。
> 提交标题与 `Refs-Slice` trailer 都是**误挂**（与 tag 命名空间毫无关系）。
> 未改写历史（并行会话正在该分支上继续工作，`rebase` 会打断它），
> 如实登记 —— 详见 ADR-111 文档的「版本追溯」小节。

## 校验入口

- `node scripts/adr-trace-check.mjs` —— 扫描三份 ADR 的「版本追溯」小节，
  全部字段齐全且格式合法时退出码 0，任一缺失/非法时退出码 1。
