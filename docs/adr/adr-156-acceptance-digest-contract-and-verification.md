# ADR-156：验收摘要改强摘要、契约同步、仓库根统一、lint 扫描范围补全

**状态**：**已实施**（2026-12-03）—— 决策 1 大文件改分块哈希、决策 2 契约同步并删死字段、决策 3 仓库根统一上溯 `.git`、决策 4 lint 扫描范围补全、决策 5 端到端用例按环境 skip
**日期**：2026-12-03
**相关**：ADR-092（`boundaryHash` 覆盖写集 + 门禁命令）、ADR-153（冻结边界纳入验收摘要）、
ADR-155（路径匹配大小写语义收敛）、C1（状态只在文件里）、C3（判定确定性）、
`contracts/schemas/slice.json` / `slice-v2.json`

---

## 1. 问题

本 ADR 收口四项彼此独立但同源的缺陷：**判定依赖了不该依赖的东西**。

### 1.1 大文件验收摘要用 `size + mtime` 弱摘要（可伪造，也可假漂移）

`src/core/lifecycle/freeze.ts` 的 `collectAcceptanceEntries` 对 >10MB 的文件
只记 `weak:<size>:<mtime>`。

后果有两个方向：

- **可伪造**：`touch -r` 保持 mtime 不变，配合等长内容替换 →
  弱摘要**完全不变** → 冻结校验形同虚设。
  （实测：改 1 个字节、size 不变、mtime 不变 → 弱摘要逐字相同。）
- **假漂移**：checkout / 复制 / 归档解包都会改 mtime →
  内容没动但摘要变了 → 门禁报漂移。

弱摘要是「用可伪造的量冒充内容」的典型：它守的不是内容，是元数据。

**现状**：本仓 `tests/acceptance/**` 下**没有**超过 1MB 的文件，
所以这条路径在实践中从未被触发 —— 但它是一颗定时炸弹：
任何项目往验收目录放一张截图或一段录屏，就会踩到。

### 1.2 契约与实现不同步

`contracts/schemas/slice.json` 与 `slice-v2.json` 里：

- `spec.boundaryHash` 的 `description` 仍写「冻结时 writes + spec.gateCommands
  的规范化摘要（ADR-092）」—— ADR-153 之后已包含 `acceptance.dir` 的内容摘要；
- `acceptance.frozenHash` 字段**全仓库无任何读取者** —— 是死字段。

死字段的危害不是「多占了几个字节」，而是**它看起来像个有意义的契约**：
读 schema 的人会以为「验收目录有独立的冻结哈希」，从而误以为
「验收内容」有第二道防线。实际上没有。

### 1.3 `repoRoot` 默认取 `process.cwd()` → 假漂移

`computeBoundaryHash(slice, repoRoot = process.cwd())`，而
`drift.ts:57`、`slice-detail.ts:75`、`core-slice.ts:1148/1326/1392/2727`、
`baseline.ts:281`、`panoramic-project.ts:549`、`ai-pipeline.ts:1906`
全都直接传 `process.cwd()`。

在仓库**子目录**里执行 CLI 时，相对的 `acceptance.dir` 解析不到 →
摘要变成空 → 与冻结时的值不符 → **报假漂移**。

（实测：同一切片，repoRoot 取仓库根 = `a009ff4d…`，取子目录 cwd = `a38f97be…`。）

注意 `gate.ts:87` 用的是 `ctx.repoRoot`（对的）—— 所以**门禁不报、drift 报**，
两个出口对同一件事给出不同结论。这正是「判定必须确定性」（C3）要消除的。

### 1.4 验证链缺口

**(a) lint 只扫 `src/`**：`package.json` 的 `lint` 脚本是 `biome check src/`。
`tests/` 与 `scripts/` 不在扫描范围 —— 而 CI（`.github/workflows/ci.yml`）
跑的就是 `pnpm lint`。

实测 `tests/` + `scripts/` 的存量：

| 类别 | 数量 |
|---|---|
| `format` | 343 |
| `assist/source/organizeImports` | 331 |
| `lint/complexity/useLiteralKeys` | 182 |
| `lint/style/noNonNullAssertion` | 118 |
| `lint/correctness/noUnusedImports` | 71 |
| `lint/style/useTemplate` | 53 |
| `lint/suspicious/noExplicitAny` | 48 |
| …其余 | 约 150 |
| **合计** | **约 1100** |

其中 **`lint/correctness/noUnusedImports`（71）与
`lint/correctness/noUnusedVariables`（37）是真正的 bug 面** ——
它们意味着有导入或变量声明了却没用，而 `src/` 里这类问题会被 lint 拦住。
测试文件里的未用导入，可能是**改了断言却忘了改 import**（断言实际没生效）。

**(b) 端到端用例依赖运行环境**：`tests/web-dialable-addresses.test.ts:279`
硬性要求 CLI 输出「手机上打开」，但容器里只有 `169.254.x` 链路本地地址
（按设计被排除 —— 手机拨不通没有网关的地址）。
CLI 行为**正确**，测试却无条件失败。

## 2. 方案

### 2.1 大文件改分块哈希（决策 1）

**取消弱摘要**。所有文件一律算**内容哈希**；大文件用**分块读取**避免
一次性把内容读进内存：

```
sha256( 分块串联 )  —— 每块 1MB，逐块喂进 hash 流
```

`hashContent` 只接受字符串；大文件需要**流式**版本（`createHash` +
`readSync` 分块喂入）。这保持 `core/` 零第三方依赖（只用 Node 内置 `crypto`/`fs`）。

**为什么不再需要弱摘要**：ADR-153 §4 的顾虑是「验收目录下若有大文件
（截图/视频），哈希计算变慢」。分块哈希解决的是**内存**问题，不是**速度**问题 ——
但实际上：

- 本仓验收目录最大文件 < 1MB，耗时可忽略；
- 验收目录天然是「小文件集合」（测试脚本），大文件是**异常**而非常态；
- 即使真有 100MB 文件，sha256 约 0.3s —— 冻结时算一次、门禁时算一次，
  完全可以接受。

**取舍**：宁可冻结/门禁慢几百毫秒，也不要一个可伪造的摘要。
这是 C4/C5 的取向：**追溯链宁可重，不能松**。

**副作用（决策 4 引出）**：lint 范围扩到 `tests/` 后，全仓 390+ 个文件
被 Biome 重排（import 排序 + 换行）—— 这些改动**出现在共享工作树的
`git status` 里**，而 9 份历史验收套件的「本片不越界」判据会把它们
误判成「越界」。

处置：按 ADR-144 的纪律把这些路径**显式登记**进单一真源
（`tests/acceptance/landed-registry.json`，脚本 `scripts/register-adr156-paths.mjs`）。
**不登记**的话，红灯就分不清是「真越界」还是「并发改动」——
而登记表正是让人能查「这条路径是谁落的」的地方。

### 2.2 契约同步 + 删死字段（决策 2）

- `spec.boundaryHash` 的 `description` 更新为 ADR-153 后的真实口径
  （writes + gateCommands + `acceptance.dir` 内容摘要）；
- **删除** `acceptance.frozenHash`（两个 schema 都删）。

**删字段的兼容性**：`SliceAcceptance` 类型里的 `frozenHash: string | null`
一并删掉。已有切片 JSON 里若有该字段 —— 读时忽略即可
（JSON Schema 默认**允许**未声明的额外属性，且该字段本来就没人读）。
但**写入时不再产出**。

`store.create()` 与约 70 处测试夹具里的 `frozenHash: null` 一并删掉。

> 保留理由（评估后否决）：留着它「万一以后要用」——
> 但一个没人读、没人写、描述还是错的字段，留着只会**持续误导**。
> 真要独立的验收哈希，应当**新加一个语义明确的字段**，而不是复活一个含混的。

### 2.3 仓库根统一：上溯 `.git`（决策 3）

新增 `core/project/repo-root.ts`：

```typescript
export function resolveRepoRoot(startDir?: string): string
```

从给定目录**向上找**含 `.git` 的祖先目录；找不到就退回 `process.cwd()`。

**为什么是上溯而不是「要求人在根目录跑」**：CLI 命令的 cwd 是**人的习惯**，
不是契约。把「人必须在哪个目录敲命令」变成正确性前提，是把工具的易用性
换成一条隐形规则。

**谁用它**：
- `drift.ts` / `slice-detail.ts` / `core-slice.ts` / `baseline.ts` /
  `panoramic-project.ts` / `ai-pipeline.ts` 里所有
  `computeBoundaryHash(slice, process.cwd())` → 改用 `resolveRepoRoot()`；
- `computeBoundaryHash` 的 `repoRoot` **默认值**从 `process.cwd()`
  改成 `resolveRepoRoot()` —— 让「忘了传」也不至于算错。

**注意**：`.zelto/slices` 等状态路径仍按 cwd 相对（现状不变）——
那属于**另一件事**（CLI 本来就假设在仓库里跑）。本次只修**摘要计算**这一处，
因为它是唯一会因 cwd 不同而**得出不同结论**的地方。

### 2.4 lint 扫描范围补全（决策 4）

`package.json`：`"lint": "biome check src/ tests/ scripts/"`。

**先清存量再扩范围** —— 否则 CI 直接红。清理策略：

1. **能自动修的**（`format` / `organizeImports` / `useTemplate` /
   `useLiteralKeys` / `noUnusedImports` / `noUnusedVariables` /
   `useOptionalChain`）→ `biome check --write`。
2. **不能自动修、且确实是问题的**（`noNonNullAssertion` 118 处、
   `noExplicitAny` 48 处）→ 逐个改。这些是真问题：
   `noNonNullAssertion` 会掩盖「真的可能是 undefined」，
   `noExplicitAny` 在测试里意味着断言类型失守。
3. **`noNonNullAssertion` 在测试里的处置**：本仓测试大量用 `!` 断言
   「这里一定不是 null」。**这个用法是对的**（测试断言就该 fail fast），
   但 biome 仍会报。

   处置：**对 `tests/` 关闭 `noNonNullAssertion` 规则**，
   在 `biome.json` 里用 `overrides` 分目录配置 —— 而不是逐个加 `!` 之外的绕行。

   > 这不是「为绕过 lint 而关 lint」：`noNonNullAssertion` 在**生产代码**里
   > 是要禁止的（非空断言会把 `undefined` 变成运行时空指针），
   > 在**测试断言**里是**惯用法**（断言失败就该立刻炸，而不是继续跑）。
   > 同一条规则在两个语境下的正确取值不同，就该分语境配置。

4. `noExplicitAny`（48 处）→ 改用 `unknown` 或具体类型；改不动的用
   `// biome-ignore` 并注明理由。

**JSON 格式化口径**：`biome.json` 扩到 `tests/` 后，
`tests/acceptance/landed-registry.json` 也进了扫描范围 ——
而 Biome 默认会把短数组**折成一行**（`"owners": ["ADR-144"]`），
与生成器 `JSON.stringify(..., null, 2)` 的输出**不一致**：
每次生成登记表都会让 lint 变红。

处置：在 `biome.json` 里给 JSON 格式化器设 `"expand": "always"` ——
与 `JSON.stringify(_, null, 2)` 的口径对齐。
（根因是**生成器与格式化器各说各话**；对齐口径，而不是让某一方将就。）

**结果**：`pnpm lint` 覆盖全部手写代码；CI 拦住「改了断言忘了改 import」
这类**静默失效**。

### 2.5 端到端用例按环境 skip（决策 5）

`tests/web-dialable-addresses.test.ts` 的端到端那条：
先探测本机是否有**可对外**的网卡地址（复用 `listDialableAddresses()`），
没有就 `t.skip()` 并说明原因。

**为什么不是「让 CLI 总是打印这句话」**：CLI 的行为是**对的** ——
没有可对外网卡时打印「本机没有可对外的网卡地址 —— 手机暂时连不上」
（`web.ts:285`）比打印一个拨不通的地址**更有用**。
为了迁就测试而改 CLI，是把测试的便利放在真相前面。

## 3. 影响

| 项 | 影响 |
|---|---|
| C3 | 改善 —— 摘要不再依赖 mtime（可被外部改变的环境量）。 |
| C4 | 不变 —— 事件流仍 append-only。 |
| 契约 | `acceptance.frozenHash` 移除（写时不再产出；读时忽略残留字段）。 |
| 已有切片 | `boundaryHash` **算法不变**（分块哈希算出的仍是同一个 sha256），**无需重冻**。 |
| CI | `pnpm lint` 覆盖 `src/` + `tests/` + `scripts/`。 |
| 运行速度 | 冻结/门禁在大文件场景下略慢（本仓无影响）。 |

> **重要**：分块哈希与整文件哈希算出的 sha256 **完全相同** ——
> 分块只是**读取方式**不同，不是摘要算法不同。所以**已有切片的
> `boundaryHash` 不需要迁移**，不会有漂移。

## 4. 决策（已实施）

1. **取消 `weak:size:mtime` 弱摘要** —— 大文件改**分块 sha256**
   （1MB 分块，流式喂入），所有文件一律内容哈希。
2. **契约同步** —— `slice.json` / `slice-v2.json` 的 `boundaryHash`
   描述更新为 ADR-153 后的真实口径；**删除 `acceptance.frozenHash`**
   （含 `SliceAcceptance` 类型与全部夹具）。
3. **仓库根统一** —— 新增 `core/project/repo-root.ts` 的
   `resolveRepoRoot()`（上溯 `.git`）；所有 `computeBoundaryHash` 调用点
   改用它；`computeBoundaryHash` 的默认 `repoRoot` 也改为它。
4. **lint 范围补全** —— `lint` 脚本扩到 `src/ tests/ scripts/`；
   先清存量（自动修 + 逐个改 + 按语境 `overrides`）；CI 随之覆盖。
5. **端到端用例按环境 skip** —— 无可对外网卡时 skip 并说明原因。
6. **在途改动面显式登记** —— lint 扩范围带来的全仓格式化路径按 ADR-144
   登记进 `landed-registry.json`（脚本 `scripts/register-adr156-paths.mjs`），
   让 9 份「不越界」判据区分「真越界」与「并发改动」。

## 5. 实施验证

- **弱摘要已消失**：`grep weak: src/` 无命中；大文件改走分块哈希。
- **分块哈希 == 整文件哈希**：同一文件两种方式算出的 sha256 相同
  （⇒ 已有切片无需重冻）。
- **契约**：`acceptance.frozenHash` 全仓库无残留；schema 描述与实现一致。
- **仓库根**：同一切片在仓库根与子目录下算出的 `boundaryHash` **相同**。
- **lint**：`pnpm lint` 覆盖三个目录且零错误；CI 仍跑 `pnpm lint`。
- **端到端**：无可对外网卡时该用例 skip（不失败）。
- **登记表**：`node scripts/gen-landed-registry.mjs --check` 通过；
  9 份「不越界」判据全绿。
- `npm run build` + `npm test`（含验收）全绿；biome 全绿。
