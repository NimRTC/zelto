# Slice: v1-halt-snapshot-core

## 目的
本切片实现「安全暂停并生成快照」的核心能力：halt 时捕获执行位置、会话标识与 stdout/stderr 尾部证据，形成可校验的快照；恢复判定在安全条件满足时从快照续跑，不安全时显式回退全量重跑。依据已确认需求 H 类「halt 时保存可恢复快照（执行位置、会话、stdout/stderr 尾部证据），resume 优先从卡点续跑而非整轮重跑，不安全时明确说明并回退全量重跑」。本片只做 core 判定与快照存取，不做 CLI 接入（留后续切片）。

## 范围
要改的（agent 会去改的文件）：
- `src/core/halt/**` —— halt 快照的类型、尾部捕获、摘要校验、存取与安全判断逻辑
- `src/core/lifecycle/resume.ts` —— 从快照恢复或显式全量重跑的计划判定
- `src/core/lifecycle/index.ts` —— 导出 resume 计划能力

只读参考（不得修改，agent 只许读）：
- 只读 `src/core/**` 其余模块 —— 仿照现有 core 模块的错误处理与回退语义。

## 需求
- halt 时保存可恢复快照，包括执行位置、会话、stdout/stderr 尾部证据。
- resume 优先从卡点续跑而非整轮重跑；不安全时明确说明并回退全量重跑。
- 判定确定性（C3）：安全判断为纯函数，只读快照与事实，不调模型、不触网、不读运行期进程状态。

## 验收标准
1. 快照可捕获与读回：给定执行位置、会话标识与 stdout/stderr 输出，捕获得到快照且字段齐全（位置、会话、两路尾部、schema 版本），写盘后读回深相等；验证方式：调用捕获与读取函数，断言快照路径位于约定目录、读回内容与捕获内容深相等。
2. 尾部证据按行截取且可区分来源：stdout 与 stderr 分别按行截取最后 N 行（默认上限有界），每行带序号与流标识，截断时显式标记 truncated；验证方式：构造 10 行文本请求截取最后 3 行，断言行文本、seq 起点与 truncated 标记三者皆对；空输入与超长单行不崩溃。
3. 快照摘要可校验：摘要由规范化内容计算，内容被篡改后校验不通过，未知 schema 版本判定不可恢复；验证方式：篡改快照一字段后调用校验断言不通过，改大 schema 版本后断言判定不可恢复。
4. 安全恢复判定 fail closed：快照缺失、摘要不匹配、会话不可续接或位置不明确时，判定结论为全量重跑且 reasons 列明每条不安全原因；全部满足时判定为从快照恢复；验证方式：逐一构造不安全事实调用 judgeResume 断言结论与原因，构造安全事实断言恢复结论。
5. resume 计划接入生命周期：planResume 在快照安全时给出 resume-from-snapshot 计划，在快照缺失或不安全时给出 full-rerun 计划并附判定理由；既有 resume 语义不破坏；验证方式：用临时目录调用 planResume 的四种情形断言计划类型，并跑既有 halt/lifecycle 相关测试断言全绿。
6. core 纯洁性：`src/core/halt/**` 与 `src/core/lifecycle/resume.ts` 不 import `adapters/` 与 `llm/`，不使用 fetch/http/https/net；验证方式：静态扫描新增与修改文件断言无违禁 import 与网络调用。
7. 本片变更只落在写集内：新增或修改只在 `src/core/halt/**`、`src/core/lifecycle/resume.ts`、`src/core/lifecycle/index.ts` 与验收文件内；验证方式：提交变更列表只包含上述路径。

## 风险
- 误判安全会导致从错误位置恢复；应对：验收标准第 4 条把缺失事实逐项构造为不安全用例，判定默认 fail closed。
- 尾部证据截取丢失关键上下文；应对：按行截取、记录流标识与截断标记，验收标准第 2 条锁住边界行为。
- 与既有 lifecycle resume 语义冲突；应对：只在 resume.ts 追加计划判定不改既有路径，验收标准第 5 条以既有测试全绿为回归门。
