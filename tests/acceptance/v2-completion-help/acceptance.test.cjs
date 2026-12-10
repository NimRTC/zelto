// 验收测试骨架 —— 由 `zelto spec draft` 生成（ADR-034）
//
// 这份文件是**骨架**：每条验收标准对应一条 `todo` 用例，等着被实现成真正的断言。
// 门禁②会识别「没有一条用例真正跑起来」的验收文件并判 failed ——
// 所以 todo 必须被替换成实际断言，不能留着当「已验证」。
// 切片：v2-completion-help
//
// 改这块文件不会影响规格 —— 规格在 specs/slices/ 下，两者各自独立。
const { test } = require('node:test');

test.todo(
  '`zelto completion --shell bash`、`--shell zsh`、`--shell fish`、`--shell powershell` 四种 shell 的补全脚本均可生成，且输出到 stdout；验证方式：运行上述四条命令，检查退出码为 0，stdout 非空且包含该 shell 对应的补全语法特征（如 bash 的 `complete -F`、zsh 的 `#compdef`、fish 的 `complete`、PowerShell 的 `Register-ArgumentCompleter`）。',
);
test.todo(
  '补全脚本可根据当前工作区激活的 slice id 列表生成动态补全候选；验证方式：创建一个包含已知 slice id 的临时工作区，生成 bash 补全脚本并检查脚本内容中包含该 slice id 或其获取来源的引用；在无 slice 的目录下生成的脚本不包含硬编码的过期 slice id。',
);
test.todo(
  '`zelto completion --install` 可将生成的补全脚本安装到当前用户 shell 配置中，且重复安装不产生重复条目；验证方式：在隔离的 HOME 目录下运行 `zelto completion --shell bash --install` 两次，检查 `~/.bashrc` 中相关条目只出现一次。',
);
test.todo(
  '安装过程不破坏用户现有 shell 环境；验证方式：安装前在 `~/.bashrc` 中写入一行哨兵注释，安装后该注释仍存在且位置不变，补全相关条目追加在文件末尾。',
);
test.todo(
  '`zelto --help` 输出更新为清晰的层级结构，列出所有子命令及其一句话说明，`completion` 与 `catalog` 子命令包含 `--shell` 等选项说明；验证方式：运行 `zelto --help`，检查输出包含 `completion`、`catalog` 条目，且 `completion` 条目下可见 `--shell` 选项说明。',
);
test.todo(
  '`zelto completion --help` 输出包含 `--shell`、`--install` 选项的用途说明，并列出支持的 shell 列表；验证方式：运行 `zelto completion --help`，检查上述选项说明与 shell 列表均出现。',
);
test.todo(
  '`zelto catalog` 对 slice 的展示与补全脚本使用的 slice id 列表来源一致，即展示的是当前工作区可用的 slice id，而非过期的硬编码列表；验证方式：在包含已知 slice id 的工作区运行 `zelto catalog`，检查输出中出现该 slice id；在无 slice 的工作区运行，输出不报错且不展示伪造的 slice id。',
);
test.todo(
  '`scripts/completion.mjs` 提供可重复执行的补全生成入口，幂等且不依赖一次性状态；验证方式：对同一工作区连续运行两次该脚本，两次 stdout 输出一致，且均不带时间戳、随机数等易变内容。',
);
test.todo(
  '补全脚本生成逻辑对 slice id 中的特殊字符（如连字符）做正确转义，不破坏所在 shell 的语法；验证方式：创建一个含连字符 slice id 的工作区并生成 bash 补全脚本，用 `bash -n` 检查脚本语法通过。',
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
