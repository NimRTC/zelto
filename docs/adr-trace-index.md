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
| ADR-150 | 架构护栏的「环」判据要区分层内互依与真成环 | v0.7.1 | 64b1ac8 | [提案阶段：git 事实逐条复核（逐 ref 核对 `plugin_registry.cpp` 的 include、`git log -S` 定位引入提交 `05896285`、`git merge-base --is-ancestor` 核实 v5/v6 基点都不含该边）+ `zelto arch check --root .zelto/version-worktrees/v6 --json` 实测 cycles 长度 1 + `zelto version deliver v6` 实测拦截 + adr-trace-check 通过 + lint 通过] | 待拍板 |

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
