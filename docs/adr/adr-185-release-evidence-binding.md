# ADR-185：发布证据绑定 —— 把「门禁跑过」绑到 commit 与输出上

- 状态：提案
- 日期：2026-12-17
- 相关：ADR-085（发布状态的真源是 `release-status.json`，不是 `package.json` 的 `private`）、
  ADR-082（写完必须能核对）、ADR-047 §6（批量治理动作默认预览，`--apply` 才落盘）

## 背景

`scripts/build.mjs --release` 已经把四段发布门禁串起来（tag 命名空间、
版本一致性、ADR 追溯、验收测试），任何一段失败即中止。但**门禁的结论只停在终端输出里**：

- `release-status.json` 的 `published` / `publishedAt` / `npmVersion` 都是人工写的
  （`tools/release/release-ops.mjs backfill` 直接赋值）；
- 于是「门禁跑过了」只是一句话。事后无法回答两个问题：
  **它跑的是哪个树？那份结论有没有被改过？**

一次外部评审提出了「把发布证据与代码版本绑定」的优化项。核实后：前半（已有发布门禁）
属实，缺的正是这一层绑定。

## 决策

在 `release-status.json` 里增加 `evidence` 字段，由新命令
`zelto release-evidence` 生成。分三层，按成本递增、可分别采用：

1. **`commit` / `tree`**（总是记录）—— `git rev-parse HEAD` 与 `HEAD^{tree}`。
   解决「跑的是哪个树」。同时记录 `clean`：工作树脏时**明说**证据描述的是
   「commit + 未提交改动」，不给人一个它并不具备的保证。
2. **`digest` / `stages`**（跑门禁时记录）—— 各段退出码与输出的 sha256。
   总摘要由各段摘要按 `key` 排序后算出，所以与收集顺序无关；
   摘要里**包含退出码**，所以「命令失败了但输出一样」也能区分。
3. **`artifact`**（`--artifacts` 时记录）—— `dist/` 的清单哈希，
   格式与 `sha256sum` 清单一致（`<hash>  <path>`），人可直接拿去核对。

写入遵循既有纪律：**默认预览，`--apply` 才落盘**；任一段失败则**拒绝写入**。

## 理由

- **绑在 `release-status.json` 上**：它已经是发布状态的真源（ADR-085），
  而且是受版本控制的文件 —— 证据会随 commit 一起可追溯，不引入第二个真源。
- **摘要用「排序 + 定长字段」**：否则同一组结果在不同机器/不同收集顺序下得到不同
  哈希，那个哈希就没有可比性。
- **产物清单沿用 `sha256sum` 形状**：核对不依赖 zelto 在场。

## 局限（必须写清，不许含糊）

这三层证明的是**一致性**，不是**不可伪造**：证据与清单同在本机可写，
一个能改清单的进程也能同时改证据。真正的不可伪造要靠 CI 在干净环境里
重跑并签名。本 ADR 只解决「可核对」，不声称解决「可信」。

## 后果

- `release-status.json` 多一个 `evidence` 字段：现有读者（`tests/package-availability.test.ts`、
  `tests/v4-release-readiness.test.ts`、`tools/release/release-ops.mjs`）只读已知字段，
  新增字段不影响它们。
- `scripts/**` 与 `tools/release/**` 在保护域内，所以本次没有改它们：
  门禁的串联逻辑保持不变，证据是**另起一条**命令收集的。
  若将来要让 `build.mjs --release` 自动写入证据，需要人改保护域文件。
- 产物哈希的前提是**构建确定性**。不确认这一点之前，`artifact` 只作为可选的
  诊断信息，不参与任何判定。
