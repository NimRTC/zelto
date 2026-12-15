// 验收测试骨架 —— 由 `zelto spec draft` 生成（ADR-034）
//
// 这份文件是**骨架**：每条验收标准对应一条 `todo` 用例，等着被实现成真正的断言。
// 门禁②会识别「没有一条用例真正跑起来」的验收文件并判 failed ——
// 所以 todo 必须被替换成实际断言，不能留着当「已验证」。
// 切片：v2-halt-resume-cli
//
// 改这块文件不会影响规格 —— 规格在 specs/slices/ 下，两者各自独立。
const { test } = require('node:test');

test.todo("halt 落盘快照：构造一个带活会话记录（`status: running`、存活 pid 可注入/可跳过真实进程）的场景调用 halt 的快照采集路径，断言 `.zelto/halt-snapshots/<sliceId>.json` 存在且可被 `readHaltSnapshot` 读回、摘要校验通过；验证方式：以临时 `.zelto` 目录运行导出函数后读盘断言（真实进程依赖项按测试平台跳过并注明）。");
test.todo("无活运行时 halt 不伪造快照：空场景下运行 `zelto halt`（临时仓）断言不新建任何 halt 快照文件、退出 0；验证方式：子进程运行后枚举快照目录断言为空。");
test.todo("规划守卫对「无快照」判全量重跑：对不存在快照的切片调用规划函数，断言结论为 `full-rerun`、`sessionId` 为 null、`summary` 含「全量重跑」且理由非空；验证方式：临时仓注入后调用断言。");
test.todo("规划守卫不写状态：调用前后切片文件与事件文件内容哈希不变（规划只读）；验证方式：调用前后递归哈希比对。");
test.todo("规划守卫满足全部安全事实时才判从快照续：以可控事实（可续状态、进程已死、会话可真续、工作目录存在、无 run 结论、快照为当轮）调用规划/判定链，断言结论 `resume-from-snapshot` 且 `sessionId` 等于快照中的会话 id；任一事实改为不安全（如进程存活未知）则回退全量重跑；验证方式：两组注入断言。");
test.todo("既有行为无破坏：`installResumeGuard` 仍可导入且签名不变；`zelto halt --help` 与 `--list` 行为不变（退出 0）；验证方式：导入断言 + 子进程运行断言。");
test.todo("本片变更只落在写集内（状态读，ADR-075）：改动仅 `halt.ts`、`resume-guard.ts`，交付物在盘且可导入。");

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
