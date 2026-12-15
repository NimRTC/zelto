// Doctor command — 一条命令给出「现在这个仓库怎么了」的确定性证据（ZD-043）
//
// Usage: zelto doctor [--json]
//
// 只读：不修任何东西（修是各自命令/脚本的职责），只把证据摆出来。
// 判定全在 core/health/doctor.ts（C3：确定性、不调模型、不触网）。
// v2-doctor-cli：CLI 层在这里采集七类预检事实（Node/git 版本、四 executor、
// hook failClosed、LLM key 脱敏状态、`.zelto` 可读性、驾驶舱 token 暴露面），
// 注入 core/health/preflight.ts 的纯判定后与既有四项仓库健康检查合并输出。
// core 只吃事实、不读盘不 spawn（C2/C3）；采集（spawn git --version、探测
// executor、读 hook 配置）全部留在这层。

import { execFileSync } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { probeExecutors } from '../../adapters/agent-command.js';
import { probeLlmKey } from '../../adapters/llm/probe.js';
import { assessTokenExposure } from '../../adapters/web/token-exposure.js';
import { loadConfigAt } from '../../core/config/loader.js';
import { type DoctorReport, runDoctor } from '../../core/health/doctor.js';
import { runPreflight } from '../../core/health/preflight.js';
import { writeOutput } from '../output.js';
import { EVENTS_DIR, register } from './shared.js';

type DoctorCheckRow = import('../../core/health/doctor.js').DoctorCheck;

const LEVEL_MARK: Record<string, string> = { ok: '✅', warn: '⚠️ ', error: '❌' };
const LEVEL_ORDER: Record<string, number> = { ok: 0, warn: 1, error: 2 };

function printReport(report: DoctorReport): void {
  console.log(`zelto doctor —— 总结论：${LEVEL_MARK[report.level] ?? ''} ${report.level}`);
  console.log('（只读诊断：不改任何文件；判不了不等于健康）');
  for (const check of report.checks) {
    console.log('');
    console.log(`${LEVEL_MARK[check.level] ?? ''} ${check.title} [${check.id}]`);
    for (const line of check.details) console.log(`  ${line}`);
  }
}

/** `git --version` 的版本号（例如 `2.49.0`）；git 不在 PATH 上时为 null（降级，不抛错）。 */
export function collectGitVersion(): string | null {
  try {
    const out = execFileSync('git', ['--version'], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    });
    const match = /(\d+\.\d+(?:\.\d+)?)/.exec(out.trim());
    return match ? match[1] : out.trim() || null;
  } catch {
    return null;
  }
}

/**
 * Cursor hook failClosed 事实（本地只读判定，与 `src/hook/preflight.ts`
 * 同一口径：`.cursor/hooks.json` 的 `hooks.preToolUse[]` 里 command 含
 * `--zelto-pretool` 的条目，`failClosed === true` 才算 enforced）。
 * 不 import `src/hook/`：架构护栏未声明 `src/cli → src/hook` 依赖；且本命令
 * 只需要这一个枚举结论。任何读不到/坏配置都收敛为 not-installed，不抛错。
 */
export function collectCursorFailClosed(
  root: string,
): 'enforced' | 'not-enforced' | 'not-installed' {
  const path = join(root, '.cursor', 'hooks.json');
  if (!existsSync(path)) return 'not-installed';
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    return 'not-installed';
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'not-installed';
  const hooks = (parsed as { hooks?: unknown }).hooks;
  if (!hooks || typeof hooks !== 'object') return 'not-installed';
  const entries = (hooks as { preToolUse?: unknown }).preToolUse;
  if (!Array.isArray(entries)) return 'not-installed';
  const entry = entries.find(
    (e): e is { command?: unknown; failClosed?: unknown } =>
      typeof e === 'object' &&
      e !== null &&
      typeof (e as { command?: unknown }).command === 'string' &&
      (e as { command: string }).command.includes('--zelto-pretool'),
  );
  if (!entry) return 'not-installed';
  return entry.failClosed === true ? 'enforced' : 'not-enforced';
}

/** `.zelto/` 是否存在且可读（只读探测：access R_OK，不写任何文件）。 */
export function collectZeltoReadable(root: string): boolean {
  const dir = join(root, '.zelto');
  if (!existsSync(dir)) return false;
  try {
    accessSync(dir, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * 采集七类预检事实并跑 core 纯判定，返回合并后的 DoctorReport。
 *
 * 合并口径：
 *   - checks = 既有四项（build-lock/deps/worktree/events）+ 预检十一项；
 *   - 预检项的 `fix` 修复建议并入 details 末行（保持既有 JSON 形状
 *     level + checks[]{id,title,level,details} 不变）；
 *   - level 取两份报告中最差的一项，退出码沿用既有口径（error→1，其余→0）。
 */
export async function collectDoctorReport(root: string): Promise<DoctorReport> {
  const baseReport = await runDoctor({ root, eventsDir: join(root, EVENTS_DIR) });

  // executor 探测：只回答「在不在 PATH、能不能执行」，不跑 --version smoke、
  // 不启动任何 agent 会话（smoke: false —— doctor 是只读诊断，不能有副作用）。
  const executorProbes = await probeExecutors({}, { smoke: false });
  const executors: Record<string, { available: boolean; command: string }> = {};
  for (const probe of executorProbes) {
    executors[probe.executor] = {
      available: probe.found && probe.executablePermission && probe.reason === null,
      command: probe.command,
    };
  }

  // LLM key：只把脱敏状态传给 core，原始 key 绝不离开 probeLlmKey。
  let configApiKey: string | undefined;
  try {
    configApiKey = loadConfigAt(root).llm?.apiKey;
  } catch {
    configApiKey = undefined;
  }
  const llmProbe = probeLlmKey(configApiKey, process.env);

  const preflight = runPreflight({
    nodeVersion: process.version,
    gitVersion: collectGitVersion(),
    // biome-ignore lint/suspicious/noExplicitAny: 探测结果按 executor 名索引
    executors: executors as any,
    cursorFailClosed: collectCursorFailClosed(root),
    llmKey: { ready: llmProbe.present, masked: llmProbe.masked },
    zeltoReadable: collectZeltoReadable(root),
    // doctor 是离线诊断：不启动 web 服务，绑定面按默认回环（127.0.0.1）判。
    webExposed: assessTokenExposure('127.0.0.1').exposed,
  });

  const preflightChecks: DoctorCheckRow[] = preflight.checks.map((c) => ({
    id: c.id,
    title: c.title,
    level: c.level,
    details: c.fix ? [...c.details, `  ${c.fix}`] : [...c.details],
  }));

  const checks = [...baseReport.checks, ...preflightChecks];
  let level = baseReport.level;
  for (const c of checks) {
    if ((LEVEL_ORDER[c.level] ?? 0) > (LEVEL_ORDER[level] ?? 0)) level = c.level;
  }
  return { level, checks };
}

register('doctor', async (args) => {
  if (args[0] === '--help' || args[0] === '-h') {
    console.log(`
Usage:
  zelto doctor [--json]

Checks (read-only, deterministic):
  Repository health:
    - build lock + reader leases (who holds it, is it alive)
    - dependency integrity (dangling junctions / half-installed packages)
    - worktree state (unresolved conflicts / merge in progress / stale lock leftovers)
    - event chains (verifyChain three-state summary per stream, ADR-105)
  Install preflight (doctor preflight):
    - Node / git versions (git missing or <2.38 degrades to current-dir mode)
    - four executors availability (claude-agent / claude-agent-sdk / cursor-agent / acp)
    - Cursor hook failClosed enforcement (C9)
    - LLM key readiness (masked only — the raw key is never printed)
    - .zelto readability
    - cockpit web token exposure (loopback-only is safe)

Options:
  --json  Output the report as JSON (single JSON document on stdout)
    `);
    return 0;
  }

  const isJson = args.includes('--json');
  const root = process.cwd();
  const report = await collectDoctorReport(root);

  if (isJson) {
    writeOutput(report, undefined, { json: true });
  } else {
    printReport(report);
  }
  // 退出码表达总结论：error → 1，warn/ok → 0（诊断命令不因 warning 失败）。
  return report.level === 'error' ? 1 : 0;
});
