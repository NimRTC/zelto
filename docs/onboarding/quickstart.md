# 快速开始（发布后视角）

- 版本：0.8.0
- 适用范围：npm 正式发布包使用者；未发布前请用源码安装（见仓库 README 状态说明）

## 安装

```bash
npm install -g zelto
zelto --version
```

发布状态的真源是仓库根目录的 `release-status.json`（`published` / `npmVersion`）；在它显示已发布之前，`npm install -g zelto` 装到的是上一个已发布版本，请以该文件为准，不要凭 README 的措辞猜测。

## 初始化新项目

```bash
mkdir my-project && cd my-project && git init
zelto init
```

`init` 会生成 `.zelto/` 状态目录、`.zelto/config.yaml` 与 `policy/policy.yaml` 策略文件。策略默认拒绝未列入允许规则的写入；需要写新目录时，先用 `zelto policy add <id> --path <path> --action allow --basis "<出处>"` 显式加规则（改完策略必须重新锚定，见下）。

## 最小策略示例

加一条只允许写 `src/**` 的规则并重新锚定：

```bash
zelto policy add allow-my-src --path "src/**" --action allow --basis "my-project#quickstart"
zelto policy lock --update
zelto policy list
```

策略哈希锚点存放在 `policy/lock.json`，独立于策略本身；锚点过期时门禁会拒绝开跑（C5）。

## 跑第一个切片

```bash
zelto create hello --title "add greeting output" --writes "src/greeting.txt"
zelto check hello
zelto freeze hello
zelto run hello --dry-run
zelto run hello
zelto gate hello
zelto sign hello --approve
zelto merge hello
```

纪律提醒：

- `sign --approve` 只改状态、**不会自动合并**；合并必须是单独显式的 `zelto merge`。
- `run` 需要可用执行器（默认 `claude-agent`）；不确定时先 `--dry-run`。
- 想完整走一遍可直接看从零示例：[from-scratch 示例](../../examples/from-scratch/README.md)。

## 下一步

- [5 分钟教程](five-minute-tutorial.md)：安装、初始化、策略、运行、看结果的完整一圈。
- [接管既有项目](takeover.md)：把已有项目接入 zelto 时怎么补配置、怎么处理存量规则冲突。
- [policy-pack 教程](policy-pack-tutorial.md)：用内置流程包组合团队策略。
- [0.6.0 → 0.8.0 迁移](../migration/0.6.0-to-0.8.0.md)：老版本项目升级时要改什么。
