// hook 内部共享的路径匹配与保护域定义。
//
// 为什么单独一个文件：hook/ 是**可独立编译的判定进程**，不能 import core/
// （否则 hook 就得拖上整个 core 的编译产物）。所以 core/policy/engine.ts 与
// hook/ 各有一份 glob 与保护域实现——这是约束逼出来的，不是疏忽。
//
// 但「有意复制」不等于「可以漂移」：
//   - hook 内部（index.ts 与 pretool.ts）**必须共用这一份**，不许各抄各的；
//   - hook 与 core 之间的等价性由 tests/protected-domain-parity.test.ts 守住。
//
// 保护域是硬约束（C5 / C8）：不可被任何策略规则覆盖。改它等于改不变量，
// 必须走 ADR。

/** 把路径统一成正斜杠，便于跨平台比较。 */
export function toPosix(p: string): string {
  return p.replace(/\\/g, '/');
}

/**
 * 受保护域：策略规则改不动它（C5 / C8）。
 *
 * 与 core/policy/engine.ts 的 PROTECTED_PATTERNS 必须逐项相同 ——
 * 漂移的后果是「本该拦住的文件被放行」。
 */
export const PROTECTED_PATTERNS: readonly string[] = [
  'policy/**',
  '.zelto/**',
  'AGENTS.md',
  '.cursor/rules/**',
  '.gitignore',
  'zelto-hook',
  'zelto-hook.exe',
  '.github/workflows/**',
  'scripts/**',
  'package.json',
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
];

/**
 * glob 模式 → 正则源码（不含 flag）。
 *
 * **大小写敏感**（ADR-155 决策 1）—— 与 core/policy/engine.ts 的 matchPath 同语义。
 */
function globToRegExpSource(pattern: string): string {
  return pattern
    .replace(/\*\*\//g, '<<<DS>>>/')
    .replace(/\*\*/g, '<<<DSB>>>')
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '[^/]*')
    .replace(/<<<DS>>>\//g, '(.+/|)')
    .replace(/<<<DSB>>>/g, '.*');
}

/**
 * glob 模式匹配 —— **大小写敏感**（ADR-155 决策 1）。
 *
 * 与 core/policy/engine.ts 的 matchPath 同语义：共享原语必须敏感，
 * 否则写集 `src/**` 会放行 `SRC/x.ts`（C9 失效）。
 */
export function matchPath(pattern: string, path: string): boolean {
  return new RegExp(`^${globToRegExpSource(pattern)}$`).test(path);
}

/**
 * glob 模式匹配 —— **大小写不敏感**。
 *
 * **只给保护域用**（ADR-154 §5 决策 2 / ADR-155 决策 1）：
 * 保护域是收紧方向，不敏感让 Windows 上的 `PACKAGE.JSON` 也被拦住；
 * 写集是放行方向，不敏感会破坏 C9 —— 所以两者不能共用同一个原语。
 */
export function matchPathCaseInsensitive(pattern: string, path: string): boolean {
  return new RegExp(`^${globToRegExpSource(pattern)}$`, 'i').test(path);
}

export function isProtectedPath(path: string): boolean {
  return PROTECTED_PATTERNS.some((p) => matchPathCaseInsensitive(p, path));
}
