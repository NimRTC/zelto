# zelto 可用性优化清单 —— 评审与整理

> 被评审的原稿:《zelto-可用性优化清单.md》(外部文档,2026-12-17)。
> 本文只保留**经过代码核实**的部分:每条都指明原稿的前提是否成立、
> 证据在哪个文件、改写后的做法和改动量。
>
> 评审方法:把原稿每条的事实前提拿到仓库里逐条对证
> (`src/core/sched/engine.ts`、`src/cli/commands/write-set-sync.ts`、
> `src/core/events/stream.ts`、`scripts/build.mjs`、`tests/`)。
> 本机 git 2.49.0,涉及老 git(< 2.38)的结论只能从测试源码推断,不能在本机复现。

## 总目标部分:合理,照原样保留

「不追功能广度(39 平台 / 评测 / 记忆 / 组合器),只赢三个体验维度:少交互、少状态、快恢复」,
受众锁定「Cursor 重度 + 单开发者 + 多文件 + 多会话并行」这一个楔子。

这与 `docs/zelto-项目目标.md` 的定位(一个人 + 一组 agent 的驾驶舱)一致,没有需要改的地方。

## 结论总览

| 条目 | 原稿的事实前提 | 核实结果 | 判定 |
| --- | --- | --- | --- |
| P0-1 admit 前置重叠判定 | 「重叠只在合并时事后判定」 | **不成立** —— admit 早已在判 | 方向对,**前提需重写、范围需收窄** |
| P0-2 HITL 最小化(≤1 次确认) | 流程中确认 / 回退点过多 | 属实,但「中段无人」与硬约束冲突 | **不采纳原方案**,只做收窄版 |
| P1-3 状态降噪(单一投影文件) | 状态视图散,读者自拼 archive + active | 属实,且依赖件都在 | **采纳**,加一条前置约束 |
| P1-4 评测证据接发布硬门 | 「证据绑定未硬约束」+「13 例在 git<2.38 必红」 | 前半个只说对一半;「13 例」实测只有 1 例 | **部分采纳**,守卫已补,证据绑定待立项 |

---

## P0-1 写集重叠前置到 admit

### 原稿的前提不成立

原稿写「切片 admit 已声明 write-set,但重叠只在合并时事后判定 → 白干再回退」。
实际 `Scheduler.admit()` 会扫全部切片、收集 `running` 的写集、逐对判重叠,
冲突时返回 `blocked`,**并且判定结果已经写进事件流**:

- `src/core/sched/engine.ts` 的 `admit()`:只把 `state === 'running'` 的切片收进
  `runningWrites`,停机切片(除 `agent_question`)被排除(ADR-047)。
- 冲突时 `appendEvent(sliceId, 'sched.blocked', ...)`,payload 里带
  `judgeMode` / `blockingPaths` / `fromMode: 'parallel' → toMode: 'blocked'` / `decision: 'blocked'`。
- baseline 切片**整个跳过**写集判定(`engine.ts` 中 `if (slice.baseline)` 分支)。

### 真正剩下的缺口(比原稿小得多)

1. **只比对 `running`**。已 admit 但还没开跑、以及 frozen 却占着写集的切片不在比对集合里。
2. **baseline 切片不占写集** —— 需要明确这是有意的还是漏的。
3. **结果是硬拦,不给选择**。而且 ADR-157 之后硬拦已收窄到**契约层**,
   普通代码路径重叠只记 warning(`deferred_write_overlap`)。

### 改写后的做法

- 把 admit 的比对集合从 `running` 扩到**活跃集**(已 admit 未开跑 + frozen 被占用),
  并明确 baseline 是否占写集。
- 冲突时除 `blocked` 外,输出一句可读提示:「哪两片、哪条路径、建议串行还是换切片」。
- **保留硬拦语义,不加交互式询问** —— 原稿同时想要「允许并行 or 要求串行」的询问,
  这与 P0-2 的「减少确认」互相打架。

### 纠正原稿的两处引用

- **不要**把 `src/cli/commands/write-set-sync.ts` 当作复用点。它做的是
  「写集变更后同步 bundle(主仓 + worktree 镜像)与生效中的预约」(`syncWriteSet`,
  P0-3 / ADR-171 决策四),不是准入期重叠预测。文件确实存在于该路径(12-16 提交
  `feat(write-set): port checkWriteSetSync from adr-171 duplicate backup`),
  只是用途不对。
- 改动量从「中」降到 **小**:只动比对集合与提示文案,不动核心执行。

---

## P0-2 HITL 最小化

### 与硬约束冲突的部分(不采纳)

原稿的目标「一次任务平均确认 ≤1 次」+「中段无人」,与下列约束直接冲突:

- `AGENTS.md` 禁区:不许「一键批准」「自动合并」。
- ADR-018(`docs/adr-018-no-auto-merge-on-sign.md`):签字只改状态,合并必须显式 `zelto merge`。
- ADR-015(`docs/adr-015-hotfix-explicit-confirmation.md`):hotfix 跳门禁②必须配 `--yes`
  (`src/cli/commands/core-slice.ts` 里显式校验)。

现有的 `--yes` 只是**跳过提示**,并没有绕过签字或合并,这个边界必须保持。

### 可做的收窄版

- 减掉**无信息量的确认**:同一份 spec 重复展示、可通过默认值消除的提示、
  纯排序性质的确认。
- **不能动**的闸门:签字、`zelto merge`、hotfix 的 `--yes`。
- 指标拆成两个,而不是一个数字:
  `平均确认次数` 与 `自动放行的判定占比`。单一数字会掩盖闸门的存在。

---

## P1-3 状态降噪:恢复只读一个投影文件

**采纳。** 这是四条里最干净的一条:纯派生、可随时从事件链重建、风险最低。

核实结果:

- 依赖件都在:`readEventLinesSync` 在 `src/core/events/stream.ts`(经 `core/events/index.ts` 导出);
  `verifyChain` 在 `src/core/events/stream.ts` 与 `src/core/health/doctor.ts`。
- 全仓搜索 `状态投影` / `state projection` / `deriveStatus` / `status-projection` **无匹配**,
  确认是新东西,不是重复造。

做法(同原稿):从 append-only 事件链派生一个 human-readable 投影文件
(当前阶段 / 下一步 / 最近 N 条),机器态只读分离,恢复 = 读这一个文件。
不复制 Comet 的 `state.yaml + state.json + events + run-state + current-change` 文件堆。

**加一条前置约束(原稿没有):** 必须**替换**现有散乱视图
(`zelto status`、`src/cli/commands/slice-status.ts` 里那套 active/archived 拼装),
不许新增第二个状态源。否则「降噪」的结果是多了一个要看的文件。

与 C1(状态只在文件里)、C4(事件是唯一证据载体)完全相容:投影是派生物,不是真源。

---

## P1-4 评测证据接发布硬门

### 核实结果

- **「发布证据与代码版本绑定未硬约束」只说对一半**:`scripts/build.mjs` 已有
  `--release` 发布预检门禁(切到 v3-release-gate),`.github/workflows/` 下也有
  `release.yml`。缺的是「证据哈希绑定」这一层。
- **「13 例在 git<2.38 环境必红」不成立,原稿自相矛盾**:现状写 13,
  改法里又写「先修 12 处」。本机 git 2.49.0,复现不了,于是**实测了一遍**(见下)。
- 实际检查到的分布:
  - 带版本守卫的:`tests/merge-tree-preview.test.ts`(8 处 `requireMergeTree`,
    另有按实际版本分支断言的用例)、`tests/adr-174-plan-signals.test.ts`、
    `tests/adr-157-degraded-mode.test.ts`(专门为老 git 机器写的)。
  - **没有守卫的**:`tests/merge-executor.test.ts` 的 ADR-157 组(3 个用例),
    其中硬断言 `detectedBy === 'merge-tree'`。

### 实测(2026-12-17,把版本探测伪装成 git 2.37)

做法:在编译产物里让版本探测返回 `2.37`,其余一律真实执行
(真 git、真仓库、真合并),然后跑全量单测与本文件 ADR-157 那组。

- **真的会红的只有 1 个**,不是 13 个:
  `tests/merge-executor.test.ts` 的「冲突在真实合并之前被捕获」——
  `detectedBy` 断言为 `merge-tree`,老 git 上实际是 `merge`。
- 同组另外 2 例在老 git 上**仍然是绿的**:它们断言的是行为
  (冲突片跳过、不误报冲突),不依赖预演本身。语义上仍应算「依赖预演」,
  但「必红」的只有上面那一个。
- 带守卫的那几组(`merge-tree-preview`、`adr-157-degraded-mode`、
  `adr-174-plan-signals`)在 2.37 下 69/69 绿,零失败 —— 守卫是有效的。
- 全量单测在 2.37 下:4985 tests / 4983 pass / 1 fail(就是上面那个)/
  1 skipped。**唯一失败与 git 版本有关的就是这个**,其余红的
  (如 `file-size-guard`)与 git 版本无关。

结论:原稿的「13 例」夸大了约一个数量级,「git<2.38 环境必红」这个前提
只对一个用例成立。

### 改写后的做法

- 只保留可验证的一半:release gate 强制「当前 commit 的 acceptance + 单测全绿」。
- ~~「13 例」先跑一遍核实~~ → **已实测(见上),只有 1 例真红**;文档里 13 / 12
  的矛盾按实测统一。
- 优先给没有守卫的用例补 `requireMergeTree` 式守卫,而不是逐个「修」。
  **已补**:`tests/merge-executor.test.ts` 的 ADR-157 组现在先检查
  `gitSupportsMergeTree`,老 git 上跳过并说明原因(新 git 上照常全跑,11/11 零跳过)。
- 「证据哈希绑定草稿」措辞含糊,落地前必须说清:**绑的是什么**(commit sha?
  测试输出的哈希?)、**存在哪里**。

---

## 执行顺序建议

1. **P1-3 状态投影** —— 风险最低、收益直接,先做。
2. **P0-1 收窄版(比对集合扩到活跃集)** —— 小改动,补真缺口。
3. **P1-4 发布门** —— 先实测「老 git 上到底红几个」再立项。
4. **P0-2 收窄版** —— 只减无效确认,不碰闸门。
