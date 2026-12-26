# Changelog

## [Unreleased]

### Added
- **共享资源的租约与回收 `zelto lease`**（ADR-188）：`list / acquire / release / heartbeat / reclaim`。
  设备、构建目录、模拟器这类「多窗口共用、崩了没人还」的东西现在有凭据可查、有动作可收：
  判定只看 pid 死活（含 `agentPid`，避免包装进程先退时误判）、主机名、心跳；
  **跨机一律不判不碰**，`--force` 与 `--dry-run` 分开了「收什么」与「演一遍」。
  `reclaim --build-readers` 顺带清掉会卡住构建的死读者租约（`.build-lock-readers/`），
  这是上一轮实测中只能手动 `rm` 的那一步。`zelto doctor` 增加 `leases` 检查（仍只读，
  只把「该收什么、敲哪条命令」写清楚）。新增 `lease.reclaimed` 事件类型。
- **配额墙之后的跨后端改绑 `zelto rebind`**（ADR-189）：`zelto rebind <slice> --to <adapter>`
  `[--reason usage_limit|cognitive_stuck|manual] [--why ...]`，把「换一个后端接着跑同一片」
  记成一条一次性指令；`zelto run` 在没传 `--adapter` 时用它一次，适配器造好后才销账
  （失败不烧掉唯一一次改绑），并写 `rebind.created` / `rebind.consumed`。
  **不是重试**：ADR-142 的 `isAutoResolvable('usage_limit') === false` 不变，
  不自动建、不自动切，写集/基线/验收判据全不改。`EXECUTOR_KINDS` 成为运行时名单，
  由 CLI 传给 core（core 仍不 import adapters，C6）。
- **跨窗口 / 跨模型交接单 `zelto handoff`**（ADR-190）：按接手者的阅读顺序输出六节
  （要做什么 / 卡在哪 / 只能改哪些路径 / 已发生什么 / 怎么算过 / 下一步），
  默认写 `.zelto/handoff/<slice>-<ts>.md`，`--print` / `--json` / `--out` 可选。
  纯模板渲染，不调模型；缺事实写「未记录」，不补默认值。新增 `handoff.generated` 事件类型。
  命令目录收录 3 个新命令，命令总数文档 78 → 81。
- **每日自进化闭环 `zelto evolve`**（ADR-187）：四个子命令——`scan` 确定性扫描
  停机/门禁失败/签字退回/纸面清单/复盘草稿产出候选；`approve` 由人显式批准并绑
  `specHash` 锚点；`status` 查看候选、已批准与当日进度；`daily` 一次性进程按
  `create → check → freeze → run → gate → sign_requested` 推进至多 3 片后停住。
  不常驻 daemon、不自动签字、不自动合并（ADR-018），`sign.requested` 之后无任何自动动作，
  由事件流断言（`isForbiddenEvolveEvent`）守死；5 个 `evolve.*` 事件类型三处真源同步。
- **拉闸现场可从快照续跑**（路线图 #2）：拉闸事件带上 stdout 尾部与快照路径，
  新增独立命令 `zelto resume-snapshot <id>` —— 只有 core 判定安全时才从快照续跑
  （重装 C9 守卫、续同一会话、等 agent、审计并收尾），不安全只给理由，不擅自换现场。
  新增 `zelto stall --verbose` 展示写集冲突 / 门禁失败 / 验收卡住 / agent 失败的关键路径
  与最小复现；规格快照接入真实 run 起跑、收尾（独立 md + `spec.diff` 事件）。
  命令目录同步收录新命令，命令总数文档 76 → 77。
- **契约演进检查给出影响范围与升级指南**（路线图 #10）：`zelto contract check`
  按写入方 / 读取方归拢破坏性变化、提取受影响字段、机械推导升级动作；未知类别如实标成
  需人工评估。文本与 `--json` 输出 `impact` / `upgradeGuide`，`contract.evolution_checked`
  事件带 `impacts` 留痕；基线与事件契约都不改。
- **版本合入明细逐片列出**（路线图 #1 剩余② / ZD-044 剩余②）：计划对照表每版之后展开
  「合入明细」，按服务端产物证据分三档（已合入本版 / 随祖先版本并入 / 盘上完成却查不到）；
  最后一档（真正要人处理的）给一条可复制的 `zelto merge <id>`，只复制不执行（ADR-018）。
  三档分开列、不合成一个「完成度」，随祖先并入不当成缺陷（ADR-126r2）。
- **回移植待办在驾驶舱可见**（ADR-181 AC-10）：声明的 `backportTo` 尚未落入某版时，
  对照表该列出来；落入后自动消失。
- **ADR-183 补档：问答面与 CLI 对齐**。按实现记录前端携带 `questionId`、后端按 qid
  精确定位（校验归属与 pending，仅恰好一条待答时模糊兼容）、有可续会话时由续跑进程落盘答案、
  同会话同问题只登记一次；明确未做的 `superseded` 状态会改 QuestionStatus 契约，需单独决策。

### Changed
- **签字的承诺收回到能兑现的部分**（ADR-186）：不再宣称「签字必须由人行使」，
  改为「经 owner 通道 + 动作级留痕」，并显式声明不提供人类在场证明、非人类不可执行、
  密码学不可抵赖。`core/gate/sign.ts` 的 `decidedBy` 取消默认值（fail closed：未传通道即抛错），
  六个 `gate-sign` 入口改传 `owner-cli`；携带 `acting-session` 标记的批准一律拒绝，
  拒绝不写新事件。`SignRequest` 与 `sign.approved` 写入
  `frozenHash` / `boundaryHash` / `acceptanceDigest` 三元组：请求创建读一次、批准时再读一次，
  冻结后哈希位移则**拒绝批准**，并由 `deriveSignStale` 读时投影 `STALE`（不抹历史事件）。
- **C2/C3 硬约束变成常跑测试守卫**，不再靠人记得手跑 `zelto arch check`：
  新守卫用 `core/arch` 扫源码图，断言 `core/` 不 import `adapters/` / `cli/` / `hook/`，
  `core/policy` / `core/gate` / `core/sched` 不依赖 `llm/` 且源文件无网络 import；
  正控先确认 `cli → core` 边存在，避免空图假绿。自带最小模块清单，不读本地
  `.zelto/design`；网络检查扫 import 说明符而非模块边（内置模块不构成边，走边会假绿）。
- **stall classifier 的死入参 `sameFailureCount` 删除**：没有任何调用方传它，
  判定分支却按 `>= 3` 判 `cognitive_stuck`，删字段与对应分支后语义不变。

### Fixed
- **`evolve daily` 崩溃后重跑不再被误判为「今日已完成」**：进度文件原先以
  `status: 'finished'` 初始化、并在执行前落盘，一旦 `run`/`gate` 期间断电或崩溃，
  次日重跑读到 `finished` 就直接幂等退出，未完成的切片被永久跳过（违背 ADR-187 D6 崩溃恢复）。
  现在执行前只写中间态 `not_implemented`，`finished` 仅在收尾写一次；短路判据换成
  `isDailyComplete`——要求每个计划切片都真的停在 `sign_requested`，半截进度继续推进
  并打印续跑的片名。`--dry-run` 也不再落盘（此前会留下当天的假进度）。
- **`evolve scan` 的纸面清单不再硬编码开发机私有路径**：默认只登记仓库内清单，
  开发机清单用 `--checklist <path>`（可重复）显式登记；每条清单在输出与 `backlog.json`
  的 `checklists` 里带 `present` / `candidates`，缺失显式标「未读取」而不是静默当作无项。
- **`evolve approve` 的规格路径越界改为按解析后前缀判定**：不再用字符串
  `startsWith('/') || includes('..')`（既误杀 `foo..bar.md` 这类合法名，也漏 Windows 盘符
  绝对路径），改用 `isSpecPathInsideRoot` 对 `resolve` 后的相对路径判越界。
- **ADR-157 的测试判据不再随本机 git 版本漂移**：测收窄口径本身（普通代码路径重叠放行）
  的用例显式传 `contract-layer`，旧 git 上 skip 并说明原因；降级口径继续由注入版本的
  `tests/adr-157-degraded-mode.test.ts` 守住，同一份代码不再因机器环境给出不同结论。

## [0.8.0] — 2026-12-16

### Added
- **0.8.0 发布就绪补齐（v4）**：Security 表面与非 OS 沙箱声明
  （`SECURITY.md`、`docs/security/non-os-sandbox.md`、cockpit token 威胁模型、
  单用户边界 ADR ZD-081）；从零示例项目 `examples/from-scratch`（可直接运行的
  完整流程载体）；上手文档（快速开始、5 分钟教程、接管既有项目、
  policy-pack 教程）与 0.6.0→0.8.0 迁移笔记
  （`docs/onboarding/**`、`docs/migration/0.6.0-to-0.8.0.md`），
  中英文 README 均增加发布后快速开始入口。
- **复盘结论回流：`zelto debrief`**（ADR-175，落地 D11–D13）。
  它回答的是「这次为什么返工，下次怎么不再返工」——把事件流与规格事实
  **确定性**地算成 8 类归因（`gate-flaky` / `gate-slow` / `retry-wasted` /
  `repeat-question` / `churn-writeset` / `review-loop` / `scope-creep` /
  `unverified-acceptance`），产出带四要素证据的草稿，人逐条采纳或拒绝。
  - **判据先量再写**：`gate-slow` 的初稿（单命令耗时 > 门禁总时长 50%）在本仓
    p50 = 98%、44/51 次恒真 —— 一条「每次都命中」的判据是噪声，不是洞察。
    改成「该命令**自身历史 p90 × 1.5** 且样本 ≥ 5 次」，实测命中 3 次。
    实现时又补了一条：基线**不含本次观测**，否则样本少时异常会自证清白
    （1000ms × 8 加一次 40000ms，p90 正好落到 40000）。
  - **`retry-wasted` 不许退化**：只比命令名会产假命中，所以它比**失败用例名集合**；
    遇到「失败但无结构化失败清单」时输出 advisory 明说「测不出」，不静默跳过
    （本仓 57 次失败门禁里 52 次属于这种，那是「没记」不是「没浪费」）。
  - **采纳只写三类位置**（D5）：计划 `note`（走 `applyPlanPatch`）、
    `.zelto/debriefs/snippets/`、`.zelto/debriefs/hints.json`。
    伪造的 `target: 'policy'` 会被运行时白名单拒绝且**什么都不写**；
    采纳不改切片状态、不触发 run / gate / merge（ADR-018 同一条纪律）。
  - **拒绝必填理由**（D6），理由落进草稿的 `decision` 与事件流。
  - **三个新事件**（D7）：`debrief.generated` / `debrief.accepted` / `debrief.rejected`
    —— 契约 / 代码 / 审计摘要 / 文档数量四方对账（`tests/event-contract-parity.test.ts`）。
  - **驾驶舱只读**（D13 = B）：`GET /api/debriefs` 与 `GET /api/debriefs/:id`，
    非 GET 一律 405 并指向终端命令；视图把证据**默认展开**（不折叠），
    但不提供采纳按钮 —— 采纳是「人对流程定义下判断」，不该变成点一下的事。
  - **`--describe` 可以补一段人话解释**（D8），但模型只写 `narration`：
    它不参与判定，也不改 `title` / `evidence` / `proposal` 一个字节，
    更不进 `factsDigest`（换个模型说明不该换事实摘要）。
    实现上 `core/` 不 import `llm/`（C2），说明生成是**回调注入**的
    （`NarrationPort`）；没配密钥、模型挂了、返回的不是 JSON —— 一律降级成
    「只有确定性草稿」，不报错。过滤三道：键必须是这份草稿里已有的建议、
    值必须非空、其余字段一律不碰。
  - 验证：`tests/debrief-insights.test.ts`（33）、`tests/debrief-lifecycle.test.ts`（21）、
    `tests/web-debrief-readonly.test.ts`（7）。
- **9 份验收测试的排除表收敛成一份登记表**（ADR-144）。
  每份历史验收测试都有一条「改动不得越过写集」的判据（ADR-075 / C9），
  但工作树是**共享**的 —— 后续切片落的文件、并行会话正在改的文件、
  文档措辞修正带来的改动，全都出现在同一个 `git status` 里。
  于是每份验收测试都得自己维护一张「这些不是我的」的排除表。
  实测规模：**9 份套件、210 条路径、22 种不同的表名**，
  **210 条里 170 条出现在 2 份以上副本里**。
  - **病灶**（与 ADR-116「ADR 每号只有一个家」是**同一个病**）：
    同一份事实散落 9 处，副本之间会漂移。
    漏一处 → 那份验收测试立刻红（**响**的错，不难发现）；
    但漏改的那处若本该是 `exists` 模式而实际变成了 `always`，
    那层排除就悄悄变成「把任何改动都排除掉」的**后门** ——
    写集边界那条判据形同虚设，而**没有任何地方会报错**。
    同一个词在不同文件里还可能是**不同口径**
    （`AFTER_V4_PATHS` 在 v4 里被拆成 `exists` + `always` + `always` 三张表）。
  - **修法**：真源落在 `tests/acceptance/landed-registry.json` ——
    每条路径记 `path`（**全仓库只出现一次**）/ `owners`（谁落的，给人看）/
    `exempt`（哪些套件豁免它）+ 模式。
    9 份验收文件改为**读它**（`exemptFor(suite, root)`），
    维护入口只剩一处：**改登记表 + 跑 `node scripts/gen-landed-registry.mjs --check`**。
  - **`exists` 与 `always` 是两种语义，分开记**：
    `exists` 只豁免**已存在**的路径 —— 白名单写错名字**当场失效**（不豁免），
    而不是默默放行；`always` 用于「本片开工前就存在的脏状态」与「已删文件」
    （后者本来就不存在，`exists` 对它无效）。
    前缀豁免（`docs/adr/adr-109-`）**单独一节** —— 它的口子比精确匹配大，
    混进路径列表会让人误以为它也是「精确的一个路径」。
  - **豁免面逐条不变** —— 迁移前后逐套件比对「路径 → 模式」映射，
    **零丢失、零模式变更**；新增的只有登记表的 4 个自有落点
    与 3 条原本内联在判据链里的豁免。
    > 迁移豁免表最容易犯的错是**顺手多放几条**：
    > 少放会红（看得见），多放**不红**（看不见）—— 而多放正是越权。
  - **守门测试**（`tests/landed-registry.test.ts`，7 个用例）钉住三条线：
    ① 没有任何验收文件重引入内联排除表 ——
    判据是**结构性的**（`new Set([...])` 里装引号包起来的路径就算表），
    不按变量名黑名单，管你叫 `NOT_THIS_SLICE` 还是 `SKIP_FILES`；
    ② 在登记表里有豁免的套件必须读登记表；
    ③ 登记表自洽（无重复路径、模式合法、套件名真实存在）
    + **`exists` 模式的行为**钉死（存在 → 必须豁免；不存在 → 必须**不**豁免）。
    最后这条**故意不判「路径必须存在」** —— 历史表里的笔误
    （`docs/adr-117-...` 少了 `adr/` 目录）在原判据下也从未生效，
    把它改成「必须存在」就是**放宽**豁免面，是越权。守的是**行为**，不是数据形状。
  - **登记表自己的落点全体豁免** —— 它是**共享基础设施**，不是任何一片的产物；
    而「全体豁免」这件事**只写在真源里一次**，不是 9 份文件各写一条
    （那正是本 ADR 要消灭的那种副本）。
  - **一个自省**：本 ADR 修的是**症状**（排除表漂移），
    病因是「共享工作树 + 历史验收测试的静态判据」这个结构。
    只要验收测试还在**运行时的当前工作树**上判越界，
    这个结构就会**继续生产**新的排除表需求 ——
    本 ADR 只是把收集口从 9 处收到 1 处，**没有**取消需求本身。
    真正的解法是让验收测试在**隔离的切片 worktree** 里判越界
    （那里面没有别人的改动），那是**独立的**决定。
- **文档与代码的一致性现在由测试守住，不再靠人记着**
  （新增 `tests/adr-doc-code-parity.test.ts`，69 个用例）。
  起因是 2026-11-28/29 实测出的一个真问题：**文档稳定地撒谎**。
  上一轮给驾驶舱的可点行加上 `tabindex="0"` + `role="button"`
  （为了让键盘用户进得去），下一轮实测发现 `role="button"`
  **顶掉了 `<tr>` 原生的 `row` 角色** —— 154 个可点击行全变成「按钮」，
  表格的行/单元格结构几乎消失（无障碍树实测 `cell` 只剩 15 个），
  等于把「键盘用户进不去」换成了「**读屏用户没法浏览表格**」。
  修法改成「第一格里放一个真 `<button>`」，**代码改对了** ——
  但 **ADR-109 与 CHANGELOG 还在描述那个已被推翻的修法**。
  后果：后来的维护者照文档读，会以为 `<tr>` 上还挂着 `role="button"`
  —— 而真相是「那是个坑，别再踩」。
  **为什么这不能靠人记着**：漂移不是「有人忘了改」，
  而是「改了代码但没回头看文档」这一步天然容易漏，
  而且漏了之后**没有任何地方会报错** ——
  文档里的错误陈述读起来跟正确陈述一模一样顺。
  现在两层强制：
  - **通用层（无需人维护）**：ADR 的「变更清单」表逐文件列出改动，
    那些路径是**可判定的** —— 文件要么在树上，要么不在。
    扫全部 63 份已落地 ADR，**当场抓出两处真漂移**：
    ADR-133 声称新增 `tests/adapters/acp/`（那个目录最终没建）、
    ADR-068 声称改 `handlers/remove.handler.ts` / `edit.handler.ts`
    （实际合并进了 `rules.handler.ts`，且改法换成了更靠前的
    **文本级编辑** —— `arch:` 段根本不经过反序列化，
    「漏传 `arch`」这个 bug 在结构上不可能发生）。
  - **坑表层（需要人写一句话）**：「这是个坑」是人的判断 ——
    机器能从代码里看出「`<tr>` 上没有 `role`」，
    但看不出「**为什么**不能加」。那句话只有人能写，
    而且写下来才不会失传。
  - **定向层**：把 2026-11-28 那次漂移的形状钉死 ——
    文档提到旧的 `role="button"` 修法时，**必须就近标出
    「那是错的，已改掉」**；代码里 `<tr>` 上**不得**挂 `role` / `tabindex`。
- **驾驶舱从「能审批」补到「能查阅」**（ADR-156，commit `246648c`）。
  调研发现的缺口不是缺按钮，而是**签字时看不到规格正文**：
  人能看到「改了什么」（diff），却看不到「这片说的到底是什么」——
  而追溯链的**第一环正是规格**。驾驶舱能审批但不能查阅，
  要理解一个改动仍得切回终端读 markdown。
  - `GET /api/slices/:id/spec` —— 纯只读，只从 `spec.path` 指向的 markdown 读原文；
    **读不到返回 null，不编造**（ADR-072 §5.2）。
  - 详情页「规格说了什么」折叠块 —— 与 diff **并发**取，
    `textContent` 呈现（ADR-072 §7 的 XSS 防线）。
  - 切片列表**文本 + 状态过滤** —— 只在前端内存里筛，
    **不新增服务端端点、不分页**（ADR-145 否决的只有分页与虚拟滚动）。
  - URL hash 状态 —— `#view=<视图>` / `#slice=<id>&scope=<label>…`，
    刷新与分享链接落在同一处；**只写 hash，服务端零负担**（C1）。
  - 拉闸理由改用 `openModal` + textarea —— 不再用只能收一行的 `window.prompt`，
    与 ADR-147 决策五「理由要能写长」对齐。
  - 顺带修 `catalog` 里 web 的描述漂移：「只签字」与实际 7+ 写端点不符，
    人从帮助里看不出驾驶舱能做什么。
- **ACP 续跑必须续同一个会话，不许重开**（ADR-140）。
  续跑原来发的是 `session/new` —— **上下文整个丢了**，而人看到的是
  「续跑成功」。现在按 agent 在 `initialize` 回包里声明的能力选：
  `session/resume`（优先，不回放历史）→ `session/load`（次选，回放整个历史）
  → `session/new`（退回路径，**明确告知人「上下文已丢失」**）。
  为什么不优先 `session/load`：它把历史回放给 client，
  而 zelto 的提问检测是纯字符串解析 —— 回放出来的旧问题标记会被再解析一次
  → 无限挂起。
- **终止路径必须结算挂起的 permission 请求**（ADR-141）。
  原来 agent 被超时杀掉 / 人手动 stop / 进程自己退出时，
  那些**正在等答复**的 `session/request_permission` 就**悬着** ——
  事件流里既没有 decision 也没有文件变化，事后审计会推断「没发生过」。
  现在三条终止路径都**先结算再杀**：主动回一个明确的拒绝，
  并写下 `policy.decision`（`basis: 'acp:terminated'`）。
  「谁写事件」用**归属权**决定（`resolve(requestId, owner)`），
  不是「谁先取到谁写」—— 判定方与终止方可能同时在跑，
  归属权保证**只写一条**事件。
- **配额耗尽是独立的停机类，不许自动重试**（ADR-142）。
  `usage_limit`（上游的 429 / quota / rate limit）与 zelto 自己的
  `budget_exhausted`（本地预算闸门）是**两件事** —— 那是**账号**，
  那是**钱**。原来配额错误混在普通失败里，zelto 会**自动重试**：
  重试解决不了配额问题，只是白烧一轮 token 并把重试预算耗光。
  现在 `usage_limit` **不可自动解决**，直接停下来，并把
  「什么时候恢复」原样告诉人（能解析出 `resetAt` / `retryAfterSec` 就给，
  解析不出就明说「不知道」—— **不猜**）。
- **启动阶段用真实信号报，不再被空转超时误杀**（ADR-143）。
  ACP agent 的启动阶段**不发 `tool_call`** —— 初始化模型连接、加载 MCP server、
  鉴权、读项目上下文，这些都不是工具调用，是 agent **进程内部**的事。
  于是「正常启动但比较慢」的 agent 被 zelto 当成「卡住了」杀掉 ——
  而且它被杀的时候**一行代码都还没写**，白跑一轮。
  更糟的是：从 zelto 的视角看，慢启动与真卡住**在信号上完全一样**
  （都是 0 条 tool_call、静默）—— zelto 区分不了。
  现在维护一个显式的 `startupPhase`（封闭集合：`launch` / `initialize` /
  `session` / `authenticating`），**只从协议信号推进，绝不用计时器**
  （T3 的「never a timer」）；启动阶段**完全豁免**空转超时，
  阶段**对人可见**（`zelto run` 的进度行 + 会话文件）。
  豁免的代价由两道兜底补上：握手请求级超时（挡「协议卡住」）
  + 启动阶段上界（挡「启动卡住」）。
  顺带修掉一个真 bug：**失败优先于退出码** —— 子进程可能自己正常退出（退出码 0），
  而这一轮其实失败了（握手超时 / 鉴权失败）。只看退出码的话，
  「失败了」会被读成「成功了」—— CLI 走成功分支、门禁照跑、签字照走，
  而 agent 一行代码都没写。
- **驾驶舱现在能开到 VPN / 内网，手机端也能用了**（ADR-109）。
  需求是「周末在外面想看进度、想重启切片开发」。核实后发现
  **要的能力驾驶舱已经有了**，缺的是「手机连得上」与「窄屏能用」两件事 ——
  所以不是「做手机端」，是补两处缺口。
  - **Origin 校验改判 `Host` 头**（决策一）。原来判 `origin === this.url`
    （即等于启动时的地址），手机浏览器的 Origin 是
    `http://192.168.x.x:4321` → **所有 POST 被 403**，
    而「重启切片」恰恰全是 POST。现在改判 `Origin` 的 host:port 是否等于
    `Host` 头的 host:port —— 这是浏览器同源策略自己的定义，
    零配置、零维护，且「换个地址访问」时自动正确。
    **CSRF 防线一点没弱**：跨站请求的 Origin 永远是攻击者自己的域，
    不等于目标的 Host → 照拒；Origin 解析不出来 → fail closed 拒绝。
    token 仍是唯一授权凭据，两者是「与」不是「或」。
  - **`--host` 显式放开绑定面**（决策三）。默认**仍是 `127.0.0.1`**，
    既有行为一字不变；对外可达必须显式 `--host 0.0.0.0`。
    绑非回环时启动会打印警示横幅 —— 因为放开后**同网段任何设备
    `GET /` 就能读到会话 token**，然后替人签字 / 拉闸 / 开跑。
    这是人明确选择的取舍（信任网络隔离），代价在此记录在案。
    非法 `--host` 值**明确报错退出**，不静默回退到回环。
  - **窄屏适配**（决策四）：`@media (max-width: 720px)` 下表格转卡片
    （列名靠 `table()` 助手挂的 `data-label` 显示），
    导航按钮换行不再横向溢出，按钮触摸目标 ≥44px。
    **纯 CSS 断点、内容只有一份**，桌面端排版一像素不变。
  - 新增 `tests/web-adr109-vpn-mobile.test.ts`（22 个用例）——
    同源判据的纯函数单测 + CSRF 防线不退 + 绑定面三条 + 窄屏四条。
  - **启动横幅直接给出手机上能拨的地址**（ADR-109 落地后的实测缺口补齐）。
    原来 `--host 0.0.0.0` 时横幅只印 `http://0.0.0.0:4321` ——
    **这个地址手机拨不通**（`0.0.0.0` 是「绑定到所有网卡」的**服务端**通配，
    不是客户端可拨的目标地址；实测拨它连接失败，拨物理网卡 200）。
    于是人必须自己知道台式机的局域网 IP 才能连上。现在横幅会列出
    **本机物理网卡的地址**（手机连同一个 Wi-Fi 即可），并标注网卡名。
      - **只列物理网卡**，虚拟网卡（VPN / Hyper-V / WSL / Docker）不列 ——
        手机连同一个 Wi-Fi 只能用到物理网卡那个地址；VPN 虚拟网卡要走
        「手机也装同一个 VPN」那条完全不同的路径，混在一张清单里会误导人。
      - **物理/虚拟用系统权威判据，不按名字猜**：
        Windows 用 `Get-NetAdapter` 的 `Virtual` 属性，Linux 看
        `/sys/class/net/<if>/device` 是否存在，macOS 用
        `networksetup -listallhardwareports`。
        名字关键字不可靠 —— ZeroTier 的虚拟口就叫「ZeroTier One」，
        不含任何「虚拟」字样；且 `Win32_NetworkAdapter.PhysicalAdapter`
        会把 ZeroTier 误报成 `TRUE`。
      - **探测失败时如实说「未能确认」**，并用名字关键字**保守排除**
        （宁可漏列，也不把虚拟网卡说成物理）。
  - 新增 `tests/web-dialable-addresses.test.ts`（20 个用例）——
    筛选逻辑抽成纯函数（喂合成输入测，不依赖运行机器的网卡配置）、
    物理/虚拟标记、渲染措辞、端到端横幅。
  - **移动端交互实测补齐**（ADR-109 落地后的第二轮实测缺口）。
    用 Chrome DevTools 在 390×844 视口（iPhone 尺寸）实测后发现
    「窄屏适配」只做了**排版**，没做**可点**与**可键盘用**：
      - **触摸目标不达标**：`.q-option`（提问候选答案按钮）只有 **57×27px** ——
        而它恰恰是「手机回答 agent 提问」时**最常点的元素**；
        `← 返回` 只有 **42×31px**，`.next-cmd` 只有 37px。
        现在窄屏下全部 ≥44px（iOS HIG 下限）；回答输入框字号提到 16px，
        免得 iOS Safari 自动放大页面。
      - **全站没有 `:focus-visible` 规则** —— 键盘用户 Tab 过去
        **不知道自己站在哪**（按钮样式把浏览器默认焦点环盖掉了）。
        现在有全局焦点环，用 `outline`（不触发布局抖动，
        高对比度模式下也不会被系统抹掉）。
      - **154 个可点击行全部键盘不可达** —— `<tr>` 没有 `tabindex`、
        没有 `role`，键盘与读屏用户完全进不去列表。
        现在 `table()` 在**第一格里放一个真 `<button>`**，
        键盘可达，读屏也能按行按列浏览表格。
      - **窄屏导航占 3 行**（9 个视图按钮 + 拉闸）——
        把首屏内容挤到屏幕外。现在折叠成「当前视图名 + ☰ 菜单」，
        点菜单外面或按 Esc 收起；**拉闸按钮留在菜单之外** ——
        它是「刹车」，真出事时要能一眼看到、一键点到。
        桌面端排版**一像素不变**。
  - 新增 `tests/web-mobile-usability.test.ts`（**40 个用例**）——
    触摸目标、焦点可见、键盘可达、导航折叠、并发取数五组，
    外加补齐之三的真按钮 / 焦点保持 / `aria-live` 六组回归，
    以及补齐之四的渲染竞态五组。
  - **复查上一轮，又发现三个真问题**（ADR-109 补齐之三）——
    都是实测出来的，形状是「上一轮**修好了一个，换来了另一个**」：
    - **在 `<tr>` 上挂 `role="button"` 反而毁了表格语义** ——
      `role="button"` 会顶掉 `<tr>` 原生的 `row` 角色。
      无障碍树实测（CDP `Accessibility.getFullAXTree`）：
      改后 154 个可点击行全变成「按钮」，表格的**行/单元格结构几乎消失**
      （`cell` 只剩 15 个），读屏再也没法按行按列浏览表格。
      **第一版修法把「键盘用户进不去」换成了「读屏用户没法浏览表格」**。
      改法（W3C 建议）：**在第一格里放一个真 `<button>`**，行不挂 `role`/`tabindex`。
      实测改后 `row=160 cell=1687 button=164` —— 两者同时保住。
    - **轮询把键盘焦点吃掉了** —— 每 5 秒 `clear(main)` + 重建，
      旧节点被丢弃，焦点跟着没了（Tab 到第 12 行，5 秒后退到 `body`；
      读屏用户更糟：焦点一丢直接停止朗读）。
      改法：替换内容**前后按路径**保存/恢复焦点，恢复带 `preventScroll`。
      实测：焦点在 6.5 秒的轮询周期后**仍在同一行的按钮上**。
    - **`#nav-current` 是个坏控件** —— 它带 `aria-expanded`/`aria-controls`
      却不是展开控件：点它**毫无反应**，读屏却播报「已折叠」，
      还进了 Tab 序列。改法：改成 `<span aria-live="polite">` ——
      它是**状态播报**不是控件；折叠语义由 `#nav-toggle` 独占。
    - **附带：全站 `aria-live` 区域数为 0** —— 读屏用户完全不知道
      「服务断了」或「签字成功了」发生过。
      现在 `#conn` 用 `role="alert"`（要紧的事立刻播报），
      `#banner` 用 `role="status"`（动作结果不打断当前朗读）。
    - **教训**：验收不能只看「我加的东西在不在」，
      要看「**我加的东西把别的挤掉了没有**」。
      这类问题**肉眼与 DOM 结构都看不出来**，靠 CDP 的无障碍树才发现。
  - **再查又发现一个真问题：视图切换竞态**（ADR-109 补齐之四）——
    `render(view)` 是 async，人在这期间又点了别的视图 →
    **两个 render 同时在飞**，谁后画谁赢，
    **哪怕先点的那个后画**也会覆盖掉后点的。
    实测（MutationObserver 抓顺序）：点「切片」（慢，3 个接口 ≈965ms）
    → 20ms 后点「停机」（快，1 个接口），渲染顺序
    `["停机（0）", "全部切片（152）"]` —— 导航高亮停在「停机」，
    屏幕内容却是「全部切片」：**人看到的和导航说的不是一回事**。
    对驾驶舱来说这是硬伤 —— 它是「人看着屏幕做决定」的地方。
    改法两道一起上：**离屏容器**（视图先画进 `holder`，
    成功才整体替换 `main`）+ **渲染代号**（每轮领递增代号，
    画进 `main` 之前校验，过期的那轮**连换都不换**）。
    单做任一道都不够：只做代号 → 慢的那轮会先 `clear(main)` 再画（闪一下）；
    只做离屏容器 → 慢的那轮照样会把 `main` 换掉。
    详情页领同一个代号（快速点两个切片行是同样的竞态）。
    实测：8 轮快速切换全部一致，渲染顺序里**从未**出现被放弃那一轮的内容。
    **这一条不能用静态断言验收** —— 竞态是「两段各自都对的代码、
    按错的顺序跑」的结果，静态断言全都会绿而页面行为是错的。
  - **再查又发现：上一轮只修好了一半 —— 轮询那条路没修**
    （ADR-109 补齐之六）。
    「补齐之四」给 `render()` 与 `showSliceDetail()` 都领了渲染代号，
    **但漏了轮询这条路**（`refreshSilently()`）—— 那里**一个代号都没有**。
    于是这条时序照样坏：
    轮询在飞（画的是「切片」）→ 人点了「停机」→ 轮询回来 →
    导航高亮停在「停机」，屏幕内容却是「全部切片」。
    **同一个 bug，两条路径**；只修一条 = 只修好一半。
    而这个「一半」**比全坏更危险** —— 手动切换那条路确实好了，
    复现要**恰好赶上轮询**，人很难稳定撞上，于是会以为是「偶发」。
    修法：`refreshSilently()` 也记代号、也用离屏容器，
    过期就提前 `return`（**不碰**焦点、不碰连接状态、不碰摘要）。
    - **轮询**读**当前**代号（`renderToken`），**不领**新代号（`++renderToken`）——
      轮询是当前视图的**自我刷新**，不是一次新的用户意图；
      领了新代号反而会把当前视图那次 `render()` 作废掉
      （同一个视图的两轮互相作废）。
    - 实机复现（`fetch` 加 3 秒延迟 → 轮询在飞时点真导航按钮 →
      等轮询回来）：
      | | 导航高亮 | 屏幕内容 | 相符？ |
      |---|---|---|---|
      | 修复**前** | 停机 | 全部切片（152） | ❌ 不符 |
      | 修复**后** | 停机 | 停机（0） | ✅ 相符 |
    - 新增 `tests/web-mobile-usability.test.ts` 的「轮询竞态」五组用例
      （40 → 48 个）—— 查的是**轮询这条路**：记代号的方式、
      代号校验的位置、离屏容器、过期时不碰焦点/连接状态/摘要、
      与手动切换共用同一个计数器。
- **Events are now a hash chain — tampering is verifiable from the outside**
  (ADR-100). The event stream was append-only (C4), but "append-only" only
  meant *zelto* wouldn't rewrite it; an external reader had no way to tell
  whether the file had been edited between two runs. `EventEnvelope` gained
  optional `prevHash`/`hash` fields: `append` finds the chain tail for the
  slice, computes `hash = SHA-256(prevHash + canonical content)` and writes
  it; `loadChain` reads the chain back; `verifyChain` recomputes each hash
  and checks the `prevHash` links. New writes always carry the chain;
  pre-chain events are counted as `unchained` rather than reported as
  tampered (see ADR-105 below for what `verify` concludes about them).
  No signing, no concurrency locks, no backfill of history — this covers
  new writes only.
- **`zelto audit verify <slice>` — a read-only tamper check** (ADR-100).
  The whole path calls `EventStream.verifyChain` (read files, pure
  computation) and modifies no audit log, no state, and no file at all
  (C1/C4). It prints the chain conclusion, `Checked`/`Unchained`/`Head`
  counts, and the exact line of every break (line number + runSeq + reason).
  Exit code 0 = chain intact or nothing to verify, 1 = chain broken.
- **`zelto why <path>` — the decision, explained** (M2 of the 0.7.0 plan).
  For any path it answers: allow / deny / ask, the rule id and the basis
  that decided it, the owning slice and its reserved write-set, and what to
  do about it. It **assembles existing capabilities** rather than adding a
  new judgement: `core/policy/engine.ts#evaluatePolicy` + `ReservationStore`
  + the managed-spec exception + the protected domain (ADR-100's plan,
  `docs/plan-0.7.0-verifiability.md`). It only explains judgements, it
  never makes them (C3); it reads, it never writes. `--json` is there for
  the web cockpit and for scripts. Guide: `docs/guide-zelto-why.md`.
- **Help is now layered in three levels** (M4 of the 0.7.0 plan). L1 is the
  top level (`zelto help` shows two essential groups, `zelto help --all`
  shows all seven); L2 is a command (`zelto help <command>` — usage line
  plus options); L3 is a sub-command or parameter (`zelto help <command>
  <param>` — name, description, constraints/defaults). `..` goes up one
  level, `top` goes back to the top, and `--help`/`-h` adapt to the level
  you're at. The single source of truth is `COMMAND_CATALOG` in
  `catalog.ts`; an unknown group/command/parameter gets a recognisable
  hint and exit code 0 — it never crashes. Guide:
  `docs/guide-help-layers.md`.
- **The gate can be scoped by write-set, and re-run failures can be narrowed**
  (ADR-096 / ADR-097). A gate re-run used to be a full re-run: on the
  nimrtc-v14 battlefield the gate wall was 4494s (1.25 hours), 90% of it
  in the `test` command. Now `zelto gate` builds and runs only what the
  slice's write-set actually touches (measured: `v2-ice` went from 2387
  cases to ~200), and `--rerun-failed` re-runs only the cases that failed
  the last time. The scope is recorded in the event stream (`scoped`,
  `scopeLabels`, `scopeTestCount`, `scopeTotalTestCount`) — and ADR-104
  makes the **sign-off judgement** read those fields, so the person
  signing can see that the gate really ran this slice's tests.
- **The cockpit can act, not just look** (ADR-086 / ADR-094).
  The cockpit now has the brakes, never the accelerator: `freeze` / `gate`
  / `run` / `resume` stay CLI-only, but the sign card gained a **reject**
  button, the slice detail page gained an answer box, and the top bar
  carries a permanent **halt** button. All four actions call the same
  core implementations the CLI uses — no re-implementation, no forked
  verdicts. Writing to the cockpit's endpoints now requires
  `Content-Type: application/json`, because `fetch(mode:'no-cors')` can
  send a `text/plain` body that a token + Origin check alone will not
  stop.
- **The cockpit survives a crash, and the runtime budget is guarded**
  (ADR-092). A crashed cockpit used to take the running batch's state with
  it. There is now a crash guard and a runtime budget guard, both with
  recovery paths.
- **Specs are drafted from the real repository, not from guesses** (ADR-012 /
  ADR-098 / ADR-099). The spec generator now scans the real repo before
  designing, so module paths are not guessed; it gets the *body* of the
  requirement items and auto-links them; and the drafting context is
  density-controlled with read-only references plus an overflow fallback
  instead of dumping everything into the prompt.
- **Specification conformance is now judged, and there is a glossary**
  (ADR-057 / ADR-098). `zelto spec-check` judges whether the slice
  actually implements what the spec says, and a domain glossary
  (`zelto glossary`) keeps the same word meaning the same thing across
  specs and code.
- **The human gate has three actions, and PRs are traceable**
  (ADR-094 / ADR-095). A person can now say something about a slice
  (reject / ask / answer) instead of only approving; `zelto forge` opens a
  PR whose traceability block points back at the slice, and the PR block
  no longer writes "验收过了" where gate② has not passed — **saying
  something false is worse than having no traceability chain at all**.

- **发布前的依赖一致性校验**（ADR-108）。`scripts/version-check.mjs` 现在校验
  `package.json` 与 `pnpm-lock.yaml` 的依赖声明**逐条一致**（每条依赖的存在性 +
  版本范围字符串），并在仓库里出现 `package-lock.json` / `npm-shrinkwrap.json` 时
  直接失败。脚本挂在 `prepublishOnly` 末尾，**发布前跑，不装任何东西**。
- **`version-check.mjs` 缺失依赖时给人话**：改用动态 `import()` 加载 `js-yaml`，
  装不上时输出可读错误，而不是抛 Node 的 `ERR_MODULE_NOT_FOUND` 堆栈。

- **写集 ↔ 合并实际改动的对账**（ADR-128 决策一，人拍板 2026-12-02）。
  写集是**人批准过的边界**（C9：写集预约运行时强制），
  而计划里的写集一直是**当初填计划时的名义值** —— 没有任何机制在合并那一刻
  把它与「这一片到底改了什么」对账。
  - **病灶**（ADR-127 实测）：逐片核对「计划里的 `writes` 与合并时实际带进
    `version/v3` 的文件」，**7 片没有一片对得上** ——
    计划写 3 条的片实际带进 15 个文件；计划里写的文件在版本分支上
    **根本不存在**；计划里写的文件在合并提交里**没被改过**。
  - **修法**（三条）：
    ① 计划 schema 加 `mergeCommit` 字段 —— 钉死「这一片是哪一次合并
    带进版本分支的」；
    ② `zelto plan patch --slice <id> --merge-commit <sha|none>` ——
    人确认后把证据钉进计划（写 `draft.revised` 事件，C4）；
    ③ `zelto plan check-writesets <plan-id>` —— 确定性校验：
    取该合并提交相对**第一父**的差集，与计划写集比较，
    不一致就**列出差异并失败**。
  - **不让 `merge` 自动改写集**：写集是**人批准过的边界**，
    自动改把它变成「事后追认」—— 追溯链上「批准的是这个边界」这句话
    就消失了（ADR-121 同一原则）。分工是
    `merge` 留证据 → `plan patch` 人确认后修正 → `check-writesets` 查出不一致。
  - **差集包含 `docs/` 与 `specs/`**（决策二）—— 文档切片时这两类文件
    本来就是写集的一部分，排除反而失真。
  - **历史切片不补**（决策三）—— 只对显式钉过 `--merge-commit` 的切片校验；
    不为历史切片补写事件（不能手改事件流，C4）。
  - **结论是三态**，不是布尔：不一致（失败）/ 查不到合并提交（不算失败，
    但必须说出来 —— 「不知道」不等于「没问题」）/ 全对。
    查不到提交时对账模块返回 `null` 而不是空数组。
  - **`*` 与 `**` 的区别保留**：`src/*` 不覆盖 `src/deep/a.txt` ——
    写集是粗粒度授权（`src/**` 常见），但 `*` 的作者明确说了「只这一层」，
    把它当 `**` 就是替人放宽了授权边界。
  - **差集用 `--no-renames`**（2026-12-04 补）——
    `git diff` 默认开 rename detection，重命名**只报新路径**、旧路径消失。
    而计划里的写集是**人填计划时的名义值**，重命名场景下人填的通常是
    **旧路径** → 旧路径算「没兑现」、新路径算「越界」，**两处都报**，
    而实际那次合并就是一次干净的重命名。
    语义上「这次合并动过的路径」应该同时包含删掉的旧路径与加的新路径。
  - **「哪一次合并提交」要指准**（2026-12-04 补）——
    事件流里的 `merge.completed` 与 `merge.phase_complete` 的 `mergeCommit`
    都是**目标分支的 tip**，不是「该片自己的那个合并提交」。
    拿 `merge.completed` 的 sha 对账**每一片**，算出来是「**所有片**的
    总差集」→ 除最后一片外**全部假报越界**，命令变成「必然红」。
    正确的取法：`git log --merges --grep "Merge slice <id>"`
    （`--no-ff` 时产生，message 带 `Refs-Slice: <id>` trailer）；
    `sequential_ff` 策略下没有合并提交，此时目标分支 tip 就是该片的合并点。
    命令的提示文案已改成指向这个真取法。
  - 验证：`tests/adr-128-write-set-reconciliation.test.ts`（13 个用例）。
- **构建锁的持有者信息与只读诊断入口**（ZD-041）。
  锁目录里现在写 `owner.json`（`pid` / `startedAt` / `hostname` / 标签），
  `scripts/build-lock.mjs` 另导出 `inspectBuildLock(root)` ——
  一条只读调用报出「锁在不在 / 持有者是谁 / 活着还是死了 / 心跳新不新鲜 /
  能不能接管」，供诊断用（ZD-043 的雏形）。
- **发布前的依赖一致性校验**（ADR-108）。`scripts/version-check.mjs` 现在校验
  `package.json` 与 `pnpm-lock.yaml` 的依赖声明**逐条一致**（每条依赖的存在性 +
  版本范围字符串），并在仓库里出现 `package-lock.json` / `npm-shrinkwrap.json` 时
  直接失败。脚本挂在 `prepublishOnly` 末尾，**发布前跑，不装任何东西**。
- **`version-check.mjs` 缺失依赖时给人话**：改用动态 `import()` 加载 `js-yaml`，
  装不上时输出可读错误，而不是抛 Node 的 `ERR_MODULE_NOT_FOUND` 堆栈。

### Fixed
- **ADR-157 的「降级必须 fail closed」现在真的实现了**（**P1**）。
  ADR-157 §6.1 写明：「git 版本低于 2.38（或版本判不出来）时，
  `git merge-tree --write-tree` 不可用 → 合并期无法实测真冲突 ——
  按 fail closed 退回**路径级硬拦**」。

  但这条**只实现了一半**：`gitSupportsMergeTree` 仅在
  `core/git/facts.ts` 的 `mergeTreePreview` 里被调用，而**准入**与
  **规划**阶段（`sched/engine.ts` 的 `admit`/`hasOverlap`、
  `sched/batch.ts` 的 `planExecutionPhases`/`evaluateBatchConflicts`、
  `sched/merge.ts` 的 `MergePlanner`）**无条件**把冲突收窄为
  契约层判断（`writeSetsConflictGraded`）。

  后果：在 git < 2.38 的机器上，**并行准入照样放行**两片写集真冲突的切片 ——
  冲突只能等真实 merge 失败才暴露，而那时已经跑了 `commitPendingWorktrees`
  （有副作用）。fail closed 被架空了。

  - **修法**：新增 `core/sched/conflict-mode.ts` —— 冲突判定模式的**唯一真源**：
    `resolveConflictJudgeMode()` 探一次 git 版本，
    `gradeWriteSetsConflict(mode, a, b)` 按模式分级。
    降级时（git < 2.38 / 版本判不出）退回 `writeSetsConflict().hard`
    （路径级硬拦），准入直接拒、阶段强制串行、合并计划标 `manual`。
    `sched.admitted` 事件里带 `conflictJudgeMode` /
    `conflictJudgeDegraded` / `conflictJudgeReason` ——
    **降级这件事必须留痕**，否则事后没人知道当时的判定是降级的。
  - **测试**（`tests/adr-157-degraded-mode.test.ts`，24 个用例）覆盖：
    模式解析、分级、阶段分区、批次冲突、合并规划。
    `core/git/facts.ts` 加了 `setGitVersionForTest()` ——
    让测试能**模拟**旧 git，而不必真装一个。
    （实测：把 `gitSupportsMergeTree` 的判据改坏 → 用例从 24 掉到 19，5 条红。）
- **`zelto merge-tree` 的测试不再硬性要求本机 git ≥ 2.38**。
  `tests/merge-tree-preview.test.ts` 原来直接 `assert.equal(
  gitSupportsMergeTree(repo), true)` —— 在 git 2.34 的机器上**必红**，
  而且没有降级用例（那条路径压根没被测过）。
  现在：版本不够时 `t.skip`（并说明为什么跳过），
  并补 3 条**注入旧 git 版本**的降级用例。
- **`zelto reanchor` 现在真的要求人工给理由**（ADR-159 决策 6 / 决策 11）。
  命令的 usage 里写着「`--reason` 必填」，但**实现里根本没有校验**：
  `core-slice.ts` 用 `reason ?? ''`，`core/lifecycle/freeze.ts` 用
  `(options.reason ?? '').trim()` —— **空理由照样重锚成功**，
  事件里的 `reason` 是空的，且 `actor` 是 `'cli'`（机器做的）。

  这正是 ADR-153 §1 要挡的后门（「事后放宽断言不留痕」）——
  加重锚理由它仍是那个后门（理由可以是废话），
  但**至少留了痕**，事后能追责、能看出「这 20 条重锚的理由都一模一样」。
  不留理由 = 连「假装有人看过」都不留 = 追溯链上一条**无源的**决定。

  - **修法**（三处，缺一不可）：
    ① `core/lifecycle/freeze.ts`：`reason` 改为**类型层面必填**，
    空/空白 → `fail()`，且拒绝时**什么都不发生**
    （不改摘要、不重算边界、不写事件）——
    判定必须在 core，CLI 与 Web 调同一份编排，判定不许分叉（C3）；
    ② `src/cli/commands/core-slice.ts`：区分「没给 `--reason`」与
    「给了空串」两种人话，`actor` 改 `'human'`；
    ③ `src/adapters/web/api.ts`：不自己判，传空串让 core 判 ——
    两端的拒绝理由**一字不差**。
  - **测试**新增 3 条（`tests/adr-159-acceptance-digest-reanchor.test.ts`
    20 → 23 条）：没给理由 → 拒绝且**什么都不发生**；
    空白理由 → 拒绝；给了理由 → 通过且理由进事件流。
- **「查不到产物」的原因现在只有**一份**判据**（ADR-126 Fix 2 收口）。
  这套判据此前有**两份实现**：

  | 位置 | 形状 |
  |---|---|
  | `core/project/artifact-evidence.ts` 的 `missReasonFor` | `(branchPresent, onAncestors)` |
  | `adapters/web/api.ts` 的 `artifactMissReasonFor` | `({artifactOnBranch, artifactOnAncestor, branchPresent, ancKnown})` |

  两份**判据漂移**：对 `{artifactOnBranch: null, branchPresent: false}`，
  core 先判 `branchPresent === false` → `branch-missing`，
  web 先判 `artifactOnBranch === null` → `unknown` ——
  同一个仓库、同一个切片、同一时刻，**两个界面给出两个不同的结论**。

  ADR-126 的纪律「拿不到证据说『未知』，不说『没有』」没错，
  **错的是它有两份副本**，各解释一次。

  - **修法**：判定收口到 core 的 `artifactMissReason()` 一处，
    CLI 与 Web 都调它（C3）。Web 那份副本删掉。
- **`misplaced`（归属错位）不再是**死分支**。
  `misplaced` 在类型里、在前端渲染里都有，但**没有任何一条代码路径**
  能产出它 —— 界面上那个分支永远走不到。

  - **修法**：`ArtifactEvidenceProbe` 加可选探针
    `findSliceCommitsOnOtherBranches` —— 产物在**别的版本分支/主干**上
    （不含 `slice/*` 切片分支、不含本分支的祖先分支）。
    找到 → `misplaced`。
  - **刻意排除 `slice/*`**：切片分支上有产物 = **还没合并**（`not-merged-yet`），
    那是**正常形态**。把它报成 `misplaced` 就是把常态说成病。
    祖先分支上的产物同理（那是「随祖先并入」的正常形态）。
  - **`null` 与 `undefined` 要分开**：`null` = 「查了但拿不到证据」→
    退回报 `unknown`（不敢断言「还没合并」）；
    `undefined` = 「压根没查这一项」→ 落回 `not-merged-yet`
    （**能力缺失 ≠ 证据缺失**，把它报成 `unknown` 会让整个界面变成一片未知）。
  - **测试**（`tests/artifact-miss-reason-unified.test.ts`，16 个用例）：
    判定表全部钉住 + 真 git 仓库里的四种拓扑
    （别的版本分支 → `misplaced`；切片分支 → `not-merged-yet`；
    祖先分支 → 不是 `misplaced`；主干 → `misplaced`）。
- **迁移脚本不再把摘要时刻回填成 `frozenAt`**。
  `scripts/migrate-adr159-boundary.mjs` 把 `acceptanceDigestAt` 写成
  `slice.spec.frozenAt` —— 也就是**冻结那一刻**。
  但摘要是在**迁移那一刻**算出来的（`computeAcceptanceDigest` 读的是
  **今天**的验收目录内容）。写 `frozenAt` 是在说谎：
  字段语义是「这份摘要是什么时候被物化的」，
  而 `frozenAt` 回答的是「冻结是什么时候」—— 那是**另一个问题**。

  后果：审计翻到这一片，看到「摘要在冻结时刻锚定」，
  而真相是「摘要在迁移时刻锚定，而迁移是**自动**跑的、没有人的确认」——
  那正是 ADR-159 决策 4 要挡的事（迁移脚本绝不能变成
  「一个可以重置冻结基线的开关」）。假时刻把它**伪装**成了
  「冻结时就锚好了」。

  - **修法**：取**迁移的真实时刻**（脚本启动时取一次，全脚本共用），
    事件 `boundary.rehashed` 里也带上 `acceptanceDigestAt` ——
    追溯链上查得到。
  - **测试**新增 1 条（`tests/adr-159-migration-exemption.test.ts` 2 → 3 条）：
    冻结时刻故意留成 2020 年，确保「写成 frozenAt」与
    「写成迁移时刻」不可能混淆。
- **归属判据不再把「没量」报成「0」**（ADR-160）。
  `core/audit/attribution.ts` 的**精确档**把
  `unattributedCount`（说不清归属的提交数）硬编码成 `0`，
  而 git 历史**压根没被扫过**（`commitsOfSlice` 在那条路径上到不了）。

  于是报告说的是「有 0 条提交说不清归属」—— 而真相是「**没量**」。
  「没量」报成「0」= 用一个肯定的语气说了一件没做过的事；
  人据此以为追溯链没有断节 —— 而它可能断得很厉害。
  （与 ADR-081「拿不到证据说『未知』，不说『没有』」同源。）

  - **修法**：`commitsOfSlice` 在**三档都跑**，精确档也报**实测值**；
    新增 `unattributedCountKnown`（这个数字**是不是量出来的**）
    与 `historyError`（读失败的原因）——
    「确实是 0」与「没量」从此能区分开。
  - **测试**新增 3 条（`tests/adr-160-write-set-attribution.test.ts` 16 → 19 条）：
    实测值不是硬编码 0；本片声明过的提交不算「说不清归属」；
    git 读失败时必须说「没量出来」且给出错误原因。
- **陈旧构建锁的接管不再有**竞态窗口**。
  `scripts/build-lock.mjs` 此前是「判定陈旧 → 直接 `rmSync` 锁目录」——
  「判定」与「删除」之间有一个窗口。若这期间原来的持有者
  **恰好拿到同一个 pid 复活**（pid 复用是真的），
  它 mkdir 成功 → 它是活着的持有者 → 而接管者紧接着把它的锁删了。
  结果：两个进程同时写 `dist/`。**那比死锁更糟。**

  - **修法**：改用 **rename 抢锁** —— rename 是原子的
    （要么成功要么失败），成功即等于拿到所有权；
    再加一道**二次确认**（rename 前后读 owner 的 pid，变了就放回去）。
  - **测试**（`tests/build-lock-reader-lease.test.ts`）：形状必须钉住
    —— 竞态**测不出来**（要两个进程精确地在窗口里撞上），
    只能用**实现形状**来守。
- **`pnpm test:quick` 不再把整段测试锁在**写锁**里**。
  写锁是排他的 —— 于是快测跑的那 10 分钟里，**任何** `npm run build`
  都被挡住；而快测**只读** `dist/`，它并不需要排他权。

  - **修法**：引入**读者租约**（`.build-lock-readers/`）——
    读者登记自己（不排他）→ 多个读者可以同时跑；
    写者在**动手删 `dist/` 之前**先等读者退场
    （`build-dist.mjs` 的 `waitForReadersToLeave`）。
    `test-quick.mjs` 拆成两段：写 `dist-test/`（tsc）用写锁（几十秒），
    跑测试用读者租约（整个测试时长）。写锁持有时间从 10 分钟降到几十秒。
  - **握手顺序不能反**：读者**先登记租约**再检查写者。
    反过来的话，「读者检查完说没人写 → 写者建锁 → 写者检查说没人读」
    那个窗口就是**读到一半的目录**。
  - 读者赖着不走时**明确报错**（不硬闯）—— 硬闯同样是读到一半的目录。
  - **测试**（`tests/build-lock-reader-lease.test.ts`，10 个用例）：
    租约登记/释放、活着的读者挡住写者、死者不挡、
    **跨主机**的读者保守当成「活着」（不抢活人的锁）。

### Changed
- **`zelto merge` 的主处理函数拆开了**（**P3**，行为不变）。
  它此前是**单个 863 行的闭包**（ADR-158 实施后），
  里面混着三件互不相干的事：参数解析、拒绝记账与呈现、合并编排。

  - **抽出 `cli/commands/merge-args.ts`** —— 「什么算切片 id」这条判据
    只有一处，且**能单独测**（此前它埋在 800 行深处，改别处都不会注意到它；
    而它一旦漂移，后果是用户可见的：
    `zelto merge slice-a --target version/v2` 会报
    「Slice(s) not found: version/v2」，而用户明明指定了一个**合法**的目标分支）。
  - **抽出 `cli/commands/merge-refusals.ts`** —— ADR-158 决策十那条纪律
    （**记账与呈现必须分开**）此前靠「每个拒绝点都手写一遍
    `await refuse(...)` + `if (asJson) {...} else {...}`」落实，
    散在 17 个拒绝点里，靠人记住每个都写对了
    （初版就有一个 `_fail()` 辅助函数**被定义但从未调用** ——
    那是「人话模式也要能记账」的半成品残留）。
    拆出来后记账只有 `refuse()` 一处、呈现只有 `present()` 一处 ——
    纪律变成**结构上**的事，而不是靠人记得。
  - **测试**新增 10 条（`tests/merge-args.test.ts`）。

- **写集不再被大小写变体绕过**（ADR-155，**行为变更**）。
  ADR-154 决策 2 让 `matchPath` 用 `i` flag（保护域全平台大小写不敏感），
  但 `matchPath` **不只服务保护域** —— 它同时被写集匹配
  （`core/pathspec` 的 `pathInWriteSet`、hook 侧逐写判定）与
  policy 规则匹配复用。
  于是 `i` flag 加在了**共享原语**上，把**写集校验也放宽**了（C9 被破坏）：
  写集 `src/**` 放行 `SRC/x.ts`、`docs/**` 放行 `DOCS/`，
  policy 里按路径写的规则同样可被大小写变体绕过。
  - **实测**（ADR-155 §1.1）：`SRC/x.ts` vs `src/**` 在
    `core/pathspec` 与 `hook/pretool` 两处**都判为「在写集内」** ——
    agent 写 `SRC/evil.ts` 不在写集里，却判它「在写集内」并放行。
  - **修法**（决策 1–3）：
    ① `matchPath` **恢复大小写敏感**；
    ② **保护域单独**用大小写不敏感匹配（`core/policy/engine.ts` 与
    `hook/protected.ts` 各持一份 `i` flag 的实现）——
    保护域仍是 fail closed（ADR-154 的本意保住），但**不再外溢**到写集；
    ③ 迁移脚本按**旧算法**校验旧哈希 ——
    已有切片的冻结边界不因算法改变而漂移（不需要重新冻结）。
  - **为什么这是行为变更、必须记**：写集是**人批准过的边界**（C9），
    算法改了就意味着「同一条写集，判定结果不同」——
    人签字时批准的那条边界，现在拦的东西不一样了。
- **规格端点不再能被符号链接带出根外**（ADR-134 同口径）。
  `GET /api/slices/:id/spec` 原来只做**词法**校验
  （`relative()` 不以 `..` 开头）—— 而**词法看不见符号链接**：
  根内一个指向根外的链接，词法上仍「在根内」（校验通过），
  而 `readFile` **会跟随它**。只读端点于是变成**任意文件读取**通道。
  - **实测**：根内 `specs/slices/evil.md` 指向根外文件时，
    词法校验**通过**，`readFile` 读到了**根外**的内容。
  - **要紧的原因**：这个 GET **不需要会话 token**（token 只校验 POST），
    而 `--host` 放开后端点在**同网段可达**（ADR-109 决策二）——
    于是「能连上」就等于「能读根外文件」。
  - **修法**：改用**符号链接感知的 containment**
    （`canonicalContainment`，与写集守卫**同一份实现** ——
    ADR-134 决策二）；逃逸与**解析不出**（悬空链接 / ELOOP / 权限）
    一律**拒绝**（fail closed：拿不到证据就说「读不到」，不猜）。
  - 顺带加**大小上限**（1 MB）：规格是几 KB 的 markdown，
    没有上限时一次 GET 就能把一个大文件读进内存；
    超限当作「读不到」，**不返回半截内容**（半截会让人误判那是全文）。
- **「文档 - 代码一致」那条防线不再有旁路**（`tests/adr-doc-code-parity.test.ts`）。
  这条检查的价值全在「文档声称改过的文件**真的存在**」——
  而旧判据给了一个**静默跳过**的口子：
  「这条路径在 zelto 的 git 历史里从未存在过」就**跳过**。
  于是「新 ADR 把路径写错了」和「这确实是别的项目的文件」**共用一个判据** ——
  前者被静默跳过，防线出现旁路。
  - **实测**：旧判据把 **13 条**路径判成「别的项目」，
    其中 **12 条**是 **zelto 自己的文件**（且**全都存在于树上**）——
    旧判据把 12 个真文件排除在检查之外，是**覆盖率的净损失**。
    （那 12 条被排除的原因：`git log --diff-filter=A` 只看**新增**的文件 ——
    目录形态的路径（`src/core/glossary/`）**永远**不在历史里，
    被**修改**出来的文件（`src/core/sched/merge-plan.ts`）也不在。）
  - **修法**：判据**方向反过来** —— **默认「报出来」**，
    只对**正面登记**为「确属别的项目」的路径豁免。
    豁免表是**人写的**，每条都要写明**出处**与**它属于哪个项目**；
    出处那份 ADR 必须真的提到那个项目 —— 不许「登记时就写错」。
  - 效果：拼错的路径**会被报出来**（不再静默跳过），
    真正属于别的项目的路径仍只有 **1 条**豁免；
    覆盖的路径从 222 条涨到 **234 条**。
- **「手机能拨的地址」兜底不再把物理网卡藏起来**
  （`src/cli/commands/web-dialable.ts`）。
  探测失败时按名字关键字兜底排除虚拟网卡，兜底里有一条
  `/tap|tun\d/i` —— 它当**子串**匹配，于是
  「adaptap」「星tap」「Virtu-tap」全被判成虚拟网卡。
  - **为什么这个方向特别糟**：兜底只用来**保守地排除**，
    误判的后果是**把真实物理网卡藏起来** —— 手机根本拨不到它，
    而人看到的只是「这台机器上没有可拨地址」，**查不出原因**。
  - 同一处还有**反向的漏判**：`TUN 9`（中间有空格）原来匹配不到
    （`\d` 要求数字紧跟），于是这种真虚拟网卡被当成物理网卡列出去。
  - **修法**：`tap` / `tunN` 改**按整词**匹配
    （分隔符里不含连字符 —— `TAP-Windows Adapter` 是真 TAP 网卡要命中，
    而 `Virtu-tap` 是复合词不该命中）。
    现在命中 `tap` / `TAP` / `TAP-Windows Adapter` / `Ethernet (TAP)` /
    `tun0` / `TUN 9` / `utun4`，不命中「adaptap」「星tap」「Virtu-tap」。
- **总览页是「所有段落平铺」—— 等于没有首屏**（ADR-145）。
  实测本仓（152 片切片）：**总览页高 5257px = 视口的 5.1 倍**，
  而关键信息被埋在 **3000px 之下**：

  | 分节 | 高度 |
  |---|---|
  | 眼下该做什么（47 条待办平铺） | 1606px |
  | 版本计划（10 份 × 10 列表） | 1563px |
  | 基线切片（27 行清单） | 1022px |
  | 执行目录脉络（5 条） | 293px |

  人打开总览，**第一屏看到的全是 47 条待办的流水**，
  而「待签字几片」「花了多少钱」「计划还差什么」这些一眼就该知道的事
  要翻 3000px 才看得到。驾驶舱是「人看着屏幕做决定」的地方，
  首屏要回答的是「**现在该干什么**」。
  - **改法是渐进披露，不是删信息**（ADR-114/120/123 要求这些段都在）：
    **折叠的是「清单」，展开的是「结论」** ——
    计数、状态、预算、异常留在外面；逐条待办、逐片基线、
    逐份版本计划、逐条执行目录折起来。
    **每一节标题都带结论**（「基线切片（27）」而不是「基线切片」）——
    人不用展开就知道该不该展开；全折等于把结论也藏起来。
  - **折叠用原生 `<details>` / `<summary>`** —— 键盘可达、读屏自带展开状态、
    浏览器自带查找与打印行为、零 JS。
    不用 `<div role="button" aria-expanded>` 那套自造控件 ——
    少一样就是一处**静默的无障碍缺口**。
  - **判定不在前端** —— 哪些异常算异常、待办怎么分组，全由服务端判
    （`core/pending/rank.ts`）；前端只按服务端给的顺序呈现，
    不重排、不自己分档（前端自己分档会造出第二套结论，D-11）。
  - 实测页面高 **5257px → 1354px**（视口的 1.3 倍），首屏即见结论。
- **草稿这一类待办整组从分组里消失**（ADR-145）。
  病灶：`PendingFacts` 的字段名与 `PendingKind` **不是一一同名** ——
  事实集合里叫 `drafts`（复数），类别里叫 `draft`（单数）。
  原来 `rankPending` 直接 `Object.entries(facts)` 迭代，
  拿到 key 是 `drafts`，后果两条**都是静默的**：
  1. `PENDING_PRIORITY['drafts']` 是 `undefined` → 排序算出 `NaN`
     → 排序结果**不稳**（`NaN` 比较恒为 false）；
  2. `groupPending` 找 `byKind.get('draft')` 永远找不到
     → 「规划草稿待确认」**整个从分组里消失**。

  现象：`zelto next` 把草稿排第一，`zelto suggest` 的
  「Planning Drafts」那一段却**整段不见** —— 同一份事实，两处结论不一样。
  改法：按 `PendingKind` 迭代、用 `FACTS_KEY` 反查事实字段名 ——
  **类别是唯一的分类维度**（三张表都以它为键），
  事实字段名只是存放位置。
  - **为什么这个 bug 之前没被抓住**：`next-suggest-pending.test.ts`
    有 11 个用例，唯独**没有一个覆盖草稿** ——
    那些用例都是**从现象出发**写的，
    而这个 bug 是从「事实与类别的名字不一致」来的。
    **按现象写的测试只能覆盖想到过的现象**；
    凡是「多份副本必须一致」的地方，测试要**直接断言那份一致性**。
  - 新增 `tests/pending-rank.test.ts`（7 个用例）——
    直接调用 `rankPending` / `groupPending` 断言**输出**：
    草稿组存在、priority 不为 undefined、草稿排在待签字前面、
    **排序是稳的**（同一输入连跑三次结果一致）、
    分组与排序同源、每一类都查得到人话标签。
    变异测试实测：把实现改回 bug 形状，**7 个用例里 5 个变红**。
- **提问标记少写三个尖括号，整轮白跑（ADR-137 / ZD-065）**。
  `parseQuestion()` 只认 `<<<ZELTO_QUESTION` 这**一个精确串**，
  agent 写成 `ZELTO_QUESTION` 就**完全收不到**。
  病灶（nimrtc-v14 `v1-transport-manager-pacing`，2026-11-27）：
  agent 停下来问了人（问题完全正确 —— 新文件要注册 CMake 源列表，
  但 `src/engine/CMakeLists.txt` 不在写集里），标记却少写三个尖括号 →
  问题**从未登记** → 「agent 停下问人」被当成「agent 成功完成」→
  门禁在一个**零改动**的 worktree 上跑 → 报
  `Error: .../build is not a directory`。
  **那条报错指错了方向** —— 人看到会去查构建配置，
  而真正该做的（回答那个问题）已经静默消失。
  代价：整轮白跑（$2.78）+ 一条误导性的错误信息。
  修法：**外壳宽松，内容严格** —— 标记的**识别**认得 0..3 个前导 `<`、
  空白、代码块围栏与尾冒号；**字段的解析**一个字都不松
  （`type` 仍须是三种之一、`question` 仍须非空）。
  缺收尾标记 `>>>` 时取引用块到输出末尾，而不是整条丢掉。
  宁可**多认**一个不是问题的标记（后面被字段校验挡掉），
  也不要**漏认**一个真的是问题的标记 ——
  后者让 agent 的提问静默消失。
  七个外壳变体 + 三个内容严格性用例已进
  `tests/core/question/protocol.test.ts`。
- **`audit verify` now distinguishes three states, not two**
  (ADR-105, ADR-100 §3). `verifyChain` returned a single boolean `ok`, so
  "the chain is intact and I checked every line" and "there is no chain
  to check at all" (the stream doesn't exist / is empty / is entirely
  pre-chain events) both came back as `ok: true`. For a command whose job
  is to prove *the evidence was not touched*, that is a real bug: an
  external reader takes `ok: true` to mean "it was verified", when it
  actually means "there was nothing to verify". The verdict now carries
  `status: 'ok' | 'broken' | 'no-chain'`, and the CLI prints `Chain: OK` /
  `Chain: BROKEN` / `Chain: NO CHAIN` (with a line saying there is no
  chained event to verify). The boolean `ok` is kept for existing callers
  but its meaning is narrowed to `status !== 'broken'` — so `no-chain`
  still exits 0 (it does not falsely report tampering, per ADR-100 §3),
  but it no longer claims to be a verification. **New code reads
  `status`.**
- **`audit verify` on a stream that does not exist no longer reports a
  green "verified"** — the companion fix to the one above, and the reason
  the acceptance suite for it could only pass on the author's machine: it
  asserted against the repo's local `.zelto` event stream, which is
  gitignored and therefore absent on a clean checkout and on CI. The
  acceptance test now **builds its own chain** in a temporary directory,
  so it verifies the same thing on every machine, and covers all three
  states.
- **A spec file inside the write-set is no longer judged as a tampered
  managed file** (ADR-106). ADR-014 §3.3 says the worktree's *copy* of a
  spec is a file zelto put there, so changing it is tampering — but when
  the spec is **in the write-set**, zelto itself told the agent "You may
  only modify these paths" and that path is on the list. The result was
  **zelto asking the agent to change the spec and then blocking the whole
  run for changing it**: the agent's work was complete (state machine,
  wiring, 17 unit tests, acceptance file, ADR, docs, CHANGELOG — all on
  the tree), yet the slice rolled back to `frozen` and gate never ran.
  "Changing the spec is automatically changing the spec" does not hold
  when the spec is in the write-set: the spec is then *human-approved
  work*, not zelto's managed copy. The exemption is **not** unconditional:
  the changed spec must still contain every requirement materialised at
  freeze time (ADR-032 §3.3) — **text included**, not just the count,
  because keeping the count while swapping the content is the standard
  way to weaken an acceptance criterion. A missing or rewritten
  criterion is judged tampering, at the same severity as "managed file
  changed". The judgement is a pure function, read-only, no network (C3).
- **The write-set judgement now converges on the one matcher C9 uses**
  (ADR-106 §5). Whether a spec is in the write-set is decided in **two**
  places — `zeltoOwnedPaths()` (does it need protecting?) and
  `buildSpecIntegrity()` (does it get an anchor?) — and both used strict
  equality, while the runtime guard uses `pathInWriteSet`, which
  understands **globs** (`specs/slices/*.md`) and **directory prefixes**
  (`specs/`, `specs/slices/`, `specs`). So when a person wrote the
  write-set any of those four ways, C9 said "in the write-set" while the
  audit said "not in the write-set". The two sides disagreed, and the
  outcome was one of two bad results, depending on which side ran first:
  either **zelto asks the agent to change the spec and then blocks it for
  changing it** (the exact contradiction ADR-106 fixes — just with a
  different spelling it didn't fix), or the anchor side says "not in the
  write-set", gives no anchor, the "frozen requirements are still there"
  check never fires, and **the agent can delete acceptance criteria
  without being stopped** — a miss. Fixing one side only turns the
  contradiction into the miss. **Both sides must use the same matcher.**
  The same hole in ADR-046's acceptance-directory exemption is fixed too:
  `tests/acceptance/**/*.cjs` as a write-set entry now works.
- **The 14 `.cjs` acceptance suites that had never run now run**
  (D-59). They existed on the tree but the test runner collected `.ts`
  unit tests only, so they were dead weight: a suite that never runs is
  not a verification. They now execute, and the one that asserted against
  the repo's local `.zelto` state was rewritten to be hermetic.
- **`.cjs` acceptance suites are now collected by branch, not by directory**
  (ZD-036). The runner collected every `.test.cjs` under
  `tests/acceptance/**` in the **working tree**, regardless of whether it
  belonged to the current branch. So acceptance suites from another
  branch (untracked, asserting a version number and a lock file that
  cannot exist on this branch) were pulled into this branch's CI — and
  they were **red for a reason that had nothing to do with the code**:
  the red was not "the code is broken", it was "the scope was wrong". The
  criterion is now `git ls-files`: **an acceptance test that is not in the
  repository is not part of this repository's contract.** (Without git
  available it falls back to collecting them all.)
- **The gate's CTest fixtures now work on Linux as well as Windows**
  (the Windows CI job was green while the Linux one was red). The fixture
  built a `cmd /c "<path>\ctest.cmd"` batch file, so on Linux the command
  did not exist. The fixture is now platform-aware: a `ctest.cmd` on
  Windows, an executable `ctest.sh` (mode 0755) on POSIX. Three test files
  were affected (`adr096`, `adr097`, `zd027`).
- **The gate's narrowing parameters are no longer inserted inside the
  path's quotes** (the same Linux red, and the one that survived the
  fixture fix). The narrowing argument (`--tests-from-file` /
  `--show-only=json-v1`) landed **inside** the quoted path:
  `"/tmp/gate/ctest.sh --tests-from-file m.txt" --test-dir build`. In a
  POSIX shell the quotes are the shell's — everything inside is **one
  token**, so the whole "path + narrowing argument" became a **file
  name**: `No such file or directory`, and the gate reported an error
  that had nothing to do with the code under test. On Windows this is
  not a problem: `cmd /c "..."` has cmd do the quote pairing, so an
  argument inside the quotes is still a separate argument (verified in
  ADR-096). So it was never "the Windows form is right and the POSIX
  form is wrong" — it was **one form behaving differently under two
  quote semantics**, and the insertion point has to make both work.
  The insertion point now steps over the closing quote. While there, the
  **duplicated** ctest-token logic in `scope.ts` (a verbatim copy of the
  copy in `diagnostics.ts`) was **collapsed into one implementation** —
  the copy had the same hole, so both sides broke together (ADR-106 §5:
  two judgements of one thing will drift apart).
- **The runtime-budget guard test no longer hangs the event loop on Node 22**
  (the same Linux red). The fake adapter had no child process, so nothing
  kept the event loop alive; the watchdog timer is `unref()`'d, so the loop
  drained and the test ended before the thing it was testing. The fake
  adapter now holds a ref'd keep-alive handle and releases it on `stop()`.
- **The gate failure diagnostics no longer depend on Windows-only
  semantics** (the same Linux red).
- **The version base point can now be pinned explicitly**, instead of only
  being derivable from the preceding version or from `HEAD` (ZD-009), and
  the design generator's module names now accept the bracketed short name
  (ZD-010 / ZD-011), with a missing module section in the design filled in.
- **A submodule pointer mismatch no longer blocks an unrelated merge.**
- **The gate re-run now feeds the previous round's failure evidence back to
  the agent** (ZD-013).
- **The placeholder check stops reading API names as placeholders**
  (ZD-019).
- **The frozen-admission checks no longer have three false positives** —
  backticked commands, `basename` counting as coverage, and `install` not
  being a file (ZD-006).
- **The spec coverage check no longer misses a new file when a bare
  filename borrows the directory of the neighbouring "header/implementation"**
  (ZD-024).
- **The halt request now has a 30-minute TTL**, so a stale brake no longer
  blocks every subsequent slice (ZD-023), and the admission refusal of
  `zelto run` no longer starts a run while a pause is in effect (ZD-023).
- **The submodule sync does not touch the network, does not hang, and its
  failure must be sayable** (ZD-073 / ADR-103) — including the case of a
  submodule that is missing two files (ZD-026).
- **The git baseline snapshot retries on a transient timeout** (so a
  momentary hiccup no longer fails a slice), and **the `zelto set` array
  fields now accept JSON arrays** (ZD-022).
- **The Cockpit's frontend script was a syntax error** — the page rendered
  nothing but "加载中…" (ADR-093).
- **The frontend script moved from template strings into standalone
  files** (ADR-093).
- **The `run` command's wait limit went from 30 seconds to 2 minutes**,
  because the preparation phase has to build the worktree and sync
  submodules.

- **验收摘要不再用可伪造的量**（ADR-156）。
  大文件（>10MB）的验收摘要原本记 `weak:<size>:<mtime>` ——
  守的是**元数据**不是内容：
  - **可伪造**：`touch -r` 保持 mtime 不变 + 等长内容替换 → 摘要**逐字不变**
    → 冻结校验形同虚设；
  - **假漂移**：checkout / 复制 / 归档解包都改 mtime → 内容没动但摘要变了。

  修法：取消弱摘要，所有文件一律算**内容哈希**；大文件用**分块读取**
  （1MB 一块）避免一次性读进内存。分块哈希与整文件哈希算出的 sha256
  **完全相同** —— 已有切片**不需要重新冻结**，也不会产生漂移。
- **在仓库子目录里跑 CLI 不再报假漂移**（ADR-156）。
  `computeBoundaryHash` 的 `repoRoot` 默认取 `process.cwd()`，
  而 `acceptance.dir` 是**相对仓库根**的路径 —— 在子目录里解析不到 →
  摘要变空 → 与冻结值不符。而门禁用 `ctx.repoRoot`（对的），
  于是**门禁不报、drift 报**，两个出口结论相反（C3）。
  修法：新增 `core/project/repo-root.ts` 的 `resolveRepoRoot()`（向上找含
  `.git` 的祖先目录），所有调用点改用它。
  > CLI 的 cwd 是**人的习惯**，不是契约 —— 把「人必须在哪个目录敲命令」
  > 变成正确性前提，是把易用性换成一条隐形规则。
- **`acceptance.frozenHash` 死字段已删除**（ADR-156）。
  该字段**全仓库无任何读取者** —— 留着它「看起来像个有意义的契约」，
  读 schema 的人会以为验收内容有第二道防线。两个 schema、
  `SliceAcceptance` 类型与全部夹具一并清理；读时忽略残留字段。
- **`spec.boundaryHash` 的 schema 描述与实现对齐**（ADR-156）——
  补上 ADR-153 之后纳入的 `acceptance.dir` 内容摘要。
- **端到端用例不再依赖运行环境**（ADR-156）。
  `tests/web-dialable-addresses.test.ts` 硬性要求 CLI 输出「手机上打开」，
  但容器里只有 `169.254.x` 链路本地地址（按设计被排除）→
  CLI 行为**正确**，测试却无条件失败。现在无可对外网卡时 skip 并说明原因。
- **lint 扫描范围补到 `src/ tests/ scripts/`**（ADR-156）。
  原本 `biome check src/` —— `tests/` 与 `scripts/` **不在扫描范围**，
  而 CI 跑的就是 `pnpm lint`。于是「改了断言却忘了改 import」这类
  **静默失效**没人拦：断言其实没生效，但 CI 全绿。
  实测存量约 1100 处，其中 `noUnusedImports`（71）与 `noUnusedVariables`（37）
  是真正的 bug 面。
  `noNonNullAssertion` 按语境处置：生产代码**要禁**，测试断言里是**惯用法**
  —— 用 `overrides` 分目录关，不全局关。
  JSON 格式化口径对齐（`expand: "always"`），与登记表的生成器一致。

- **Windows CI 的跨平台覆盖曾经是空的** —— 曾经绿灯，但一个测试都没跑；
  现在跑不到测试就**必须红**。
  - **病灶**（实测 run 47084723406，2026-12-03）：Windows job 跑的是
    `node --test "dist-test/tests/**/*.test.js"`，而 `pnpm build` **只产 `dist/`** ——
    `dist-test/`（单元测试产物）只由 `tsc -p tsconfig.test.json` 产，
    而那一步**只在 `scripts/test.mjs` 里**。于是全新 runner 上
    `dist-test/` **根本不存在** → glob 匹配到 0 个文件 →
    日志里是 `# tests 0 / # pass 0 / # fail 0`。
  - **为什么这件事要紧**：所谓「跨平台覆盖」**名存实亡** ——
    而 Windows 特有的坑（路径大小写、CRLF、盘符、worktree 删除失败）
    恰恰是这个 job 存在的理由。**绿灯不代表验过，只代表没被验。**
  - **修法**（两道防线）：
    ① 新增 `scripts/test-quick.mjs` —— 它**自己编译 `dist-test/`**、
    复制静态资源、收集测试文件、跑测试；
    ② **0 个测试就失败** —— 收集到 0 个测试文件、或 TAP 里没有
    「tests <正整数>」这一行，都**必须红**。
    一个声称「跑了测试」的 job，若实际跑了 0 个，它报绿就是在说假话。
  - CI 里再加一道断言（`grep -qE 'tests [1-9][0-9]*'`）——
    免得将来有人把脚本换回裸 glob。断言**不写死前缀**：
    Node 的 TAP 报告器有 `# tests N`（经典式）与 `ℹ tests N`（Node 22 默认
    reporter）两种，只认一种 → 换 Node 版本就静默失效。
  - 另加一道防线：**慢测试名单必须与 `scripts/filter-tests.mjs` 一致** ——
    两处漂移会让 Windows CI 跑的集合与本地不是同一个东西
    （读源码比对，不改既有行为）。

- **发布闸门被换小了**（ADR-108）。`prepublishOnly` 曾经被改成只剩
  `node scripts/version-check.mjs` —— 原来的「清理 → 构建 → 全量测试」三步
  整个没了，于是 `npm publish` 之前**不构建、不跑测试**。现已恢复成
  `pnpm clean && pnpm build && pnpm test && node scripts/version-check.mjs`。
  闸门只能加，不能换小。
- **假 npm 锁文件**（ADR-108）。仓库里那个 `package-lock.json` 是从 pnpm 本地
  store 生成的**假锁文件**（`resolved` 指向 `../../../node_modules/.pnpm/...`，
  且**零个** `integrity` 哈希）—— `npm ci` 在别的机器上必然失败。本仓库用
  pnpm，真锁文件是 `pnpm-lock.yaml`。假文件已删除。
- **README 与 `package.json` 的版本号对不上**。`package.json` 是 `0.7.1`，
  而中英文 README 都还写 `v0.6.0`。两处 README 现已更新到 `v0.7.1`，并
  同步了发布措辞。
- **发布状态真源与现实一致**。`release-status.json` 现在是
  `published: false` —— `0.7.1` 还没发到 npm（npm 上只有 `0.6.0`），
  之前的 `published: true` + `npmVersion: 0.6.0` 说的是另一个版本的事。

- **死持有者会锁死所有后续构建/测试**（ZD-041）。
  - **病灶**（实测 nimrtc v1.4 驾驶舱联调，2026-11-25）：
    `acquireBuildLock()` 原来只有一条判据 —— **mtime 超过 10 分钟就当陈旧锁接管**。
    锁目录一旦被 `mkdirSync` 建出来，mtime 就**再也不变** ——
    它不再代表「有人在干活」，只代表「曾经有人来过」。
    实测 4 个 `test.mjs` 进程在拿到锁目录之后**全部死亡**（0 children），
    而它们的父 `cmd` 还活着，从进程树上看不出异常 ——
    纯空转在 `sleepSync(200)` 的轮询里，要等 15 分钟超时才抛错。
    **工作树完全停滞 15 分钟。**
  - **同一条判据的另一半**：长任务被误判成死锁 ——
    一次真实的全量测试可能跑满十几分钟，期间 mtime 也不变。
    所以「mtime 旧」既可能是死锁，也可能是长任务 —— **判据不足**。
  - **修法**：抢锁前 `process.kill(pid, 0)` **探活** ——
    ESRCH 即判死、**立即接管**；EPERM 判**活**（不许误抢活人的锁）。
    这条把「死持有者」与「长任务」**区分开**了：活着就不接管，
    哪怕它已经跑了 40 分钟。
  - **心跳降级为诊断信息**（每 30 秒触碰锁目录 mtime）——
    它现在**不是**接管判据。原来打算用「探活失败 **且** 心跳停了才判死」
    来挡 pid 复用，但那样会让这个修复**修不好**：
    崩溃的进程留下的锁 mtime 是「刚刚」，宽限期 90 秒里新来的构建照样被卡住，
    而实测症状是「停滞 15 分钟」。pid 复用在「探活」这条判据下**不是问题** ——
    复用的新进程若活着，探活就返回「活着」。
  - **异机持有者不许接管**（2026-12-04 补）——
    pid 是**本机**的进程号。在共享网络文件系统、或 PID 命名空间不同的容器里，
    本机 `process.kill(远端pid, 0)` 会返回 **ESRCH**，
    但那个进程**可能好好地活着** → 判「已死」就会抢走活人的锁
    → 两个进程同时写 `dist/`（**比死锁更糟**）。
    `owner.json` 里记了 `hostname` 却从不校验，就是这个坑的伏笔；
    现在异机持有者**不接管**（退化成 mtime 兜底）。
  - 验证：`tests/zd-041-042-build-lock-liveness.test.ts`（9 个用例）。
- **并发测试互抢锁，等待过程完全静默**（ZD-042）。
  - **病灶**（同一次联调）：4 个并行的 `npm test`（不同终端/会话）
    全都 `mkdirSync` 失败 → 空转等锁，**没有任何一行输出**
    （既不说「在等谁」，也不说「等了多久」）。
    人看到的现象是「测试卡住了」，而不是「测试在排队」。
  - **修法**：等锁时**必须说话** —— 等过 5s / 30s / 60s 各打一行：
    `⏳ 已在等待构建锁 30s（持有者 pid 12345（活着，host，开始于 …）npm test，已持有约 8m12s）`。
    超时时的报错也带上持有者信息。
- **发布闸门被换小了**（ADR-108）。`prepublishOnly` 曾经被改成只剩
  `node scripts/version-check.mjs` —— 原来的「清理 → 构建 → 全量测试」三步
  整个没了，于是 `npm publish` 之前**不构建、不跑测试**。现已恢复成
  `pnpm clean && pnpm build && pnpm test && node scripts/version-check.mjs`。
  闸门只能加，不能换小。
- **假 npm 锁文件**（ADR-108）。仓库里那个 `package-lock.json` 是从 pnpm 本地
  store 生成的**假锁文件**（`resolved` 指向 `../../../node_modules/.pnpm/...`，
  且**零个** `integrity` 哈希）—— `npm ci` 在别的机器上必然失败。本仓库用
  pnpm，真锁文件是 `pnpm-lock.yaml`。假文件已删除。
- **README 与 `package.json` 的版本号对不上**。`package.json` 是 `0.7.1`，
  而中英文 README 都还写 `v0.6.0`。两处 README 现已更新到 `v0.7.1`，并
  同步了发布措辞。
- **发布状态的取值纠正到与现实一致**。`release-status.json` 现在是
  `published: false` —— `0.7.1` 还没发到 npm（npm 上只有 `0.6.0`），
  之前的 `published: true` + `npmVersion: 0.6.0` 说的是另一个版本的事。
  （真源机制本身是 `0.6.0` 建立的，这一条改的是**取值**。）


### Infrastructure
- **CI now runs on two platforms.** Linux (`ubuntu-latest`) runs the full
  `pnpm test` and is the main gate; Windows (`windows-latest`, Node 22,
  explicit `shell: bash`) runs `build + test:quick + lint` from the same
  scripts. The historical Windows-only traps (a newline eating a commit
  trailer, path separators, leftover locks, `cmd` pipe characters, a BOM
  header) only ever surface on Windows, so both platforms have to be in
  CI for them to surface at all.
  - **注意**：Windows job 一开始是**空转**的 ——
    它跑 `node --test "dist-test/tests/**/*.test.js"`，而 `pnpm build` 只产 `dist/`，
    `dist-test/` 根本不存在 → glob 匹配 0 个文件 → `# tests 0 / # pass 0`。
    所谓「跨平台覆盖」名存实亡（那是 2026-11-23 加 job 时的状态；
    2026-12-03 实测发现，**修法**见上面 `### Fixed` 里的
    「Windows CI 的跨平台覆盖曾经是空的」那条）。
- **A no-model "out-of-bounds write gets blocked" end-to-end test**
  (`tests/guard-deny-e2e.test.ts`). It builds a temporary project and
  worktree, drives the `PreToolUse` judgement with a synthetic
  `contracts/schemas/hook-io.json` payload for all three harness
  envelopes (Claude / Cursor / Codex), and asserts: an out-of-bounds
  write is denied per-write; an unreserved path is denied as
  `reservation:missing`; the git-audit backstop reports non-empty
  `violations` (including `other/evil.ts`); the conclusion lands on disk
  as a `policy.violation` event; and a path that is both in the write-set
  and allowed by the policy is let through — the counter-example that
  proves the denial is not a blanket "deny everything".

## [0.6.0] — 2026-11-18

### Published
- **First release on npm.** `npm install -g zelto` installs the CLI and the
  standalone hook. This is the first release that actually reached the
  registry — the 0.5.0 entry below was written before the publish had
  happened, and it has been corrected rather than left to mislead.
  `release-status.json` records the state; the release pipeline maintains it.

### Added
- **The write-set reservation is now enforced at runtime for Cursor and Codex, not just Claude Code** (ADR-083). C9 says the reservation is enforced "primarily by a per-write PreToolUse hook, with a post-run git audit as backstop" — but the audit backstop is **fail open** (it reports, it doesn't block). So "the hook isn't installed" meant "the only hard gate is off, and all that remains is a witness who reports but doesn't stop". The judgment core (`judgeWriteTargets`) is **untouched**: each harness's input is normalized into a unified payload, and the verdict is rendered back into that harness's envelope. `preToolUse` for Cursor, `PreToolUse` for Codex, `zelto hook --install` now installs all three by default, and the `harness` field in the event stream records the **real** source instead of a hardcoded `claude-code`. Cursor's hook **fails open by default**, so the config must set `failClosed: true` explicitly — the status command reports "installed but NOT failClosed" rather than a reassuring "installed". DeepSeek Harness needs no code: its bridge reads the very same `hooks.json`.
- **The cockpit can now be taken over** (ADR-084). ADR-072 promised "read-only view + one sign action" and the sign action was already there — but the gap was real: you could approve but not reject, could not answer an agent's question, and could not pull the emergency brake. Those are exactly the moments the cockpit exists for: an agent blocked on a question sent you back to the terminal. Now the sign card has a "reject" button, the slice detail page has an answer box, and the top bar carries a permanent "halt" button — handing control back should never require hunting for a view first. **All four actions call the same core implementations the CLI uses** (no re-implementation, so no forked verdicts). "Answer" only **records** the answer; resuming the agent stays in the CLI, because a live agent session does not belong inside an HTTP request. The cockpit has the brakes, not the accelerator: `run` / `gate` / `freeze` / `resume` are still CLI-only. A third layer of defense was added to the write endpoints: `Content-Type: application/json` is now required, since `fetch(mode:'no-cors')` can send a `text/plain` body that token + Origin alone will not stop.
- **The publish status has a single source of truth** (`release-status.json`). The README and this changelog used to claim "Published to npm" while `npm view zelto` returned 404 — the same shape as D-63 and D-73: **the claim and the reality disagree, and the document is the one that is wrong.** The release pipeline now flips `published: true` after a successful `npm publish`, and both documents follow that file instead of being updated by hand.
- **Dead slices can now be cleaned up in one command** (ADR-053). ADR-047 made
  a failed agent stop stranding its slice in `running`, but the leftovers from
  before that fix were still sitting there: they occupied the "running" count
  in `zelto status`, and the only way out was `zelto resume`, one slice at a
  time. `zelto halt --rollback` could not help — it hunts for slices whose
  *reserved* process died (a crashed batch), while a dead slice holds no
  reservation at all (the agent died, the reservation was released). Two
  different diseases, so two different commands. `zelto stall --reap` now
  reverts every slice that is still `running` with a stall classification back
  to `frozen`, and lists them in `zelto stall` so the "still stuck" ones are
  distinguishable from the "waiting to be handled" ones. The classification
  is deliberately **kept**: `resume` means "a human looked at this", reaping
  only means "the state is runnable again" — the stall still stands until
  someone deals with it. Slices waiting for an answer (`agent_question`) are
  excluded: that agent is still alive, just waiting for a human. `--dry-run`
  lists without touching anything; `--json` is machine-readable.
- **The constraint bundle now carries the gate commands** (ADR-045). The gate
  runs on the tree the agent left behind, but zelto only put the write-set,
  the protected paths and the policy rules into the bundle — so the agent had
  to *guess* which build system, which generator and which binary directory
  the gate would use. In the field that guess cost a full 30-minute agent
  round: the agent configured `build/` with NMake, the gate reconfigured the
  *same* directory with Visual Studio, and CMake refused
  (`generator platform: x64 does not match the platform used previously`).
  The agent's work was correct — the build and test steps passed; only
  `configure` failed. The error pointed at "the environment", not at "the
  product", so the next agent round configured it the same wrong way and the
  loop repeated. The bundle now states the gate's commands verbatim (the same
  selection logic the gate itself uses) and tells the agent to verify with
  exactly those. It is a statement of fact, not a constraint: the agent may
  still run anything else, it just knows what the gate will do.
- **A failed agent no longer strands the slice in `running`** (ADR-047). Four
  paths were all blocked at once: `run` refused to run it (admission only
  accepts `frozen` / `completed`), `merge` would not take it (unsigned),
  `resume` cleared the stall classification but left the state at `running`
  — so the "you can re-run it now" message was untrue — and the only way
  out was `abandon`, throwing away the spec. One agent hiccup meant the
  slice was dead. ADR-037 had fixed this same disease for out-of-bounds
  writes but only on that one path. Now the stall has a **single landing
  point** (`markSliceStalled`): revert the state to `frozen`, write the
  classification, write the events — in that order, so a failure part-way
  through still leaves a re-runnable slice. All three execution paths
  (foreground, parallel, background) go through it; the parallel path
  previously wrote no stall at all, so a failed slice in a batch was neither
  visible nor re-runnable. `resume()` now moves the state as well, and the
  admission refusal says what to do next instead of only stating the
  precondition. Dead slices also stop blocking other slices from the
  write-set — except the ones waiting for an answer, where the agent is
  still alive and still holds the reservation.

### Fixed
- **The auto-retry budget can now be reset — but only on purpose** (ADR-052).
  `stall.autoResolved` is a slice-level counter that only goes up, and
  `resume` never cleared it. So a slice that had exhausted its automatic
  retries, stalled, been fixed by a person and re-run would find the counter
  still at `maxRetries` — **the first failure would stall it again, with no
  automatic retry at all**. The person saw "I fixed the environment, I
  re-ran it"; what actually happened was "I re-ran it, and the automatic
  retry was gone". ADR-047 fixed the slice getting stranded in `running`,
  which is what made this reachable at all — before that the slice could
  never run a second time, so the semantics had never been triggered.
  `zelto resume <id> --reset-retry` now resets it explicitly. It is
  deliberately not automatic: clearing it silently would mean "re-running
  once makes the budget infinite", trading one real problem for another.
  The budget exists to stop zelto burning money on a broken slice, but the
  person owns the environment, and environment failures are exactly the
  kind a person can fix. The default `resume` behaviour is unchanged. The
  exhausted budget is now visible where the decision gets made —
  `zelto stall <id>` says `EXHAUSTED (2/2)`, `zelto resume` warns before
  you re-run, and the stall notification says the next failure will stall
  immediately unless you reset it.
- **The acceptance skeleton is now inside the write-set** (ADR-046). zelto
  generated an acceptance file full of `test.todo` placeholders (ADR-034),
  required it to contain real assertions (ADR-033: "todos and skips do not
  count as verification"), and then refused to let anyone touch it — the
  skeleton was not in the write-set and the runtime hook blocked writes to
  it. The agent did nothing wrong; it was told "you may only modify these
  paths". The result: **every slice that went through `zelto spec draft`
  was guaranteed to fail gate②** unless a person added the file to the
  write-set by hand. zelto was manufacturing a thing it would not allow to
  be changed. The skeleton now goes into the write-set when the draft is
  created, and the instructions say explicitly that every `test.todo` has to
  become a real assertion — being in the write-set does not mean the agent
  will change it, and the instruction has to say so.
- **Multi-line gate commands in `.zelto/config.yaml` are no longer swallowed**
  (ADR-041). YAML's idiomatic way of writing a long shell command is a folded
  block scalar (`run: >`), but the config parser only understood a single-line
  `run: <one line>` — so `run: >` was read as the literal command `>`, and the
  gate failed instantly with a syntax error that pointed at the *build*, not at
  the parser. The failure was in the wrong place: the code that was actually
  broken (the parser) reported nothing, and the error surfaced several layers
  downstream. The parser now understands block scalars (`>` folded, `|`
  literal) in all four places they may appear (gate commands, slice-level
  acceptance, agent command, target-project gate), and the cursor advances
  exactly past the block. A folded value never contains a newline — a value
  with newlines would turn "one command" into "several commands".
- **The slice ledger now matches what actually happened** (ADR-041). Three
  fields were structurally present but never filled in, so a person reading a
  slice's state file was reading fiction. `runs` was a dead field (nothing in
  the repository ever pushed to it) and the clarification round number was
  derived from it, so the round was always 1 — asking the same questions in
  every round and colliding on question ids; each agent run now appends a
  `{ at, ok, exitCode }` record and the clarification round has its own
  monotonic counter. `baseCommit` was always `null`, which made the merge
  guard's "the base moved — block the merge" rule a no-op; the base commit is
  now written back when the worktree is created (an existing base is never
  overwritten). A slice in a terminal state (`completed` / `abandoned`) no
  longer carries a stall classification — "this slice is stuck" is simply not
  true of a finished slice — and legacy state files are corrected when read.

## [0.5.0] — 2026-11-10

### Added
- **Taking over an existing project now actually takes over** (ADR-040).
  Managed files are tracked in three states — `generated` / `legacy` /
  `manual` — instead of two. Files zelto generated *before* ADR-038 have no
  marker line, so the hash comparison classified them as hand-written and the
  takeover path stopped working: gate commands stayed generic, write-set rules
  were not derived from the real modules, and root-level build manifests had no
  rule at all, so an agent editing the top-level `CMakeLists.txt` was rejected
  by the PreToolUse hook. `legacy` files are recognised by content signature
  and rebuilt only when the old rule set is provably covered by the new one;
  strategies that contain hand-written rules, or configurations with custom
  gate commands, are left byte-for-byte untouched and reported. A deprecated
  `anchors:` section no longer fails `policy validate` — it is reported as a
  warning, and the old anchor is moved into `policy/lock.json` without being
  overwritten, so a mismatch still surfaces. The migration is recorded as a
  `project.policy_migrated` event (C4). **Breaking:** `initializeProject` is
  now asynchronous, because it has to write that event.
- **Five follow-ups to taking over an existing project** (ADR-039). The
  remaining gaps on the path a person actually walks: registering the current
  code as baseline slices now writes a `slice.baseline_registered` event (C4 —
  the event stream is the only carrier of evidence, so a registration with no
  event did not happen); the policy hash anchor moved **out of the policy file**
  into `policy/lock.json`, because a file that declares its own hash proves
  nothing — changing the policy no longer silently changes the standard it was
  judged by (C5); the pre-merge guard now tells zelto's own spec files apart
  from code changes, so uncommitted `specs/slices/**` no longer blocks a merge
  forever; `zelto init` and `zelto project init` now register the *same*
  baseline through one function; and baseline write sets are directory
  globs, so files added to a module later still fall inside the baseline.
- **Trace judgment is now a gate, not a suggestion** (ADR-032). `zelto freeze`,
  `version start` and the scheduler's admission check all refuse to let a slice
  through when its trace is incomplete — a slice with no requirement trace used
  to freeze, run an agent, pass gate② and land in the sign queue. The spec's
  「验收标准」section is materialised into the requirement trace, so the
  "every line traces to an approved spec" promise is now enforced on the path
  people actually use.
- **Slice-level acceptance** (ADR-033). `zelto spec draft` generates an
  acceptance-test skeleton (one `todo` per acceptance criterion), and gate②
  now runs *this slice's* acceptance files instead of only the whole-project
  commands. Not configured is recorded as `skipped`, never silently skipped;
  configured but unrunnable is `failed`.
- **Spec generation with human confirmation** (ADR-034).
  `zelto spec draft <id>` produces a spec draft (via the LLM when one is
  configured, deterministic fallback otherwise) plus an acceptance skeleton;
  `zelto spec confirm <id>` is what makes it the "approved source" a trace can
  point at. Drafts never participate in any judgment (C7).
- **Agent spend is now metered, and the budget gate actually closes**
  (ADR-035). Both executor adapters report their real cost via the optional
  `getUsage(sessionId)` port; the CLI records it as a `budget.spent` event
  (`source: 'agent'`) after the agent exits and re-checks the budget. A slice
  that reaches its limit **does not enter gate② and gets no sign request** —
  it stops at `frozen` and waits for a human to add budget or cut scope.
  `run.finished` now carries `costUsd`; `null` means "not measured" and is
  deliberately distinct from zero.
- **Contract evolution check and cross-version regression baseline**
  (ADR-036). `zelto contract check` compares the contracts in
  `contracts/schemas/` against a **human-confirmed baseline** and reports
  which changes are breaking, split by direction: *writer* (the new contract
  no longer accepts old data) and *reader* (the new data breaks old programs).
  The baseline is only ever updated by an explicit `zelto contract baseline` —
  accepting a break is a human's signature, never an automatic step.
  `zelto version deliver` now runs the contract check as a precondition and
  records a regression baseline from the acceptance output, comparing it with
  the previous delivered version to catch the case where a slice deletes the
  test that proved a behaviour (regressed / degraded / missing). A detected
  regression blocks delivery; `--accept-regression` records an explicit
  acceptance instead.
- **The dashboard now reports token usage, not just money.** `zelto dashboard`
  (TTY / JSON / HTML) sums the `budget.spent` and `llm.called` events into one
  set of numbers: agent execution and planning-time LLM drafts are kept apart,
  and input/output tokens are broken out on each side — so "is the agent
  expensive because it re-reads the codebase, or because it keeps rewriting?"
  has an answer. The dashboard also shows the per-slice budget ceiling next to
  the most expensive slice, and a **Token 消耗 Top** table. Cost and token
  collection lives in one module (`src/cli/commands/dashboard-cost.ts`) so the
  three renderings cannot drift apart; "measured as zero" stays strictly
  separate from "not measured" (ADR-035).
- **"Completed" and "delivered" are now two separate things on the dashboard.**
  `completed` means both "gate② passed" and "a human signed off" (ADR-018:
  signing does not change the state), so a project overview could show
  `completed: 12` while three of those slices were still sitting outside the
  main branch and two had never been sent for signature at all. The new
  delivery view sorts every finished slice into one of six states —
  **已合入主干 / 已签字·待合并 / 门禁通过·待签字 / 门禁通过·未发起签字 /
  基线切片·无分支 / 已作废** — and shows them on `zelto dashboard` (TTY, JSON,
  HTML), `zelto suggest` and `zelto summary`. The classification reads the same
  sources as `zelto inbox` / `zelto merge` (sign requests, merge candidates),
  so the dashboard cannot disagree with the commands that do the work; the
  verdict itself is a pure function (`classifyDelivery`) locked by unit tests.
- **One wording for a run outcome, whichever path produced it.** The same
  ending — write-set violation, audit failure, budget exhausted, agent
  failure — used to be announced differently by `zelto run`, `zelto run
  --parallel` and `zelto run --background`. People then acted on the wrong
  path's advice. The wording now lives in one module (`run-messages.ts`) and
  every path says the same thing: this round does not count, the slice is
  back at `frozen` (not dead), and here is the exact command to run next.
- Planning confirmation is now a review view instead of a wall of markdown:
  `zelto require|design|plan show <id>` prints a summary, the **decision points**
  (acceptance criteria, modules, module dependencies, versions, slices — each
  marked added / removed / changed) and, with `--diff`, the change against the
  previous revision; `--full` appends the body (ADR-023).
- Draft revisions are snapshotted before every refine, so "what changed" is
  always visible. Snapshots live in `.zelto/revisions/<kind>/<id>/`.
- New event types `draft.created` / `draft.revised` / `draft.confirmed` —
  changes to a requirement, design or version plan are now traceable.
- `zelto pipeline status` lists the drafts that still need confirmation and
  the exact command to review them.
- LLM credentials can come from the environment instead of a file:
  `ZELTO_LLM_API_KEY` > `DEEPSEEK_API_KEY` > `llm.apiKey` in `.zelto/config.yaml`
  (ADR-022). `baseUrl` / `model` / `pricing` stay in the config file so the
  project remains reproducible.
- The config file can point at the environment itself: `apiKey: "${NIMRTC_LLM_API_KEY}"`
  in `.zelto/config.yaml` is replaced with that variable's value, so the key never
  touches disk (ADR-026). If the variable is unset, zelto reports "no key" with a
  warning — the literal `${...}` text is never sent as a credential. Only whole-value
  references are expanded; `"prefix-${FOO}"` is left as-is.
- `pnpm check:credentials` — scans changed, untracked and tracked files for
  credentials before a commit; wired into CI as a gate
- `zelto arch check` and the architecture guard now pick the **project baseline
  design** (`zelto project design`, tagged `__project__`) by default instead of
  "the most recently created confirmed design". Picking a local feature design
  and comparing it against the whole repo marked every unrelated file as
  unmapped — the report was misleading and the guard could block legitimate
  write sets. Other confirmed designs are listed in the report so `--design
  <id>` is discoverable.
- **npm is the only distribution channel.** The release pipeline is wired up
  (releases run from a tag: `v<version>` must match the version in
  `package.json`, the tarball is installed into a clean directory and
  exercised — `zelto init` + policy-anchor self-check — before
  `npm publish --provenance` runs), and the repository's `Dockerfile` and
  `docker-compose.yml` stay as development conveniences that do not carry
  releases. **At the time this entry was written the first publish had not
  happened yet** (`npm view zelto` returned 404) and installation was
  from source; the actual first release is 0.6.0 above.
  `release-status.json` is the single source of truth for whether the package
  is actually on the registry — the README and this changelog both follow it.

### Fixed
- **The installed package was never actually exercised.** The `files`
  whitelist decided *which* files ship, but nothing checked that the files
  that shipped *worked*. Three real defects were hiding in the gap:
  `bin/zelto.sh` pointed at `bin/dist/cli/index.js` while `dist/` sits next to
  `bin/`, so the wrapper had never run successfully since it landed; the
  package shipped `policy/` — zelto's own write-set rules, which the user's
  project never reads (`zelto init` generates a policy from the modules it
  detects) and which are actively misleading once they land in someone else's
  repository; and this repository's own `policy/lock.json` was still in the
  pre-ADR-039 format, so the anchor reader could not parse it and zelto
  reported itself as *unanchored* — C5's protection was silently inert on the
  one repository where it mattered most. `tests/package-availability.test.ts`
  now packs, installs and runs the real CLI in a clean directory, so these
  cannot come back.
- **Four event types could be emitted but were not in the contract.**
  ADR-036 added `contract.evolution_checked`, `contract.baseline_updated`,
  `version.regression_recorded` and `version.regression_detected`, but the
  enum in `contracts/schemas/event-envelope.json` — the declared source of
  truth — was never updated, so the code could write events the contract did
  not recognise. The enum now lists all 57 event types, and the gap is
  closed for good: the event list is a runtime array (`EVENT_TYPES`) that the
  `EventType` union is derived from, the audit summary map is typed
  `Record<EventType, ...>` (so a missing summary is a **compile error**, not a
  runtime degradation to `Event: <type>`), and `tests/event-contract-parity.test.ts`
  reconciles contract ↔ code ↔ audit summaries ↔ documentation on every test
  run.
- **A write-set audit failure no longer leaves the slice stuck in `running`.**
  When the post-run audit could not read git state, the slice was neither
  advanced nor rolled back — `run` / `merge` / `resume` were all blocked and
  the only way out was `abandon`, i.e. "the audit environment is broken" threw
  the work away. The slice now returns to `frozen` like a real violation does,
  with a `run.aborted` event whose reason is `write-set audit failed`. The
  message distinguishes it from an actual violation, because the next step
  differs: fix the audit environment vs. widen the write set.
- **A write-set violation is no longer announced twice on the background
  path.** `enforceWriteSet` already writes the `run.aborted` event and rolls
  the slice back; the caller wrote a second `run.aborted` on top of it. In an
  append-only event stream a duplicate entry reads as "this happened twice".
- **`zelto check` now exits non-zero on failure in text mode too** (ADR-032).
  It always returned 0, so it could not be chained into a script or a hook.
  The spec engine (`validateDeterministic` / `analyzeSemantic`) is now wired
  into `check` instead of being reachable only from tests: deterministic
  findings block, semantic heuristics only advise (C7).
- **`budgetLimitUsd: 0` now means "unlimited"** (ADR-035). The config comment
  said so, the implementation treated `0` as invalid and fell back to the
  default `1.0` — comment and code disagreeing means the setting is a lie.
- **The dashboard's "pending approval" hint never appeared.** It looked for
  `.zelto/inbox`, a directory that does not exist — sign requests live in
  `.zelto/locks/sign-*.json`. The hint now reads the same source as
  `zelto inbox` / `zelto next` / `zelto merge` and points at `zelto inbox`
  (the suggested `zelto sign --list` was not a command that exists).
- **The dashboard's HTML output now escapes dynamic text.** Slice titles and
  event actors come from files any process can append to; they were
  interpolated raw, so a title could inject markup into the generated page.
- **A slice whose measured cost is zero no longer disappears from the
  dashboard's cost view.** The old filter kept only slices with non-zero cost
  or at least one LLM call, which silently dropped "measured, and it was
  free" — the same distinction ADR-035 draws between `null` and `0`.
- **An agent failure no longer hides a write-set violation that happened in the
  same round.** When the agent exited non-zero *and* had written outside its
  write set, the single-slice and background paths printed only "agent exited
  with code N" — the list of offending files was computed, written to the event
  stream, and then never shown to a human. The violation message is now printed
  alongside the failure message on both paths, so the file list that decides
  "widen the write set or redo the spec" is not lost.
- **The parallel path now audits slices whose agent failed.** `zelto run
  --parallel` skipped the post-run write-set audit entirely when the agent
  exited non-zero, so on that path the C9 audit fallback simply did not exist:
  a slice that failed *and* wrote outside its write set was reported as a
  plain failure, with no violation event and no rollback to `frozen`. Failed
  slices are now audited like successful ones; the violation is reported and
  the slice goes back to `frozen` so it can be re-run after the write set is
  widened.
- **The background path writes `run.aborted` once, not twice.** The
  de-duplication added with the unified run messages only covered the
  `exitCode === 0` branch; an agent failure combined with a violation still
  produced two `run.aborted` entries, which reads as "this happened twice" in
  an append-only stream. The second entry is now written only when the audit
  did not already write one.
- **Policy YAML parsing now ignores quote style and inline key order**
  (ADR-028). A `deny` rule written as `path: 'secrets/**'` was parsed into the
  literal `'secrets/**'`, which never matches a real path — so the rule was
  silently skipped and the write was allowed by a broader `allow` rule.
  **Strategy written more strictly was easier to bypass.** Single quotes,
  double quotes and unquoted values are now equivalent, and
  `match: { operation: ..., path: ... }` parses the same as
  `match: { path: ..., operation: ... }`. Fixed in all three parsers
  (`core/policy/yaml.ts`, `hook/index.ts`, `hook/pretool.ts`); equivalence is
  locked by `tests/policy-parser-parity.test.ts`.
- The `arch:` section of `policy.yaml` no longer contaminates the last
  `rules:` entry in the hook parser — its `action:` / `basis:` used to be
  attached to the previous rule, which could turn an `allow` rule into a
  `deny`.
- The protected domain now has a single source of truth: `PROTECTED_PATTERNS`
  is exported from `core/policy/engine.ts` and reused by the report layer; the
  hook keeps its own copy (it must compile standalone) and
  `tests/protected-domain-parity.test.ts` asserts the two copies and their glob
  semantics stay identical.
- Every event type now has a dedicated audit summary — `sign.revoked`,
  `draft.created`, `draft.revised` and `draft.confirmed` previously fell back
  to the generic `Event: <type>` text. A test covers all 52 event types.
- `zelto config` with no subcommand now shows the configuration instead of
  printing usage text — the "show configuration" branch was unreachable.
- `zelto config get llm.apiKey` masks the credential by default; the real
  value requires an explicit `--raw`. Previously the full key went to stdout,
  which is a leak vector in terminals and CI logs. `zelto config set` masks
  the value it echoes back for secret keys too.
- Files written with a UTF-8 BOM (common on Windows) no longer break requirement
  / design / plan / revision parsing; `show` reports a readable error instead
  of throwing a stack trace.
- The Claude Agent SDK adapter now passes its `AbortController` to the SDK, so
  `stop()` and the timeout actually terminate the spawned Claude Code process.
  Previously the controller was created but never wired up, which left the child
  process running and made "halt" a no-op in practice.
- `waitForExit()` no longer hangs when the session already exited before the
  call
- `run*.txt` is git-ignored — test-run logs are local artifacts, not sources

## [0.4.0] — 2026-11-04

### Added
- `zelto halt` — emergency halt for a running batch; halted slices roll back to
  `frozen` with `human_halt` (ADR-020)
- `zelto batch` — admission review for a batch of slices: freeze / traceability /
  acceptance / budget checks plus dependency layering and write-set conflict detection
- `zelto merge` — merge is now an explicit action, decoupled from signing;
  `--push` lives on `merge` (ADR-018)
- `sign --revoke` — revoke an approved sign-off; writes `sign.revoked`, keeps the record (ADR-021)
- Version-level orchestration and a single parallel execution path
  (`executeSlicesParallel()`) shared by `run --parallel` and `version start` (ADR-017)
- Phased execution — topological layering by slice dependencies; overlapping write
  sets within a phase degrade to serial (ADR-019)
- Git hooks are installed only into managed projects; default-deny rules warn
  instead of blocking

### Changed
- `sign --approve` no longer auto-merges
- `zelto run --hotfix` requires an explicit `--yes`
- Removed `zelto version start --auto`

### Fixed
- Acceptance-test mock commands now use `process.exitCode=N`, fixing a POSIX shell
  syntax error that failed 8 tests on Linux CI

## [0.1.0] — 2026-10-19

### Added
- Full slice lifecycle: create, freeze, check, run, gate, sign, abandon
- CLI with 17 commands: summary, init, slices, create, start, check, freeze,
  run, gate, inbox, sign, abandon, events, next, hook, help
- Policy engine with YAML-based rules and protected domains
- Git hook integration (pre-commit, pre-push) for policy enforcement
- Event stream with 29 typed event types, append-only JSONL storage
- Audit trail and metrics collector (rework rate, cycle time, stall counts)
- Budget tracking (BudgetCollector: getSpent, getLimit, isExhausted)
- Clarify engine with 5 question types, interactive and auto modes
- Scheduler with parallel admission, write-set conflict detection
- Gate executor with command running, retry, and timeout
- Sign manager with request/approve/reject workflow
- 31 signed slices, 34 test files, 11 core modules

### Infrastructure
- TypeScript + Node 22 ESM, strict mode
- Biome for formatting and linting
- Node --test for test runner
- Conventional Commits with Refs-Slice trailers
