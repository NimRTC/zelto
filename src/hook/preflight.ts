// preflight.ts —— hook 安装/运行形态的只读预检事实（v1-src-hook）
//
// doctor 预检要「一次说清缺什么」，本文件把三项事实收敛成纯函数/只读探测：
//   1. Cursor hook 安装状态（已安装 / 配置缺失 / 无 zelto 条目 / 配置损坏）
//   2. Cursor failClosed 是否显式强制（装上了但没写 failClosed = 看不见的失效）
//   3. 无 git 时的降级形态（当前目录运行、无 worktree 隔离）及原因
//
// 判据口径与 `src/cli/commands/hook-install.ts` 对齐（只读参考，不 import 它）：
//   Cursor 配置在 <root>/.cursor/hooks.json，
//   条目在 hooks.preToolUse[]，zelto 装的条目标记是 `--zelto-pretool`。
//
// 约束：
//   C1 只读 —— 本文件不写任何文件；
//   C3 确定性 —— 不调模型、不触网；git 探测只跑本地 `rev-parse`；
//   C2 只用 Node 内置（node:fs / node:path / node:child_process）。

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HARNESS_NAMES, type HarnessName, harnessFailsClosedByDefault } from './harness.js';

// ── Cursor hook 配置读取 ────────────────────────────────────────────────────

/** Cursor 的项目级 hook 配置（与 hook-install.ts 的同名常量一致）。 */
export const CURSOR_HOOKS_RELATIVE = join('.cursor', 'hooks.json');

/** 用来识别「这条 hook 是 zelto 装的」——与 hook-install.ts 的标记一致。 */
export const ZELTO_HOOK_MARKER_ARG = '--zelto-pretool';

interface CursorHookEntry {
  command?: unknown;
  matcher?: unknown;
  failClosed?: unknown;
}

interface CursorHooksFile {
  version?: unknown;
  hooks?: Record<string, unknown>;
}

/** 读取结果：缺失 / 损坏 / 解析成功，三者必须分开（不能都退回 {}）。 */
type HooksFileRead =
  | { kind: 'missing'; path: string }
  | { kind: 'corrupt'; path: string; reason: string }
  | { kind: 'ok'; path: string; file: CursorHooksFile };

/**
 * 读 `.cursor/hooks.json`。
 *
 * 与 `readHooksFile` 的区别：那里把「缺失/损坏」都吞成 `{}`（安装是写操作，
 * 吞掉再覆盖是对的）；这里是**诊断**，必须说清是哪一种——「没有配置」
 * 和「配置坏了」给出的修复动作完全不同。任何情况下都不抛异常。
 */
function readCursorHooksFile(root: string): HooksFileRead {
  const path = join(root, CURSOR_HOOKS_RELATIVE);
  if (!existsSync(path)) return { kind: 'missing', path };
  try {
    const raw = readFileSync(path, 'utf-8');
    if (!raw.trim()) return { kind: 'ok', path, file: {} };
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { kind: 'corrupt', path, reason: '顶层不是 JSON 对象' };
    }
    return { kind: 'ok', path, file: parsed as CursorHooksFile };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { kind: 'corrupt', path, reason };
  }
}

/** `hooks.preToolUse` 数组（形状不对时为空数组）。 */
function preToolUseEntries(file: CursorHooksFile): CursorHookEntry[] {
  const hooks = file.hooks;
  if (!hooks || typeof hooks !== 'object') return [];
  const entries = (hooks as Record<string, unknown>).preToolUse;
  if (!Array.isArray(entries)) return [];
  return entries.filter(
    (entry): entry is CursorHookEntry => typeof entry === 'object' && entry !== null,
  );
}

function isZeltoEntry(entry: CursorHookEntry): boolean {
  return typeof entry.command === 'string' && entry.command.includes(ZELTO_HOOK_MARKER_ARG);
}

// ── 1. 安装状态 ────────────────────────────────────────────────────────────

export type CursorHookInstallState =
  | 'installed'
  | 'missing-config'
  | 'no-zelto-entry'
  | 'corrupt-config';

export interface CursorHookInstallStatus {
  state: CursorHookInstallState;
  installed: boolean;
  path: string;
  reason: string;
}

/**
 * Cursor 的 zelto hook 安装状态。
 *
 * 四种状态各有各的修复动作，所以必须分开：
 *   installed      → 无需动作（再看 failClosed）
 *   missing-config → 跑 `zelto hook --install --cursor-only`
 *   no-zelto-entry → 配置在、条目不在 → 同上重装
 *   corrupt-config → 配置坏了，先修 JSON（不抛异常，照样给出结论「未安装」）
 */
export function checkCursorHookInstalled(root: string): CursorHookInstallStatus {
  const read = readCursorHooksFile(root);
  if (read.kind === 'missing') {
    return {
      state: 'missing-config',
      installed: false,
      path: read.path,
      reason: `Cursor hook 配置不存在（${CURSOR_HOOKS_RELATIVE}）`,
    };
  }
  if (read.kind === 'corrupt') {
    return {
      state: 'corrupt-config',
      installed: false,
      path: read.path,
      reason: `Cursor hook 配置不是合法 JSON：${read.reason}`,
    };
  }
  if (!preToolUseEntries(read.file).some(isZeltoEntry)) {
    return {
      state: 'no-zelto-entry',
      installed: false,
      path: read.path,
      reason: 'Cursor hook 配置里没有 zelto 条目（hooks.preToolUse[]）',
    };
  }
  return {
    state: 'installed',
    installed: true,
    path: read.path,
    reason: 'Cursor hook 已安装',
  };
}

// ── 2. Cursor failClosed ───────────────────────────────────────────────────

export type CursorFailClosedState = 'enforced' | 'not-enforced' | 'not-installed';

export interface CursorFailClosedStatus {
  state: CursorFailClosedState;
  /** 是否显式 fail closed（只有 enforced 为 true） */
  failsClosed: boolean;
  /** 条目上的原始值：true / false / 缺失(undefined) */
  failClosedValue: boolean | undefined;
  reason: string;
}

/**
 * Cursor 的 zelto hook 是否显式 fail closed。
 *
 * Cursor 默认 fail open（hook 崩溃/超时 → 动作照常执行），所以
 * 「装上了但没写 failClosed」是**看不见的失效**：配置看起来正常，
 * 实际强度低于 C9 声称的「判定不了就拒绝」。
 *
 *   enforced      → failClosed === true
 *   not-enforced  → 条目在，但 failClosed 缺失或为 false
 *   not-installed → 连 zelto 条目都没有（配置缺失/损坏/无条目）
 */
export function checkCursorFailClosed(root: string): CursorFailClosedStatus {
  const install = checkCursorHookInstalled(root);
  if (!install.installed) {
    return {
      state: 'not-installed',
      failsClosed: false,
      failClosedValue: undefined,
      reason: `${install.reason} → 未强制 fail closed`,
    };
  }
  const read = readCursorHooksFile(root);
  // install.installed 为 true 时 read 必然是 ok；这里防御性地再判一次。
  if (read.kind !== 'ok') {
    return {
      state: 'not-installed',
      failsClosed: false,
      failClosedValue: undefined,
      reason: `${read.path} 读取失败 → 未强制 fail closed`,
    };
  }
  const entry = preToolUseEntries(read.file).find(isZeltoEntry);
  const value = entry?.failClosed;
  if (value === true) {
    return {
      state: 'enforced',
      failsClosed: true,
      failClosedValue: true,
      reason: 'Cursor hook 显式 failClosed: true（hook 出错也阻断）',
    };
  }
  const failClosedValue = value === false ? false : undefined;
  return {
    state: 'not-enforced',
    failsClosed: false,
    failClosedValue,
    reason:
      failClosedValue === false
        ? 'Cursor hook 的 failClosed 为 false → hook 出错会放行'
        : 'Cursor hook 缺少 failClosed → 默认 fail open，hook 出错会放行',
  };
}

// ── 3. harness 默认阻断行为 ────────────────────────────────────────────────

export interface HarnessFailClosedDescription {
  harness: HarnessName;
  /** 该 harness 的默认形态是否 fail closed（复用 harness.ts 的判据） */
  failsClosedByDefault: boolean;
  /** 未默认 fail closed 时，是不是必须靠显式配置补上 */
  requiresExplicitConfig: boolean;
  description: string;
}

/**
 * 如实描述某个 harness 的默认阻断行为。
 *
 * 判据本身不在这里重写 —— 直接复用 `harnessFailsClosedByDefault`，
 * 本函数只负责把它翻译成人能读的话，并标出「需要显式 failClosed 配置」。
 */
export function describeHarnessFailClosed(harness: HarnessName): HarnessFailClosedDescription {
  const failsClosedByDefault = harnessFailsClosedByDefault(harness);
  const requiresExplicitConfig = !failsClosedByDefault;
  return {
    harness,
    failsClosedByDefault,
    requiresExplicitConfig,
    description: failsClosedByDefault
      ? `${harness}：默认 fail closed（hook 出错时阻断）`
      : `${harness}：默认 fail open（进程崩溃不阻断）→ 需要显式 failClosed 配置`,
  };
}

/** 全部 harness 的描述，顺序固定（HARNESS_NAMES）。 */
export function describeAllHarnessesFailClosed(): HarnessFailClosedDescription[] {
  return HARNESS_NAMES.map(describeHarnessFailClosed);
}

// ── 4. 无 git 时的降级形态 ─────────────────────────────────────────────────

/**
 * git 探测结果 —— **可注入**，判定函数不自己跑进程。
 *
 * `insideWorkTree` 为 null 表示「探测失败/未知」：
 * 判不了就降级（而不是抛异常，也不是假装在仓库里）。
 */
export interface GitProbe {
  gitAvailable: boolean;
  insideWorkTree: boolean | null;
}

export type ExecutionForm = 'worktree' | 'current-dir';

export interface ExecutionFormJudgement {
  form: ExecutionForm;
  /** form === 'current-dir' 时为 true（无 worktree 隔离） */
  degraded: boolean;
  /** 降级原因；常规形态为 null */
  reason: string | null;
}

/**
 * 由探测结果判定执行形态（纯函数）。
 *
 *   git 不可用            → current-dir（无 worktree 隔离），原因「git 不可用」
 *   不在 git 仓库         → current-dir（无 worktree 隔离），原因「不在仓库」
 *   探测失败（null）      → current-dir，原因「无法判定」——判不了就降级
 *   git 可用且在仓库      → worktree（常规形态），原因 null
 */
export function judgeExecutionForm(probe: GitProbe): ExecutionFormJudgement {
  if (!probe.gitAvailable) {
    return {
      form: 'current-dir',
      degraded: true,
      reason: 'git 不可用 → 降级为当前目录运行（无 worktree 隔离）',
    };
  }
  if (probe.insideWorkTree === true) {
    return { form: 'worktree', degraded: false, reason: null };
  }
  if (probe.insideWorkTree === false) {
    return {
      form: 'current-dir',
      degraded: true,
      reason: '当前目录不在 git 仓库中 → 降级为当前目录运行（无 worktree 隔离）',
    };
  }
  return {
    form: 'current-dir',
    degraded: true,
    reason: '无法判定 git 仓库状态（探测失败）→ 降级为当前目录运行（无 worktree 隔离）',
  };
}

/**
 * 只读探测某个目录的 git 状态，产出可注入 `judgeExecutionForm` 的输入。
 *
 * 只跑 `git rev-parse --is-inside-work-tree`（纯本地、不触网）。
 * git 不存在（ENOENT）与「不是仓库」（非零退出）必须区分开：
 * 前者是环境缺 git，后者是目录选错了 —— 修复动作不同。
 */
export function probeGitForExecutionForm(dir: string): GitProbe {
  try {
    const out = execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: dir,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
      windowsHide: true,
    });
    return { gitAvailable: true, insideWorkTree: out.trim() === 'true' };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') return { gitAvailable: false, insideWorkTree: null };
    // git 存在但命令失败（exit 128 = 不在仓库里）→ 可用、但不在仓库。
    return { gitAvailable: true, insideWorkTree: false };
  }
}

// ── 汇总 ──────────────────────────────────────────────────────────────────

export interface HookPreflight {
  cursorInstall: CursorHookInstallStatus;
  cursorFailClosed: CursorFailClosedStatus;
  harnesses: HarnessFailClosedDescription[];
  executionForm: ExecutionFormJudgement;
}

/**
 * doctor 预检要的全部 hook 事实（只读、确定性：同一输入重复调用结果相同）。
 * doctor 的接入留后续切片 —— 本片只产出事实。
 */
export function hookPreflight(root: string): HookPreflight {
  return {
    cursorInstall: checkCursorHookInstalled(root),
    cursorFailClosed: checkCursorFailClosed(root),
    harnesses: describeAllHarnessesFailClosed(),
    executionForm: judgeExecutionForm(probeGitForExecutionForm(root)),
  };
}
