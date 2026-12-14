# ADR-166 · tag 名要在**创建的地方**校验，而不是只在发布闸门上

**状态**：**已实施**（2026-12-09）
**日期**：2026-12-09
**决策人**：人（「先继续开发 0.7.x，不要急着升 minor」）
**相关**：ADR-110（版本 tag 命名空间按计划寻址）、ADR-078（`version.tag` 的钉子语义）、
ADR-113（触发 tag == 实际发布版本）、ADR-156（判不了 ≠ 判为安全）、
`scripts/tag-namespace.mjs`、`scripts/version-check.mjs`、
C3（判定确定性）、C4（append-only 事件流）

---

## 1. 病灶：工具能造出一条它自己门禁会拒绝的 tag

ADR-110 把版本 tag 的命名规则钉成 `plan-<planId>/v<n>`，其中 `planId` 必须是
`plan-` 前缀 + **13 位数字**，并写了 `scripts/tag-namespace.mjs` 守它：

```js
const NAMESPACE_TAG = /^plan-(\d{13})\/v(\d+)$/;
```

这条规则**只在两个地方被执行**：发布闸门（`build.mjs --release` →
`tag-namespace.mjs`，读**全量** `git tag`）和发布流水线。而
`zelto version ship` —— **真正创建 tag 的那个命令** —— 从不校验。

### 实测复现（2026-12-09，主干 `b3f5211`）

仓库里有两个计划 id 不满足 13 位数字规则：

```
plan-prj-1792663328329     ← 基线版本计划
plan-prj-1792663540620     ← 基线版本计划
```

而派生函数只做字符串拼接，不判断结果合不合法：

```
planVersionTagName('plan-prj-1792663328329', 'v1')
  → 'plan-prj-1792663328329/v1'

node scripts/tag-namespace.mjs plan-prj-1792663328329/v1
  → [非法命名] ... 退出码 1
```

**于是 `zelto version ship` 能为这种计划打出一个 tag，而下一次
`build.mjs --release` 会因为这条 tag 自锁。** 这正是 ADR-110 缺陷一的形状
（「升版当天所有历史 tag 全部变非法，发布闸门自锁」），只是换了一个入口：
这次不是 semver 漂移，而是**计划 id 形态**。

### 第二条路：`version.tag`

`version.tag` 是**人显式钉的锚点**（ADR-078），优先于派生值。所以钉一个
`plan-0.7.1/v3` 进计划，ship 就照打 —— 那是 ADR-110 明确取代的旧形态。

实测仓库里就有一个：`plan-1795507341754` 的 v3 记录着

```json
"tag": "plan-0.7.1/v3"
```

而 git 里真实的 tag 是 `plan-1795507341754/v3`（`plan-0.7.1/v3`
已被 ADR-110 的迁移台账改名，当前**不存在**）。这条记录是迁移时漏掉的残留。

### 为什么这比「发布时才报错」更坏

发布时间点是**最晚的那个**，那时：

1. 错误已经写进 git（tag 是不可变的）；
2. 报错的是**发布闸门**，它的输出是「有非法 tag」，说不清「谁、什么时候、
   为什么打的名字」；
3. 一条历史脏 tag 会让**之后每一次**发布都失败 —— 闸门读全量 `git tag`。

**在源头拦，错误就出现在「谁想打什么名字」这一刻，人和上下文都还在。**

---

## 2. 决策

### 决策一：把命名规则下沉成 `core/` 的一个纯函数

新增 `core/version/branch.ts` 的：

```ts
export function checkVersionTagName(tag: string): VersionTagCheck
```

返回值与既有的 `checkVersionLabel` 同形状（`valid` + `reason`），
理由也相同：**报错要说清「哪里不对」**，不能只说「不合法」。

判据两条，与 `tag-namespace.mjs` **逐字对齐**：

| 形态 | 正则 | 含义 |
|---|---|---|
| 发布锚点 | `^v\d+\.\d+\.\d+$` | 发到 npm 的那一版 |
| 版本锚点 | `^plan-(\d{13})/v(\d+)$` | 某个计划的某版做完时的产物汇聚点 |

其余一律非法，并按**修法不同**分成两句话：

- 是 `plan-*` 形态但 planId 不合规 → 说「计划 id 不是 13 位数字」，
  并指出「要么显式钉一个合法名字，要么改用 `plan-${Date.now()}` 形态」
- 完全不是这两个形态 → 说「裸 tag 与旧形态都由 ADR-110 取代」

**判不出来按不合法处理**（fail closed）—— 与 ADR-156 同一条纪律：
放行一个说不清的名字，等于把「门锁坏了」说成「门不用锁」。

### 决策二：在**两个创建点**校验，而不是在读取点

| 位置 | 为什么必须在这 |
|---|---|
| `zelto version ship` | 它是**创建 tag 的地方**。校验放在 dry-run 之前，于是 `--dry-run` 也能诚实地报告「这次会打什么名字、合不合法」 |
| `zelto plan patch --tag` | 它是 `version.tag` 的**唯一写入口**（ADR-078 的钉子语义）。钉进去之后 ship 会照打，所以必须在这里拦 |

`--no-tag` 时**不校验** —— 人明说这次不打 tag，名字是否合规不影响任何事实
（C3：判定只针对**会发生**的动作）。

### 决策三：`version ship` 内部只算一次 tag 名

原来 dry-run 段和实际执行段**各算一遍** `version.tag ?? planVersionTagName(...)`。
这是「同一个问题有两处判定」——一处改了另一处没改，就回到本次的病灶。

改为：解析出版本之后立刻算出 `plannedTag` 并校验，两段都复用它。
`--no-tag` 时 `plannedTag` 为 null，但 `tag` 仍然算出来 ——
后面判「这一版**有没有** tag」要用它（D-73），那是 git 事实，不是本次动作。

### 决策四：`tag-namespace.mjs` 保留自己那份正则，但用测试钉死等价

脚本要能**独立运行**（发布流水线里 `node scripts/tag-namespace.mjs`，
不保证 `dist/` 存在），所以它不能 import `core/`。

两份正则因此**必然**存在。应对方式不是「想办法只留一份」，
而是**用一组正反例把「脚本接受 ⟺ 内核接受」钉死**：
任一处放宽而另一处没放宽，测试立刻红。

这与 ADR-144「单一真源 + 守卫测试」同一手法 ——
真源只能有一个，但**派生出来的判定**要靠测试保证不漂。

---

## 3. 影响

### 对用户可见的行为变化

`zelto version ship` 现在会在**动手前**拒绝非法 tag 名：

```
{"error":{"code":"INVALID_TAG_NAME","message":"tag \"plan-prj-…/v1\" 的计划 id \"prj-…\" 不是 13 位数字 …"}}
```

这是**有意的破坏性变化**：之前能 ship 成功的场景（计划 id 不是 13 位数字、
或钉了裸 tag），现在会被拦下。修法写在错误信息里。

### 已存在的脏数据不会被自动改写

`plan-1795507341754` v3 那条 `plan-0.7.1/v3` 是**历史残留**。
本次**不改它**，理由与 ADR-162 同一条：改写状态文件而不留人看过的痕迹，
就是追溯链上的谎言。它该由人做一次 `zelto plan patch --tag` 修正，
那条路径会写 `draft.revised` 事件。

> **注意**：这条记录目前**不影响**任何判定 —— 该版本的 `status` 是
> `delivered`，`merge-candidates.ts` 对它直接返回 `ref: 'HEAD'`，
> 不读这个 tag。但它会误导人（「这一版的锚点是 plan-0.7.1/v3」是假的），
> 且一旦有人把它当参照就会出事。**留作待人工修正的已知项。**

### 不变量

- **C2/C6 不破** —— 新函数在 `core/` 内，只用 Node 内置
- **C3 不破** —— 纯字符串判定，不调模型、不触网
- **C4 不破** —— 两个校验点都在**写盘之前**返回，被拒绝的名字不产生任何状态
  （「没发生就不记」）
- **C1 不破** —— 不新增任何状态载体

---

## 4. 验收标准

1. `checkVersionTagName` 对四种形态判定正确：
   `plan-<13 位数字>/v<n>` ✅、`v<major.minor.patch>` ✅、
   `plan-<非 13 位>/v<n>` ❌、裸 `v1` ❌
2. **等价性**：`checkVersionTagName(t).valid === (tag-namespace.mjs 接受 t)`，
   用一组正反例逐条对照（含 `plan-0.7.1/v3`、`vx`、`plan-prj-…/v1`）
3. `zelto version ship` 在 tag 名非法时**非零退出**，且
   - 错误码是 `INVALID_TAG_NAME`
   - 错误信息里说明了**来源**（显式钉 vs 派生）与**修法**
   - `--dry-run` 也走同一条校验（不因为「只是预演」就放行一个坏名字）
4. `zelto plan patch --tag <非法名>` **非零退出**，且**不写盘**
5. `--no-tag` 时不校验名字（人明说不打 tag）
6. 合法的 plan id 与合法的显式钉名**行为不变**（D-73 那组用例全绿）

---

## 5. 版本追溯

| 项 | 值 |
|---|---|
| 所属版本号 | v0.7.2 |
| 关联 ADR 编号 | ADR-110 / ADR-078 / ADR-156 |
| 提交哈希 | （实施提交，见 `git log --grep ADR-166`） |
| 验证方式 | [见下方「验证记录」] |

### 验证记录

（实施后回填：`tests/adr-166-tag-name-validated-at-creation.test.ts` 用例数、
等价性对照条数、全量 `npm test` 结果、`pnpm lint` 结果。）
