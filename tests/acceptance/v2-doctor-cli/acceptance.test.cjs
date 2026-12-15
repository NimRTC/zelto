// 验收测试骨架 —— 由 `zelto spec draft` 生成（ADR-034）
//
// 这份文件是**骨架**：每条验收标准对应一条 `todo` 用例，等着被实现成真正的断言。
// 门禁②会识别「没有一条用例真正跑起来」的验收文件并判 failed ——
// 所以 todo 必须被替换成实际断言，不能留着当「已验证」。
// 切片：v2-doctor-cli
//
// 改这块文件不会影响规格 —— 规格在 specs/slices/ 下，两者各自独立。
const { test } = require('node:test');

test.todo("`zelto doctor` 人读输出覆盖七类检查项（Node、git、四 executor、hook、LLM key、`.zelto`、驾驶舱 token 风险），每类有明确等级行；验证方式：在仓库根运行构建产物 `zelto doctor`，断言输出包含七类关键词且每类至少一行等级标记（`ok`/`warn`/`error` 对应符号或文本）。");
test.todo("`zelto doctor --json` 的 stdout 可被 `JSON.parse` 解析为单个文档，含 `level` 与 `checks`，每项含 `id`/`title`/`level`/`details`；验证方式：两次运行均解析成功，字段集合一致，stdout 去除首尾空白后以 `{` 开头、`}` 结尾且无第二文档。");
test.todo("退出码口径：正常环境（无 error 项）退出 0；验证方式：运行 `zelto doctor` 与 `zelto doctor --json` 均断言退出码 0（本机 Node≥22、git 为降级时亦只 warn 不 error）。");
test.todo("git 缺失不崩溃：以屏蔽 git 的 PATH（或等效注入）运行 `zelto doctor --json`，断言退出码为 0/1 之一且 JSON 可解析、git 检查项为 warn 且证据含降级与修复信息；验证方式：子进程以受限 PATH 运行并做 JSON 断言（平台不支持 PATH 屏蔽时允许跳过单项并在测试中注明）。");
test.todo("LLM key 不泄漏：设置一个已知测试 key 环境变量后运行 `zelto doctor` 与 `--json`，断言两路输出均不含该完整 key 子串、仅可能含掩码；验证方式：子串断言（环境变量缺失时该项跳过并注明）。");
test.todo("catalog 与帮助：`zelto --help` 输出列出 `doctor`；`zelto doctor --help` 退出 0 且输出含 `doctor` 与 `--json`；catalog 中 doctor 的 detail 含 `--json`；验证方式：三路运行/读取断言。");
test.todo("只读：运行 `zelto doctor` 前后仓库文件哈希（排除构建产物目录）不变；验证方式：对 `.zelto` 目录与既有健康检查涉及文件做运行前后哈希比对（或在临时仓副本中比对）。");
test.todo("本片变更只落在写集内：改动文件仅 `src/cli/commands/doctor.ts`、`src/cli/commands/catalog.ts`（状态读判据，ADR-075）；且既有四项健康检查（build-lock、deps、worktree、events）仍出现在 `--json` 的 checks 中。");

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
