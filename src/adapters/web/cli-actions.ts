// Web 端拉起 CLI 执行「会改 git 状态」的动作（ADR-147）
//
// ── 为什么走「拉起 CLI 进程」而不是「Web 侧调 core」───────────────
//
// ADR-147 决策一：merge / ship 走这条路，理由与 ADR-086 的 `run` 一样：
//
//   1. **判定不分叉**（C3 的核心关切）—— Web 端跑的就是那个 CLI 二进制，
//      同一份签字门、同一份归属解析、同一份冲突处理、同一份事件。
//   2. **不需要动 C2** —— 进程边界天然隔开 `adapters/` 与 `core/`。
//   3. **CLI 侧零改动** —— 不用把 1600 行合并/交付逻辑搬进 core。
//
// 代价：merge / ship 是**同步**的 —— HTTP 请求要挂着等它跑完。
// 所以必须有**超时**，且超时要说清楚「可能已经部分执行」（见 ADR-147 决策十一）。
//
// ── 与 ADR-086 的 `run` 的区别 ─────────────────────────────────────
//
// ADR-086 的 `run --detach` 是**解析人话**（正则捞 task id）——
// 那是权宜之计。本文件**不**复制它：
//
// 人话是**给人看**的，改文案是常事。驾驶舱若靠正则捞
// 「✅ Merge complete (2 phases, 3 slices)」，CLI 改一次措辞它就瞎了 ——
// 而且是**静默**瞎了（捞不到就当没合，待办里那一条就永远在）。
//
// 所以 merge / ship 的 CLI 侧必须给**结构化输出**（ADR-147 决策十二）：
// `--json` 的 stdout 是**纯 JSON**，结论在具名字段里。
//
// C1：状态只在文件里 —— 由 CLI 进程写。
// C4：每个动作写 append-only 事件 —— 由 CLI 进程写（同一份事件流）。

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { killProcessTree } from '../process-tree.js';

/**
 * merge 的等待上限（毫秒）。
 *
 * merge 要做：提交各切片的 worktree 产物 → 逐片 `git merge` → 清理 worktree
 * 与分支。真实仓库里有几十片时，那是一串 git 子进程。
 *
 * 为什么给 5 分钟：合并是**人在等**的操作，且中途超时会让操作处于
 * 「可能已部分执行」的状态 —— 那比慢更难受（决策十一）。
 * 宁可让人多等一会儿，也不要在半个合并中间把它掐了。
 */
export const DEFAULT_MERGE_TIMEOUT_MS = 300_000;

/** ship 的等待上限（毫秒）。 */
export const DEFAULT_SHIP_TIMEOUT_MS = 300_000;

/** 拉起 CLI 的结果。 */
export interface CliRunResult {
  ok: boolean;
  /** 失败原因（ok=false） */
  reason?: string;
  /** CLI 的 stdout（JSON 模式下是解析后的对象） */
  data?: unknown;
  /** 原始 stdout（解析失败时给） */
  stdout?: string;
  /** 原始 stderr */
  stderr?: string;
  /** 超时了吗 */
  timedOut?: boolean;
}

/**
 * 定位 zelto CLI 入口。
 *
 * 与 `throttle.ts` 的同名函数**逐字一致** —— 两处各写一份，
 * 就会出现「一个找得到、另一个找不到」的诡异现象。
 *
 * 优先用**当前进程的 argv[1]** —— 驾驶舱自己就是 `dist/cli/index.js` 起的，
 * 它的同级目录里就有 CLI。
 */
export function locateCliEntry(repoRoot: string): string | null {
  const self = process.argv[1];
  if (self) {
    const candidate = resolve(self);
    if (existsSync(candidate) && candidate.endsWith(`${'index'}.js`)) {
      return candidate;
    }
    const sibling = join(dirname(candidate), 'index.js');
    if (existsSync(sibling)) return sibling;
  }

  try {
    const here = dirname(fileURLToPath(import.meta.url));
    // adapters/web/ → dist/adapters/web/ → dist/
    const distRoot = resolve(here, '..', '..');
    const candidate = join(distRoot, 'cli', 'index.js');
    if (existsSync(candidate)) return candidate;
  } catch {
    // import.meta.url 拿不到 —— 继续试下一个
  }

  const fromRepo = join(repoRoot, 'dist', 'cli', 'index.js');
  if (existsSync(fromRepo)) return fromRepo;

  return null;
}

/**
 * 拉起一次 CLI 命令并等它跑完。
 *
 * **同步**：resolve 时 CLI 已经退出。
 *
 * @param args CLI 参数（不含 `node` 与脚本路径）
 * @param repoRoot 工作目录 —— CLI 的 cwd 决定了它读哪份 `.zelto/`（ADR-112）
 * @param timeoutMs 等待上限
 */
export async function runCli(
  repoRoot: string,
  args: string[],
  timeoutMs: number = DEFAULT_MERGE_TIMEOUT_MS,
): Promise<CliRunResult> {
  const cli = locateCliEntry(repoRoot);
  if (!cli) {
    return {
      ok: false,
      reason:
        '找不到 zelto CLI 入口 —— 无法从驾驶舱执行这个动作。' + '请在终端里执行对应的 zelto 命令。',
    };
  }

  return new Promise<CliRunResult>((resolvePromise) => {
    let settled = false;
    const child = spawn(process.execPath, [cli, ...args], {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (c: Buffer) => {
      stdout += c.toString();
    });
    child.stderr?.on('data', (c: Buffer) => {
      stderr += c.toString();
    });

    // 超时上限 —— 超时**不等于回滚**（决策十一）：
    // 一个可能已部分执行的合并，回滚比不回滚更危险。
    //
    // ── ZD-079：掐**整棵进程树**，不是只掐 CLI 那一个进程 ─────────────
    //
    // 病灶（实测 NimRTC `version/v9` 交付，2026-12-08）：
    // 驾驶舱报「执行超时 —— 操作**可能已经执行了一部分**」，
    // 而 git 里的**事实**是：**tag 打了、合并完成了** —— 交付其实是**成功**的。
    //
    // 为什么会这样：`zelto version ship` 内部用 `execFileSync` 跑 git 子进程 ——
    // 那些 git **不是** CLI 进程的子进程，`child.kill()` **杀不到它们**
    // （Windows 上更杀不掉）。
    //
    // 于是「超时」的真实形态是：**CLI 死了，但 git 还在跑**，
    // 它**可以继续把这次交付做完** —— 而驾驶舱这边已经在报失败了。
    // 这就是「同一个操作，两个出口结论相反」的来源。
    //
    // ADR-055 早就为 agent 修过这个问题（`adapters/process-tree.ts`），
    // **驾驶舱这条路径一直没接上**。
    //
    // 修法：用 `killProcessTree` 杀干净（Windows `taskkill /T`、
    // POSIX 杀进程组），并给宽限后强杀。
    //
    // **但「杀干净」不等于「知道它做到哪一步了」** ——
    // 掐掉的瞬间可能已经打好了 tag。所以超时之后要**去查**
    // （见 `core/operation/diagnosis.ts`），给出「已完成 / 做了一半 / 没动过」
    // 三态，而不是笼统一句「可能部分执行」。
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      // 杀干净：先温和终止整棵树，宽限后再强杀。
      void killProcessTree(child.pid, { force: false });
      setTimeout(() => {
        void killProcessTree(child.pid, { force: true });
      }, 3000);
      resolvePromise({
        ok: false,
        timedOut: true,
        reason:
          `执行超时（${Math.round(timeoutMs / 1000)} 秒）—— ` +
          '正在查它到底做到哪一步了（请稍候）。',
        stdout,
        stderr,
      });
    }, timeoutMs);

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      // JSON 模式的 stdout 必须是**纯 JSON** —— CLI 侧保证这一点
      // （ADR-147 决策十二）。解析失败说明 CLI 改了输出形状，
      // 或者中途打了别的东西 —— 两种都得**说出来**，不能静默当成功。
      let data: unknown;
      let parseFailed = false;
      try {
        data = JSON.parse(stdout);
      } catch {
        parseFailed = true;
      }

      if (code !== 0) {
        // 失败时也可能带 JSON（结构化的错误结论）—— 有就带上。
        const reason = extractError(data) ?? (stderr.trim() || stdout.trim() || `退出码 ${code}`);
        resolvePromise({ ok: false, reason, data: parseFailed ? undefined : data, stdout, stderr });
        return;
      }

      if (parseFailed) {
        resolvePromise({
          ok: false,
          reason:
            'CLI 的输出不是预期的 JSON —— 无法确认操作结果。' + '请在终端里跑同一条命令看详情。',
          stdout,
          stderr,
        });
        return;
      }

      resolvePromise({ ok: true, data, stdout, stderr });
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({ ok: false, reason: `无法启动 zelto CLI：${err.message}` });
    });
  });
}

/**
 * 从结构化输出里挖出错误原因。
 *
 * merge 的 `--json` 失败时给 `error` 字段；ship 给 `error` 字段。
 * 挖不到就返回 null —— 调用方自己兜底。
 */
function extractError(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const err = (data as { error?: unknown }).error;
  if (typeof err === 'string' && err.trim() !== '') return err;
  return null;
}
