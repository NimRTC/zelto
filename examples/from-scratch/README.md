# 从零示例项目

- 版本：0.8.0（v4）
- 适用范围：已构建 zelto 的仓库根目录；Node.js >= 22

这是一个最小可执行载体，演示陌生项目从 `init` 到显式 `merge` 的完整路径，无需真实 agent 也能跑通前半段的确定性命令。

## 前置条件

- Node.js >= 22
- 已在仓库根目录执行 `pnpm install && pnpm build`，得到 `dist/cli/index.js`
- 无需任何 API 密钥（用到真实 agent 的 `run` 步骤需要执行器与密钥，见下方说明）

## 本地验证（不调用 agent）

```bash
node examples/from-scratch/src/greet.mjs
node --test examples/from-scratch/test/greet.test.mjs
```

期望输出包含 `hello, zelto`。测试全部通过即说明示例代码本身可用。

## 完整流程走查

在临时空目录里按顺序执行（把 `<zelto>` 换成仓库根目录的 `dist/cli/index.js` 绝对路径，或已全局链接的 `zelto`）：

```bash
mkdir demo && cd demo && git init
node <zelto>/dist/cli/index.js init
node <zelto>/dist/cli/index.js create hello-slice --title "add greeting output" --writes "src/greeting.txt"
```

随后补齐 `specs/slices/hello-slice.md` 的范围与验收标准，并按提示处理门禁①报出的路径问题：

```bash
node <zelto>/dist/cli/index.js check hello-slice
node <zelto>/dist/cli/index.js freeze hello-slice
node <zelto>/dist/cli/index.js run hello-slice
node <zelto>/dist/cli/index.js gate hello-slice
node <zelto>/dist/cli/index.js sign hello-slice --approve
node <zelto>/dist/cli/index.js merge hello-slice
```

注意纪律（与主文档一致）：

- `sign --approve` 只改状态，不合并；合并必须显式执行 `merge`。
- 门禁①失败（例如写集不在策略允许内）时先修规格/策略，不要绕过判定。
- `run` 需要可用的执行器（默认 `claude-agent`）；没有执行器时可用 `--dry-run` 先看一遍计划：`zelto run hello-slice --dry-run`。

也可直接运行附带的走查脚本，它在系统临时目录里真实执行 `init → create` 并打印后续命令（不跑真实 agent）：

```bash
node examples/from-scratch/run-through.mjs
```
