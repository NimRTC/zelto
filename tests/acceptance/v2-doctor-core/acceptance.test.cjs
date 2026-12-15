// 验收测试骨架 —— 由 `zelto spec draft` 生成（ADR-034）
//
// 这份文件是**骨架**：每条验收标准对应一条 `todo` 用例，等着被实现成真正的断言。
// 门禁②会识别「没有一条用例真正跑起来」的验收文件并判 failed ——
// 所以 todo 必须被替换成实际断言，不能留着当「已验证」。
// 切片：v2-doctor-core
//
// 改这块文件不会影响规格 —— 规格在 specs/slices/ 下，两者各自独立。
const { test } = require('node:test');

test.todo("Node 版本判定：注入 `v22.0.0` 与当前 `process.version` 均判 ok 且证据含该版本号原文；注入 `v20.0.0` 判 error 且修复文本含 `22`（下限）；验证方式：纯函数三组注入断言等级与文本。");
test.todo("git 版本判定：注入 `2.49.0` 判 ok 且无降级字样；注入 `2.37.0` 判 warn、证据含「降级」或 `degraded` 且修复文本含 `2.38`；注入「缺失」判 warn 且不抛异常；验证方式：三组注入断言。");
test.todo("executor 聚合：四种 executor（acp、claude-agent、claude-agent-sdk、cursor-agent）逐项产出结论，缺失项等级 warn 且修复文本非空（可执行命令形态，含命令名）；验证方式：注入「两可用两缺失」断言四项标识与等级逐项相符。");
test.todo("hook failClosed 判定：注入 Cursor 已强制（enforced）判 ok；注入未强制（not-enforced）判 error 且修复文本指向启用 failClosed；注入未安装（not-installed）判 warn；验证方式：三组注入断言。");
test.todo("LLM key 只呈现脱敏状态：输入为已脱敏展示串时输出原样保留该掩码、绝不出现任何完整 key 原文；输入未就绪时判 warn 且修复文本说明配置方式；验证方式：注入掩码 `***abcd` 断言输出含该掩码且不含构造的完整 key 子串，再注入未就绪断言等级。");
test.todo("`.zelto` 可读性：注入可读判 ok；注入不可读/损坏判 error 且修复文本非空；验证方式：两组注入断言。");
test.todo("驾驶舱 token 风险：注入非回环暴露判 warn 且提示含「回环」或 `--host`；注入回环判 ok；验证方式：两组注入断言。");
test.todo("汇总与退出码口径：全 ok 时汇总 ok 且建议退出码 0；存在任一 error 时汇总 error 且建议退出码 1；仅 warn 时汇总 warn 且建议退出码 0（与既有 doctor「error→1、warn/ok→0」一致）；验证方式：三组注入断言汇总等级与建议退出码。");
test.todo("纯洁性与确定性：`src/core/health` 新增代码不 import `adapters/`、不发起网络请求、不调用模型（源码扫描断言）；同组事实连续判定两次结果深相等；验证方式：扫描导入语句 + 双跑深相等。");
test.todo("本片变更只落在写集内：交付物在盘上可导入，既有 `runDoctor` 健康检查仍可调用且结论形状不变（状态读，ADR-075）。");

// ─── 验收编号（ZD-053 / ADR-166）──────────────────────────────────────────
// 规格的验收标准条目若带编号（`AC-01 …`），保留它作为用例名的前缀：
//   test('AC-01 …', () => { … })
// 门禁会核对「规格里的每个编号都在断言名里出现」，缺一个就判失败。
// 非测试可表达的条目在规格里写 `验证方：gate` / `checker` / `human`。

// ─── 写集边界断言（ADR-075）────────────────────────────────────────────────
//
// 写集边界在问**两个**问题。它们性质不同，**读法也必须不同**：
//
//   ① 本片改了哪些文件？有没有跑到写集外？  → **历史事件** → 读**改动清单**
//   ② 本片该有的产物在不在？                  → **状态**     → 读**状态**
//
// 旧写法把 ① 和 ② 都塞进「`git diff --name-only` 非空」这一条里 ——
// 于是 ② 也被绑上了历史：**合并策略一变，② 的判定就翻转**。
// 实测：切片被 squash 合并进主干后，工作区差异为空 → 干净已提交树上必红。
//
// ── ② 产物检查：用状态读 ────────────────────────────────────────────────
//
//   错（绑在历史上）：
//     const changed = gitDiff('--name-only');
//     assert.ok(changed.length >= 1, '写集内必须存在已追踪文件的改动');
//     assert.ok(changed.includes('xxx'), '本片必须改 xxx');
//   → 门禁在 worktree 里跑时绿；切片合并、worktree 清理后，主干复跑变红。
//
//   对（任何状态都成立）：
//     const tracked = new Set(gitLsFiles());
//     assert.ok(tracked.has('xxx'), 'xxx 必须在树上');
//
// squash 合并不影响它。rebase 不影响它。merge commit 不影响它。
// 顺带：产物检查**不依赖基点** —— 基点算错也就不会误报。
//
// ── ① 越界检查：用历史读 ────────────────────────────────────────────────
//
// 改动清单有三个来源，并起来判：
//
//   1. 工作区未提交差异：  git diff HEAD --name-only
//   2. 本片自己产出的提交： 逐个算 git diff --name-only <commit>^..<commit>
//   3. 未跟踪文件：        git ls-files --others --exclude-standard
//
// 「本片自己产出的提交」怎么找 —— **两个判据，任一命中即算**：
//   · `Refs-Slice: <id>` trailer（精确声明，但**会丢** —— Windows 上
//     cmd.exe 吞掉提交信息里的换行，trailer 被静默吞掉）
//   · `feat(<id>): slice approved` 标题（zelto 自己的提交约定，
//     标题就是第一行，**不会被 cmd 吃掉**）
//
// 只用一条 = 越界 fail open（trailer 一丢 → 认不出本片 → 越界被放行）。
//
// ── 不要用「基点之后的提交动了什么」 ────────────────────────────────────
//
//   const changed = gitOut(['diff', '--name-only', BASE, 'HEAD']);
//
// 这条**必然误报**：多片共享基点时，基点之后 HEAD 上有几百个文件的改动，
// 其中只有几个属于本片 —— 其余是别的切片与主干推进留下的。
// 根因：验收测试**判不出「哪些改动是本片的」**。
//
// 附：几个可直接用的辅助函数
//   function gitLsFiles() { return gitOut(['ls-files']); }        // 树上所有已追踪文件
//   function gitOut(args) {
//     const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
//     return (r.stdout || '').split(/\r?\n/).filter(Boolean);
//   }
