# policy-pack 教程

- 版本：0.8.0
- 适用范围：想复用内置策略/门禁组合（TDD、安全、发版）的项目

## 概念

内置流程包只组合已有判定类型，不引入任意钩子：

- `tdd`：先写验收测试再实现——放行测试与规格写入，门禁先跑验收测试。
- `security`：拦下密钥文件写入，门禁扫描暂存区并审计依赖。
- `release`：全量测试 + 契约检查 + 策略锚点校验，过了才准发。

## 1. 查看可用包与预览内容

```bash
zelto policy-pack list
zelto policy-pack show security
zelto policy-pack show release
```

`show` 只预览：会新增/修改哪些规则、会加哪些门禁命令，不动任何文件。

## 2. 应用流程包（人来合并，工具不替你改）

```bash
zelto policy-pack apply security > /tmp/security-pack.yaml
```

把输出中 `rules:` 段合并进 `policy/policy.yaml`、门禁段合并进 `.zelto/config.yaml` 的门禁配置。合并由人做（C5：策略锚点外部化、保护域不可覆盖）。内置包的规则若与保护域冲突会被内核遮蔽并告警，以告警为准——不要指望靠包放行保护域路径。

## 3. 重新锚定并验证

```bash
zelto policy lock --update
zelto policy lock
zelto check <your-slice-id>
```

锚点未更新时门禁拒绝开跑，这是故意的：保证「跑的是人批准过的那份策略」。

## 4. 本地验证与在其他项目复用

- 本地验证：用套用后的策略跑一次 `zelto check` 与门禁命令（例如 security 包的暂存区扫描先在干净工作树上跑一遍确认无误报）；`policy-pack show <name>` 的命令清单就是验证清单。
- 分发与复用：流程包目前以内置形态随 zelto 发布，团队复用方式是把 `policy-pack apply <name>` 的输出（规则 + 门禁段）作为团队策略模板提交进目标仓库的 `policy/policy.yaml` 与 `.zelto/config.yaml`，再在目标项目执行 `zelto policy lock --update`。不要把包的输出直接覆盖目标项目的策略文件而不审查差异。
- 发布：zelto 本身仍只通过 npm 与 git tag 分发（见发布工作流）；新包形态若要新增内置包，必须先有切片规格并经门禁，不要手工往已发布版本里塞规则。

## 常见问题

- 套用后 `check` 报某条规则永不生效：看告警的路径，基本是保护域冲突，按上一步把该放行从包里剔除，改走人工变更流程。
- 门禁命令失败但策略无误：先按 `show` 的命令清单逐条本地执行定位——门禁只是把这些命令自动串起来，失败原因与直接执行一致。
