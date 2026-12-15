// 验收测试骨架 —— 由 `zelto spec draft` 生成（ADR-034）
//
// 这份文件是**骨架**：每条验收标准对应一条 `todo` 用例，等着被实现成真正的断言。
// 门禁②会识别「没有一条用例真正跑起来」的验收文件并判 failed ——
// 所以 todo 必须被替换成实际断言，不能留着当「已验证」。
// 切片：v2-bin
//
// 改这块文件不会影响规格 —— 规格在 specs/slices/ 下，两者各自独立。
const { test } = require('node:test');

test.todo("`bin/zelto.sh` 首行是 Bash shebang，且按脚本位置定位 `dist/cli/index.js`；验证方式：读取脚本首行断言以 `#!/usr/bin/env bash` 或 `#!/bin/bash` 开头；另从临时目录以绝对路径及相对路径各运行一次 `bin/zelto.sh --help`，两次均退出 0 且输出与在仓库根直接运行 `node dist/cli/index.js --help` 一致（至少含用法首行）。");
test.todo("`bin/zelto.sh` 原样透传全部参数；验证方式：用替身可执行文件替换 `node` 调用不可行时，改以真实 CLI 的可观测行为判定——分别经 `bin/zelto.sh` 与直跑 `node dist/cli/index.js` 执行同一组参数（`--help`、空参数组、`doctor --help`），退出码与 stdout 分别相等。");
test.todo("`bin/zelto.sh` 原样返回退出码；验证方式：经脚本与直跑各执行一条必然失败的命令（如不存在的切片查询类命令或非法参数组合，二者先以直跑确认同一非零退出码），断言两路退出码相等且非零；再以 `--help` 断言两路退出码均为 0。");
test.todo("`bin/zelto.sh` 不追加额外输出；验证方式：同一组参数两路运行，stdout 与 stderr 分别比对完全相等（允许行尾换行差异以外的零差异；若平台行尾不同则归一化 `\\r\\n` 后比对）。");
test.todo("`bin/zelto.sh` 在 git 索引中记录为可执行文件（模式 `100755`）；验证方式：`git ls-files -s bin/zelto.sh` 输出模式为 `100755`（状态读判据，跨平台有效，不依赖 Windows 文件系统执行位）。");
test.todo("本片变更只落在写集内：`bin/zelto.sh` 在盘上存在且脚本内容包含以 `\"$@\"` 转发与按脚本位置推导入口的逻辑、不含向 stdout/stderr 打印横幅的命令（状态读判据，ADR-075）。");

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
