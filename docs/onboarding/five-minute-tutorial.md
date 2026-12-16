# 5 分钟教程

- 版本：0.8.0
- 适用范围：第一次用 zelto 的新项目；前置条件只要求 Node.js >= 22 与 git

目标：五分钟内完成「安装 → 初始化 → 策略 → 运行验证 → 查看结果」一整圈，产物可审计、越界会被当场拦下。

## 1. 安装（约 1 分钟）

```bash
npm install -g zelto
zelto --version
```

还没发布到 npm 时改用源码：

```bash
git clone https://github.com/NimRTC/zelto && cd zelto
pnpm install && pnpm build && pnpm link --global
```

## 2. 初始化（约 1 分钟）

```bash
mkdir demo && cd demo && git init
zelto init
zelto summary
```

期望：生成 `.zelto/`、`policy/policy.yaml`、`policy/lock.json`；`summary` 能列出项目概况而不是报错。

## 3. 建第一个切片（约 1 分钟）

```bash
zelto create hello --title "add greeting output" --writes "src/greeting.txt"
zelto check hello
```

`check` 是门禁①（确定性检查）：规格、写集、策略覆盖、可追溯出处对不上会在这里被拦。报「写集不在策略允许内」时先按提示加策略规则，不要绕行：

```bash
zelto policy add allow-src-txt --path "src/**" --action allow --basis "demo#hello-slice"
zelto policy lock --update
zelto check hello
```

## 4. 冻结并运行验证（约 1 分钟）

```bash
zelto freeze hello
zelto run hello --dry-run
zelto run hello
zelto gate hello
```

`freeze` 把基线（规格 + 验收 + 写集）冻住，之后 agent 改验收测试不会让门禁变绿。真实 `run` 需要执行器与密钥；没有执行器时用 `--dry-run` 看计划同样能走通前三步。

## 5. 查看结果（约 1 分钟）

```bash
zelto events hello
zelto diff hello --stat
zelto sign hello --approve
zelto merge hello
```

期望：`events` 里能看到每个动作的 append-only 事件（追溯证据）；`sign` 只批准不合并；`merge` 是单独显式的一步。

完整可复制执行的载体见 [from-scratch 示例](../../examples/from-scratch/README.md)，调度与边界说明见[快速开始](quickstart.md)。
