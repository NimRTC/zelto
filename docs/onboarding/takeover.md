# 接管既有项目指南

- 版本：0.8.0
- 适用范围：已有代码与历史、尚未被 zelto 托管的项目

## 目标

把一个普通 git 项目接入 zelto 的规格追溯与写集守卫，而不改动既有业务代码。

## 步骤

### 1. 初始化（不覆盖既有文件）

```bash
cd existing-project
zelto init
git status
```

`init` 只新增 `.zelto/` 与 `policy/` 等托管文件；已经存在的 `.zelto/` 时会拒绝并提示用 `--force` 才重新扫描生成——接管时不要随手加 `--force`，先看它报的差异。

### 2. 识别要补的配置

```bash
zelto summary
zelto slices
```

对照检查：

- `.zelto/config.yaml` 是否符合预期（执行器、门禁命令、LLM 配置）。密钥不要写进文件，用环境变量（如 `ZELTO_LLM_API_KEY`）或 `${ENV_VAR}` 引用。
- `policy/policy.yaml` 是否覆盖项目真实的写区域。默认策略只放行 `src/**/*.ts`、`docs/**`、测试等常见目录；项目若有其他源码目录，第一次写就会被 default deny 拦下——这时用 `zelto policy add` 按需加 allow 规则并写 `basis` 出处，再 `zelto policy lock --update` 重新锚定。

### 3. 处理存量策略或规则冲突

常见冲突与处理：

| 现象 | 含义 | 处理 |
|---|---|---|
| 规则被报「落在保护域内、永不生效」 | 该规则试图放行 `scripts/**`、`package.json`、`.github/workflows/**` 等硬编码保护域（C5/C8） | 保护域不可被策略覆盖；这类变更必须由人直接改，不要试图用规则绕过 |
| deny 规则命中写集路径 | 显式拒绝规则优先级生效了 | 先读规则的 `guidance` 与 `basis`，确认是历史遗留还是真边界；要放行就改/删规则并重新 lock，不要改写集去躲 |
| `check` 报写集未被任何 allow 覆盖 | 写集比策略宽 | 二选一：给写集路径补 allow 规则，或把写集收窄到策略已允许的目录（推荐收窄，边界越小越好） |
| 锚点过期、门禁拒绝开跑 | `policy.yaml` 改过但没重新 lock | `zelto policy lock --update` 后再跑门禁；CI 与本地锚点必须一致 |

冲突排查遵循一条规则：**先修策略/规格，再谈写集**。改写集去迁就错误策略等于把守卫拆掉。

### 4. 以最小切片验证接管成功

```bash
zelto create takeover-probe --title "probe: verify takeover" --writes "docs/probe.md"
zelto check takeover-probe
zelto freeze takeover-probe
zelto run takeover-probe --dry-run
```

`check` 通过说明存量项目已被工具正常识别；`--dry-run` 能展示执行计划说明执行器接线无误。之后即可按正常流程把真实改动切成切片推进。

## 接管后不变的边界

- zelto **不是 OS 沙箱**：agent 与本机其他进程同账户、同文件系统运行；隔离靠 git worktree + 写集预约 hook，不是系统级隔离。详见仓库的非 OS 沙箱声明与单用户边界 ADR。
- 状态只落在文件里（`.zelto/`），没有数据库与常驻进程；接管不会引入新的运行时。
