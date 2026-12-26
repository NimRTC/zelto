// agent 命令的可用性检查 —— 「这条命令能不能跑」
//
// 为什么抽出来（ADR-086）：
//
//   判定「agent 命令找不找得到」这件事与 agent 本身无关 ——
//   Claude Code、Cursor、Codex 都要查，都是同一条逻辑：
//   先按 PATH 找，找不到再问 shell 能不能解析（shell 内建命令不在 PATH 上）。
//
//   两处各写一份 → 迟早漂移，而漂移的方向通常是「漏掉 shell 内建」这类
//   边角 —— 那会让一个本该能跑的命令被判成「找不到」。
//
// C2: 只用 Node 内置模块

import { execFileSync, spawn } from 'node:child_process';
import {
  accessSync,
  existsSync,
  constants as fsConstants,
  mkdtempSync,
  rmSync,
  statSync,
} from 'node:fs';
import { platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import { killProcessTree } from './process-tree.js';

/** 描述「agent 命令找不到」，并且**指向正确的那条命令**。 */
export function describeMissingAgent(agentCommand: string, configuredCommand?: string): string {
  const base = `Agent command "${agentCommand}" not found.`;

  // 没有配置里的命令可比（或两者相同）→ 只能让人去装 / 去改配置
  if (!configuredCommand || configuredCommand === agentCommand) {
    return `${base} Install it or update .zelto/config.yaml agent.command.`;
  }

  // 配置里的命令与这次用的不同 → 是命令行这次的覆盖拼错了
  return (
    `${base}\n` +
    `  当前配置里的命令是：${configuredCommand}` +
    `\n  这次用的是命令行传的 --agent（与配置不同）。` +
    `\n  改掉 --agent 的拼写，或去掉 --agent 用配置里的命令。`
  );
}

/**
 * cmd.exe 的内置命令清单。
 *
 * 为什么要单独一份：Windows 上 `where` / `which` 找不到 shell 内建命令，
 * 但它们**能跑**。不区分就会把 `echo` 判成「不存在」。
 */
const WINDOWS_SHELL_BUILTINS = new Set([
  'assoc',
  'break',
  'call',
  'cd',
  'chdir',
  'cls',
  'color',
  'copy',
  'date',
  'del',
  'dir',
  'echo',
  'endlocal',
  'erase',
  'exit',
  'for',
  'ftype',
  'goto',
  'if',
  'md',
  'mkdir',
  'mklink',
  'move',
  'path',
  'pause',
  'popd',
  'prompt',
  'pushd',
  'rd',
  'rmdir',
  'rem',
  'ren',
  'rename',
  'set',
  'setlocal',
  'shift',
  'start',
  'time',
  'title',
  'type',
  'ver',
  'verify',
  'vol',
]);

/**
 * 这个平台的 shell 能不能解析出这条命令（哪怕它不在 PATH 上）。
 *
 * Windows：cmd.exe 的内置命令集合是固定的 —— 不在里面就是真的没有。
 * POSIX：`command -v` 能解析内置命令、函数与别名，且不会真的执行。
 */
function isShellResolvable(cmd: string): boolean {
  if (process.platform === 'win32') {
    return WINDOWS_SHELL_BUILTINS.has(cmd.toLowerCase());
  }

  try {
    execFileSync('sh', ['-c', 'command -v "$1" >/dev/null 2>&1', 'sh', cmd], {
      stdio: 'ignore',
      timeout: 5000,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * 查一条 agent 命令能不能跑。
 *
 * @returns null 表示「能跑」；否则返回一句人话，说明怎么修。
 */
export async function checkAgentAvailable(
  agentCommand: string,
  configuredCommand?: string,
): Promise<string | null> {
  const cmd = agentCommand.split(' ')[0]; // 取命令本体（去掉参数）
  if (!cmd) {
    return describeMissingAgent(agentCommand, configuredCommand);
  }
  const lookup = process.platform === 'win32' ? 'where' : 'which';

  try {
    execFileSync(lookup, [cmd], { stdio: 'ignore', timeout: 5000 });
    return null;
  } catch {
    // 不在 PATH 上 —— 再问 shell 能不能解析。
    if (isShellResolvable(cmd)) return null;
    return describeMissingAgent(agentCommand, configuredCommand);
  }
}

// ─── 可用性探测（doctor preflight 用）─────────────────────────────────────
//
// 与 `checkAgentAvailable` 的区别：
//
//   checkAgentAvailable —— 「这条命令能不能跑」，返回一句人话或 null
//                          （交互路径用，给人看）。
//   probeCommand       —— 「存在吗 / 可执行吗 / 跑得起来吗」，返回**结构化**
//                          的事实（preflight 用，要汇总、要 JSON）。
//
// 三个问题分开回答，因为它们的修法不同：
//   不存在       → 去装 / 改 PATH / 改配置里的命令
//   存在但不可执行 → 权限 / 挂载 / 拦截（不是「没装」）
//   跑起来非 0    → 装了、也能执行，但它自己坏了（版本命令报错 / 缺动态库）
// 混成一句「不可用」会让人从错误的一步开始排查。

/** 一条命令探测的结果。 */
export interface CommandAvailability {
  /** 探测的完整命令串（原样，含参数） */
  command: string;
  /** 命令本体（第一个词） */
  executable: string;
  /** PATH（或 shell 内建）上找不找得到它 */
  found: boolean;
  /** 找到时：解析出的绝对路径（shell 内建时为 null） */
  resolvedPath: string | null;
  /** 找到时：当前用户能不能执行它 */
  executablePermission: boolean;
  /** 跑轻量参数的结果：'ok' 退出 0；'nonzero' 退出非 0；'timeout'；'spawn-error'；'skipped'（没找到） */
  smoke: 'ok' | 'nonzero' | 'timeout' | 'spawn-error' | 'skipped';
  /** 轻量探测的退出码（跑不起来时为 null） */
  smokeExitCode: number | null;
  /** 不可用的原因（人话，一次说全）；可用时为 null */
  reason: string | null;
}

/**
 * 把 `command` 的路径部分找到（只查，不执行）。
 *
 * 返回 { path, builtin }：
 *   - path    找到的绝对路径（多个候选取第一个）
 *   - builtin 是 shell 内建（Windows 上是 cmd 内置命令；POSIX 上由 sh 解析）
 * 找不到返回 null。
 */
function locateCommand(executable: string): { path: string | null; builtin: boolean } | null {
  if (process.platform === 'win32') {
    // `where` 会列出 PATH 上所有匹配项（含 .cmd / .exe / .bat）。
    try {
      const out = execFileSync('where', [executable], {
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 5000,
        encoding: 'utf-8',
      });
      const first = out
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l.length > 0);
      if (first) return { path: first, builtin: false };
    } catch {
      /* 不在 PATH 上，往下问 shell 内建 */
    }
    return WINDOWS_SHELL_BUILTINS.has(executable.toLowerCase())
      ? { path: null, builtin: true }
      : null;
  }

  try {
    const out = execFileSync('sh', ['-c', 'command -v "$1"', 'sh', executable], {
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
      encoding: 'utf-8',
    }).trim();
    if (!out) return null;
    // `command -v` 对内置命令返回名字本身，对文件返回路径。
    return out.includes('/') ? { path: out, builtin: false } : { path: null, builtin: true };
  } catch {
    // `command -v` 只认可执行文件：PATH 上存在但无执行位时返回失败，
    // 会被误报成「不存在」。兜底直接扫 PATH 目录，存在即算找到
    // （可执行与否由 canExecute 单独判定并给出权限原因）。
    for (const dir of (process.env.PATH ?? '').split(':')) {
      if (!dir) continue;
      const candidate = join(dir, executable);
      try {
        if (existsSync(candidate) && statSync(candidate).isFile()) {
          return { path: candidate, builtin: false };
        }
      } catch {
        /* 继续扫下一个 PATH 条目 */
      }
    }
    return null;
  }
}

/** 当前用户能不能执行这个文件（不真的执行它）。 */
function canExecute(file: string): boolean {
  try {
    const stats = statSync(file);
    if (!stats.isFile()) return false;
    if (process.platform === 'win32') {
      // Windows 没有 POSIX 执行位 —— 能读基本等于能跑（扩展名决定怎么跑）。
      accessSync(file, fsConstants.F_OK);
      return true;
    }
    accessSync(file, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * 跑一次**轻量**的探测命令，拿退出码。
 *
 * 为什么不用 `--version` 就断言可用：不同 CLI 的版本旗标不一样，
 * 有的 `--version` 会去读配置、发遥测。这里的目标只是
 * 「它能不能起来并正常退出」，所以用最无副作用的参数：
 *   - Windows：`--version`（cmd 上没法可靠地跑 `--help` 管道）；
 *   - POSIX：`--version`，失败再试 `--help`。
 * 两者都是约定俗成的只读旗标；真有副作用时也落在临时的
 * HOME / 配置目录里（见 probeCommand 的 sandboxEnv）。
 *
 * 绝不启动交互式会话：不从 stdin 读、不继承终端输入。
 */
function smokeRun(
  command: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
): Promise<{ kind: CommandAvailability['smoke']; exitCode: number | null }> {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (kind: CommandAvailability['smoke'], exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      resolve({ kind, exitCode });
    };

    // POSIX：按空白切词后以 argv 直跑，不拼 shell 串（无注入面）。
    // Windows：.cmd/.bat shim 必须经 shell 解析（PATHEXT），spawn 无 shell 起不来 ——
    // 保留 shell，但 args 仍是切词后的固定 '--version'，可注入面只剩配置本身的命令串。
    const parts = command.trim().split(/\s+/).filter(Boolean);
    const onWindows = platform() === 'win32';
    const child = onWindows
      ? spawn(`${command} --version`, [], {
          shell: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          env,
        })
      : spawn(parts[0] ?? command, [...parts.slice(1), '--version'], {
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          env,
          detached: true,
        });

    const timer = setTimeout(() => {
      // 先杀整棵进程树，再收口。不杀的话超时的探测会留下孤儿进程，
      // 而它可能正握着临时目录 / 管道不放。
      void killProcessTree(child.pid, { force: true }).then(() => settle('timeout', null));
    }, timeoutMs);
    (timer as unknown as { unref?: () => void }).unref?.();

    child.on('error', () => {
      clearTimeout(timer);
      settle('spawn-error', null);
    });
    // 只记退出码，不看输出（输出可能是噪声，也可能含机密）。
    child.on('close', (code) => {
      clearTimeout(timer);
      settle(code === 0 ? 'ok' : 'nonzero', code);
    });
    // 输出一律丢弃 —— 探测不需要它，留着反而有把机密带进日志的风险。
    child.stdout?.resume();
    child.stderr?.resume();
  });
}

/** 探测选项。 */
export interface ProbeOptions {
  /** 跑轻量命令的超时（毫秒）；默认 10 秒 */
  timeoutMs?: number;
  /** 是否真跑一次轻量命令（默认 true）；false 时只查存在 / 可执行 */
  smoke?: boolean;
  /**
   * 覆盖环境变量。缺省 = 受控沙箱环境（见 withSandboxEnv）：
   * HOME / 配置目录全部指向一个临时目录，跑完就删。
   *
   * 为什么默认要沙箱：执行 `--version` 也可能触发遥测、写缓存、
   * 读用户配置。探测不该有这些副作用 —— 尤其不该碰**真实**的配置目录
   * （那是验收标准 3「探测前后配置目录哈希不变」的前提）。
   */
  env?: NodeJS.ProcessEnv;
}

/**
 * 在受控环境里跑一段探测，跑完清理临时目录。
 *
 * 沙箱只是一个**临时目录**：HOME / 各平台配置目录 / TEMP 都指过去，
 * PATH 原样保留（不然连命令都找不到）。它不隔离文件系统本身，
 * 只隔离「CLI 默认会去写的地方」。
 */
async function withSandboxEnv<T>(
  env: NodeJS.ProcessEnv | undefined,
  run: (env: NodeJS.ProcessEnv) => Promise<T>,
): Promise<T> {
  if (env) return run(env);

  let dir: string;
  try {
    dir = mkdtempSync(join(tmpdir(), 'zelto-probe-'));
  } catch {
    // 建不出临时目录 → 退回当前环境（宁可少一层隔离，也不能探测不了）。
    return run(process.env);
  }

  const sandbox: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: dir,
    USERPROFILE: dir,
    APPDATA: dir,
    LOCALAPPDATA: dir,
    XDG_CONFIG_HOME: dir,
    XDG_CACHE_HOME: dir,
    XDG_DATA_HOME: dir,
    TMPDIR: dir,
    TEMP: dir,
    TMP: dir,
  };
  try {
    return await run(sandbox);
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 清理失败不影响探测结论 */
    }
  }
}

/**
 * 探测一条命令是否可用。
 *
 * 顺序：找到 → 可执行 → 跑一次。任一步失败就停在那儿并说清原因
 * （不在「找不到」时还去跑它）。全程只读：
 *   - 不写任何 zelto 状态；
 *   - 不启动交互式会话（stdio 输入是 ignore）；
 *   - 跑的是临时 HOME / 配置目录下的轻量命令。
 */
export async function probeCommand(
  command: string,
  options: ProbeOptions = {},
): Promise<CommandAvailability> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const executable = command.trim().split(/\s+/)[0] ?? '';
  const base: CommandAvailability = {
    command,
    executable,
    found: false,
    resolvedPath: null,
    executablePermission: false,
    smoke: 'skipped',
    smokeExitCode: null,
    reason: null,
  };

  if (!executable) {
    return {
      ...base,
      reason: '命令为空 —— 没有可探测的本体',
    };
  }

  const located = locateCommand(executable);
  if (!located) {
    return {
      ...base,
      reason:
        `"${executable}" 不在 PATH 上，shell 也解析不出它。` +
        '装它，或把它的目录加进 PATH，或改 .zelto/config.yaml 里的命令。',
    };
  }

  const found: CommandAvailability = {
    ...base,
    found: true,
    resolvedPath: located.path,
    // shell 内建没有文件可查执行位，视为可执行。
    executablePermission: located.builtin
      ? true
      : located.path !== null && canExecute(located.path),
  };

  if (!found.executablePermission) {
    return {
      ...found,
      reason:
        `找到了 "${located.path ?? executable}"，但它不可执行。` +
        '检查文件权限 / 挂载选项（不是「没装」）。',
    };
  }

  if (options.smoke === false) {
    return { ...found, reason: null };
  }

  const { kind, exitCode } = await withSandboxEnv(options.env, (env) =>
    smokeRun(command, timeoutMs, env),
  );
  const result: CommandAvailability = { ...found, smoke: kind, smokeExitCode: exitCode };

  if (kind === 'ok') return result;
  if (kind === 'timeout') {
    return {
      ...result,
      reason: `"${command} --version" 在 ${timeoutMs}ms 内没有退出（可能卡住）。`,
    };
  }
  if (kind === 'spawn-error') {
    return { ...result, reason: `"${command} --version" 起不来（spawn 失败）。` };
  }
  return {
    ...result,
    reason:
      `"${command} --version" 退出码 ${exitCode ?? 'null'}（非 0）` +
      ' —— 命令在，但它自己报错（缺动态库 / 版本旗标不认识 / 配置坏了）。',
  };
}

// ─── 四种 executor 的可用性探测 ────────────────────────────────────────────
//
// 四种 executor CLI 各自的可执行文件不同，但探测逻辑是同一条
// （probeCommand）—— 这里只负责「谁对应哪条命令」和「一起跑、一起汇报」。
//
// 探测**不会**启动 agent 会话：probeCommand 只跑 `--version`，
// stdin 是 ignore，超时杀整棵进程树。

/**
 * executor 适配器名（与 `src/cli/commands/shared.ts` 的 AdapterType 同集合）。
 *
 * 名字同时是一份**运行时名单**：`zelto rebind --to` 必须能枚举出合法后端，
 * 而 core/rebind 不许 import adapters/（C6），所以名单由 CLI 从这里取、
 * 作为参数传进 core。手写第二份名单的后果是两边漂移 ——
 * 「CLI 说 acp 合法，运行时说不认识」。
 */
export const EXECUTOR_KINDS = ['claude-agent', 'claude-agent-sdk', 'cursor-agent', 'acp'] as const;

export type ExecutorKind = (typeof EXECUTOR_KINDS)[number];

/** 各 executor 缺省的可执行命令（配置可覆盖，由调用方传入）。 */
export const EXECUTOR_DEFAULT_COMMANDS: Readonly<Record<ExecutorKind, string>> = {
  'claude-agent': 'claude',
  // SDK 走的是 claude code 可执行文件（由 SDK 自己拉起）。
  'claude-agent-sdk': 'claude',
  'cursor-agent': 'cursor-agent',
  acp: 'cursor-agent acp',
};

/** 一次 executor 探测的结果：探测事实 + 它是哪个 executor。 */
export interface ExecutorProbeResult extends CommandAvailability {
  executor: ExecutorKind;
}

/**
 * 探测一个 executor。
 *
 * `command` 缺省用 EXECUTOR_DEFAULT_COMMANDS。探测只回答
 * 「这个 CLI 在不在、能不能跑」—— 不建立会话、不认证、不改配置。
 */
export async function probeExecutor(
  executor: ExecutorKind,
  command: string = EXECUTOR_DEFAULT_COMMANDS[executor],
  options: ProbeOptions = {},
): Promise<ExecutorProbeResult> {
  const availability = await probeCommand(command, options);
  return { executor, ...availability };
}

/**
 * 一次探测全部四种 executor。
 *
 * 并发跑（都是只读的子进程探测，互不影响），结果按固定的 executor
 * 顺序返回 —— 同样的输入永远得到同样的顺序（确定性）。
 */
export async function probeExecutors(
  commands: Partial<Record<ExecutorKind, string>> = {},
  options: ProbeOptions = {},
): Promise<ExecutorProbeResult[]> {
  const kinds: ExecutorKind[] = ['claude-agent', 'claude-agent-sdk', 'cursor-agent', 'acp'];
  const results = await Promise.all(
    kinds.map((kind) =>
      probeExecutor(kind, commands[kind] ?? EXECUTOR_DEFAULT_COMMANDS[kind], options),
    ),
  );
  return results;
}
