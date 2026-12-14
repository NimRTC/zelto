// 夹具依赖清单 + 起跑前预检声明 —— ADR-171
//
// 病灶（NimRTC B1，2026-12-10）：规格点名 `examples/demo-p2p/**` 二进制为
// 视频源，但该夹具不在写集内、且起跑前无任何预检。agent 跑了约 90 分钟
// 才撞到「夹具既有 bug」这堵墙。撞墙时刻本应在第 0–2 分钟。
//
// 本模块只做**确定性解析与一致性判定**（C3）：
//   - 从规格「夹具依赖清单」章节解析结构化声明（文件级路径 + 可写/只读）；
//   - 从「起跑前预检」章节解析烟雾命令（zelto 不理解其语义，只保证
//     「声明了就一定在起跑前跑」）；
//   - freeze 时校验：可写夹具必须在写集内、夹具落保护域拒绝冻结（C5）。
//
// 刻意不做：不自动把整个支持目录塞进写集（大口子写集会让并行切片预约
// 互相冲突，且等于 zelto 代码替人扩权）。写集仍逐文件声明。

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { isProtectedPath } from '../policy/engine.js';
import { isInWriteSet, writeSetHitsProtectedDomain } from './write-set.js';

/** 一条夹具依赖声明（到文件级，不写大口子目录） */
export interface FixtureDeclaration {
  /** 夹具名（人读的，如 `demo-p2p 二进制`） */
  name: string;
  /** 夹具路径（相对项目根，统一正斜杠） */
  path: string;
  /** 可写 = 本片要改它（必须在写集内）；只读 = 只用不改 */
  writable: boolean;
}

/**
 * 目录分级默认段（ADR-171 决策一）—— 写进规格模板的文字层。
 *
 * 原则：支持目录默认可写，产品目录严格；授权精确到文件。
 * 代码**不**据此自动填充写集 —— 它只是模板默认值与 freeze 校验的口径，
 * 写集仍由人逐文件声明（C9）。
 */
export const DIR_GRADING_TEXT = [
  '## 目录分级（默认授权，ADR-171）',
  '',
  '| 目录 | 默认 |',
  '|---|---|',
  '| `interop/**`、`tests/**`、`examples/**`、`tools/**`、`docs/**` | 可写（driver/夹具层） |',
  '| `src/modules/<本片模块>/**` | 可写（只限本片所属模块） |',
  '| `src/engine/**` 及其他产品模块 | 只读 |',
  '| `policy/**`、`.zelto/**`、`.github/workflows/**` | 硬保护域（不可授权，C5） |',
  '',
  '说明：分级只是模板默认值，代码不自动把整个目录塞进写集 —— 写集仍逐文件声明；',
  '夹具要写进本片改动边界的，在下面「夹具依赖清单」逐个声明并标可写。',
  '',
].join('\n');

/** 夹具依赖清单段的占位模板（到文件级）。 */
export const FIXTURE_SECTION_TEXT = [
  '## 夹具依赖清单',
  '',
  '- 夹具：<名称>（`<文件级路径>`）—— 可写（本片视频发送路径依赖它）',
  '- 夹具：<名称>（`<文件级路径>`）—— 只读',
  '',
].join('\n');

/** 起跑前预检段的占位模板 —— 声明了，`zelto run` 起跑前就强制跑。 */
export const PREFLIGHT_SECTION_TEXT = [
  '## 起跑前预检',
  '',
  '- 命令：`<最小烟雾命令，例如 demo-p2p 起一个最小会话并断言视频帧计数 > 0，退出码 0 = 通过>`',
  '',
].join('\n');

/** 章节体提取（## 标题命中正则即进入，下一 ## 退出） */
function sectionLines(content: string, headingRe: RegExp): string[] {
  const out: string[] = [];
  let inSection = false;
  for (const line of content.split('\n')) {
    if (line.startsWith('## ')) {
      inSection = headingRe.test(line);
      continue;
    }
    if (inSection) out.push(line);
  }
  return out;
}

/**
 * 从规格「夹具依赖清单」章节解析结构化声明。
 *
 * 条目形态（容忍写法差异，结构化部分严格）:
 *   `- 夹具：demo-p2p 二进制 (examples/demo-p2p/**) —— 可写（…）`
 *   `- 夹具：demo-p2p 二进制 (\`examples/demo-p2p/demo-p2p.cpp\`) —— 可写`
 *   `- 夹具：coturn 配置 (\`ops/coturn.conf\`) —— 只读`
 *
 * 判据：
 *   - 路径取行内第一个「像路径」的反引号段（无反引号则取第一个含 `/` 或
 *     带已知结构的 token）；
 *   - 行内含「只读」→ writable=false；含「可写」→ writable=true；
 *     两者都不含 → 只读（fail closed：没明说可写，就不许往写集里塞）。
 */
export function parseFixtureDeclarations(content: string): FixtureDeclaration[] {
  const out: FixtureDeclaration[] = [];
  for (const line of sectionLines(content, /夹具|fixture/i)) {
    const m = line.match(/^\s*[-*]\s+(.+)$/);
    if (!m) continue;
    const text = m[1].trim();
    if (!text) continue;

    // 路径：第一个反引号段（路径不该带空格；命令段跳过）
    let path: string | null = null;
    for (const seg of text.matchAll(/`([^`\n]+)`/g)) {
      const cand = seg[1].trim();
      if (!cand || /\s/.test(cand)) continue;
      if (cand.includes('/') || /\.[a-z0-9]+$/i.test(cand) || cand.includes('*')) {
        path = cand;
        break;
      }
    }
    if (!path) {
      // 无反引号：取第一个 token（含 `/` 或 `*` 的）
      const tok = text.split(/[\s（(]+/).find((t) => t.includes('/') || t.includes('*'));
      if (tok) path = tok.replace(/[）)]+$/, '');
    }
    if (!path) continue;
    path = path.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!path || path.startsWith('<')) continue; // 模板占位不是声明

    const writable = !/只读/.test(text) && /可写/.test(text);
    const name = text
      .split(/[`（(]/)[0]
      .replace(/^-+\s*/, '')
      .replace(/^夹具\s*[:：]?\s*/, '')
      .trim();
    out.push({ name: name || path, path, writable });
  }
  return out;
}

/**
 * 从规格「起跑前预检」章节解析烟雾命令列表。
 *
 * 条目形态：
 *   - `- \`node scripts/smoke.mjs --assert-frames\``（反引号命令，允许空格）
 *   - `- 命令：node scripts/smoke.mjs`
 *
 * 没有该章节（老规格）→ 返回空数组：不强制，只做夹具存在性校验（ADR-171）。
 */
export function parsePreflightCommands(content: string): string[] {
  const out: string[] = [];
  for (const line of sectionLines(content, /预检|preflight/i)) {
    const m = line.match(/^\s*[-*]\s+(.+)$/);
    if (!m) continue;
    const text = m[1].trim();
    const tick = text.match(/`([^`\n]+)`/);
    const cmd = tick ? tick[1].trim() : text.replace(/^命令\s*[:：]\s*/, '').trim();
    if (!cmd || cmd.startsWith('<')) continue; // 模板占位不是命令
    out.push(cmd);
  }
  return out;
}

/** 一致性判定结果 */
export interface FixtureConsistencyResult {
  ok: boolean;
  issues: string[];
}

/**
 * 夹具声明 × 写集一致性（freeze 时校验，ADR-171 决策二/四）：
 *   - 可写夹具必须在写集内（否则 agent 撞写集守卫才发现）；
 *   - 任何夹具落保护域 → 拒绝（C5：保护域不可被策略/规格覆盖）；
 *   - 只读夹具不要求在写集内（只用不改）。
 */
export function evaluateFixtureConsistency(
  fixtures: FixtureDeclaration[],
  writes: string[],
  projectRoot: string = process.cwd(),
): FixtureConsistencyResult {
  const issues: string[] = [];
  for (const f of fixtures) {
    if (isProtectedPath(f.path) || writeSetHitsProtectedDomain(f.path)) {
      issues.push(`夹具「${f.name}」(${f.path}) 落在硬保护域内 —— 不可授权（C5），拒绝冻结`);
      continue;
    }
    if (f.writable && !isInWriteSet(f.path, writes, projectRoot)) {
      issues.push(
        `夹具「${f.name}」(${f.path}) 标了可写，但不在写集内 —— agent 改不了它；` +
          '请加进写集，或改标只读（两种改法方向相反，先想清楚本片会不会改它）',
      );
    }
  }
  return { ok: issues.length === 0, issues };
}

/**
 * 夹具存在性审计（run 起跑前，未声明 preflight 时的最低校验，ADR-171）：
 * 非 glob 夹具路径必须存在；glob 取字面前缀目录存在性。
 * 只报事实，不替人决定（缺失 = 拒绝起跑，让人在第 0 分钟修，而不是第 90 分钟）。
 */
export interface PreflightRunResult {
  ok: boolean;
  /** 每条命令的退出码（null = 超时/启动失败） */
  results: Array<{ command: string; status: number | null; outputTail: string }>;
  issues: string[];
}

/** 预检命令里的 shell 元字符（shell:false 执行下出现即拒绝，防 `curl … | sh` 类注入）。 */
const SHELL_METACHARS = /[|&;<>`]/;

/**
 * 把预检命令解析成 argv（单/双引号分组），**不经 shell**。
 *
 * 规格文本可能由模型生成（C7：LLM 输出只作草稿）—— 预检命令绝不能
 * 以 `shell:true` 交给操作系统解释。这里只接受「程序 + 参数」形态：
 * 带 shell 元字符（| & ; < > ` $ 重定向/命令替换）一律返回 null，拒绝执行。
 */
export function parseSimpleCommand(command: string): string[] | null {
  if (/[\r\n]/.test(command)) return null;
  const argv: string[] = [];
  let cur = '';
  let quote: string | null = null;
  let hasCur = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasCur = true;
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) {
      cur += command[++i];
      hasCur = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasCur) {
        argv.push(cur);
        cur = '';
        hasCur = false;
      }
      continue;
    }
    if (SHELL_METACHARS.test(ch) || ch === '$') return null;
    cur += ch;
    hasCur = true;
  }
  if (quote) return null;
  if (hasCur) argv.push(cur);
  return argv.length > 0 ? argv : null;
}

/**
 * 以 argv 形式同步执行（`shell: false`）。
 *
 * Windows 上 `.cmd/.bat` 垫片（pnpm、npx 等）无法直接 spawn（EINVAL）：
 * 退回 `cmd.exe`，但参数逐个加引号，且原命令已拒元字符。
 */
function spawnSimpleCommand(
  argv: string[],
  cwd: string,
  timeoutMs: number,
): { status: number | null; output: string } {
  const isCmdShim = process.platform === 'win32' && /\.(cmd|bat)$/i.test(argv[0]);
  const q = (s: string) => `"${s.replace(/"/g, '\\"')}"`;
  const r = isCmdShim
    ? spawnSync('cmd.exe', ['/d', '/s', '/c', argv.map(q).join(' ')], {
        cwd,
        shell: false,
        timeout: timeoutMs,
        encoding: 'utf-8',
      })
    : spawnSync(argv[0], argv.slice(1), {
        cwd,
        shell: false,
        timeout: timeoutMs,
        encoding: 'utf-8',
      });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  return { status: r.status, output: out.slice(-2000) };
}

/**
 * 起跑前预检强制执行（ADR-171 决策三）：规格声明的烟雾命令由 zelto
 * 确定性执行，退出码非 0 即拒绝起跑。zelto 不理解烟雾语义 —— 只保证
 * 「声明了就一定在起跑前跑」；纯文字约定靠 agent 自觉，病灶会复发。
 *
 * 命令在项目根以 **argv 形式**（`shell: false`）执行，如
 * `node scripts/smoke.mjs --assert-frames`；含 shell 元字符的命令直接拒绝。
 * 每条带超时，超时 ≠ 通过。opts.runner 可注入（测试用），缺省 spawnSync。
 */
export function runPreflightCommands(
  commands: string[],
  projectRoot: string = process.cwd(),
  opts?: {
    timeoutMs?: number;
    runner?: (
      command: string,
      cwd: string,
      timeoutMs: number,
    ) => { status: number | null; output: string };
  },
): PreflightRunResult {
  const timeoutMs = opts?.timeoutMs ?? 120_000;
  const runner =
    opts?.runner ??
    ((command: string, cwd: string, t: number) => {
      const argv = parseSimpleCommand(command);
      if (!argv) throw new Error('命令含 shell 元字符或无法解析');
      return spawnSimpleCommand(argv, cwd, t);
    });
  const results: PreflightRunResult['results'] = [];
  const issues: string[] = [];
  for (const command of commands) {
    let status: number | null = null;
    let outputTail = '';
    try {
      const r = runner(command, projectRoot, timeoutMs);
      status = r.status;
      outputTail = (r.output ?? '').slice(-500);
    } catch (err) {
      issues.push(
        `预检命令「${command}」启动失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }
    results.push({ command, status, outputTail });
    if (status !== 0 && issues.length === 0) {
      issues.push(
        `预检命令「${command}」失败（退出码 ${status ?? '超时/未启动'}）—— 拒绝起跑。` +
          '撞墙必须前移到第 0–2 分钟，不要让 agent 跑 90 分钟才发现。' +
          (outputTail ? ` 输出尾部：${outputTail.split('\n').slice(-3).join(' | ')}` : ''),
      );
    }
  }
  return { ok: issues.length === 0, results, issues };
}

export function findMissingFixtures(
  fixtures: FixtureDeclaration[],
  projectRoot: string = process.cwd(),
): string[] {
  const missing: string[] = [];
  for (const f of fixtures) {
    const wildAt = f.path.search(/[*?]/);
    const probe = wildAt === -1 ? f.path : f.path.slice(0, wildAt).replace(/\/$/, '');
    const target = probe || '.';
    if (!existsSync(resolve(projectRoot, target))) {
      missing.push(`夹具「${f.name}」(${f.path}) 在项目根下不存在 —— 起跑前请先建好/构建它`);
    }
  }
  return missing;
}
