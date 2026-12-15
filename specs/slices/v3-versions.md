# Slice: v3-versions

## 目的
让版本号/tag 命名空间校验与 `release-status.json` 成为版本与发布状态的唯一真源：`release-status.json` 读写经校验（结构、语义一致性），写盘不产生契约外字段；版本计划文件 `versions/*.json` 的状态流转合法（planned→in_progress→integrated→delivered）。不新增代码模块、不改任何命令接线——本片只交付真源文件本身的完整性与一致性，校验逻辑落在验收测试中以真实文件为对象执行。

## 范围
要改的（这些是 agent 会去改的文件）：
- `versions/**` —— 版本计划真源文件（`plan-*.json`），状态与切片归属以此为准。
- `release-status.json` —— 发布状态真源文件。

只读参考（不得修改，agent 只许读）：
- 只读 `contracts/schemas/**` —— 校验基准（事件枚举、计划结构）。
- 只读 `package.json`、`CHANGELOG.md` —— 版本号与发布措辞的对照面（真源是上面两个文件，这里只核对一致性）。

## 需求
无（关联需求条目为空；规格以人已批准设计事实为直接依据）。

## 验收标准
1. 发布状态真源结构合法：`release-status.json` 可解析，含 `published`（布尔）、`publishedAt`（字符串或 null）、`npmVersion`（字符串或 null）；验证方式：真实文件回读逐字段断言类型。
2. 发布状态语义一致：`published: true` 时 `npmVersion` 非空且与 `package.json` 版本相等、`publishedAt` 为合法时间；`published: false` 时不宣称任何已发布版本；验证方式：读真源 + `package.json` 逐项断言（含等式方向）。
3. 版本计划真源合法：`versions/*.json` 每个计划可解析，含 `id`、`versions` 数组，每条版本含 `version`、`status`，状态在合法集合内，切片 `id` 全计划唯一；验证方式：遍历真实目录断言。
4. 状态流转合法：本计划 `plan-1797338362011` 中各版本状态单调不回退且不超过其依赖版本进度——`v1`、`v2` 为 `integrated`（已过版本级验收、未 ship 前不得标 `delivered`），`v3`、`v4` 至少 `in_progress`（交付后依次升 `integrated`），且版本顺序与依赖（v3 依赖 v2、v4 依赖 v3）一致，后者状态不得领先于前者；验证方式：读真源逐项断言（状态序 planned<in_progress<integrated<delivered，前者≥后者）
5. tag 命名空间不冲突：发布锚点 tag（`v<semver>`）与版本计划标签（`v1`/`v2`…/`plan-<id>/v<n>`）形态互不冒充——`package.json` 版本不得等于计划标签形态，发布 tag 必须能对应某个已发布版本或 `published: false` 时只允许历史发布 tag 存在；验证方式：`git tag -l` 输出分类断言（无 git 时该项跳过并注明）。

## 风险
- 本片是真源文件片：不写校验代码，校验存在于验收测试里；后续若改真源结构，须同步改验收（冻结后改验收要重锚）。
- `release-status.json` 含 `$`-前缀说明字段，严格 schema 校验会误杀 → 验收只校验语义字段存在与类型，不拒绝额外说明字段。

## 目录分级（默认授权，ADR-171）

| 目录 | 默认 |
|---|---|
| `interop/**`、`tests/**`、`examples/**`、`tools/**`、`docs/**` | 可写（driver/夹具层） |
| `src/modules/<本片模块>**` | 可写（只限本片所属模块） |
| `src/engine/**` 及其他产品模块 | 只读 |
| `policy/**`、`.zelto/**`、`.github/workflows/**` | 硬保护域（不可授权，C5） |

## 夹具依赖清单
- 夹具：无外部夹具；以仓库真实真源文件为校验对象。

## 起跑前预检
- 命令：`node -e "JSON.parse(require('fs').readFileSync('release-status.json','utf8'))"`（退出码 0 = 通过）
