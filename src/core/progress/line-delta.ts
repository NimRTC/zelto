// 写集内改动的**增删行数** —— 让「哪里有异常削除」第一眼可见（ZD-052）
//
// 病灶（实测 NimRTC Track R wave 3，2026-12-03）：
//
//   agent 的一次中间态把 `handle_rtcp` 从约 243 行压成 10 行。
//   那次改动**全程合法** —— 文件在写集里，hook 照常放行，
//   门禁也只问「构建过不过、测试绿不绿」。
//
//   于是「一个函数被削掉 96% 的行数」在收尾报告里**完全不出现** ——
//   报告只说「改动了 6 个文件」。
//
//   而**真正被拦下的是别的东西**（ZD-052 的另一半）：
//   agent 想把 `cmake --build` 的日志落到 `build/configure.log`，
//   被判「越界写入」—— 那是一次无害的运行期产物。
//
//   守卫拦住了无害的那一下，放过了危险的那一下。
//
// 本模块只做**其中独立可做的那一半**：
//   **把写集内每个文件的增删行数列出来** —— 不是拦，是让人第一眼看到。
//
// ── 为什么这属于「陈述」而不是「判定」 ──────────────────────────────────
//
// ZD-052 的另一半（区分「工作区文件」与「运行期一次性产物」）
// 动的是 **policy 判定口径** —— 那要写 ADR、要过 policy 锁。
// 而「报告里列出增删行数」**不改变任何判定**：
// 它只多说一句「这个文件 -233 行」。
//
// 判据保持不变、退出码保持不变，只是**多了可见度**。
// 这与 ADR-033「不知道 ≠ 没有」同一原则：
// 数字是事实，不是结论。
//
// C2：本文件属于 core/，只用 Node 内置。
// C3：确定性 —— 不调模型、不触网，纯读取 + 纯计算。

/**
 * 一个文件的增删行数。
 *
 * 为什么 `added` / `deleted` 分开而不是给一个净值：
 * 「+100 -100」和「+100 -0」在净值上都是 +100 ——
 * 但前者是**重写**，后者是**新增**。对一个被限行的文件（ADR-054 那种
 * 「≤ 400 行」约束）来说，重写与新增的风险完全不同。
 */
export interface FileLineDelta {
  /** 文件路径（相对仓库根，POSIX 分隔符） */
  path: string;
  /** 新增行数 */
  added: number;
  /** 删除行数 */
  deleted: number;
  /** 该文件改动后的总行数（删完剩下的）—— 读不到为 null */
  totalLines: number | null;
}

/**
 * `git diff --numstat` 的一行 → {@link FileLineDelta}。
 *
 * numstat 的形态：
 * ```
 * 12	3	src/engine/engine_media.cpp
 * 0	0	bin/data.bin          ← 二进制文件
 * -	-	assets/logo.png        ← 二进制文件（另一种形态）
 * ```
 *
 * **二进制文件给 `null` 而不是 0** —— 「加了 0 行删了 0 行」和
 * 「这是二进制，行数无意义」是两件事（ADR-033 同一原则）。
 * 压成 0 就是把「不知道」说成「没变」。
 */
export function parseNumstatLine(line: string): FileLineDelta | null {
  const trimmed = line.trim();
  if (!trimmed) return null;

  const parts = trimmed.split('\t');
  if (parts.length < 3) return null;

  const [rawAdded, rawDeleted, ...rest] = parts;
  const path = rest.join('\t').trim();
  if (!path) return null;

  // 二进制：`-` 表示「不适用」
  if (rawAdded === '-' || rawDeleted === '-') {
    return { path, added: -1, deleted: -1, totalLines: null };
  }

  const added = Number.parseInt(rawAdded, 10);
  const deleted = Number.parseInt(rawDeleted, 10);
  if (!Number.isFinite(added) || !Number.isFinite(deleted)) {
    // 数字解析不出来 → 判不出来。给 0 等于说「没改」。
    return { path, added: -1, deleted: -1, totalLines: null };
  }

  return { path, added, deleted, totalLines: null };
}

/**
 * 解析整段 `git diff --numstat` 输出。
 *
 * @param stdout `git diff --numstat` 的 stdout
 */
export function parseNumstat(stdout: string): FileLineDelta[] {
  const out: FileLineDelta[] = [];
  for (const line of stdout.split('\n')) {
    const parsed = parseNumstatLine(line);
    if (parsed) out.push(parsed);
  }
  return out;
}

/**
 * 判定「这个改动值得让人多看一眼吗」。
 *
 * 判据（确定性、可解释）：
 *   - 删掉**绝对行数**多（哪怕净增为 0）→ 值得看（重写）；
 *   - 删掉的行数**超过该文件现有行数的一半** → 值得看（被削一半）；
 *   - 净减少**很多行** → 值得看（大削）。
 *
 * 为什么不用百分比当唯一判据：
 *   「-5 行」在一个 5000 行的大文件里是 0.1%（不重要），
 *   在一个 20 行的小文件里是 25%（可能整个删了）。
 *   所以**绝对量**与**相对量**都要看。
 *
 * 为什么 `added`/`deleted` 为 -1（二进制）时不算「异常」：
 *   二进制文件本来就没有「行」这个概念 ——
 *   拿它算比例只会得出无意义的结论。
 */
export function isSuspiciousDelta(delta: FileLineDelta): boolean {
  // 二进制 / 判不出来 → 不报（不是「正常」，是「不知道」）。
  if (delta.added < 0 || delta.deleted < 0) return false;

  // 大削：删掉的行数本身就很多
  if (delta.deleted >= 50) return true;

  // 净减少很多
  const net = delta.added - delta.deleted;
  if (net <= -50) return true;

  // 被削掉一半以上（需要知道该文件现在有多少行）
  if (delta.totalLines !== null && delta.totalLines > 0) {
    const before = delta.totalLines + delta.deleted;
    if (before > 0 && delta.deleted / before >= 0.5) return true;
  }

  return false;
}

/**
 * 把增删行数渲染成人能看的一行。
 *
 * 措辞：先说**方向**（大幅减少 / 大幅增加），再说数字。
 * 「-233 行」这种写法容易被扫过去 ——
 * 人第一眼要看到的是「**这个文件被削了**」。
 */
export function formatDeltaLine(delta: FileLineDelta): string {
  if (delta.added < 0 || delta.deleted < 0) {
    return `     · ${delta.path}（二进制文件，行数不适用）`;
  }
  const net = delta.added - delta.deleted;
  const direction = net < 0 ? '减少' : net > 0 ? '增加' : '持平';
  return `     · ${delta.path}  +${delta.added} / -${delta.deleted}（净${direction} ${Math.abs(net)} 行）`;
}

/**
 * 汇总一段增删行数里**最值得看**的那些。
 *
 * @param deltas 全部改动
 * @param limit 最多报几个（默认 10 —— 报太多就没人看了）
 */
export function pickSuspiciousDeltas(deltas: FileLineDelta[], limit = 10): FileLineDelta[] {
  return deltas
    .filter(isSuspiciousDelta)
    .sort((a, b) => b.deleted - a.deleted || a.path.localeCompare(b.path))
    .slice(0, limit);
}
