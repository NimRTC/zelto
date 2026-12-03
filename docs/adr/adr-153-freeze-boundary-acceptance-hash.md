# ADR-153：冻结边界纳入验收测试内容摘要

**状态**：**已采纳**（2026-12-02）—— 决策 1 一次性迁移、决策 2 大文件弱摘要、决策 3 空目录等同未设置
**日期**：2026-12-02
**相关**：ADR-092（`boundaryHash` 覆盖 writes + gateCommands）、ADR-032（门禁与验收）、
README:25（"editing the test" 的承诺）、C1（状态只在文件里）、C3（判定确定性）、
C5（保护域与锚点外部化）

---

## 1. 问题

`README.md:25` 向读者承诺：冻结之后 **editing the test** 会被发现。
但实现层面：

- `computeBoundaryHash()`（`src/core/lifecycle/freeze.ts:387`）只覆盖
  `writes` + `spec.gateCommands`；
- `tests/acceptance/**` 既不在 `frozenHash` 覆盖范围，也不在保护域
  （`src/core/policy/engine.ts:18` 的 `PROTECTED_PATTERNS`）；
- 结果：切片冻结后，人可以直接改验收测试文件（放宽断言、删用例），
  再跑 gate —— 门禁验的是「改过的验收标准」，绿了也无人察觉。

这是**可追溯链上的断口**：验收标准本身没被钉住，
"agent 的每一行代码都能追溯到一条人批准的规格" 就成了空话 ——
验收标准被事后修改，等于人没批准过的东西也进了判定。

## 2. 为什么不能只靠保护域

把 `tests/acceptance/**` 加进保护域（ADR-154 的方案）能挡住 agent 写，
但挡不住人用编辑器直接改（保护域只对 agent 生效，D-24）。
`README.md:25` 的承诺面向的是"改了会被发现"，不只是"agent 改不了"。
所以**哈希钉住是必要的**：它让任何来源的修改都留下漂移证据。

## 3. 方案

### 3.1 扩展 `computeBoundaryHash` 的输入

在现有 `writes` + `gateCommands` 之外，增加：
`acceptance.dir` 指向目录下所有文件的**内容哈希**（不含文件系统元数据）。

规范化口径（确定性）：
- 递归收集 `acceptance.dir` 下所有文件（跟随符号链接？**不跟随** —— 与 ADR-134 同口径）；
- 路径统一正斜杠 + 排序；
- 每项 `<相对路径>\0<sha256(内容)>`，逐项排序后拼接；
- 目录不存在 / 为空 → 空摘要（与"未设置"区分？**同 ADR-092 的空 gateCommands 口径**：视为空）。

哈希仍用 `hashContent()`（`sha256:` 前缀，与 `frozenHash` 同格式）。

### 3.2 兼容性

这是**契约变更**：`boundaryHash` 算法改变后，所有已有切片的
`spec.boundaryHash` 都与新算法算出的不一致。

处理：
- 旧切片（`boundaryHash` 按旧算法生成）读时标记 `schemaVersion: 1`，
  校验时按旧算法算；新切片用新算法；
- 或者：一次性迁移脚本，重算所有已 freeze 切片的 `boundaryHash`，
  并写一条 `boundary.rehashed` 事件（人可审计）。

**决策（2026-12-02）**：采纳一次性迁移（`scripts/migrate-adr153-boundary.mjs`）。
理由：双算法并存是 C3 判定分叉的温床；一次性迁移 + `boundary.rehashed` 事件留痕
更符合 C1/C4。迁移是幂等的（摘要一致时跳过，不重复写事件）。

大文件（>10MB）用弱摘要（路径 + 大小 + mtime），全量哈希仅用于小文件（决策 2）。

### 3.3 校验点

- `zelto check`：现有 `frozenHash` 比对旁边加 `boundaryHash` 比对（与 gate 同口径）；
- `zelto gate`：已在 ADR-086/092 补丁里加了 `checkFrozenBaseline()`，
  扩一句"验收文件内容漂移"即可；
- `zelto freeze`：冻结时把验收文件内容一起算进去。

## 4. 代价与风险

- 迁移脚本要跑在所有版本分支上（多版本并行 ADR-056）；
- 验收目录下若有大文件（截图/视频），哈希计算变慢；
  建议对 > 10MB 的文件只记路径 + 大小 + mtime（弱摘要，需明确写进 ADR）。
  —— **该建议已被 ADR-156 决策 1 取代**：弱摘要可被 `touch -r` + 等长替换骗过，
  且 checkout/复制会改 mtime 造成假漂移。现在一律用**内容哈希**，
  大文件走**分块读取**（1MB 一块）以控制内存占用。
- 既有 `spec.boundaryHash` 被改 → 需重冻 → 影响已签字切片的追溯链。
  —— ADR-156 的分块哈希与整文件哈希**算出同一个 sha256**，
  所以该迁移影响**不因分块而增加**。

## 5. 决策记录（2026-12-02）

1. **一次性迁移**：接受。`scripts/migrate-adr153-boundary.mjs` 重算所有已 freeze 切片的
   `boundaryHash`，并写 `boundary.rehashed` 事件留痕（幂等，可 `--dry-run` 预演）。
2. **大文件弱摘要**：>10MB 的文件只记 `weak:<size>:<mtime>`，不做全量哈希。
   —— **已被 ADR-156 决策 1 取代**（弱摘要可伪造且会产生假漂移）。
3. **空目录等同未设置**：目录不存在 / 为空 / 未登记 → 都视为空摘要。

三项均已落地；README:25 的承诺由此获得实现支撑。
