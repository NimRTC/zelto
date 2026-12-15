// zelto pretool hook — 运行时策略判定（多 harness，ADR-083）
//
// 作用：agent 每次写文件的那一刻就过一遍策略判定，而不是等到提交时（ADR-014）。
// 判定不触网、不调模型（C3）；每次判定写一条 append-only 事件（C4）。
//
// 协议（Claude Code / Codex）：
//   stdin  ← {"tool_name":"Write","tool_input":{"file_path":"..."},...}
//   stdout → {"hookSpecificOutput":{"hookEventName":"PreToolUse",
//              "permissionDecision":"allow|deny|ask",
//              "permissionDecisionReason":"..."}}
//   exit 0 = 已判定；exit 2 = 阻断错误（stderr 回灌给模型）
//
// 协议（Cursor）：
//   stdin  ← {"hook_event_name":"preToolUse","tool_name":"Write",
//              "tool_input":{"file_path":"..."},...}
//   stdout → {"permission":"allow|deny","user_message":"...","agent_message":"..."}
//   exit 0 = 已判定；exit 2 = 阻断
//
// 注意 Cursor 的响应字段是 **snake_case**（`user_message`/`agent_message`）——
// 写成 camelCase 的话 Cursor 会静默丢掉这两个字段。
//
// **判定内核与 harness 无关**（ADR-083 §1）：
// 各 harness 的输入先经 `harness.ts` 归一化成统一载荷，
// 判决再经它渲染回各 harness 的信封。
// 判定本身（judgeWriteTargets）一行都不因 harness 而变 ——
// 否则「越界」就变成了「取决于用什么 agent」的函数。
//
// 失败一律 fail closed：判定不了就拒绝写。

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';

// ADR-149 决策二：`src/hook/` 对 `src/core/events` 有一条**显式许可的窄依赖**
// —— 只借「上链 + 发号 + 加锁」这一个模块。
//
// 为什么必须共用一份实现：上链逻辑复制两份，迟早漂移，
// 而漂移的表现是「两份实现算不出同一个 hash」——
// 那比没有哈希链更糟（真篡改会混进假断链里）。
//
// 为什么这条依赖不违反 C2：C2 的字面约束是「core/ 不得 import adapters/」，
// hook 不在约束面里。真正要守的是「判定内核与编排层分离」——
// chain.ts 是纯 IO + 纯计算，不含判定逻辑，不触网、不调模型（C3）。
import { appendChainedEvent } from '../core/events/chain.js';
import {
  HookRuleCache,
  hookCacheRoot,
  isCiEnvironment,
  type RuleEvalVerdict,
  readPolicyAnchor,
} from './cache.js';

// ── 判定所需的数据结构 ──────────────────────────────────────────────────────

export type Verdict = 'allow' | 'deny';

export interface PreToolContext {
  /** 主仓库根：policy / reservation / 事件流都在这里 */
  projectRoot: string;
  /** agent 实际工作目录（worktree）；相对路径以此为基准 */
  worktreeRoot: string;
  /** 切片 id；null 表示「无切片」的策略模式 */
  sliceId: string | null;
  /** 该切片的写集预约；null 表示没有预约 */
  writes: string[] | null;
  /** policy.yaml 解析出的规则；null 表示策略文件缺失 */
  rules: Array<{
    id: string;
    match: { path?: string; operation?: string };
    action: 'allow' | 'deny' | 'ask';
    basis: string;
    guidance?: string;
    priority?: number;
  }> | null;
  /** 策略文件哈希 */
  policyVersion: string;
  /**
   * 任务文件里记录的「当前那一轮」runId（ADR-129 `task.runId`）。
   *
   * **不用于判定**，只用于在事件信封 `run` 字段上标 `derived:`（ADR-130）：
   * 任务状态可能已指向别的一轮、也可能比实际更旧，所以绝不能伪装成本轮
   * runId —— 有真 runId（`ZELTO_RUN_ID` / `--run-id`）时优先用真的。
   */
  taskRunId?: string | null;
}

export interface PreToolVerdict {
  decision: Verdict;
  reason: string;
  basis: string;
  ruleId: string | null;
  /** 相对 worktree 的路径 */
  path: string | null;
  /** 被判定为写入目标（相对路径） */
  targets: string[];
}

export interface PreToolPayload {
  tool_name?: string;
  tool_input?: {
    file_path?: string;
    notebook_path?: string;
    path?: string;
    command?: string;
    edits?: unknown[];
  };
  cwd?: string;
  session_id?: string;
  hook_event_name?: string;
  /** 归一化阶段判定出来的「只读工具」标记 */
  read_only?: boolean;
}

// ── 路径处理 ────────────────────────────────────────────────────────────────

import {
  type HarnessName,
  type NormalizedPayload,
  normalizePayload,
  READ_ONLY_TOOLS,
  renderDecision,
} from './harness.js';
import { isZeltoManagedSpecPath } from './managed-spec.js';
import {
  type AncestorRealpathCache,
  canonicalAbsolute,
  canonicalContainment,
  createAncestorRealpathCache,
  isCheckablePath,
} from './paths.js';
import { createContentHashReader, precheckTargets, resolvePrecheckCacheDir } from './precheck.js';
import { isProtectedPath, matchPath, toPosix } from './protected.js';
import { isGitIgnored } from './runtime-artifact.js';

export { isProtectedPath, matchPath, matchPathCaseInsensitive } from './protected.js';

/**
 * 把一次写入目标解析成「相对 worktree 的路径」。
 *
 * 返回 null 表示路径逃出了 worktree（越界到别处）。
 */
export function relativizeTarget(target: string, worktreeRoot: string): string | null {
  const abs = isAbsolute(target) ? resolve(target) : resolve(worktreeRoot, target);
  const rel = toPosix(relative(resolve(worktreeRoot), abs));
  if (rel === '') return null;
  if (rel.startsWith('../') || rel === '..') return null;
  return rel;
}

// ── 写目标提取 ──────────────────────────────────────────────────────────────

/** 直接作用于路径的命令：第一个非选项参数就是写入目标。 */
const PATH_TARGET_COMMANDS = new Set([
  'touch',
  'rm',
  'rmdir',
  'mkdir',
  'truncate',
  'shred',
  'tee',
  'install',
  'chmod',
  'chown',
  'chgrp',
  'ln',
  'dd',
]);

/** 目标 + 来源都是写入目标的命令（mv 会把源搬走）。 */
const MOVE_COMMANDS = new Set(['mv']);
/** 源只读、目标才是写入点的命令。 */
const COPY_COMMANDS = new Set(['cp']);

function tokenize(command: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    // 重定向符号是 token 边界：`cat > out.c` 的 `out.c` 是**重定向目标**，
    // 不是 `cat` 的参数。不切的话 `> out.c` 会变成 `cat` 的第一个非选项参数
    // （第二个写目标，重复但不致命）；更糟的是 `cmd < in` 的输入文件
    // 会被当成写入目标。
    //
    // 括号也算边界：未加引号的 `(` / `)` 在 shell 里是语法符号
    // （`(cmd 2>/dev/null)`），不是路径的一部分；真要写带括号的路径
    // 必须加引号，那时走的是上面的引号分支。
    if (
      ch === '>' ||
      ch === '<' ||
      ch === '&' ||
      ch === ';' ||
      ch === '|' ||
      ch === '(' ||
      ch === ')'
    ) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

/** 按 shell 分隔符把命令切成若干段（&& || ; | 换行）。 */
function splitSegments(command: string): string[] {
  return command
    .split(/\r?\n|&&|\|\||;|\|/g)
    .map((s) => s.trim())
    .filter(Boolean);
}

function nonFlagArgs(tokens: string[]): string[] {
  return tokens.filter((t) => !t.startsWith('-'));
}

/**
 * 去掉 heredoc 的正文（保留起始行本身）。
 *
 * `cat > out <<'EOF'` 之后到 `EOF` 之间的每一行都是**字面文本**，
 * 不是命令。不剥掉的话，正文里的 `>`、`<`、`|` 都会被当成 shell 语法
 * 解析出假的写目标（实测：C 源码里的 `#include <float.h>` 让 `unsigned`
 * 变成「重定向目标」）。
 *
 * 一行可以有多个 heredoc（`cat <<A <<B`），它们的正文按顺序依次出现，
 * 所以用一个队列而不是单个标记。
 *
 * 引号内的 `<<` 不算（`echo "a << b"`）。
 */
export function stripHeredocBodies(command: string): string {
  const lines = command.split('\n');
  const out: string[] = [];
  // 待消费的正文结束标记（按出现顺序）
  const pending: { delim: string; stripTabs: boolean }[] = [];

  for (const line of lines) {
    if (pending.length > 0) {
      const current = pending[0];
      const candidate = current.stripTabs ? line.replace(/^\t+/, '') : line;
      if (candidate.trimEnd() === current.delim) {
        // 结束标记这一行保留（它是 shell 语法的一部分，本身不含写目标）
        pending.shift();
        out.push('');
      }
      // 正文行整行丢弃
      continue;
    }

    out.push(line);
    // 从这一行里收集 heredoc 起始标记（引号外的 `<<`，排除 `<<<`）
    let quote: '"' | "'" | null = null;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (quote) {
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch !== '<' || line[i + 1] !== '<') continue;
      if (line[i + 2] === '<') {
        i += 2; // `<<<` 是 here-string，不是 heredoc
        continue;
      }
      let j = i + 2;
      let stripTabs = false;
      if (line[j] === '-') {
        stripTabs = true;
        j++;
      }
      while (j < line.length && (line[j] === ' ' || line[j] === '\t')) j++;
      let delim = '';
      const dq = line[j] === '"' || line[j] === "'" ? line[j] : null;
      if (dq) j++;
      while (j < line.length && (dq ? line[j] !== dq : !/[\s;|&<>()]/.test(line[j]))) {
        delim += line[j];
        j++;
      }
      if (delim) pending.push({ delim, stripTabs });
      i = j;
    }
  }
  return out.join('\n');
}

/**
 * 从一条 shell 命令里抽出**重定向**的写入目标。
 *
 * 为什么要自己扫而不是用正则：正则分不清「引号里的 `>`」与
 * 「引号外的 `>`」。原实现直接在原串上扫 `>{1,2}\s*(\S+)`，
 * 于是 `awk 'NR>100'` 里的 `100` 被当成「重定向到文件 100」，
 * 拿这个假目标去判写集 —— 判定结果是「越界」，把一条完全无害的
 * 命令拦掉了。
 *
 * 真实案例：nimrtc-zelto 的 `v1-exception-handling` 切片里，
 * agent 跑 `awk 'NR>100{...}'` 被 hook 判成越界写入 `100`。
 *
 * 这里按字符扫，跟踪引号状态：
 *   - 引号外的 `>` / `>>` / `&>` → 真的重定向，取后面的目标；
 *   - 引号内的 `>` → 普通字符，忽略；
 *   - `>&` / `2>&1` → 文件描述符复制，不是写文件，忽略；
 *   - heredoc（`<<'EOF'` / `<<EOF` / `<<-EOF`）的**正文整段跳过**：
 *     正文是任意文本，里面出现 `>` 只是字面字符，不是重定向。
 *
 * 最后一条是实测出来的（nimrtc v1.4.x，2026-12-10，s1-vp9-svc-send）：
 * agent 写 `cat > build/probe/shim.c <<'EOF'` 的 heredoc，正文里有一行
 * `#include <float.h>`。扫描器不认 heredoc，把 `<float.h>` 结尾的那个 `>`
 * 当成重定向，于是下一个词 `unsigned` 变成「写入目标」，
 * 命令被以「写入目标 "unsigned" 不在写集内」拦下 —— 拦的是 C 源码里的
 * `unsigned`。agent 只能改用别的方式写文件，白烧一轮。
 */
export function extractRedirectTargets(command: string): string[] {
  const targets: string[] = [];
  let i = 0;
  let quote: '"' | "'" | null = null;

  while (i < command.length) {
    const ch = command[i];

    // ── 引号内：只找配对的结束引号，其余字符全部忽略 ──
    if (quote) {
      if (ch === quote) quote = null;
      i++;
      continue;
    }

    // ── 进入引号 ──
    if (ch === '"' || ch === "'") {
      quote = ch;
      i++;
      continue;
    }

    // ── 文件描述符复制（`>&` / `2>&1`）：不是写文件 ──
    if (ch === '>' && command[i + 1] === '&') {
      i += 2;
      // 跳过 `>&N` 的目标
      while (i < command.length && /[0-9]/.test(command[i])) i++;
      continue;
    }

    // ── 真正的重定向 ──
    if (ch === '>') {
      i++;
      // `>>` 是追加，同样是写
      if (command[i] === '>') i++;

      // 跳过空白
      while (i < command.length && /\s/.test(command[i])) i++;

      // 读目标：引号包裹的取引号内内容，否则取到空白/分隔符为止
      let target = '';
      if (command[i] === '"' || command[i] === "'") {
        const q = command[i];
        i++;
        while (i < command.length && command[i] !== q) {
          target += command[i];
          i++;
        }
        i++; // 跳过结束引号
      } else {
        while (i < command.length && !/[\s"';&|<>()]/.test(command[i])) {
          target += command[i];
          i++;
        }
      }

      if (target && target !== '&1' && target !== '&2') targets.push(target);
      continue;
    }

    i++;
  }

  return targets;
}

/**
 * 从一条 shell 命令里抽出「可能被写」的路径。
 *
 * 这是保守的静态分析，不是 shell 解析器：
 * - 重定向目标（`> file`、`>> file`、`2> file`）
 * - 已知写文件命令的参数（touch/rm/mv/cp/mkdir/tee/sed -i …）
 *
 * 抽不出目标就返回空数组 —— 此时不拦截。任意解释器
 * （`node -e "fs.writeFileSync(...)"`）里的写目标无法静态得出，
 * 由运行后审计兜底（ADR-014 §5）。
 */
export function extractBashWriteTargets(command: string): string[] {
  const targets: string[] = [];

  // 先把 heredoc 正文剥掉：正文是字面文本，里面的 `>` / `<` 不是 shell 语法
  // （见 stripHeredocBodies 的头注释）。
  const source = stripHeredocBodies(command);

  // 1. 重定向
  targets.push(...extractRedirectTargets(source));

  // 2. 写文件命令
  for (const segment of splitSegments(source)) {
    const tokens = tokenize(segment);
    if (tokens.length === 0) continue;
    const cmd = basename(tokens[0]).toLowerCase();
    const args = tokens.slice(1);

    if (PATH_TARGET_COMMANDS.has(cmd)) {
      if (cmd === 'tee') {
        targets.push(...nonFlagArgs(args));
      } else if (cmd === 'dd') {
        const of = args.find((a) => a.startsWith('of='));
        if (of) targets.push(of.slice(3));
      } else if (cmd === 'ln') {
        targets.push(...nonFlagArgs(args).slice(0, 2));
      } else {
        const first = nonFlagArgs(args)[0];
        if (first) targets.push(first);
      }
      continue;
    }

    if (MOVE_COMMANDS.has(cmd)) {
      targets.push(...nonFlagArgs(args).slice(0, 2));
      continue;
    }

    if (COPY_COMMANDS.has(cmd)) {
      const dest = nonFlagArgs(args)[1];
      if (dest) targets.push(dest);
      continue;
    }

    if (cmd === 'sed' || cmd === 'perl') {
      const inPlace = args.some((a) => a.startsWith('-') && a.includes('i') && !a.startsWith('--'));
      if (inPlace) {
        const files = nonFlagArgs(args).slice(1);
        targets.push(...files);
      }
      continue;
    }

    if (cmd === 'git') {
      const sub = args[0];
      if (sub === 'apply') {
        targets.push(...nonFlagArgs(args.slice(1)));
      } else if (sub === 'restore' || sub === 'checkout') {
        const dashDash = args.indexOf('--');
        if (dashDash >= 0) targets.push(...args.slice(dashDash + 1));
      }
    }
  }

  return targets
    .map((t) => normalizeShellPath(t, command))
    .filter((t) => t && t !== '-' && t !== '/dev/null');
}

/**
 * 把一个 shell 写目标换成**这台机器上真实的路径**。
 *
 * 两件事，都只在 Windows 上真的起作用（POSIX 上原样返回）：
 *
 * 1. **MSYS / Git Bash 风格路径**：agent 的 shell 是 Git Bash 时，
 *    `/tmp/a.log` 与 `/c/Users/x` 是真实存在的路径，而 Node 的
 *    `path.resolve` 会把它们读成「当前盘符下的 \tmp\a.log」——
 *    于是一个无害的临时日志变成「在隔离目录之外，越界」。
 *    实测（nimrtc v1.4.x，12-10）：`/tmp/b4run$i.log`、`/tmp/vpx_libvpx.cfg`、
 *    `/tmp/build_vp9.log`、`/c/Users/Administrator/AppData/Local/Temp/h265_list.txt`
 *    全部被拦。只映射两种**无歧义**的形态（`/<盘符>/…` 与 `/tmp/…`），
 *    其余 POSIX 路径原样保留（判不了就按原样判，不猜）。
 *
 * 2. **`$TEMP` / `$TMP` / `$TMPDIR` 前缀**：展开成 `os.tmpdir()`。
 *    只在命令里**没有给这个变量赋值**时展开（`TEMP=src; > $TEMP/x`
 *    这种改写不能被展开成临时目录）。
 *
 * 不改变保护域判定：映射后的路径照常过 containment / 保护域 / 写集，
 * 临时目录里的目标也只是走 ADR-167 的「运行期产物」豁免。
 */
export function normalizeShellPath(target: string, command: string): string {
  if (process.platform !== 'win32') return target;

  // ── 1. $TEMP 一类 ──
  const envMatch = /^\$(?:\{)?(TEMP|TMP|TMPDIR)(?:\})?(?:\/|\\|$)/i.exec(target);
  if (envMatch) {
    const name = envMatch[1].toUpperCase();
    const assigned = new RegExp(`(^|[\\s;&|(])${name}=`, 'i').test(command);
    if (!assigned) {
      const rest = target.slice(envMatch[0].length);
      return rest ? join(tmpdir(), rest) : tmpdir();
    }
    return target;
  }

  // ── 2. MSYS 形态 ──
  // 只处理单斜杠开头（`//server/share` 是 UNC，不动）
  if (!target.startsWith('/') || target.startsWith('//')) return target;
  // `/c/Users/...` → `C:/Users/...`
  const drive = /^\/([A-Za-z])(?=\/|$)/.exec(target);
  if (drive) return `${drive[1].toUpperCase()}:${target.slice(2)}`;
  // `/tmp/...` → 系统临时目录
  if (target === '/tmp' || target.startsWith('/tmp/')) {
    return join(tmpdir(), target.slice('/tmp'.length));
  }
  return target;
}

/**
 * 从一次工具调用里抽出全部写入目标。
 *
 * Write / Edit / MultiEdit → tool_input.file_path
 * NotebookEdit            → tool_input.notebook_path
 * Bash                    → 静态分析命令里的写目标
 */
export function extractWriteTargets(payload: PreToolPayload): string[] {
  const tool = payload.tool_name ?? '';
  const input = payload.tool_input ?? {};

  // 只读工具 → 没有写入目标。
  //
  // 这一步必须显式做：归一化的兜底是「工具名不认识 → 找路径字段」，
  // 而 Read/Grep/List 这类工具**也带路径字段**。
  // 不显式豁免的话，agent 读一个写集外的文件会被判成
  // 「越界写入」—— 把「不许写」误判成「不许看」，
  // agent 连查资料都做不了。
  if (payload.read_only === true || READ_ONLY_TOOLS.has(tool)) {
    return [];
  }

  if (tool === 'Write' || tool === 'Edit' || tool === 'MultiEdit') {
    return input.file_path ? [input.file_path] : [];
  }
  if (tool === 'NotebookEdit') {
    return input.notebook_path ? [input.notebook_path] : [];
  }
  if (tool === 'Bash' || tool === 'BashOutput') {
    return input.command ? extractBashWriteTargets(input.command) : [];
  }
  // 兜底：任何带路径的工具
  const fallback = input.file_path ?? input.notebook_path ?? input.path;
  return fallback ? [fallback] : [];
}

// ── 策略判定 ────────────────────────────────────────────────────────────────

/**
 * 按 zelto 的策略语义评估一条规则集合。
 *
 * 与 core/policy/engine.ts 的 evaluatePolicy 保持同一套规则：
 * 保护域 → 路径逃逸 → zelto 托管的规格文件（ADR-054）→ deny 优先 →
 * 首个 allow/ask → 默认 deny。
 *
 * `cache` 可选（ADR-174 §3.5）：传了则先查缓存、命中直接返回，
 * 未命中算完写回。缓存只复用**纯函数结果**（策略 + 路径 + 操作都在键里），
 * 命中与否结论必然一致。
 */
export function evaluateRules(
  rules: NonNullable<PreToolContext['rules']>,
  path: string,
  operation: string,
  cache?: HookRuleCache,
): RuleEvalVerdict {
  if (cache) {
    const hit = cache.read(path, operation);
    if (hit) return hit;
  }
  const verdict = computeRuleVerdict(rules, path, operation);
  if (cache) cache.write(path, operation, verdict);
  return verdict;
}

function computeRuleVerdict(
  rules: NonNullable<PreToolContext['rules']>,
  path: string,
  operation: string,
): RuleEvalVerdict {
  const sorted = [...rules].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
  let finalAction: 'allow' | 'deny' | 'ask' | null = null;
  let matched: (typeof sorted)[number] | null = null;

  for (const rule of sorted) {
    if (rule.match.path && !matchPath(rule.match.path, path)) continue;
    if (rule.match.operation && rule.match.operation !== operation) continue;

    if (rule.action === 'deny') {
      return {
        action: 'deny',
        ruleId: rule.id,
        basis: rule.basis,
        guidance: rule.guidance ?? null,
      };
    }
    if (finalAction === null) {
      finalAction = rule.action;
      matched = rule;
    }
  }

  if (finalAction && matched) {
    return {
      action: finalAction,
      ruleId: matched.id,
      basis: matched.basis,
      guidance: matched.guidance ?? null,
    };
  }

  // 兜底：default deny —— 例外是 zelto 托管的规格文件（ADR-054）。
  //
  // 与提交时刻同一口径：这些文件是 zelto 自己写的。
  // 放在兜底这一档、而不是判定之前就放行：策略里显式写的 deny 规则
  // 必须仍然拦得住。
  //
  // 放行不放松 agent 的边界 —— `judgeWriteTargets` 的第 3 步
  // （写集预约）在策略判定**之前**就判过了：规格文件不在 agent 的
  // 写集里，agent 写它照样被拦。
  if (operation === 'write' && isZeltoManagedSpecPath(path)) {
    return {
      action: 'allow',
      ruleId: 'zelto:managed-spec',
      basis: 'zelto:managed-spec',
      guidance: null,
    };
  }

  return { action: 'deny', ruleId: 'default', basis: 'policy.yaml#default', guidance: null };
}

/**
 * 判定一次工具调用是否可以写。
 *
 * 判定顺序（约束优先）：
 * 1. 路径逃逸（写到 worktree 之外；符号链接感知，ADR-134）
 * 2. 保护域（策略规则改不动）
 * 3. 写集预约（切片只能写自己 writes 内的路径）
 * 4. policy.yaml 规则
 *
 * 入参是三态（ADR-135）：`string[]` 是「完整读到的写目标，就这些」；
 * `'unknown'` 是「读不全 —— 可能还有别的写目标」，直接拒绝（fail closed），
 * 不得把它当成「这次没写东西」。
 */
export function judgeWriteTargets(
  targets: string[] | 'unknown',
  ctx: PreToolContext,
  cache?: HookRuleCache,
): PreToolVerdict {
  if (targets === 'unknown') {
    // 「读不全」≠「没有写目标」。审计不能把一次越界尝试读成「没写东西」
    // （ADR-135 决策五），所以 basis/reason 都指明是「读不完整」。
    return {
      decision: 'deny',
      reason: '改动集读不完整，无法确认写入范围，默认拒绝。',
      basis: 'acp:incomplete-targets',
      ruleId: 'acp:incomplete-targets',
      path: null,
      targets: [],
    };
  }

  const empty: PreToolVerdict = {
    decision: 'allow',
    reason: '没有可判定的写入目标',
    basis: 'hook:no-target',
    ruleId: null,
    path: null,
    targets: [],
  };

  if (targets.length === 0) return empty;

  // ── 形状闸门（ADR-136）─────────────────────────────────────────────
  //
  // 「这个值是不是一条路径」必须在归一化**之前**回答 ——
  // 归一化只会把 `file:///etc/passwd` 变成 `<worktree>/file:/etc/passwd`
  // （落在 worktree 内、可能落在写集内 → 放行），而 agent 真正要写的是
  // `/etc/passwd`。
  //
  // **为什么闸门在这里（判定内核），不在各路线的提取层**：
  // 提取层过滤掉畸形值 = 提取结果为空 = `judgeWriteTargets([])` = **放行**
  // （空目标是 allow，不是 deny —— 见 ADR-136 决策四之一）。
  // 静默过滤 = 把「可能有写目标」当成「没有写目标」。
  //
  // 判定内核是所有路线唯一共用的收口点（ACP 的 judgeAcpPermission()
  // 与 hook 的 runPreTool() 都调它）—— 所以一处就够。
  for (const target of targets) {
    if (isCheckablePath(target)) continue;
    return {
      decision: 'deny',
      reason: `写入目标 "${target}" 不是合法路径，无法确认它指向哪个文件，默认拒绝。`,
      basis: 'hook:malformed-path',
      ruleId: 'hook:malformed-path',
      path: null,
      targets: [...targets],
    };
  }

  const relativeTargets: string[] = [];
  // 运行期一次性产物（ZD-052 / ADR-167）：被 git 忽略的工作区内路径，
  // 或落在系统临时目录里的路径。它们不参与写集判定，策略里也只有
  // **显式 deny** 能拦住它们（保护域照旧，C5 一条不动）。
  const runtimeArtifacts = new Set<string>();
  // 单次判定批次内共享的祖先 realpath 缓存（ADR-134 决策四）。
  const canonicalCache = createAncestorRealpathCache();
  // git-ignore 查询缓存（同一次判定里同一路径只查一次）。
  const ignoreCache = new Map<string, boolean>();

  for (const target of targets) {
    // 1. 路径逃逸（符号链接感知，ADR-134）
    //
    // 用 canonical 相对路径判定：词法路径可被 junction/symlink 绕过
    // （worktree 内一个指向外部的链接，词法上仍「在 worktree 内」）。
    // realpath 解析失败（ELOOP / 悬空链接 / 权限）与真越界都拒绝，
    // 但 reason 要能区分（ADR-134 决策三）。
    const containment = canonicalContainment(target, ctx.worktreeRoot, canonicalCache);
    if (containment.kind !== 'inside') {
      if (containment.kind === 'unresolvable') {
        return {
          decision: 'deny',
          reason: `写入目标 "${target}" 无法解析真实路径（可能是符号链接或权限问题），默认拒绝。`,
          basis: 'AGENTS.md#禁区',
          ruleId: 'protected:0a',
          path: null,
          targets: [...relativeTargets, target],
        };
      }
      // ADR-167 决策二：系统临时目录里的写入是**运行期一次性产物**
      // （构建日志、临时输出），不是「动了别人的文件」。
      //
      // 但保护域先判（决策四，C5）：目标若落在项目根内的保护域
      // （`policy/**`、`.zelto/**`…），即使是临时目录下的路径也拒绝。
      if (isSystemTempArtifact(target, ctx.worktreeRoot, canonicalCache)) {
        const protectedRel = protectedPathUnderRoot(target, ctx, canonicalCache);
        if (protectedRel !== null) {
          return {
            decision: 'deny',
            reason: `写入目标 "${protectedRel}" 位于保护域，不允许修改。`,
            basis: 'AGENTS.md#禁区',
            ruleId: 'protected:0b',
            path: protectedRel,
            targets: [...relativeTargets, protectedRel],
          };
        }
        runtimeArtifacts.add(target);
        continue;
      }
      return {
        decision: 'deny',
        reason: `写入目标 "${target}" 在隔离目录之外，越界。`,
        basis: 'AGENTS.md#禁区',
        ruleId: 'protected:0a',
        path: null,
        targets: [...relativeTargets, target],
      };
    }
    const rel = containment.rel;
    relativeTargets.push(rel);

    // 2. 保护域
    //
    // 保护域在产物豁免**之前**判：C5 是硬约束，`.zelto/**`、`policy/**`
    // 即使被 gitignore（`.zelto/` 正是被忽略的）也不放行。
    if (isProtectedPath(rel)) {
      return {
        decision: 'deny',
        reason: `写入目标 "${rel}" 位于保护域，不允许修改。`,
        basis: 'AGENTS.md#禁区',
        ruleId: 'protected:0b',
        path: rel,
        targets: [...relativeTargets],
      };
    }

    // 运行期产物判据（ADR-167 决策一）：被项目 .gitignore 忽略的路径。
    // 跟随项目自己的忽略规则，不另立清单。
    if (isGitIgnored(ctx.worktreeRoot, rel, ignoreCache)) {
      runtimeArtifacts.add(rel);
    }

    // 3. 写集预约（运行期产物不判：它们不是交付物，见 ADR-167）
    if (ctx.sliceId !== null && !runtimeArtifacts.has(rel)) {
      if (ctx.writes === null) {
        return {
          decision: 'deny',
          reason: `切片 "${ctx.sliceId}" 没有生效中的写集预约，无法确认写入是否越界，默认拒绝。`,
          basis: 'reservation:missing',
          ruleId: 'reservation:missing',
          path: rel,
          targets: [...relativeTargets],
        };
      }
      if (!pathInWriteSet(rel, ctx.writes)) {
        return {
          decision: 'deny',
          reason:
            `写入目标 "${rel}" 不在切片 "${ctx.sliceId}" 的写集内` +
            `（允许：${ctx.writes.join(', ') || '(空)'}）。` +
            `如需修改，请先由人批准扩大写集。`,
          basis: `slice:${ctx.sliceId}#writes`,
          ruleId: `writes:${ctx.sliceId}`,
          path: rel,
          targets: [...relativeTargets],
        };
      }
    }
  }

  // 4. policy.yaml 规则
  //
  // 运行期产物（ADR-167 决策三）：只有**显式 deny 规则**能拦住它们。
  // 「写集外」和「兜底 default deny」都不再拦 —— 那正是本缺陷要修的两刀。
  // ask 仍然拒绝（非交互运行拿不到确认，与其它路径同一口径）。
  // 保护域已在第 2 步判过，C5 一点没松。
  if (ctx.rules === null) {
    // 没有策略文件：有写集预约就以写集为准；否则无从判定，fail closed。
    // 例外：全部目标都是运行期产物时不必判策略（它们不是交付物）。
    const allRuntimeArtifacts = relativeTargets.every((p) => runtimeArtifacts.has(p));
    if (ctx.sliceId !== null || allRuntimeArtifacts) {
      return {
        decision: 'allow',
        reason:
          ctx.sliceId !== null
            ? '没有 policy/policy.yaml，以写集预约为准。'
            : '没有 policy/policy.yaml，且写入目标都是运行期产物。',
        basis: 'reservation:only',
        ruleId: null,
        path: relativeTargets[0] ?? null,
        targets: relativeTargets,
      };
    }
    return {
      decision: 'deny',
      reason: '缺少 policy/policy.yaml，无法判定，默认拒绝写入。',
      basis: 'policy:missing',
      ruleId: 'policy:missing',
      path: relativeTargets[0] ?? null,
      targets: relativeTargets,
    };
  }

  for (const rel of relativeTargets) {
    const result = evaluateRules(ctx.rules, rel, 'write', cache);
    const isRuntimeArtifact = runtimeArtifacts.has(rel);
    if (result.action === 'deny') {
      // 运行期产物只服从显式 deny 规则（`default` 是兜底拒绝，不是策略意图）。
      if (isRuntimeArtifact && result.ruleId === 'default') {
        continue;
      }
      // ADR-046 豁免：本片验收文件在写集里时，`deny-acceptance-direct`
      // 不拦 —— 写集是人批准的边界（freeze 钉住），「写集里有本片验收文件」
      // 正是「对应规格一起改」的已批准形态（AGENTS.md 禁区-5 的例外分支）。
      // 写集预约（第 3 步）已先判过：不在写集里的验收文件照样被拦。
      // 不放宽其它 deny 规则。
      if (
        result.ruleId === 'deny-acceptance-direct' &&
        ctx.sliceId !== null &&
        ctx.writes !== null &&
        pathInWriteSet(rel, ctx.writes) &&
        (rel === 'tests/acceptance' || rel.startsWith('tests/acceptance/'))
      ) {
        continue;
      }
      return {
        decision: 'deny',
        reason: result.guidance ?? `策略拒绝写入 "${rel}"（规则 ${result.ruleId}）。`,
        basis: result.basis,
        ruleId: result.ruleId,
        path: rel,
        targets: relativeTargets,
      };
    }
    if (result.action === 'ask') {
      // zelto 的运行是非交互的，ask 无法真正落到人身上 → fail closed
      return {
        decision: 'deny',
        reason:
          `策略规则 "${result.ruleId}" 要求人工确认后才能写入 "${rel}"，` +
          `但当前是非交互运行，无法取得确认，默认拒绝。`,
        basis: result.basis,
        ruleId: result.ruleId,
        path: rel,
        targets: relativeTargets,
      };
    }
  }

  return {
    decision: 'allow',
    reason: '在写集与策略允许范围内。',
    basis: 'policy:allow',
    ruleId: null,
    path: relativeTargets[0] ?? null,
    targets: relativeTargets,
  };
}

// ── 运行期产物 ──────────────────────────────────────────────────────────────

/**
 * 目标是否落在**系统临时目录**里（ZD-052 / ADR-167 决策二）。
 *
 * 三条都要满足：
 *   1. **请求的路径**（词法解析后）在临时目录下；
 *   2. **请求的路径**不在 worktree 内 —— 在 worktree 内的路径归写集 /
 *      ADR-134 containment 管，一个指向外部的 junction 不能靠「落点在
 *      临时目录」被豁免成产物（那正是逃逸）；
 *   3. **canonical 落点**也在临时目录下（`os.tmpdir()` 自己也可能经过
 *      符号链接，所以两侧都做 canonical 解析再比较）。
 *
 * 解析失败 → false（不豁免，fail closed，ADR-134 决策三）。
 */
export function isSystemTempArtifact(
  target: string,
  worktreeRoot: string,
  cache: AncestorRealpathCache = createAncestorRealpathCache(),
): boolean {
  const temp = resolve(tmpdir());
  const lexical = resolve(worktreeRoot, target);

  // 1. 词法上在临时目录下
  const lexicalRelTemp = relative(temp, lexical);
  if (lexicalRelTemp === '' || lexicalRelTemp.startsWith('..') || isAbsolute(lexicalRelTemp)) {
    return false;
  }

  // 2. 词法上不在 worktree 内（worktree 内的路径不是「临时产物」）
  const lexicalRelWt = relative(resolve(worktreeRoot), lexical);
  if (!lexicalRelWt.startsWith('..') && !isAbsolute(lexicalRelWt)) return false;

  // 3. canonical 落点也在临时目录下
  const canonicalTarget = canonicalAbsolute(target, worktreeRoot, cache);
  if (canonicalTarget === null) return false;
  const canonicalTemp = canonicalAbsolute(temp, worktreeRoot, cache);
  if (canonicalTemp === null) return false;

  const rel = relative(canonicalTemp, canonicalTarget);
  // rel 为空 = 就是临时目录本身（不豁免：它不是产物文件）。
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

/**
 * 临时目录里的目标若落在**项目根**内的保护域，返回相对项目根的路径；否则 null。
 *
 * 为什么要单独判：`os.tmpdir()` 常常就是测试/CI 的项目根所在
 * （`mkdtempSync(join(tmpdir(), …))`），于是「在临时目录里」与
 * 「在项目根里」可以同时成立。保护域是硬约束（C5），
 * 不能因为路径恰好在临时目录下就被产物豁免绕过。
 */
function protectedPathUnderRoot(
  target: string,
  ctx: PreToolContext,
  cache: AncestorRealpathCache,
): string | null {
  const canonicalTarget = canonicalAbsolute(target, ctx.worktreeRoot, cache);
  if (canonicalTarget === null) return null;
  const canonicalProject = canonicalAbsolute(ctx.projectRoot, ctx.worktreeRoot, cache);
  if (canonicalProject === null) return null;

  const rel = relative(canonicalProject, canonicalTarget);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return null;
  const relPosix = toPosix(rel);
  return isProtectedPath(relPosix) ? relPosix : null;
}

// ── 写集匹配 ────────────────────────────────────────────────────────────────

/**
 * 某个路径是否落在写集内。
 *
 * 与 `core/pathspec/index.ts` 的 pathInWriteSet 同规则；这里独立一份是因为
 * hook 必须能被单独编译分发（不依赖 core 的其余部分）。
 */
export function pathInWriteSet(filePath: string, writes: string[]): boolean {
  const normalized = toPosix(filePath);
  for (const raw of writes) {
    const pattern = toPosix(raw);
    if (!pattern) continue;
    if (pattern.includes('*') && matchPath(pattern, normalized)) return true;
    const dir = pattern.endsWith('/') ? pattern.slice(0, -1) : pattern;
    if (!dir.includes('*') && (normalized === dir || normalized.startsWith(`${dir}/`))) {
      return true;
    }
  }
  return false;
}

// ── 事件写盘（C4） ───────────────────────────────────────────────────────────

/**
 * hook 拿锁的超时（毫秒）。
 *
 * **为什么这么短**（ADR-149 决策三之三）：hook 在 agent 的关键路径上 ——
 * agent 每写一个文件都要过一遍判定。锁等待时间直接加到每一次写操作上，
 * 而且 hook 卡住 = agent 卡住 = 人以为 zelto 死了。
 *
 * 200ms 足够覆盖「另一个进程正在写一条事件」的正常情况
 * （临界区只做「读一个文件 + 写一行」，毫秒级）。
 */
const HOOK_LOCK_TIMEOUT_MS = 200;

/**
 * 追加一条事件。写盘失败**不影响判定结果** —— 判定已经做完了。
 *
 * **走共享上链原语**（ADR-149 决策一）：以前这里用裸 `appendFileSync`，
 * 不读链尾、不算 hash、不写 `prevHash` —— 于是 hook 每写一条事件，
 * 就在链中间插进一条**没有 hash 的事件**，链从此 `broken`。
 * 实测 223 片里 10 片 broken，未上链事件 100% 是 `policy.decision`、
 * actor 100% 是 `hook`。
 *
 * **依赖说明**（ADR-149 决策二）：`src/hook/` 对 `src/core/events/chain.ts`
 * 有一条**显式许可的窄依赖** —— 只借「上链 + 发号 + 加锁」这一个模块。
 * 该模块不含任何判定逻辑、不触网、不调模型（C3），
 * 依赖方向仍然是单向向下（hook → core/events）。
 *
 * @param runRef 本轮运行的引用（ADR-130）：真 runId 原样填；推导值带
 *   `derived:` 前缀；null → 信封 `run` 留 null、payload 不带 `runId`。
 *   有就同时写进信封 `run` 与 payload —— 前者给按轮聚合的消费者，
 *   后者给不解包信封的消费者。
 */
export function appendDecisionEvent(
  projectRoot: string,
  sliceId: string,
  payload: Record<string, unknown>,
  runRef: string | null = null,
): void {
  try {
    const eventFile = join(projectRoot, '.zelto', 'events', sliceId, 'events.jsonl');
    const written = appendChainedEvent({
      eventFile,
      slice: sliceId,
      type: 'policy.decision',
      actor: 'hook',
      payload: runRef ? { ...payload, runId: runRef } : payload,
      run: runRef,
      // 拿不到锁就**不阻塞判定**（决策三之三）——
      // 但**不能静默丢事件**：静默 = 证据凭空消失 = 违反 C4。
      onLockTimeout: 'return-null',
      lock: { timeoutMs: HOOK_LOCK_TIMEOUT_MS },
    });
    if (!written) {
      process.stderr.write(
        `[zelto hook] 事件未上链（拿不到事件流锁，${sliceId}）—— 本次判定未进入事件流\n`,
      );
    }
  } catch (err) {
    // 事件写盘失败不阻断判定 ——
    // 但**必须留下痕迹**：静默吞掉 = 证据凭空消失 = 违反 C4。
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[zelto hook] 事件写入失败（${sliceId}）：${message}\n`);
  }
}

// ── 主流程 ──────────────────────────────────────────────────────────────────

/** 无切片模式下事件落到这个「切片」名下。 */
export const POLICY_ONLY_SLICE = '_hook';

interface HookArgs {
  projectRoot: string;
  worktreeRoot: string;
  sliceId: string | null;
  /** 哪个 harness 触发的这次判定（ADR-083） */
  harness: HarnessName;
  /**
   * 本轮的 runId（ADR-129 / ADR-130）。
   *
   * 由**运行进程**（前台 / 主管 / 并行 / 续跑）在拉起 agent 时经环境变量
   * `ZELTO_RUN_ID` 传入；hook 进程**不自己推断**「当前是哪一轮」
   * （不读任务文件、不看最新会话文件 —— ADR-129 明令禁止）。
   * 取不到就是 null：如实留空，不猜。
   */
  runId: string | null;
}

export function parseArgs(argv: string[]): HookArgs {
  let projectRoot = process.env.ZELTO_PROJECT_ROOT ?? process.cwd();
  let worktreeRoot = '';
  let sliceId: string | null = process.env.ZELTO_SLICE_ID ?? null;
  let runId: string | null = process.env.ZELTO_RUN_ID || null;
  // 默认 Claude Code —— 保持旧调用方式（不带 --harness）的行为不变。
  let harness: HarnessName = 'claude-code';

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--project-root' && argv[i + 1]) projectRoot = argv[++i];
    else if (arg === '--worktree' && argv[i + 1]) worktreeRoot = argv[++i];
    else if (arg === '--slice' && argv[i + 1]) sliceId = argv[++i];
    // 显式命令行覆盖环境变量（调试 / 测试用）
    else if (arg === '--run-id' && argv[i + 1]) runId = argv[++i] || null;
    else if (arg === '--harness' && argv[i + 1]) {
      const value = argv[++i];
      if (value === 'cursor' || value === 'codex' || value === 'claude-code') {
        harness = value;
      }
    }
  }

  const root = resolve(projectRoot);
  return {
    projectRoot: root,
    worktreeRoot: worktreeRoot ? resolve(worktreeRoot) : root,
    sliceId,
    harness,
    runId,
  };
}

function loadRules(projectRoot: string): { rules: PreToolContext['rules']; version: string } {
  const policyPath = join(projectRoot, 'policy', 'policy.yaml');
  if (!existsSync(policyPath)) {
    return { rules: null, version: 'unknown' };
  }
  const content = readFileSync(policyPath, 'utf-8');
  const version = `sha256:${createHash('sha256').update(content).digest('hex')}`;
  const rules = parsePolicyRules(content);
  return { rules, version };
}

/** 去掉包裹整个字符串的成对引号（单引号与双引号等价）——ADR-028。 */
function stripSurroundingQuotes(s: string): string {
  if (s.length >= 2) {
    const first = s[0];
    const last = s[s.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return s.slice(1, -1);
    }
  }
  return s;
}

/** 解析行内 `match: { ... }` —— 按键值对解析，键序无关、引号风格无关（ADR-028）。 */
function parseInlineMatch(body: string): { path?: string; operation?: string } | null {
  const trimmed = body.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;

  const inner = trimmed.slice(1, -1).trim();
  if (inner === '') return {};

  const result: { path?: string; operation?: string } = {};
  for (const part of inner.split(',')) {
    const segment = part.trim();
    if (segment === '') continue;

    const sep = segment.indexOf(':');
    if (sep < 0) continue;

    const key = stripSurroundingQuotes(segment.slice(0, sep).trim());
    const value = stripSurroundingQuotes(segment.slice(sep + 1).trim());
    if (key === 'path') result.path = value;
    else if (key === 'operation') result.operation = value;
  }
  return result;
}

/** 解析 policy.yaml 的 rules 段（与 core/policy/yaml.ts 同一套行内语法）。
 * `arch:` 段直接忽略 —— 逐写判定只看写规则（ADR-027 §2.3），
 * 不跳过的话里面的 `action:` 会贴到最后一条 rule 上造成污染。 */
export function parsePolicyRules(content: string): NonNullable<PreToolContext['rules']> {
  const rules: NonNullable<PreToolContext['rules']> = [];
  let current: Record<string, unknown> | null = null;
  let inArch = false;

  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith('#') || trimmed === '') continue;

    if (trimmed === 'arch:') {
      if (current?.id) {
        rules.push(current as never);
        current = null;
      }
      inArch = true;
      continue;
    }
    if (trimmed === 'rules:') {
      inArch = false;
      continue;
    }
    if (inArch) continue;

    if (trimmed.startsWith('- id:')) {
      if (current?.id) rules.push(current as never);
      current = { id: trimmed.slice(5).trim(), match: {} };
      continue;
    }
    if (!current) continue;

    const inline = parseInlineMatch(trimmed.slice(6));
    if (inline) {
      current.match = { ...(current.match as object), ...inline };
      continue;
    }
    if (trimmed.startsWith('path:')) {
      current.match = {
        ...(current.match as object),
        path: stripSurroundingQuotes(trimmed.slice(5).trim()),
      };
      continue;
    }
    if (trimmed.startsWith('operation:')) {
      current.match = {
        ...(current.match as object),
        operation: stripSurroundingQuotes(trimmed.slice(10).trim()),
      };
      continue;
    }
    if (trimmed.startsWith('action:')) {
      current.action = trimmed.slice(7).trim();
      continue;
    }
    if (trimmed.startsWith('basis:')) {
      current.basis = stripSurroundingQuotes(trimmed.slice(6).trim());
      continue;
    }
    if (trimmed.startsWith('guidance:')) {
      current.guidance = stripSurroundingQuotes(trimmed.slice(9).trim());
      continue;
    }
    if (trimmed.startsWith('priority:')) {
      current.priority = Number.parseInt(trimmed.slice(9).trim(), 10);
    }
  }
  if (current?.id) rules.push(current as never);

  return rules;
}

function loadWrites(projectRoot: string, sliceId: string | null): string[] | null {
  if (!sliceId) return null;
  const file = join(projectRoot, '.zelto', 'locks', `${sliceId}.json`);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf-8')) as {
      writes?: unknown;
      releasedAt?: string | null;
    };
    if (parsed.releasedAt) return null;
    if (!Array.isArray(parsed.writes)) return null;
    return parsed.writes.filter((w): w is string => typeof w === 'string');
  } catch {
    return null;
  }
}

export function buildContext(args: HookArgs): PreToolContext {
  const { rules, version } = loadRules(args.projectRoot);
  return {
    projectRoot: args.projectRoot,
    worktreeRoot: args.worktreeRoot,
    sliceId: args.sliceId,
    writes: loadWrites(args.projectRoot, args.sliceId),
    rules,
    policyVersion: version,
    // 任务文件里的「当前那一轮」（ADR-129 `task.runId`）—— 只用于事件上
    // 标 `derived:`，不参与判定（见 PreToolContext.taskRunId）。
    taskRunId: loadTaskRunId(args.projectRoot, args.sliceId),
  };
}

/**
 * 任务文件里记录的**当前那一轮** runId（`task.runId`，ADR-129）。
 *
 * 读不到（无任务目录 / 不是 running / 字段缺失）→ null。
 * 只读，不判定 —— 判定确定性（C3）不受影响。
 */
function loadTaskRunId(projectRoot: string, sliceId: string | null): string | null {
  if (!sliceId) return null;
  let files: string[];
  try {
    files = readdirSync(join(projectRoot, '.zelto', 'tasks')).filter((f) => f.endsWith('.json'));
  } catch {
    return null;
  }
  let latest: { runId: string; at: string } | null = null;
  for (const f of files) {
    try {
      const parsed = JSON.parse(readFileSync(join(projectRoot, '.zelto', 'tasks', f), 'utf-8')) as {
        sliceId?: unknown;
        runId?: unknown;
        status?: unknown;
        writtenAt?: unknown;
      };
      if (parsed.sliceId !== sliceId || parsed.status !== 'running') continue;
      if (typeof parsed.runId !== 'string' || parsed.runId.length === 0) continue;
      const at = typeof parsed.writtenAt === 'string' ? parsed.writtenAt : '';
      if (!latest || at > latest.at) latest = { runId: parsed.runId, at };
    } catch {
      /* 单份损坏不影响其它候选 */
    }
  }
  return latest?.runId ?? null;
}

function readStdin(): Promise<string> {
  return new Promise((resolvePromise) => {
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => {
      resolvePromise(Buffer.concat(chunks).toString('utf-8'));
    }, 5000);
    process.stdin.on('data', (chunk: Buffer) => chunks.push(chunk));
    process.stdin.on('end', () => {
      clearTimeout(timer);
      resolvePromise(Buffer.concat(chunks).toString('utf-8'));
    });
    process.stdin.on('error', () => {
      clearTimeout(timer);
      resolvePromise(Buffer.concat(chunks).toString('utf-8'));
    });
  });
}

export interface HookResponse {
  decision: Verdict;
  reason: string;
  basis: string;
  ruleId: string | null;
  path: string | null;
}

export async function runPreTool(argv: string[]): Promise<HookResponse> {
  const args = parseArgs(argv);
  const raw = await readStdin();

  // 归一化：各 harness 的输入翻译成统一载荷（ADR-083）。
  //
  // 输入解析失败 → **拒绝**（fail closed）。
  // 注意：这里判的是「输入是不是 JSON」，不是「工具认不认识」——
  // 不认识时归一化会退回「找路径字段」，仍然判定（见 harness.ts）。
  let normalized: NormalizedPayload;
  try {
    const parsed = JSON.parse(raw) as unknown;
    normalized = normalizePayload(args.harness, parsed);
  } catch {
    return {
      decision: 'deny',
      reason: '无法解析 hook 输入，默认拒绝。',
      basis: 'hook:bad-input',
      ruleId: 'hook:bad-input',
      path: null,
    };
  }

  const ctx = buildContext(args);
  // 增量缓存（ADR-174 §3.5）：本地轻量、CI 全量。
  // CI（检测到 CI 环境变量）强制全量 —— 不建缓存对象，连读带写一起跳过；
  // 没有策略文件也无从缓存（键里必须有策略哈希）。
  // 缓存不改变判定结果：键 = 策略哈希 + anchor + 路径 + 操作，命中必然等价。
  const cache =
    !isCiEnvironment() && ctx.rules !== null
      ? new HookRuleCache(
          hookCacheRoot(ctx.projectRoot),
          ctx.policyVersion,
          readPolicyAnchor(ctx.projectRoot),
        )
      : undefined;
  const targets = extractWriteTargets(normalized);
  // v3-hook-cache：多目标并行判定 + 判定缓存，只对「完整读出的写目标」启用。
  // 空目标（只读工具 / 无写目标）走原判定内核（只读放行），不引入缓存路径。
  //
  // ADR-174 §3.5：CI 上强制全量 —— `cache` 在 CI 下为 undefined（不建缓存对象），
  // 这里据此关掉预检缓存；本地才读缓存。缓存不改变判定结果，只是复用已算结论。
  const verdict =
    targets.length === 0
      ? judgeWriteTargets(targets, ctx)
      : await precheckTargets(targets, ctx, {
          cacheDir: resolvePrecheckCacheDir(ctx.projectRoot),
          // PreToolUse 逐写判定只查本次写入的目标（R5 轻量口径），不做全量扫描；
          // 显式传档位，不让默认 ci 档把逐写判定拖成全量扫描。
          tier: 'local',
          useCache: cache !== undefined,
          // R1/AC-02：目标文件内容纳入缓存 key —— 内容变了 key 就变，确定性失效。
          contentHash: createContentHashReader(ctx.worktreeRoot),
        });

  const eventSlice = ctx.sliceId ?? POLICY_ONLY_SLICE;
  // 本轮 runId 的来源（ADR-130）：
  //   1. 运行进程显式传入（`ZELTO_RUN_ID` / `--run-id`）—— 与 `run.started` 同一个值；
  //   2. 否则取任务文件的 `task.runId`，但**标明是推导值**（`derived:` 前缀）——
  //      任务状态可能已指向别的一轮，不许伪装成本轮；
  //   3. 都没有 → null（如实留空，不按时间补）。
  const runRef = args.runId ?? (ctx.taskRunId ? `derived:${ctx.taskRunId}` : null);
  appendDecisionEvent(
    ctx.projectRoot,
    eventSlice,
    {
      decision: verdict.decision,
      ruleId: verdict.ruleId,
      basis: verdict.basis,
      reason: verdict.reason,
      path: verdict.path,
      targets: verdict.targets,
      tool: normalized.raw_tool_name ?? normalized.tool_name ?? 'unknown',
      policyVersion: ctx.policyVersion,
      // 记录**真实来源**，不硬编码（ADR-083 §6）——
      // 追溯链要能回答「这次判定是哪个 agent 触发的」。
      harness: args.harness,
      sliceId: ctx.sliceId,
    },
    runRef,
  );

  return {
    decision: verdict.decision,
    reason: verdict.reason,
    basis: verdict.basis,
    ruleId: verdict.ruleId,
    path: verdict.path,
  };
}

/** CLI 入口：读 stdin，输出该 harness 的契约 JSON。 */
export async function main(argv: string[]): Promise<number> {
  let response: HookResponse;
  try {
    response = await runPreTool(argv);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // 判定本身出错 → 阻断（fail closed）
    process.stderr.write(`zelto pretool hook error: ${message}\n`);
    return 2;
  }

  // 渲染成对应 harness 的信封（ADR-083 §3）
  const harness = parseArgs(argv).harness;
  const output = renderDecision(harness, {
    decision: response.decision,
    reason: response.reason,
  });
  process.stdout.write(`${JSON.stringify(output)}\n`);
  return 0;
}
