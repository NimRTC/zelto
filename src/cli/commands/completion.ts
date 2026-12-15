// Shell 补全脚本的生成与安装。
//
// 这里是**唯一**的生成实现：CLI（`zelto completion`）与
// `scripts/completion.mjs` 都调它，不各写一份模板。
//
// 两条纪律：
//   - 输出必须**确定**：同一输入 → 同一字节。不带时间戳、随机数、绝对路径。
//   - slice id 是外部数据（来自 `.zelto/slices/`），进 shell 脚本前一律转义。

import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { getDefaultFormatter } from '../output-formatter.js';
import { COMMAND_CATALOG } from './catalog.js';
import { register } from './shared.js';

// 命令列表来自命令目录（catalog.ts）——和 `zelto help` 同源，不会各写一份。
const COMMANDS = COMMAND_CATALOG.map((c) => c.name);

const SUBCOMMANDS: Record<string, string[]> = {
  require: ['list', 'confirm', 'refine'],
  design: ['list', 'confirm', 'refine', 'patch'],
  plan: ['list', 'confirm', 'add-version'],
  version: ['status', 'start', 'deliver'],
  project: ['scan', 'init', 'design', 'slice', 'status'],
  sign: ['--approve', '--reject'],
  policy: ['list', 'show', 'check', 'validate', 'add', 'remove', 'edit'],
  hook: ['--install', '--uninstall', '--status'],
  stall: ['--auto-resolved', '--reap', '--dry-run', '--json', '--force'],
  status: ['--watch', '--json'],
  snapshot: ['list', 'show'],
  run: ['--dry-run', '--agent', '--adapter', '--hotfix', '--yes', '--no-web'],
  start: ['--title', '--writes', '--agent', '--yes', '--adapter'],
  create: ['--title', '--writes'],
  slice: ['--json'],
  set: ['--field', '--value'],
  config: ['get', 'set'],
  clarify: ['--auto', '--dry-run'],
  report: ['--format'],
  completion: ['bash', 'zsh', 'fish', 'powershell', '--shell', '--install'],
  gate: ['--retry', '--dry-run', '--json'],
  trace: ['--json', '--graph', '--timeline', '--slice'],
  init: ['--force', '--with-examples'],
  merge: ['plan', '--strategy', '--dry-run', '--push'],
  artifact: ['check'],
  reservation: ['list', 'active', 'show', 'release', 'reap'],
  'spec-md': ['validate', 'run'],
  dashboard: ['--watch', '--open', '--output'],
  depgraph: ['--depends-on'],
  batch: ['--depends-on'],
};

/** 支持的 shell。 */
export const SHELLS = ['bash', 'zsh', 'fish', 'powershell'] as const;

/** 支持的 shell 之一。 */
export type Shell = (typeof SHELLS)[number];

/** 判断一个字符串是不是受支持的 shell。 */
export function isShell(value: string): value is Shell {
  return (SHELLS as readonly string[]).includes(value);
}

/** 生成补全脚本所需的输入。 */
export interface CompletionData {
  /** 命令名列表 */
  commands?: string[];
  /** 命令 → 子命令/旗标 */
  subcommands?: Record<string, string[]>;
  /** 当前工作区可用的 slice id */
  sliceIds?: string[];
}

/** 命令列表的兜底值（catalog 加载失败时用，保证脚本仍能生成）。 */
const FALLBACK_COMMANDS = ['help', 'web', 'run', 'gate', 'sign', 'merge', 'completion', 'catalog'];

/** 子命令/旗标的兜底表。 */
const FALLBACK_SUBCOMMANDS: Record<string, string[]> = {
  run: ['--dry-run', '--agent', '--adapter', '--hotfix', '--yes', '--no-web', '--json'],
  gate: ['--retry', '--dry-run', '--json', '--spec-md', '--rerun-failed', '--full'],
  sign: ['--approve', '--reject', '--revoke', '--revise', '--comment'],
  merge: ['plan', '--strategy', '--target', '--plan', '--dry-run', '--push', '--json'],
  completion: ['--shell', '--install', ...SHELLS],
};

/**
 * 读当前工作区（cwd）里的 slice id 列表。
 *
 * 直接读 `.zelto/slices/*.json` 的文件名 —— 与 `SliceStore.list()` 同一口径
 * （切片 id 就是文件名去掉 `.json`）。
 */
export function listSliceIds(cwd: string = process.cwd()): string[] {
  const dir = join(cwd, '.zelto', 'slices');
  try {
    return readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => f.slice(0, -'.json'.length))
      .sort();
  } catch {
    return [];
  }
}

/** 单引号包裹的 shell 字面量（bash/zsh/fish 通用）。 */
function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** PowerShell 单引号字面量（内部单引号写两遍）。 */
function psQuote(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

/**
 * 生成某个 shell 的补全脚本。
 *
 * @param shell 目标 shell
 * @param data 命令表与 slice id（缺省用兜底值）
 */
export function generateCompletion(shell: Shell, data: CompletionData = {}): string {
  const commands = data.commands ?? FALLBACK_COMMANDS;
  const subcommands = data.subcommands ?? FALLBACK_SUBCOMMANDS;
  const sliceIds = data.sliceIds ?? [];

  // 第二个位置参数能补出 slice id 的命令（与 zelto 的 id 参数口径一致）
  const idCommands = [
    'check',
    'freeze',
    'run',
    'gate',
    'sign',
    'merge',
    'stall',
    'resume',
    'slice',
  ];

  if (shell === 'bash') {
    const cases = Object.entries(subcommands)
      .map(
        ([cmd, subs]) =>
          `    ${cmd}) COMPREPLY=($(compgen -W ${shQuote(subs.join(' '))} -- "$cur")); return 0 ;;`,
      )
      .join('\n');
    const idCase = idCommands
      .map(
        (c) =>
          `    ${c}) COMPREPLY=($(compgen -W ${shQuote(sliceIds.join(' '))} -- "$cur")); return 0 ;;`,
      )
      .join('\n');
    return `# zelto bash completion
# Source: source <(zelto completion --shell bash)

_zelto_completions() {
  local cur=\${COMP_WORDS[COMP_CWORD]}

  if [ $COMP_CWORD -eq 1 ]; then
    COMPREPLY=($(compgen -W ${shQuote(commands.join(' '))} -- "$cur"))
    return 0
  fi

  case \${COMP_WORDS[1]} in
${cases}
  esac

  if [ $COMP_CWORD -eq 2 ]; then
    case \${COMP_WORDS[1]} in
${idCase}
    esac
  fi
}
complete -F _zelto_completions zelto
`;
  }

  if (shell === 'zsh') {
    const cmdDefs = commands.map((c) => `'${c}:zelto command'`).join(' ');
    const subcmdCases = Object.entries(subcommands)
      .map(([cmd, subs]) => `      ${cmd}) _arguments '1: :(${subs.join(' ')})' ;;`)
      .join('\n');
    const idCases = idCommands
      .map((c) => `      ${c}) _arguments '2: :(${sliceIds.join(' ')})' ;;`)
      .join('\n');
    return `# zelto zsh completion
#compdef zelto
_zelto() {
  local -a cmds
  cmds=(${cmdDefs})

  if [ $CURRENT -eq 2 ]; then
    _describe 'command' cmds
  else
    case \${words[2]} in
${subcmdCases}
      *) _message 'unknown command' ;;
    esac
  fi

  if [ $CURRENT -eq 3 ]; then
    case \${words[2]} in
${idCases}
    esac
  fi
}
compdef _zelto zelto
`;
  }

  if (shell === 'fish') {
    const fishSubcmds = Object.entries(subcommands)
      .map(
        ([cmd, subs]) =>
          `complete -c zelto -n '__fish_seen_subcommand_from ${cmd}' -f -a ${shQuote(subs.join(' '))}`,
      )
      .join('\n');
    const fishIds = idCommands
      .map(
        (c) =>
          `complete -c zelto -n '__fish_seen_subcommand_from ${c}' -f -a ${shQuote(sliceIds.join(' '))}`,
      )
      .join('\n');
    return `# zelto fish completion
complete -c zelto -f -a ${shQuote(commands.join(' '))}
${fishSubcmds}
${fishIds}
`;
  }

  // powershell
  const psCommands = commands.map(psQuote).join(', ');
  const psSubs = Object.entries(subcommands)
    .map(([cmd, subs]) => `    ${psQuote(cmd)} = @(${subs.map(psQuote).join(', ')})`)
    .join('\n');
  const psIds = sliceIds.map(psQuote).join(', ');
  return `# zelto powershell completion
# Add to your profile: zelto completion --shell powershell | Out-String | Invoke-Expression

Register-ArgumentCompleter -Native -CommandName zelto -ScriptBlock {
    param($wordToComplete, $commandAst, $cursorPosition)
    $commands = @(${psCommands})
    $subcommands = @{
${psSubs}
    }
    $sliceIds = @(${psIds})
    $tokens = $commandAst.CommandElements | ForEach-Object { $_.ToString() }
    if ($tokens.Count -le 2) {
        $commands | Where-Object { $_ -like "$wordToComplete*" } | ForEach-Object {
            [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterValue', $_)
        }
        return
    }
    $candidates = if ($subcommands.ContainsKey($tokens[1])) { $subcommands[$tokens[1]] } else { $sliceIds }
    $candidates | Where-Object { $_ -like "$wordToComplete*" } | ForEach-Object {
        [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterValue', $_)
    }
}
`;
}

/** `--install` 写进 rc 文件的那一段的起始标记。 */
const INSTALL_MARKER = '# >>> zelto completion >>>';

/** shell → 配置文件（相对 HOME）。 */
export function rcFileFor(shell: Shell): string {
  switch (shell) {
    case 'bash':
      return '.bashrc';
    case 'zsh':
      return '.zshrc';
    case 'fish':
      return join('.config', 'fish', 'config.fish');
    case 'powershell':
      return join('Documents', 'PowerShell', 'Microsoft.PowerShell_profile.ps1');
  }
}

/**
 * 把补全脚本装进 rc 文件。
 *
 * 幂等：文件里已有同一段标记时**不追加**。只往文件末尾追加，
 * 从不重写已有内容（不破坏用户环境）。
 */
export function installCompletion(
  shell: Shell,
  home: string = homedir(),
): { rcFile: string; installed: boolean } {
  const rcFile = join(home, rcFileFor(shell));
  const existing = existsSync(rcFile) ? readFileSync(rcFile, 'utf-8') : '';
  if (existing.includes(INSTALL_MARKER)) {
    return { rcFile, installed: false };
  }
  const load =
    shell === 'fish'
      ? 'zelto completion --shell fish | source'
      : shell === 'powershell'
        ? 'zelto completion --shell powershell | Out-String | Invoke-Expression'
        : `source <(zelto completion --shell ${shell})`;
  const block = `${INSTALL_MARKER}\n${load}\n# <<< zelto completion <<<\n`;
  appendFileSync(rcFile, `${existing === '' || existing.endsWith('\n') ? '' : '\n'}${block}`);
  return { rcFile, installed: true };
}

register('completion', async (args) => {
  const f = getDefaultFormatter();
  if (args.includes('--help') || args.includes('-h')) {
    console.log(`zelto completion [--shell <${SHELLS.join('|')}>] [--install]

  生成 shell 补全脚本并输出到 stdout；--install 时追加到当前用户的 shell 配置。

  选项:
    --shell <name>  目标 shell（${SHELLS.join(' / ')}），默认 bash
    --install       把加载补全的一小段写进 rc 文件（幂等，只追加）
`);
    return 0;
  }

  // 支持两种写法：位置参数（completion bash）与 --shell bash
  const shellIdx = args.indexOf('--shell');
  const positional = args.find((a) => !a.startsWith('-') && a !== 'install');
  const shell = shellIdx >= 0 ? args[shellIdx + 1] : (positional ?? 'bash');
  if (!shell || !isShell(shell)) {
    f.error('USAGE', `Unknown shell: ${shell ?? ''}. Supported: ${SHELLS.join(', ')}`);
    return 1;
  }

  // 命令与子命令来自命令目录（catalog.ts）——和 `zelto help` 同源；
  // slice id 来自当前工作区，补全不会带着别处的过期 id。
  const script = generateCompletion(shell, {
    commands: COMMANDS,
    subcommands: SUBCOMMANDS,
    sliceIds: listSliceIds(),
  });

  if (args.includes('--install')) {
    const { rcFile, installed } = installCompletion(shell);
    console.log(installed ? `补全已写入 ${rcFile}` : `补全已存在于 ${rcFile}，未重复写入`);
    return 0;
  }

  process.stdout.write(script);
  return 0;
});
