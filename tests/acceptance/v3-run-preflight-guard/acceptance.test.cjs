// 验收测试骨架 —— 由 `zelto spec draft` 生成（ADR-034）
//
// 这份文件是**骨架**：每条验收标准对应一条 `todo` 用例，等着被实现成真正的断言。
// 门禁②会识别「没有一条用例真正跑起来」的验收文件并判 failed ——
// 所以 todo 必须被替换成实际断言，不能留着当「已验证」。
// 切片：v3-run-preflight-guard
//
// 改这块文件不会影响规格 —— 规格在 specs/slices/ 下，两者各自独立。
const { test } = require('node:test');

test.todo(
  '**AC-01 起跑前拦截冻结基线漂移**：切片处于 frozen 且规格文件内容与 `frozenHash` 不一致时，`zelto run` 在起跑前失败，切片状态仍为 `frozen`，错误包含「冻结基线」与归因说明。 验证方式：单测构造漂移切片（改规格内容后调用 run 预检函数），断言返回失败、状态未变、消息含漂移关键词。',
);
test.todo(
  '**AC-02 起跑前拦截架构护栏 deny**：切片写集涉及未声明依赖时，`zelto run` 在起跑前失败并列出偏离（from / to / detail）与修复提示。 验证方式：单测注入护栏结论（deny + 一条 undeclared_dependency），断言失败消息包含 `from → to` 与 `design patch` 提示。',
);
test.todo(
  '**AC-03 无漂移无偏离时预检放行**：基线一致、护栏无 deny 时，预检返回通过，不产生额外事件、不改状态。 验证方式：单测对干净切片调用预检，断言 ok 且切片文件字节不变。',
);
test.todo(
  '**AC-04 与 gate 判定同源**：预检使用的漂移判定与 gate 的 `checkFrozenBaseline` 是同一函数（同一口径），不得复制实现。 验证方式：单测断言 run 预检与 gate 对同一漂移切片给出相同的漂移条目。',
);
test.todo(
  '**AC-05 refreeze 输出归因证据**：`zelto freeze <id> --refreeze` 的输出包含规格漂移归因（谁在何时改过 / 无法归因时明确说「查不到改动记录」）。 验证方式：单测构造「规格已改且可归因」与「基线本身不对、无改动记录」两种情形，断言输出含对应归因语句。',
);
test.todo(
  '**AC-06 架构拦截信息含偏离详情**：`zelto gate` 因架构护栏失败时，错误与 `gate.result` 事件包含逐条偏离，而不是只有计数。 验证方式：单测断言失败消息包含 `src/hook`、`src/core` 与 detail 文本。',
);
test.todo(
  '**AC-07 确定性**：新增判定不调用模型、不触网，只读文件。 验证方式：单测在屏蔽网络与模型通路的条件下执行预检（沿用仓库既有的确定性测试手段），断言正常返回。',
);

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
