// zelto evolve —— 每日自进化闭环（ADR-187）
//
// 子命令：
//   zelto evolve scan                     确定性扫描 → .zelto/evolve/backlog.json
//   zelto evolve approve <id> --spec-hash <sha> [--writes <a,b>] [--spec <path>]
//                                         人显式批准候选 → approved.json + 事件
//   zelto evolve status                   查看 backlog / approved / 今日进度
//   zelto evolve daily                    一次性进程：校验批准 → 执行至 sign.requested 停住
//
// C1: 状态只在文件里；一次性进程，无常驻内存状态
// C3: 扫描与判定在 core/evolve/；本层只做编排与 IO
// C4: 所有动作写 append-only 事件（经 EventStream 统一上链，ADR-149）
// C7: LLM 不参与筛选、批准、冻结与判定

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  type ApprovedEntry,
  approveCandidate,
  BACKLOG_FILE,
  checkApprovedSpecHashes,
  DAILY_FILE_PREFIX,
  DAILY_MAX_SLICES,
  type DailyProgress,
  EVOLVE_STEPS,
  type EvolveStep,
  isDailyComplete,
  isForbiddenEvolveEvent,
  planDaily,
  readApproved,
  readDailyProgress,
  type SliceStateInput,
  scanEvolveCandidates,
  sha256Hex,
  stableStringify,
} from '../../core/evolve/index.js';
import { SignManager } from '../../core/gate/sign.js';
import { events, register, store, ZELTO_DIR } from './shared.js';

const EVOLVE_DIR = join(ZELTO_DIR, 'evolve');
const ACTOR = 'evolve';
const APPROVAL_ACTOR = 'owner-cli';

interface DailyRunOptions {
  date: string;
  dryRun: boolean;
  /** 跳过 dev-worktree 创建；用于已经处于隔离目录的执行 */
  skipWorktree?: boolean;
  /** 只推进到该步骤（不执行 sign），用于测试停点前链 */
  stopAfter?: EvolveStep;
}

/** 按顺序记录一步，重复步骤幂等 */
function recordStep(progress: DailyProgress, id: string, step: EvolveStep): void {
  const rec = progress.slices[id];
  if (!rec) return;
  if (!rec.steps.includes(step)) rec.steps.push(step);
}

function stepIndex(step: EvolveStep): number {
  return EVOLVE_STEPS.indexOf(step);
}

function stepsUpTo(step: EvolveStep): EvolveStep[] {
  return EVOLVE_STEPS.slice(0, stepIndex(step) + 1);
}

function saveDailyProgress(path: string, progress: DailyProgress): void {
  writeFileSync(path, `${JSON.stringify(progress, null, 2)}\n`, 'utf-8');
}

/** 在隔离工作目录里跑与人工完全同一条 zelto CLI 命令 */
function runCli(args: string[], cwd: string): { ok: boolean; stdout: string; stderr: string } {
  const cli = resolve(process.cwd(), 'dist', 'cli', 'index.js');
  const res = spawnSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: 'utf-8',
    timeout: 30 * 60 * 1000,
    maxBuffer: 32 * 1024 * 1024,
  });
  return {
    ok: res.status === 0,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
}

function readSliceState(id: string): SliceStateInput {
  try {
    const s = JSON.parse(readFileSync(join(ZELTO_DIR, 'slices', `${id}.json`), 'utf-8')) as {
      state?: string;
      spec?: { frozenHash?: string | null };
    };
    const pendingDir = join(ZELTO_DIR, 'locks');
    let pendingSignRequestId: string | null = null;
    if (existsSync(pendingDir)) {
      for (const file of readdirSync(pendingDir)) {
        if (!file.startsWith(`sign-${id}-`) || !file.endsWith('.json')) continue;
        const req = JSON.parse(readFileSync(join(pendingDir, file), 'utf-8')) as {
          status?: string;
          id?: string;
        };
        if (req.status === 'pending') {
          pendingSignRequestId = req.id ?? file.replace(/\.json$/, '');
          break;
        }
      }
    }
    return {
      state: s.state,
      specHash: s.spec?.frozenHash ?? null,
      pendingSignRequestId,
    };
  } catch {
    return {};
  }
}

function readSliceStates(entries: ApprovedEntry[]): Record<string, SliceStateInput> {
  const result: Record<string, SliceStateInput> = {};
  for (const e of entries) result[e.id] = readSliceState(e.id);
  return result;
}

/** 事件流硬停点审计：evolve actor 不得产生签字批准 / 合并 / 版本集成事件 */
async function assertNoForbiddenEvolveEvents(): Promise<string[]> {
  const forbidden: string[] = [];
  const eventsDir = join(ZELTO_DIR, 'events');
  if (!existsSync(eventsDir)) return forbidden;
  for (const sliceDir of readdirSync(eventsDir)) {
    const file = join(eventsDir, sliceDir, 'events.jsonl');
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, 'utf-8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as { actor?: string; type?: string; ts?: string };
        if (isForbiddenEvolveEvent(e.actor ?? '', e.type ?? '')) {
          forbidden.push(`${e.ts ?? '?'} ${e.actor}/${e.type} (${sliceDir})`);
        }
      } catch {
        // 跳过非 JSON 行
      }
    }
  }
  return forbidden;
}

/**
 * 执行单条已批准切片，按 create → check → freeze → run → gate → sign_requested 推进。
 *
 * 每一步完成后立刻写回进度文件（C1 崩溃可恢复）；同一天重复触发不会重复已完成的步骤。
 * freeze 前再核对磁盘规格 SHA-256 与 approved.specHash 逐字节一致（D3）。
 */
async function executeApprovedSlice(
  entry: ApprovedEntry,
  progress: DailyProgress,
  dailyPath: string,
  cwd: string,
  options: DailyRunOptions,
): Promise<{ ok: boolean; signRequestId?: string; error?: string }> {
  const id = entry.id;
  const stepOrder = options.stopAfter ? stepsUpTo(options.stopAfter) : EVOLVE_STEPS;

  for (const step of stepOrder) {
    const rec = progress.slices[id];
    if (rec?.steps.includes(step)) continue;

    if (step === 'sign_requested') {
      // 唯一停点：门禁已通过才请求签字；绝不 approve、绝不 merge。
      const state = readSliceState(id);
      if (state.state !== 'completed') {
        return {
          ok: false,
          error: `切片未到 completed，拒绝请求签字（state=${state.state ?? 'unknown'}）`,
        };
      }
      const signManager = new SignManager(ZELTO_DIR, events, store);
      const existing = await signManager.list('pending');
      const req = existing.find((r) => r.sliceId === id) ?? (await signManager.request(id, ACTOR));
      // SignManager.request 吞掉事件失败；核对事件流确实落了 sign.requested
      const file = join(ZELTO_DIR, 'events', id, 'events.jsonl');
      const content = existsSync(file) ? readFileSync(file, 'utf-8') : '';
      if (!content.includes('"sign.requested"')) {
        await events.append(id, 'sign.requested', ACTOR, { signId: req.id, sliceId: id });
      }
      progress.signRequested += 1;
      if (rec) rec.signRequestId = req.id;
      recordStep(progress, id, 'sign_requested');
      saveDailyProgress(dailyPath, progress);
      return { ok: true, signRequestId: req.id };
    }

    let args: string[];
    switch (step) {
      case 'create':
        args = ['create', id, '--from-spec'];
        break;
      case 'check':
        args = ['check', id];
        break;
      case 'freeze': {
        // D3：自动 freeze 的唯一合法性是 specHash 与人批准锚点逐字节一致
        const specFile = resolve(cwd, entry.specPath);
        const actual = existsSync(specFile)
          ? `sha256:${sha256Hex(readFileSync(specFile))}`
          : 'MISSING';
        if (actual !== entry.specHash) {
          await events.append('evolve', 'evolve.spec_drift', ACTOR, {
            id,
            expectedHash: entry.specHash,
            actualHash: actual,
            specPath: entry.specPath,
            stage: 'freeze',
          });
          return {
            ok: false,
            error: `specHash drift before freeze: ${actual} != ${entry.specHash}`,
          };
        }
        args = ['freeze', id];
        break;
      }
      case 'run':
        args = ['run', id, '--foreground', '--json'];
        break;
      case 'gate':
        args = ['gate', id, '--json'];
        break;
    }

    const res = runCli(args, cwd);
    if (!res.ok) {
      if (step === 'gate' || step === 'run') {
        progress.gateFailed += 1;
        progress.status = 'failed';
        if (progress.slices[id]) progress.slices[id].gateFailed = true;
      }
      saveDailyProgress(dailyPath, progress);
      return {
        ok: false,
        error: `${step} failed: ${(res.stderr || res.stdout).trim().slice(0, 600)}`,
      };
    }
    recordStep(progress, id, step);
    saveDailyProgress(dailyPath, progress);
  }

  return { ok: true };
}

const USAGE = [
  'Usage:',
  '  zelto evolve scan [--json] [--checklist <path>]...',
  '                                                   扫描异常与卡点，产出候选清单',
  '      --checklist <path>  额外登记一份纸面清单（可重复；默认只读仓库内清单）',
  '  zelto evolve approve <id> --spec-hash <sha>',
  '                                                   人显式批准候选（写 approved.json + 事件）',
  '      --spec <path>     规格文件路径（默认 specs/slices/<id>.md）',
  '      --writes <a,b>    写集声明（逗号分隔）',
  '  zelto evolve status [--json]                     查看候选 / 已批准 / 今日进度',
  '  zelto evolve daily [--date YYYYMMDD] [--dry-run] [--no-worktree] [--stop-after <step>]',
  '                                                   跑完即退，停在待签字；不签字、不合并',
  '',
  '选项：',
  '  --json       输出 JSON（给脚本用）',
  '  --dry-run    只输出将要执行的批准条目，不执行 run/gate',
  '  --no-worktree  在当前目录执行（仅用于已在隔离目录中的受控执行）',
  '  --stop-after <create|check|freeze|run|gate|sign_requested>',
  '               仅推进到指定步骤后退出，绝不自动签字或合并',
  '',
  '边界：不常驻 daemon、不自动改规格、不自动 sign / merge（ADR-187）。',
].join('\n');

function flagValue(args: string[], flag: string): string | null {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : null;
}

function ensureEvolveDir(): string {
  mkdirSync(EVOLVE_DIR, { recursive: true });
  return EVOLVE_DIR;
}

function todayKey(now: Date = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}

function dailyFile(dir: string, date: string): string {
  return join(dir, `${DAILY_FILE_PREFIX}${date}.json`);
}

/**
 * 纸面清单登记（ADR-187 D4 确定性）：默认只读仓库内清单，缺失时输出里显式标注；
 * 开发机私有清单不进默认值，需要时用 `--checklist <path>` 显式登记，
 * 这样同一 commit 在干净 clone 与开发机上的 scan 输入是可解释的。
 */
const DEFAULT_CHECKLISTS = ['docs/zelto-可用性优化清单-评审.md'] as const;

function checklistPaths(repoRoot: string, extra: string[]): string[] {
  return [...DEFAULT_CHECKLISTS, ...extra].map((p) => resolve(repoRoot, p));
}

/** 收集可重复的字符串参数（如 `--checklist a --checklist b`），按出现顺序。 */
function flagValues(args: string[], flag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const next = args[i + 1];
    if (args[i] === flag && next && !next.startsWith('--')) out.push(next);
  }
  return out;
}

async function cmdScan(args: string[]): Promise<number> {
  const repoRoot = process.cwd();
  const dir = ensureEvolveDir();
  const result = scanEvolveCandidates({
    repoRoot,
    eventsDir: join(ZELTO_DIR, 'events'),
    debriefsDir: join(ZELTO_DIR, 'debriefs'),
    checklistPaths: checklistPaths(repoRoot, flagValues(args, '--checklist')),
  });

  const backlogPath = join(dir, BACKLOG_FILE);
  const content = `${JSON.stringify(result, null, 2)}\n`;
  writeFileSync(backlogPath, content, 'utf-8');

  await events.append('evolve', 'evolve.scanned', ACTOR, {
    sources: result.sources,
    candidateCount: result.candidates.length,
    backlogDigest: result.backlogDigest,
    approvedDigest: sha256Hex(stableStringify(readApproved(dir).entries)),
    scannedAt: result.scannedAt,
  });

  if (args.includes('--json')) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(
      `[evolve scan] ${result.candidates.length} candidate(s), ${result.sources.join(', ') || 'no sources'}`,
    );
    for (const c of result.checklists) {
      console.log(
        c.present
          ? `  checklist: ${c.path}（${c.candidates} 项）`
          : `  checklist: ${c.path}（未读取：文件不存在）`,
      );
    }
    console.log(`  backlog: ${backlogPath}`);
    console.log(`  digest:  ${result.backlogDigest}`);
  }
  return 0;
}

async function cmdApprove(args: string[]): Promise<number> {
  const [id, ...rest] = args;
  if (!id || id.startsWith('--')) {
    console.error(USAGE);
    return 1;
  }
  const specHash = flagValue(rest, '--spec-hash');
  if (!specHash) {
    console.error('❌ 必须给 --spec-hash <sha256:...>（批准必须绑规格哈希，ADR-187 D3）');
    return 1;
  }
  const specPath = flagValue(rest, '--spec') ?? `specs/slices/${id}.md`;
  const writesRaw = flagValue(rest, '--writes');
  const writes = writesRaw
    ? writesRaw
        .split(',')
        .map((w) => w.trim())
        .filter(Boolean)
    : [];

  const repoRoot = process.cwd();
  const dir = ensureEvolveDir();
  const outcome = approveCandidate({
    repoRoot,
    evolveDir: dir,
    id,
    specPath,
    specHash,
    writes,
    approvedBy: APPROVAL_ACTOR,
    via: 'cli',
  });

  if (!outcome.ok) {
    console.error(`❌ ${outcome.reason}`);
    await events.append('evolve', 'evolve.spec_drift', ACTOR, {
      id,
      expectedHash: outcome.expectedHash ?? specHash,
      actualHash: outcome.actualHash ?? 'MISSING',
      reason: outcome.reason,
      stage: 'approve',
    });
    return 1;
  }

  await events.append('evolve', 'evolve.candidate_approved', APPROVAL_ACTOR, {
    id,
    specPath,
    specHash,
    writes: outcome.entry.writes,
    approvedBy: outcome.entry.approvedBy,
    via: outcome.entry.via,
  });

  console.log(`[evolve approve] ${id} → ${specPath} @ ${specHash}`);
  return 0;
}

async function cmdStatus(args: string[]): Promise<number> {
  const dir = ensureEvolveDir();
  const backlogPath = join(dir, BACKLOG_FILE);
  const backlog = existsSync(backlogPath)
    ? (JSON.parse(readFileSync(backlogPath, 'utf-8')) as {
        candidates?: unknown[];
        backlogDigest?: string;
      })
    : {};
  const approved = readApproved(dir);
  const date = todayKey();
  const dailyPath = dailyFile(dir, date);
  const daily = existsSync(dailyPath) ? JSON.parse(readFileSync(dailyPath, 'utf-8')) : null;

  const summary = {
    date,
    candidateCount: backlog.candidates?.length ?? 0,
    backlogDigest: backlog.backlogDigest ?? null,
    approved: approved.entries,
    daily,
  };
  if (args.includes('--json')) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(
      `[evolve status] ${date}: ${summary.candidateCount} candidate(s), ${approved.entries.length} approved`,
    );
    for (const e of approved.entries) {
      console.log(`  [approved] ${e.id} → ${e.specPath} @ ${e.specHash}`);
    }
    if (daily) console.log(`  [daily] ${JSON.stringify(daily)}`);
  }
  return 0;
}

async function cmdDaily(args: string[]): Promise<number> {
  const repoRoot = process.cwd();
  const dir = ensureEvolveDir();
  const date = flagValue(args, '--date') ?? todayKey();
  const dryRun = args.includes('--dry-run');
  const skipWorktree = args.includes('--no-worktree');
  const stopAfterArg = flagValue(args, '--stop-after');
  const allowedStops: readonly EvolveStep[] = [
    'create',
    'check',
    'freeze',
    'run',
    'gate',
    'sign_requested',
  ];
  if (stopAfterArg && !allowedStops.includes(stopAfterArg as EvolveStep)) {
    console.error(`❌ --stop-after 仅接受：${allowedStops.join(', ')}`);
    return 1;
  }
  const stopAfter = stopAfterArg as EvolveStep | null;
  const path = dailyFile(dir, date);
  const options: DailyRunOptions = {
    date,
    dryRun,
    skipWorktree,
    ...(stopAfter ? { stopAfter } : {}),
  };

  // 幂等检查（ADR-187 D6）：只有「跑了、且每个计划切片都停在 sign_requested」才短路。
  // 半截进度（崩溃、断电）一律继续推进未完成的切片，绝不因 status 字段误判已完成。
  if (existsSync(path)) {
    const prev = readDailyProgress(path);
    if (isDailyComplete(prev)) {
      console.log(`[evolve daily] ${date} 已完成，幂等退出（不重复 freeze / run / gate）`);
      return 0;
    }
    if (prev) {
      const pending = prev.planned.filter(
        (id) => prev.slices[id]?.steps.includes('sign_requested') !== true,
      );
      if (pending.length > 0) {
        console.log(
          `[evolve daily] ${date} 上次未跑完（status=${prev.status}），续跑 ${pending.length} 片：${pending.join(', ')}`,
        );
      }
    }
  }

  const approved = readApproved(dir);
  const { valid, mismatches } = checkApprovedSpecHashes(repoRoot, approved.entries);
  const sliceStates = readSliceStates(valid);
  // 已在目标状态的条目（例如本切片已人工冻结）不重复 create/freeze（D6 幂等）
  const alreadyComplete = (entry: ApprovedEntry): boolean => {
    const state = sliceStates[entry.id] ?? {};
    const target = options.stopAfter ?? 'sign_requested';
    // 对冻结及更早步骤：slice.spec.frozenHash 是首次冻结的锚点，
    // 改规格后重新批准必须让 create→check→freeze 重新走一遍。
    if (stepIndex(target) <= stepIndex('freeze')) {
      return Boolean(
        state.state === 'frozen' && (!state.specHash || state.specHash === entry.specHash),
      );
    }
    if (target === 'sign_requested') {
      return Boolean(state.pendingSignRequestId) || state.state === 'completed';
    }
    return false;
  };

  for (const m of mismatches) {
    await events.append('evolve', 'evolve.spec_drift', ACTOR, {
      id: m.entry.id,
      expectedHash: m.entry.specHash,
      actualHash: m.actualHash,
      specPath: m.entry.specPath,
      stage: 'daily',
    });
  }

  const progress: DailyProgress = readDailyProgress(path) ?? {
    date,
    // 执行前落盘的中间态：只有真正跑到收尾才写 finished（D6 崩溃恢复的前提）
    status: 'not_implemented',
    planned: valid.slice(0, DAILY_MAX_SLICES).map((e) => e.id),
    slices: {},
    skipped: mismatches.map((m) => m.entry.id),
    signRequested: 0,
    gateFailed: 0,
  };
  for (const entry of valid.slice(0, DAILY_MAX_SLICES)) {
    progress.slices[entry.id] ??= {
      id: entry.id,
      specHash: entry.specHash,
      steps: [],
    };
  }
  // dry-run 不落盘：否则会在当天进度文件里留下「未完成」的假状态，干扰真正执行时的续跑判断
  if (!dryRun) saveDailyProgress(path, progress);

  // 独立工作目录（ADR-187 D5 步骤 1）；已处于隔离目录时由 --no-worktree 跳过
  let worktree = '';
  if (!dryRun && !skipWorktree) {
    const wtName = `evolve-${date}`;
    const script = resolve(repoRoot, 'scripts', 'dev-worktree.mjs');
    if (!existsSync(script)) {
      progress.status = 'failed';
      saveDailyProgress(path, progress);
      console.error(`[evolve daily] 缺少隔离工作目录脚本：${script}`);
      return 1;
    }
    const created = (() => {
      const scriptPath = resolve(repoRoot, 'scripts', 'dev-worktree.mjs');
      const res = spawnSync(process.execPath, [scriptPath, 'new', wtName], {
        cwd: repoRoot,
        encoding: 'utf-8',
        timeout: 5 * 60 * 1000,
        maxBuffer: 16 * 1024 * 1024,
      });
      return { ok: res.status === 0, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
    })();
    if (!created.ok) {
      // 已存在同名目录视为复用，但绝不自动删除别人的 worktree
      const existingDir = join(repoRoot, '.zelto', 'dev-worktrees', wtName);
      if (!existsSync(existingDir)) {
        progress.status = 'failed';
        saveDailyProgress(path, progress);
        console.error(`[evolve daily] 无法创建独立工作目录 ${wtName}: ${created.stderr}`);
        return 1;
      }
    }
    worktree = `.zelto/dev-worktrees/${wtName}`;
  }

  const plan = planDaily(
    date,
    valid,
    mismatches.map((m) => ({ id: m.entry.id })),
    progress,
    sliceStates,
  );
  // 上限 3 片；按批准条目排序的确定性计划；已到停点的条目不重复推进
  const plannedEntries = plan.items
    .filter((item) => item.nextStep !== 'skip' && !alreadyComplete(item.entry))
    .slice(0, DAILY_MAX_SLICES);

  await events.append('evolve', 'evolve.run_planned', ACTOR, {
    date,
    sliceIds: plannedEntries.map((item) => item.entry.id),
    worktree,
    maxSlices: DAILY_MAX_SLICES,
    dryRun,
  });

  if (dryRun) {
    console.log(
      `[evolve daily] dry-run ${date}: ${plannedEntries.length} valid, ${mismatches.length} drift`,
    );
    for (const item of plannedEntries) {
      console.log(`  ${item.entry.id} (${item.nextStep}) → ${item.entry.specPath}`);
    }
    return 0;
  }

  const execRoot = worktree ? resolve(repoRoot, worktree) : repoRoot;
  const failures: string[] = [];
  for (const item of plannedEntries) {
    const res = await executeApprovedSlice(item.entry, progress, path, execRoot, options);
    if (!res.ok && res.error) {
      failures.push(`${item.entry.id}: ${res.error}`);
    }
  }

  const forbidden = await assertNoForbiddenEvolveEvents();
  if (forbidden.length > 0) {
    progress.status = 'failed';
    saveDailyProgress(path, progress);
    console.error('[evolve daily] 硬停点被破坏，检测到禁止的 evolve 事件：');
    for (const f of forbidden) console.error(`  - ${f}`);
    return 1;
  }

  progress.status = failures.length > 0 ? 'failed' : 'finished';
  saveDailyProgress(path, progress);

  await events.append('evolve', 'evolve.run_finished', ACTOR, {
    date,
    signRequested: progress.signRequested,
    gateFailed: progress.gateFailed,
    skipped: [...progress.skipped, ...plan.skippedDrift],
    debriefDrafted: false,
    status: progress.status,
    worktree,
    ...(failures.length > 0 ? { failures } : {}),
  });

  if (failures.length > 0) {
    console.error(`[evolve daily] ${date} 结束（status=${progress.status}）：`);
    for (const f of failures) console.error(`  - ${f}`);
    return 1;
  }
  console.log(
    `[evolve daily] ${date} 已停在待签字：signRequested=${progress.signRequested}, gateFailed=${progress.gateFailed}, skipped=${progress.skipped.length}`,
  );
  console.log('  人显式 zelto sign <id> --approve / zelto merge；evolve 绝不自动签字合并。');
  return 0;
}

register('evolve', async (args) => {
  const [sub, ...rest] = args;
  if (!sub || sub === '--help' || sub === '-h') {
    console.log(USAGE);
    return sub ? 0 : 1;
  }
  switch (sub) {
    case 'scan':
      return cmdScan(rest);
    case 'approve':
      return cmdApprove(rest);
    case 'status':
      return cmdStatus(rest);
    case 'daily':
      return cmdDaily(rest);
    default:
      console.error(`Unknown evolve subcommand: ${sub}`);
      console.error(USAGE);
      return 1;
  }
});
