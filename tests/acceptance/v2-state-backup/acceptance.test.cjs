// 验收测试骨架 —— 由 `zelto spec draft` 生成（ADR-034）
//
// 这份文件是**骨架**：每条验收标准对应一条 `todo` 用例，等着被实现成真正的断言。
// 门禁②会识别「没有一条用例真正跑起来」的验收文件并判 failed ——
// 所以 todo 必须被替换成实际断言，不能留着当「已验证」。
// 切片：v2-state-backup
//
// 改这块文件不会影响规格 —— 规格在 specs/slices/ 下，两者各自独立。
const { test } = require('node:test');

test.todo("导出完整：对含已知文件的临时 `.zelto` 运行 `backup --out`，断言目标目录含全部源文件副本与 `manifest.json`，清单中每文件 sha256 与源文件实算一致、相对路径无绝对路径成分；验证方式：子进程运行后逐文件比对摘要。");
test.todo("路径无关：把 bundle 复制到另一绝对路径后运行 `verify --from`，断言通过（退出 0）；验证方式：`robocopy`/文件复制到新临时目录后子进程校验。");
test.todo("校验抓篡改：篡改 bundle 中任一文件一个字节后运行 `verify`，断言退出非零且报告指出该文件不匹配；删除任一清单内文件同样判定失败；验证方式：两组子进程断言。");
test.todo("恢复闭环：`verify` 通过的 bundle 经 `restore` 恢复到空目标仓的 `.zelto` 后，逐文件内容与原始一致；验证方式：子进程恢复后递归比对文件内容。");
test.todo("拒绝半成品恢复：对校验失败的 bundle 运行 `restore`，断言退出非零且目标 `.zelto` 未被创建/未被改动；目标已存在且未带 `--force` 时同样拒绝、原内容不变；验证方式：两组子进程断言（运行前后哈希）。");
test.todo("命令可发现：`zelto --help` 列出 `state`，`zelto state --help` 退出 0 且含 `backup`/`restore`/`verify`；验证方式：子进程运行断言。");
test.todo("确定性清单：同一源目录连续导出两次（到不同目标），两份 `manifest.json` 内容深相等（无时间戳等易变字段或时间字段被规范化）；验证方式：解析两份清单深相等断言。");
test.todo("本片变更只落在写集内（状态读，ADR-075）：改动仅写集三文件（`index.ts` 须已加入写集），既有命令帮助与路由不破坏（`zelto doctor --help` 仍退出 0）。");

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
