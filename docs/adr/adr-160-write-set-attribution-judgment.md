# ADR-160：越界判据要问「谁写的」而不是「现在脏不脏」

**状态**：**已实施**（2026-12-07 落地；2026-12-08 开放问题 4「`baselineHead` 补记」也已拍板并落地，见 §9）
**日期**：2026-12-07（§9 补记于 2026-12-08）
**决策人**：人（开放问题 1/2/3/4 已定；5 仍待拍板）
**相关**：ADR-144（已落地产物登记表 —— 单一真源）、ADR-046（验收目录按写集豁免）、
ADR-075（写集边界断言）、ADR-067 D3 + D-69（按切片归属分类提交）、
ADR-116（ADR 单家与无漂移）、ADR-157（合并期预演：「判不了 ≠ 判为安全」）、
ADR-144 §「影响面之外的一个自省」、
`src/core/sched/audit.ts`（`auditWorktreeWrites` / `declaredSliceIds` —— 已有归属判据）、
`src/cli/commands/runtime-guard.ts`（D-29 预置脏基线快照）、
`tests/acceptance/landed-registry.cjs`（登记表消费者）、
C1（状态只在文件里）、C3（判定必须确定性）、C4（append-only 事件流）、C9（写集预约运行时强制）

---

## 1. 问题

### 1.1 病灶：判据问错了问题

9 份历史验收测试都有一条「改动不得越过写集」的判据。这条判据**问的是**：

> 当前工作树里的改动，是**本片**造成的吗？

但它**实际读的是**：

> 当前工作树（**共享主区**）里有没有脏文件？脏文件里有没有不在本片写集、也不在豁免表里的？

这两个问题**不是同一个问题**。判据读了「共享主区」，于是**别的会话正在干的活**被算成「本片越界」。

实测（2026-12-04 晚，全量 `npm test`）：

```
not ok 42 - acceptance: write-set-policy-gate
AssertionError [ERR_ASSERTION]: 改动不得越过写集：
  docs/adr/adr-157-write-set-conflict-judgment-moves-to-merge-time.md,
  specs/slices/fix-remote-branch-lookup.md
```

8 份套件同时报同一种错。同一轮里第二次跑，越界清单**换成了另外两个文件** ——
因为另一个会话在这期间又写了两个新文件。

**红灯不可信比没有红灯更坏**（ZD-061 / ZD-062 同一立场）：
真坏掉的东西会被当成「又开始抖了」，而真问题会被放过。

### 1.2 三个具体的坏形态

**形态一：并发改动被误判成越界。**
别的会话往仓库里写任何未登记的文件，8 份套件立刻红。
红灯的**信息量为零**（「共享主区脏了」），但它**长得像**「写集边界被破了」。

**形态二：豁免表变成「永远追不上的账」。**
ADR-144 把 9 份排除表收敛成一份登记表，止住了**副本漂移**。
但登记表是**静态清单** —— 谁干活，谁就得去登记。
实测口径：登记表已有 654 条路径 / 25 个套件，每落一个新文件就要登记一次。
**这就是 ADR-144 自己说的那个病**：需求没消失，只是收集口收成了一处。

登记表的维护入口是 `scripts/register-adr156-paths.mjs` ——
它把**当前工作树的在途改动面**一次性登记进去。
于是流程变成：**别人干活 → 我这边红 → 我去登记别人的活 → 别人再干活 → 又红**。

**形态三：判据在「本片已合并」后彻底失能。**
切片合并后 worktree 被清理（`.zelto/worktrees/<id>` 不存在了），
4 份套件里的 fallback 分支（`fs.existsSync(sliceWt) ? sliceWt : ROOT`）就落到主区上 ——
判据从此**永远**读共享主区。
`v2-adr-trace` / `v2-tag-namespace` / `v3-cicd-compat` / `v4-tag-namespace-adr110`
这 4 份**连 fallback 都没有**，直接读 ROOT。

### 1.3 这不是新问题 —— ADR-144 已经指出来了

ADR-144 结尾「影响面之外的一个自省」逐字写着：

> 本 ADR 修的是**症状**（验收测试的排除表漂移），
> 但**病因**是「共享工作树 + 历史验收测试的静态判据」这个结构。
>
> 只要验收测试还在**运行时的当前工作树**上判「不越界」，
> 这个结构就会**继续生产**新的排除表需求 ——
> 本 ADR 只是把收集口从 9 处收到 1 处，**没有**取消需求本身。
>
> 真正的解法是让验收测试在**隔离的切片 worktree** 里判越界
> （`.zelto/worktrees/<slice>/`），那里面**没有**别人的改动。
> 本 ADR 不做那件事 —— 那是**独立的**决定。

**本 ADR 就是那个「独立的决定」。**

---

## 2. 方案

### 2.1 方向：判据从「位置」换成「归属」

现有判据的形状：

```
脏文件（共享主区） − 写集 − 豁免表 = 越界
```

新判据的形状：

```
本片的改动（按归属认领） − 写集 = 越界
```

关键差别：**先确定「哪些改动是本片的」，再判写集**。
不在本片范围内的改动，**根本不该进入判据**。

归属有两个来源，**都已经是现成的**：

### 2.2 归属来源一：预置脏基线（D-29）

`src/cli/commands/runtime-guard.ts`：

```typescript
const baselineChanged = options.worktree ? snapshotBaselineChanged(hookRoot) : [];
```

这是 agent 开工**前**拍的快照 —— 「worktree 建出来那一刻就已经脏的路径」。
它被写进 `reservation.acquired` 事件的 payload：

```typescript
await events.append(options.sliceId, 'reservation.acquired', 'zelto', {
  sliceId: options.sliceId,
  writes: options.writes,
  worktree: options.worktree,
  projectRoot,
  pid: reservation.pid,
  hookInstalled: installed.installed,
  hookCommand: exec.args.join(' '),
  baselineChanged,          // ← 预置脏基线
  writeGuard,
});
```

**这已经是 durable 的、append-only 的（C4）、只在文件里的（C1）记录。**
本 ADR 不需要新建任何存储 —— 它只需要**把这个已有事实读出来用**。

### 2.3 归属来源二：提交归属（ADR-067 D3 + D-69）—— **实测不够用，本 ADR 不用它当主判据**

`src/core/sched/audit.ts` 已经有「只把本片自己产出的提交算进审计范围」：

```typescript
const classified = sliceCommits(worktreeRoot, baseCommit, 'HEAD', sliceId);
```

判据是 `declaredSliceIds()` 认得的**明确声明**：
`Refs-Slice: <id>` trailer（也认复数 `Refs-Slices:`）、
`feat(<id>): slice approved` 标题、`Merge slice <id>` 标题。

**实测覆盖（本机 git 历史全量 654 条提交）**：

| 切片 | 可认领提交数 |
| --- | --- |
| adr-134-symlink-containment | 5 |
| adr-135-incomplete-changeset | 4 |
| adr-136-checkable-path-shape | 2 |
| adr-139-resume-guard-reinstall | 3 |
| v1-acceptance-triage | 3 |
| v2-adr-trace | 4 |
| v2-tag-namespace | 6 |
| v3-cicd-compat | 3 |
| v4-tag-namespace-adr110 | 9 |

**9 份套件对应的切片全部可认领** —— 归属信息在 git 里是有的。

#### 2.3.1 但提交粒度**太粗** —— 实测数据（这是本文最重要的实测发现）

把「本片认领到的提交」动过的文件全部列出来、减去本片写集，
得到 **368 条**「越界」；再叠加现有豁免表，仍剩 **119 条**。

逐条核对后，这 368 条**绝大多数不是越界**。典型例子 —— 提交 `8b9e976`：

```
fix(cockpit): 补齐被消费方 —— core/pending + core/git 入版本库
上一个提交把消费方（adapters/web/api.ts）带进了主干，但它 import 的
src/core/pending/ 与 src/core/git/ 仍留在工作区未跟踪 —— 主干 HEAD
处于「引用了不存在的模块」的破损状态，worktree 里编译直接失败。
...
Refs-Slice: adr-134-symlink-containment
```

这条提交声明了 `Refs-Slice: adr-134-symlink-containment`，
但它动的是 `src/adapters/web/**`、`src/core/pending/**`、
`src/cli/commands/**` —— **全都不在 adr-134 的写集里**
（adr-134 的写集只有 `src/hook/*` + 2 个 hook 测试）。

**原因**：这条提交是在**修主干的破损状态**，
把「上一片遗留在工作区未跟踪的文件」一并带进了版本库。
**文件不是这一片的产物，但提交打的是这一片的归属。**

#### 2.3.2 结论

**提交级归属不能替代写集判据。**

它能回答「这条提交属于哪片」，但回答不了「这个文件是哪片写的」——
而后者才是写集边界要问的。

`core/sched/audit.ts` 里那条「说不清的提交也算进审计范围」的纪律
在**基点..HEAD 的窄区间**里是对的（区间窄，误报可控）；
套到**全历史**上就变成「368 条越界」—— **判据失效**。

**所以本 ADR 不把提交归属当主判据**，只把它当**辅助证据**
（见 §2.5 的第三态）。

### 2.4 真正可用的判据：**运行时基线**（D-29）

唯一精确的判据是 **D-29 预置脏基线**：

- 它是在 agent 开工**前**拍的；
- 它记的是**路径**，不是提交 —— 粒度正好是写集边界要的粒度；
- 它写进 `reservation.acquired` 事件（append-only，C4）。

**它的局限**：只在**切片正在跑**时有效。
切片跑完、合并、worktree 清理之后，基线就**取不到了**。

#### 2.4.1 历史切片怎么办 —— 这才是难点

历史切片（已合并）没有基线。理论上可以**重放**：
从切片的基点建一个临时 worktree，重放本片的提交，得到「本片的净改动」。

**但重放也不精确** —— 同一个提交里混着「本片的产物」与
「顺手带进来的别人的文件」（§2.3.1 的 `8b9e976`）。
重放只能得到**提交粒度**的结果，与写集边界要的**路径粒度**对不上。

**结论**：历史切片的「本片净改动」在 git 里**不可精确重建**。

这不是实现问题，是**信息问题** —— 当时没有记录，所以现在没有。

### 2.5 因此本 ADR 的判据分两档

| 情形 | 判据 | 强度 |
| --- | --- | --- |
| **切片有基线**（跑过、事件流还在、worktree 还在） | 基线快照 + worktree 的脏文件 | **精确** —— 路径粒度 |
| **切片无基线**（已合并、历史切片） | 现有写集判据 + 豁免表（**现状**） | 弱，但**不比现在差** |

**关键**：第二档**不假装自己更准**。它就是现状，标注为「弱判据」。

#### 2.5.0 精确判据的**两个前提**（实测踩出来的，缺一不可）

实现时踩到两个坑，两个都是「**基线与尺子必须同源**」的变体。

**前提一：尺子必须与基线同源。**

D-29 基线是在 **worktree** 里拍的
（`snapshotBaselineChanged(options.worktree ? resolve(options.worktree) : projectRoot)`），
运行时审计（`audit()`）也审 **worktree**。

**拿主仓的 git status 去减 worktree 的基线 = 拿两把不同的尺子量同一件东西。**

实测后果（第一次实现时）：6 份套件判出 **31 条**「越界」，
而那 31 条**全是主仓里别的会话的活** —— 一条本片的真越界都没有。

**所以基线判据必须连 worktree 路径一起用**：
`reservation.acquired` 事件的 payload 里**已经有** `worktree` 字段，直接用。

**worktree 已被清理时（合并后）→ 基线不可用 → 退弱判据**，
而不是拿主仓硬减。实测：9 份套件里有 6 份的 worktree 已清理
（`.zelto/worktrees/` 下只剩 `v2-tag-namespace` 等少数几个）。

**前提二：尺子的 HEAD 必须与拍基线时一致。**

这是更隐蔽的一个坑。实测（`v2-tag-namespace`）：

```
worktree HEAD  = 556b5ef   （= 当前主干 HEAD）
基线拍于       : 2026-11-24（那时 worktree HEAD 是别的 commit）
基线内容       : 3 条（specs/slices/v2-tag-namespace.md 等）
worktree 现状   : 24 条 modified
```

worktree 的 HEAD 在基线拍完之后**被挪到了当前主干 HEAD** ——
于是「基线之后新出现的改动」里，**混进了主干上后来发生的全部改动**
（别的会话写的 21 个文件）。

**基线只回答「开工前就已经脏的」，
不回答「HEAD 挪过之后算谁的」。**

**当前的处理**：本 ADR **不**加 HEAD 记录（那是运行时行为变更，
要另开切片），而是**在判据里显式承认这个盲区** ——
`exact` 档的 `reason` 字段必须说清「基线判据不含 HEAD 漂移检测」。

**建议的下一步**（§7 开放问题 4）：在 `reservation.acquired` 的 payload 里
**补记 worktree 的 HEAD commit**（`baselineHead`）。
`payload` 是自由对象（`contracts/schemas/event-envelope.json`），
**不改 schema**；但它改运行时行为，要走切片。

有了 `baselineHead`，判据就能判「worktree 的 HEAD 是否还停在基线时的位置」——
不 drifted 才能用精确档，drifted 就退弱档并说明原因。

#### 2.5.1 三态判据（核心）

判据必须能区分三件事，不能压平成布尔：

```typescript
export interface AttributionResult {
  /** 越界清单（写集之外的改动） */
  violations: string[];
  /** 判据强度 */
  strength: 'exact' | 'weak' | 'unknown';
  /** strength !== 'exact' 时的说明 */
  reason: string | null;
}
```

- `'exact'` —— 有基线，判据精确。`violations` 可信。
- `'weak'` —— 历史切片，靠豁免表兜底。`violations` **不可信**，
  但**不比现状差**。
- `'unknown'` —— 连兜底都没有。**必须说出来**。

**为什么要有 `'weak'` 这一档**：它让「这条判据很弱」这件事**显形**，
而不是伪装成「精确」或「unknown」。
ADR-157 的纪律：「判不了 ≠ 判为安全」——
同样地，「判据弱 ≠ 判据准」。

### 2.6 豁免表的新角色

有了精确判据（基线）的那一档，豁免表就**只在弱判据那档**起作用。

**豁免表的职责从「挡并发改动」变成「记录历史事实」**：
「这个文件是 X 片落的，与本片无关」——
这是**一次性的历史事实**，不是「日常维护入口」。

**这解决的是 §1.2 形态二**：并发改动不再需要登记
（精确判据下，别的会话的改动根本不在本片的基线里）。

**实测提醒**：9 份套件里 8 份跑在**弱判据档**，仍然依赖豁免表。
所以「清空登记表」这件事**不能急** —— 只有当某片真的跑上精确档，
它的豁免条目才可以逐条撤（§7 开放问题 2）。

**本 ADR 实施时登记表一条未动**（654 条路径原样保留）——
「先不动」比「急着清」安全：豁免面收窄是好事，但**在判据还没真正生效前**
清豁免 = 直接把越界判据拆了。

### 2.7 豁免判定必须用**函数**而不是路径列表

登记表的豁免有**三种模式**（见 `tests/acceptance/landed-registry.cjs`）：

- `always` —— 无条件豁免；
- `exists` —— **路径必须已存在**才豁免（写错名字当场报错，而不是悄悄放行）；
- 前缀 —— 匹配一整族路径。

拍平成「路径数组」会丢掉 `exists` 的文件系统检查与前缀语义 ——
**丢掉 `exists` 那条 = 白名单写错名字也悄悄放行**
（ADR-144 决策二要防的正是这个）。

所以判据的 `exemptPredicate` 收**函数**，
调用方直接传 `exemptFor(suite, ROOT).isExempt`。

**这同时保住了 ADR-144 的纪律**「有豁免的套件必须读登记表」——
套件确实读了登记表，豁免语义仍只存在于一处。

### 2.8 「说不清归属」的提交怎么处理

**不并入越界清单，只报数量。**

沿用 `audit.ts` 的 own / foreign / unattributed 三分类，
但 unattributed **只报数**（§2.3.2 的教训：
全历史范围下保守纳入 = 没有判据）。

它是**追溯链断节**的信号，不是越界证据。


---

## 3. 为什么不能用更简单的办法

### 3.1 被否决：让每个会话用独立 worktree

**这是最直观的解法**，也是本 ADR 作者上一轮建议的方向。但它：

- 改的是**开发 zelto 自身的工作方式**，不是**工具的行为**；
- 对**用户项目**里的切片不适用 —— 用户的仓库不会有「每人一个 worktree」的约定；
- 验收测试读的是**当前 checkout**，不是「某个会话的 worktree」 ——
  CI 上跑的时候没有「我的 worktree」这回事。

**它解决的是「怎么开发 zelto」，本文解决的是「zelto 的判据对不对」。**
后者才是产品问题 —— 用户的项目里**也会**有并发（多 agent 并行切片，
这正是 zelto 的核心场景 ADR-019）。

### 3.2 被否决：把豁免表改成 gitignore 式的前缀通配

「豁免一切看起来像别人干的文件」—— 那就是**取消写集边界**。
豁免面一宽，越界判据形同虚设，而**没有任何地方会报错**。
这正是 ADR-144 病灶第 3 条说的「最坏的一种」。

### 3.3 被否决：只在 CI 上跑验收，不在本地跑

本地不跑 → 红灯更晚暴露。
且这**没解决** CI 上多个分支合并时的同样问题。

### 3.4 被否决：让验收测试接受「当前有 N 条并发改动」作为参数

需要人传参 —— 人会传错、忘了传。
而且「谁传的」不可追溯（C4 的精神是追溯链不能断在人工传参上）。

---

## 4. 实施计划

### 4.1 第一步：`core/` 里的归属判据

新增 `src/core/audit/attribution.ts`：

- `attributeSlice(...)` —— 按切片归属分类改动，返回**三档强度**；
- `readBaselineFromEvents(...)` —— 从事件流读 D-29 基线；
- 复用 `src/core/sched/audit.ts` 已有的 `declaredSliceIds` 与
  `src/core/pathspec/` 的 `pathInWriteSet`；
- 零第三方依赖（C2）；只读文件、纯计算（C3）。

**新修一条铁律**：`core/audit/` 不得 import `adapters/`（C6/C2）。

### 4.2 第二步：验收测试改读新判据

9 份套件的「不越界」用例统一改为：

1. 有**运行时基线** → 用基线判（**精确**）：
   本片的改动 = 当前工作树脏文件 − 基线里「开工前就脏的」。
   扣掉基线后再判写集 —— **别的会话的改动不进判据**（这是核心修复）。
2. 无基线 → 退回**现状**（写集 + 豁免表），并标注 `strength: 'weak'`。
3. 连兜底都没有 → `strength: 'unknown'`，**必须说出来**。

**第 3 条是关键**：不能让「判不了」变成「静默放过」。

### 4.3 第三步：守门测试

`tests/adr-160-write-set-attribution.test.ts` 钉住三条线：

1. **归属优先** —— 别的会话改了文件（不在本片写集、不在豁免表），
   但**不是本片的** → **不判越界**（这是本 ADR 的核心行为）；
2. **本片越界仍被拦** —— 本片改了写集外的文件 → **判越界**
   （不能把判据放松到形同虚设）；
3. **强度三档被钉住** —— `'exact'` / `'weak'` / `'unknown'`
   不能被压平成一个布尔；
   「判不了」与「判据弱」都要说得出。

**外加两条实测踩出来的**（§2.5.0 的两个前提）：

4. **尺子与基线必须同源** —— 基线在 worktree 拍的，
   判据就必须审**同一个 worktree**；
   拿主仓去减 worktree 的基线 = 31 条假越界。
5. **worktree 已清理 → 退弱判据**，不拿主仓硬减。

**实测结果**：14 条用例全绿。

### 4.4 第四步：登记表降级

- `landed-registry.json` **保留**（历史兜底）；
- 维护脚本 `register-adr156-paths.mjs` **保留**（一次性工具），
  但不再是**日常流程**。

**实测提醒**：9 份套件里 8 份跑在**弱判据档**，仍然依赖豁免表 ——
所以「清空登记表」这件事**不能急**（§7 开放问题 2）。

### 4.5 第五步：把「历史切片不可精确重建」这件事记下来

§2.4.1 的结论是**信息缺失**，不是实现缺陷。

**建议**：在 `specs/slices/<id>.md` 里补一句「本片的净改动以基线快照为准」，
并把基线快照**作为切片产物的一部分**保留下来
（现在它只在事件流里，事件流可能被清理）。

**这一条需要人拍板**（涉及切片产物格式 = 契约变化），
本 ADR 不擅自定。


---

## 5. 影响面

| 文件 | 改动 |
| --- | --- |
| `src/core/audit/attribution.ts`（**新增**） | 归属判据实现（三档强度 + 基线同源校验 + HEAD 漂移检测） |
| `tests/acceptance/write-set-guard.cjs`（**新增**） | 判据的**消费端** —— 9 份套件共用的唯一入口 |
| `tests/acceptance/adr-134-symlink-containment/acceptance.test.cjs` | 越界判据改读新判据；删掉各自抄的 `inWriteSet` 等死代码 |
| `tests/acceptance/adr-135-incomplete-changeset/acceptance.test.cjs` | 同上 |
| `tests/acceptance/adr-136-checkable-path-shape/acceptance.test.cjs` | 同上 |
| `tests/acceptance/adr-139-resume-guard-reinstall/acceptance.test.cjs` | 同上 |
| `tests/acceptance/v1-acceptance-triage/acceptance.test.cjs` | 同上 |
| `tests/acceptance/v2-adr-trace/acceptance.test.cjs` | 同上 |
| `tests/acceptance/v2-tag-namespace/acceptance.test.cjs` | 同上 |
| `tests/acceptance/v3-cicd-compat/acceptance.test.cjs` | 同上 |
| `tests/acceptance/v4-tag-namespace-adr110/acceptance.test.cjs` | 同上 |
| `tests/adr-160-write-set-attribution.test.ts`（**新增**） | 守门测试（16 条） |
| `tests/acceptance/landed-registry.json` | **未改动** —— 登记表仍是豁免的单一真源 |

**不涉及**：事件类型（`reservation.acquired` 已在用）、
事件契约 schema（`payload` 是自由对象）、`policy/` 配置格式、
`policy/lock.json`、`src/core/policy/`、`src/core/gate/`、`src/core/sched/` 的判定逻辑。

**不改任何一条写集边界** —— 豁免面一条没动（登记表 654 条路径原样保留），
不可能放宽。

**「删掉各自抄的 `inWriteSet`」这件事本身是收益**：
ADR-144 把**排除表**收敛成一份登记表，但**写集匹配**（glob 语义）
仍在 9 份文件里各抄一份 —— 现在统一走 `core/pathspec` 的 `pathInWriteSet`
（`src/core/audit/attribution.ts` 复用它），**同一份事实只剩一处**
（ADR-116 说的那个病）。

---

## 6. 风险与自检

### 6.1 「判据放松了，越界检测变弱」的风险

**这是本 ADR 最大的风险，必须正视。**

放松的到底是什么？放松的是「**别的会话的改动**算不算本片越界」。
但那本来就不是本片越界 —— 那是**误报**。

**收紧的部分**：本片自己的改动，判定**更严**了 ——
不再依赖「静态豁免表恰好列了这条路径」，而是按归属逐条问。

**自检口径**：守门测试第 2 条钉住「本片越界仍被拦」。
且判据引入 `covered` 三态 —— 判不了时**不静默放过**。

### 6.2 「说不清归属」的提交不算本片

沿用 §2.7 的口径：报数量、不并入清单。
风险是「本片的改动藏在一条无归属提交里」→ 漏报。

**缓解**：本仓库的提交约定（`Refs-Slice:` trailer）覆盖率是
165/200（最近 200 条里），且**这 9 片自己的提交全部可认领**。
无归属的主要是 stash 与跨切片杂项。

### 6.3 「基线快照只在 worktree 存在时有效」

历史切片没有基线快照，退回弱判据（写集 + 豁免表 = 现状）。

**实测**：9 份套件里 6 份的 worktree 已清理（合并后），
只有 `v2-tag-namespace` 等少数还在。所以**当前多数套件跑在弱判据档** ——
这是**诚实的现状**，不是退化。

### 6.4 「基线判据有 HEAD 漂移盲区」

见 §2.5.0 前提二。基线只回答「开工前就脏的」，
不回答「HEAD 挪过之后算谁的」。

**缓解**：判据在 `exact` 档的 `reason` 里显式说明这个盲区；
并建议下一步补记 `baselineHead`（§7 开放问题 4）。

**这条是本 ADR 最大的已知局限，必须说清楚** ——
「精确」这个词只在「基线与尺子同源、且 HEAD 未漂移」时成立。

### 6.5 不改 schema / 不加依赖 / 不动不变量

- **不改 schema** —— `reservation.acquired` 事件**已经在写** `baselineChanged`
  与 `worktree`；`payload` 是自由对象（`contracts/schemas/event-envelope.json`）。
- **不加依赖** —— `core/` 零第三方运行时依赖（C2）。
- **不动不变量** —— C1–C9 全部保持。

---

## 7. 待人拍板的开放问题

1. **判不了时怎么处理？** 本 ADR 提议「显式报出『判不了』，且不判越界」。
   备选：**判不了 = fail closed = 判越界**（更严，但会让没有运行时基线的
   历史切片**全部红**——那意味着必须给所有历史切片补基线，实际不可行）。

2. **豁免表是否逐步清空？** 归属判据落地后，登记表里「为了挡并发改动而加的」条目
   就**冗余**了。清空它们 = 缩小豁免面（安全方向），
   但要逐条核对哪些是「并发挡的」、哪些是「历史兜底」。

   **注意**：实测显示**弱判据档仍依赖豁免表**（9 份里 8 份跑弱判据）。
   所以「清空」这件事**不能急** —— 只有当某片真的跑上精确档，
   它的豁免条目才可以逐条撤。

3. **CI 上怎么保证判据有数据？** 用户项目里 CI 跑的是**合并后的主干**，
   此时本片的 worktree 已不存在、运行时基线可能已被清理。
   备选：CI 上按 git 历史判（本文方案二）；或 CI 专门保留事件流产物。

4. ~~**要不要补记 `baselineHead`（worktree 拍基线时的 HEAD commit）？**~~
   **已拍板**（2026-12-08）：**补记**。这是 §2.5.0 前提二的解法，
   也是**让精确判据真正可信**的前提。
   - 改动面：`src/cli/commands/runtime-guard.ts`（拍基线时一并记 HEAD）
     + `reservation.acquired` 的 payload 加一个字段；
   - **不改 schema**（payload 是自由对象），但**改运行时行为** → 走切片；
   - 收益：精确档能检测 HEAD 漂移，不 drifted 才用精确档。

   **落地的两条判据，一强一弱**（见 §9）：

   | 判据 | 依据 | 能查出什么 | 谁用 |
   |---|---|---|---|
   | **强** | `baselineHead`（提交哈希） | HEAD 挪到**任何**别的提交 —— 含「挪到一条**更早**的提交」 | 新切片（有 `baselineHead` 的事件） |
   | **弱** | 基线时刻 vs HEAD 提交时刻 | 只有「HEAD 往后挪」 | 历史事件（补记之前拍的基线） |

   强弱都留着：历史切片的事件里**没有** `baselineHead`，
   只能走时间戳判据 —— 那个判据查不出的方向（HEAD 挪到更早的提交）
   在本 ADR 落地**之前**一直是**看不见的盲区**。

5. **worktree 清理后要不要保留基线快照？**
   现在基线只在事件流里，事件流可能被清理（§4.5）。
   若要长期可用，基线快照应当**作为切片产物**保留。
   这同样是契约变化（切片产物格式），要人拍板。

---

## 8. 建议

**采纳 §2 的方向**，按 §4 的五步实施，
开放问题 1 取「显式报出 + 不判越界」，
开放问题 4、5（涉及运行时行为与契约变化）**留给人拍板**。

理由：本 ADR 修的是**病因**（判据问错了问题），
而 ADR-144 明确指出它**没有**取消这个病。
「共享工作树 + 静态判据」这个结构不修，
排除表需求就会**一直生产**，登记动作就会**一直重复**。

**同时必须承认本 ADR 的边界**（这是它比 ADR-144 更诚实的地方）：

- 精确判据**只对「跑过、worktree 还在、HEAD 没漂移」的切片有效**；
- 历史切片（9 份里 6 份）**仍跑在弱判据档**，
  也就是**现状** —— 本 ADR 对它们的改进是「**说清楚判据很弱**」，
  不是「判得更准」；
- 精确档本身还有一个 **HEAD 漂移盲区**（§6.4），要靠开放问题 4 补。

**换句话说**：本 ADR 把「假红灯」消灭在**新建切片**上，
但**没有**让**历史切片**的判据变强 —— 那个需要信息补录（开放问题 4、5），
而信息补录要么改运行时，要么改契约，都得人拍板。

---

---

## 9. `baselineHead` 的落地（2026-12-08，开放问题 4 已定）

### 9.1 为什么记 commit 哈希，不记时间戳

§2.5.0 前提二说：基线只回答「开工前就已经脏的」，
**不**回答「HEAD 挪过之后算谁的」。修它的判据是「HEAD 挪没挪过」。

**时间戳判据**（本 ADR 落地前的做法）比的是
「基线事件的 `ts`」vs「HEAD 的提交时刻（`%cI`）」：

| HEAD 被挪到 | 提交时刻 | 时间戳判据 | 对不对 |
|---|---|---|---|
| 一条**新**提交 | 晚于基线 | 判「漂移」 | ✅ 对 |
| 一条**更早**的提交 | 早于基线 | 判「**没漂移**」 | ❌ **错** |

「挪到更早的提交」这条漏判不是小事 ——
那条提交里的改动**不属于**本片，混进来就是**假越界**
（正是本 ADR 要消灭的那类假越界）。

**哈希判据**比的是「基线拍下时 HEAD 指哪条提交」vs「HEAD 现在指哪条」：
不一样就是漂移，**两个方向都查得出**。

### 9.2 两条判据并存（强弱分明）

| 判据 | 依据 | 能查出 | 谁用 |
|---|---|---|---|
| **强** | `baselineHead`（40 位十六进制提交哈希） | HEAD 挪到**任何**别的提交 | 新切片 —— 事件里有 `baselineHead` |
| **弱** | 基线时刻 vs HEAD 提交时刻 | 只有「往后挪」 | **历史事件**（补记之前拍的基线，事件里没有这个字段） |

强弱并存的理由不是「两头都要」，而是**历史切片的基线就是没有哈希** ——
补记只对**之后**拍的基线生效。历史切片的漂移判定能力**不会变差**
（仍是原来那条时间戳判据），也不会变好。

**强判据优先**：有 `baselineHead` 就**只**走哈希判据 ——
不再叠加时间戳判据。两者的结论在「往后挪」时一致，
在「挪到更早的提交」时哈希判据更准，叠加只会让弱判据的漏判
被强判据**抵消**（那就等于没补记）。

### 9.3 「读不到」的三种情形，都判漂移

| 情形 | 判据 | 为什么 |
|---|---|---|
| 事件里没有 `baselineHead`（历史） | 走**弱**判据 | 只能这样 |
| 有 `baselineHead` 但 `git rev-parse HEAD` 读不到 | 判**漂移** | 空仓 / git 不可用 → 判据**不足**（ADR-081：拿不到证据说「未知」，不说「没有」） |
| 有 `baselineHead` 但 HEAD 哈希读出来不是 40 位 | 判**漂移** | 同上 |

「读不到」一律往**保守**方向走（判漂移 → 退弱判据）——
弱判据 = 现状 = **不会比改之前更差**（本 ADR §2.5 的底线）。

### 9.4 改动面

| 位置 | 改动 |
|---|---|
| `src/core/git/facts.ts` | 新增 `headCommitHash(repoRoot)` —— 一次 `git rev-parse HEAD`，返回 40 位十六进制；读不到返回 null |
| `src/cli/commands/runtime-guard.ts` | 拍基线时**一并**取 HEAD（与 `baselineChanged` 同一瞬间 —— 两个快照差半秒就可能自相矛盾）；写进 `reservation.acquired` 的 payload |
| `src/core/audit/attribution.ts` | `readBaselineFromEvents` 读出 `baselineHead`；`headDriftedSinceBaseline` 改成**强判据优先**（有哈希走哈希，没哈希退回时间戳） |
| `contracts/schemas/event-envelope.json` | **不用改** —— `payload` 是自由对象 |
| `src/core/events/stream.ts` | **不用改** —— 事件类型不变 |

**不变量**（C1–C9）：
- C2：`core/git/facts.ts` 只用 `node:child_process`；`core/audit/attribution.ts` 不 import `adapters/`；
- C3：新增的 `git rev-parse HEAD` 是**本地只读**调用 —— 不调模型、不触网；
- C1：`baselineHead` 落在**已有的** append 里，不新增状态文件；
- C4：事件流只追加；哈希链用**键排序**序列化（`stableStringify`）→ 加 payload 字段**不破链**。

⚠️ **写 `null` 不写 `undefined`**：`stableStringify` 会**丢弃** `undefined` 值的键
（`core/events/chain.ts` 的 `.filter(([, v]) => v !== undefined)`）——
同一逻辑内容会算出不同的 hash。读不到 HEAD 时写 `null`。

### 9.5 「精确档」的措辞也跟着变

精确档的 `reason` 里原本有一句盲区说明：
「基线**不**检测 worktree 的 HEAD 是否在基线之后被挪过」。
现在它必须**分两种情况**说：

- 有 `baselineHead` → 「漂移判定走提交哈希比对，『HEAD 挪到更早提交』这个方向也能查出」；
- 没有 → 「漂移判定退回时间戳比对，只查得出『HEAD 往后挪』这一个方向」。

不说 = 让「精确」这个词听起来比实际更可靠 ——
而「判据看起来比实际准」正是本 ADR 要消灭的那类误导。

---

## 版本追溯

| 字段 | 值 |
| --- | --- |
| 所属版本号 | v0.7.1 |
| 关联 ADR 编号 | ADR-160 |
| 提交哈希 | `ab5951c`（初版：归属判据 + 三档强度）；`5ec5f12`（开放问题 4：补记 `baselineHead`） |
| 验证方式 | [守门测试 `tests/adr-160-write-set-attribution.test.ts` **22 条全绿**（含归属优先 / 本片越界仍被拦 / 强度三档不压平 / 尺子与基线同源 / HEAD 漂移退弱档 5 条线 + **§9 的 6 条**：`baselineHead` 补记与强判据）；`npm run lint` 通过（792 文件 0 错）；`node scripts/gen-landed-registry.mjs --check` 通过（654 条路径 / 25 套件）；`node scripts/adr-trace-check.mjs` 通过；`npm test` 单元部分 4376/4376 全绿；**9 份验收套件 77 pass / 9 fail —— 与 HEAD 基线逐条相同**（那 9 条是另一会话的在途改动所致，改动前后一致，非本 ADR 引入）] |

### 实施结果（2026-12-07）

**判据等价性实测**（同一工作树上，旧判据 vs 新判据，逐套件对比）：

```
adr-134-symlink-containment        old=  8 new=  8  weak
adr-135-incomplete-changeset       old=  8 new=  8  weak
adr-136-checkable-path-shape       old=  8 new=  8  weak
adr-139-resume-guard-reinstall     old=  8 new=  8  weak
v2-adr-trace                       old=  8 new=  8  weak
v2-tag-namespace                   old=  8 new=  8  weak
v3-cicd-compat                     old=  8 new=  8  weak
v4-tag-namespace-adr110            old=  8 new=  8  weak

合计：旧判据 64 条，新判据 64 条
```

**验收套件对比**（把 9 份文件换回 HEAD 版本再跑）：

| | 测试数 | pass | fail |
| --- | --- | --- | --- |
| HEAD 基线 | 86 | 77 | 9 |
| 本 ADR 落地后 | 86 | 77 | 9 |

**逐条相同** —— 那 9 条红灯是另一会话在途改动（ADR-159 那片）导致的，
**改动前后一致**，不是本 ADR 引入的。

**这正是本 ADR 想要的形状**：
判据换了实现（从「位置」到「归属」），**结论不变** ——
历史切片的判据强度被如实标成 `weak`，而**没有**被悄悄放松或悄悄收紧。

**新建切片**才会拿到 `exact` 档 —— 那才是本 ADR 消灭「假红灯」的地方。

### 实施结果（2026-12-08：开放问题 4 —— `baselineHead` 补记）

**落地了什么**：

| 位置 | 改动 |
| --- | --- |
| `src/core/git/facts.ts` | 新增 `headCommitHash(repoRoot)` —— `git rev-parse HEAD`，40 位十六进制 |
| `src/cli/commands/runtime-guard.ts` | 拍基线时一并取 HEAD，写进 `reservation.acquired` 的 payload |
| `src/core/audit/attribution.ts` | 读出 `baselineHead`；漂移判定改成**强判据优先**（哈希 → 时间戳） |

**守门测试**：`tests/adr-160-write-set-attribution.test.ts` 22 条全绿
（原 16 条 + 新 6 条）：

- HEAD 被挪到一条**更早**的提交 → 哈希判据能查出（时间戳判据查不出）；
- `baselineHead` 与当前 HEAD 一致 → 保持精确档；
- 哈希判据**优先于**时间戳判据（不叠加 —— 叠加等于补记白做）；
- 精确档的措辞**分两种情况**说盲区（有/无基线 HEAD 是**两句话**）；
- 事件里没有 `baselineHead`（历史事件）→ 退回时间戳判据，**档位不因补记而变差**；
- `readBaselineFromEvents` 只认 40 位十六进制。

**契约**：`contracts/schemas/event-envelope.json` **不用改** ——
`payload` 是自由对象；事件**类型**不变 → `src/core/events/stream.ts` 不用改；
哈希链用键排序序列化 → 加 payload 字段**不破链**。

**不变量**：C2（`core/` 只用 Node 内置、不 import `adapters/`）、
C3（`git rev-parse HEAD` 是本地只读，不调模型不触网）、
C1（落在已有的 append 里，不新增状态文件）、C4（事件只追加）。

