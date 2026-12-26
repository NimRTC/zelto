// Doctor — 仓库健康诊断（ZD-043）
//
// 病灶：排查「构建/测试卡住」「事件链断了」「依赖悬空」时，
// 需要的证据全靠手拼 PowerShell / shell 命令，每次都要人肉判断。
// 这些证据**全部是确定性可读的**，本文件把它们固化成一份只读清单。
//
// 硬约束：
//   C1 只读，不写任何状态
//   C2 只用 Node 内置（不 import adapters/）
//   C3 纯判定：读文件 + 纯计算，不调模型、不触网
//   C4 事件流只读校验（verifyChain），不改不删
//
// 失败语义（ADR-156 同一纪律）：
//   判不出来 ≠ 判为健康。读不动的东西报 `warn`，不静默当成 ok。

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { EventStream, hasEventStreamSync } from '../events/stream.js';
import { judgeStore, LEASE_DIR, LeaseStore, scanBuildReaders } from '../lease/index.js';

/** 单项检查的结论级别 */
export type CheckLevel = 'ok' | 'warn' | 'error';

export interface DoctorCheck {
  /** 检查项 id（稳定，给人引用） */
  id: string;
  /** 一句话标题 */
  title: string;
  level: CheckLevel;
  /** 证据行 —— 每一行都应是可核对的原文事实，不是推测 */
  details: string[];
}

export interface DoctorReport {
  /** 汇总级别：任一 error → error；否则任一 warn → warn；否则 ok */
  level: CheckLevel;
  checks: DoctorCheck[];
}

export interface DoctorOptions {
  /** 仓库根目录 */
  root: string;
  /** 事件目录（默认 `<root>/.zelto/events`） */
  eventsDir?: string;
}

const LEVEL_ORDER: Record<CheckLevel, number> = { ok: 0, warn: 1, error: 2 };

function worst(a: CheckLevel, b: CheckLevel): CheckLevel {
  return LEVEL_ORDER[b] > LEVEL_ORDER[a] ? b : a;
}

/** 这个 pid 还活着吗（ESRCH 才算死；EPERM 算活）—— 与 build-lock.mjs 同一判据。 */
function isProcessAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * 构建锁 + 读者租约。
 *
 * **只报告事实，不重判「能否接管」**：接管判据的真源是
 * `scripts/build-lock.mjs`（ADR-106 §5：同一个问题不许两处判定）。
 * 这里读的是同一批文件（`.build-lock/owner.json`、`.build-lock-readers/`），
 * 输出的是原始证据，让卡住的人一眼看到「谁、活了多久、还活着吗」。
 */
function checkBuildLock(root: string): DoctorCheck {
  const details: string[] = [];
  let level: CheckLevel = 'ok';
  const lockDir = join(root, '.build-lock');
  if (!existsSync(lockDir)) {
    details.push('构建锁：不存在（没有构建/测试在跑，或正在排队前）');
  } else {
    let mtimeMs: number | null = null;
    try {
      mtimeMs = statSync(lockDir).mtimeMs;
    } catch {
      mtimeMs = null;
    }
    let owner: { pid?: number; startedAt?: string; hostname?: string; label?: string } | null =
      null;
    try {
      owner = JSON.parse(
        readFileSync(join(lockDir, 'owner.json'), 'utf-8').replace(/^\uFEFF/, ''),
      ) as { pid?: number; startedAt?: string; hostname?: string; label?: string };
    } catch {
      owner = null;
    }
    const alive = owner && typeof owner.pid === 'number' ? isProcessAlive(owner.pid) : null;
    details.push(
      `构建锁：存在${owner?.pid ? `，持有者 pid ${owner.pid}（${owner.hostname ?? '未知主机'}${owner.label ? ` ${owner.label}` : ''}，开始于 ${owner.startedAt ?? '未知'}）` : '，owner.json 读不到（持有者未知）'}`,
    );
    details.push(`  探活：${alive === null ? '未知' : alive ? '活着' : '已死'}`);
    if (mtimeMs !== null) {
      const ageSec = Math.max(0, Math.round((Date.now() - mtimeMs) / 1000));
      details.push(`  锁目录 mtime：${ageSec}s 前（心跳会刷新它；请结合探活判断）`);
    }
    if (alive === false) {
      // 只提示，不替 build-lock 判「该不该接管」。
      level = worst(level, 'warn');
      details.push('  ⚠️ 持有者已死：下一次构建会按 build-lock 的判据接管；若一直卡住再来看这里。');
    }
  }

  const readersDir = join(root, '.build-lock-readers');
  const leases: string[] = [];
  if (existsSync(readersDir)) {
    for (const name of readdirSync(readersDir)) {
      if (!name.endsWith('.json')) continue;
      try {
        const parsed = JSON.parse(
          readFileSync(join(readersDir, name), 'utf-8').replace(/^\uFEFF/, ''),
        ) as { pid?: number; hostname?: string; label?: string };
        if (typeof parsed.pid !== 'number' || !isProcessAlive(parsed.pid)) continue;
        leases.push(
          `pid ${parsed.pid}${parsed.label ? ` ${parsed.label}` : ''}${parsed.hostname ? `（${parsed.hostname}）` : ''}`,
        );
      } catch {
        // 读坏了 → 当它不存在（与 build-lock.mjs 的判据一致）
      }
    }
  }
  details.push(
    leases.length > 0
      ? `读者租约：${leases.length} 个活着（${leases.join('、')}）`
      : '读者租约：无活着的读者',
  );
  return { id: 'build-lock', title: '构建锁与读者租约', level, details };
}

/**
 * 资源租约（ADR-188）：只报告，不动手。
 *
 * 为什么这里不回收到期/确死的租约：doctor 的定位是**只读诊断**，
 * 而且回收是唯一会改别人状态的动作用 —— 它必须是人显式说「收」。
 * 所以这里做的是「让卡住的原因看得见」：确死的租约、跨机判不了的租约、
 * 以及会卡住构建的死亡读者租约，各自列出可执行的下一步。
 */
function checkLeases(root: string): DoctorCheck {
  const details: string[] = [];
  let level: CheckLevel = 'ok';
  const judged = judgeStore(new LeaseStore(join(root, LEASE_DIR)).readAll());
  const active = judged.filter((j) => j.status === 'active');
  const reclaimable = judged.filter((j) => j.reclaimable);
  const unprobeable = judged.filter((j) => j.status === 'unprobeable');
  const unreadable = judged.filter((j) => j.status === 'unreadable');

  if (active.length > 0) {
    details.push(`持有中的租约 ${active.length} 个：${active.map((j) => j.key).join('、')}`);
  }
  if (reclaimable.length > 0) {
    level = worst(level, 'warn');
    details.push(
      `⚠️ 可回收（持有者已不在）${reclaimable.length} 个：${reclaimable.map((j) => j.key).join('、')}`,
      '  回收：zelto lease reclaim（先 --dry-run 看清单）',
    );
  }
  if (unprobeable.length > 0) {
    details.push(
      `跨机租约 ${unprobeable.length} 个（本机判不了死活，未计入可回收）：${unprobeable
        .map((j) => j.key)
        .join('、')}`,
    );
  }
  if (unreadable.length > 0) {
    level = worst(level, 'warn');
    details.push(`读不出的租约文件 ${unreadable.length} 个（不自动删，交给人看）`);
  }

  const readers = scanBuildReaders(root);
  const deadReaders = readers.filter((r) => r.status === 'stale');
  const liveReaders = readers.filter((r) => r.status === 'active');
  if (liveReaders.length > 0) {
    details.push(
      `构建读者：${liveReaders.length} 个仍在读（pid ${liveReaders.map((r) => r.pid).join('、')}）`,
    );
  }
  if (deadReaders.length > 0) {
    level = worst(level, 'warn');
    details.push(
      `⚠️ 构建读者租约里有 ${deadReaders.length} 个读者已死（构建会被它们卡住）：` +
        deadReaders.map((r) => `${r.file}（pid ${r.pid}）`).join('、'),
      '  清掉：zelto lease reclaim --build-readers',
    );
  }
  if (details.length === 0) details.push('无租约占用，也没有死亡的构建读者租约');
  return { id: 'leases', title: '资源租约（设备/构建目录）', level, details };
}

/**
 * 依赖完整性：只报告悬空/半成品，不自动修（修是 ensure-deps.mjs 的职责）。 */
function checkDeps(root: string): DoctorCheck {
  const details: string[] = [];
  let level: CheckLevel = 'ok';
  const nodeModules = join(root, 'node_modules');
  if (!existsSync(nodeModules)) {
    return {
      id: 'deps',
      title: '依赖完整性',
      level: 'warn',
      details: ['node_modules 不存在 —— 先跑一次安装（pnpm install）'],
    };
  }
  let pkg: { dependencies?: Record<string, string>; devDependencies?: Record<string, string> } = {};
  try {
    pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf-8')) as typeof pkg;
  } catch {
    details.push('package.json 读不动 —— 无法核对依赖');
    return { id: 'deps', title: '依赖完整性', level: 'warn', details };
  }
  const prod = Object.keys(pkg.dependencies ?? {});
  const dev = Object.keys(pkg.devDependencies ?? {});
  const broken: string[] = [];
  const missingDev: string[] = [];
  // 判据与 ensure-deps.mjs 一致：statSync 穿透 junction，再要 package.json。
  for (const name of prod) {
    const dir = join(nodeModules, name);
    let live = false;
    try {
      live = statSync(dir).isDirectory() && existsSync(join(dir, 'package.json'));
    } catch {
      live = false;
    }
    if (!live) broken.push(name);
  }
  for (const name of dev) {
    const dir = join(nodeModules, name);
    let live = false;
    try {
      live = statSync(dir).isDirectory() && existsSync(join(dir, 'package.json'));
    } catch {
      live = false;
    }
    if (!live) missingDev.push(name);
  }
  details.push(`运行时依赖：${prod.length} 个，坏了 ${broken.length} 个`);
  if (broken.length > 0) {
    level = worst(level, 'error');
    details.push(
      `  ❌ 悬空/半成品：${broken.join('、')}（跑 node scripts/ensure-deps.mjs 可自愈）`,
    );
  }
  if (missingDev.length > 0) {
    level = worst(level, 'warn');
    details.push(`  ⚠️ 开发依赖缺失：${missingDev.join('、')}（测试/lint 可能因此失败）`);
  }
  return { id: 'deps', title: '依赖完整性', level, details };
}

/** 工作树状态：未解决冲突 / 合并进行中 / 陈旧锁残骸。 */
function checkWorktree(root: string): DoctorCheck {
  const details: string[] = [];
  let level: CheckLevel = 'ok';
  try {
    const out = execFileSync('git', ['status', '--porcelain'], {
      cwd: root,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const lines = out.split('\n').filter(Boolean);
    const unmerged = lines.filter((l) => /^(UU|AA|DD|AU|UA|DU|UD)/.test(l));
    const changed = lines.length;
    details.push(`git status：${changed} 条未提交/未跟踪条目`);
    if (unmerged.length > 0) {
      level = worst(level, 'error');
      details.push(`  ❌ 未解决冲突 ${unmerged.length} 个：`);
      for (const l of unmerged.slice(0, 10)) details.push(`     ${l}`);
    }
    if (existsSync(join(root, '.git', 'MERGE_HEAD'))) {
      level = worst(level, 'warn');
      details.push('  ⚠️ 合并进行中（.git/MERGE_HEAD 存在）');
    }
  } catch {
    level = worst(level, 'warn');
    details.push('git status 跑不了（不是 git 仓库，或 git 不在 PATH）');
  }
  // 陈旧锁墓碑（接管时留下的 .build-lock.stale-*）不该长期堆积。
  try {
    const leftovers = readdirSync(root).filter((n) => n.startsWith('.build-lock.stale-'));
    if (leftovers.length > 0) {
      level = worst(level, 'warn');
      details.push(
        `  ⚠️ 陈旧锁残骸 ${leftovers.length} 个：${leftovers.join('、')}（确认无人持锁后可删）`,
      );
    }
  } catch {
    // 根目录读不动 —— 上面的 git 检查已经会说
  }
  return { id: 'worktree', title: '工作树状态', level, details };
}

/** 事件链：各流 verifyChain 的三态汇总（ADR-105）。 */
async function checkEventChains(eventsDir: string): Promise<DoctorCheck> {
  const details: string[] = [];
  let level: CheckLevel = 'ok';
  if (!existsSync(eventsDir)) {
    return {
      id: 'events',
      title: '事件链',
      level: 'ok',
      details: ['事件目录不存在（还没有任何事件流）'],
    };
  }
  const stream = new EventStream(eventsDir);
  let ok = 0;
  let noChain = 0;
  let broken = 0;
  let unreadable = 0;
  let streams = 0;
  for (const name of readdirSync(eventsDir)) {
    const dir = join(eventsDir, name);
    try {
      if (!statSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    if (!hasEventStreamSync(eventsDir, name)) continue;
    streams += 1;
    try {
      const verdict = await stream.verifyChain(name);
      if (verdict.status === 'ok') ok += 1;
      else if (verdict.status === 'no-chain') noChain += 1;
      else {
        broken += 1;
        details.push(
          `  ❌ ${name}：BROKEN（${verdict.failures.length} 个断点${verdict.earliestBreakTs ? `，最早 ${verdict.earliestBreakTs}` : ''}）`,
        );
      }
    } catch (err) {
      unreadable += 1;
      details.push(`  ⚠️ ${name}：读不动（${(err as Error).message}）`);
    }
  }
  details.unshift(
    `事件流：${streams} 条 —— OK ${ok}、NO CHAIN ${noChain}、BROKEN ${broken}、读不动 ${unreadable}`,
  );
  if (broken > 0) {
    level = worst(level, 'error');
    details.push('  BROKEN 是断链证据（C4）；NO CHAIN 不是失败，但也不是「验过了」。');
  }
  if (unreadable > 0) level = worst(level, 'warn');
  return { id: 'events', title: '事件链', level, details };
}

/**
 * 跑全部诊断。只读，不改任何文件。
 *
 * @returns 汇总报告（`level` 是最差的一项）
 */
export async function runDoctor(options: DoctorOptions): Promise<DoctorReport> {
  const root = options.root;
  const eventsDir = options.eventsDir ?? join(root, '.zelto', 'events');
  const checks = [
    checkBuildLock(root),
    checkLeases(root),
    checkDeps(root),
    checkWorktree(root),
    await checkEventChains(eventsDir),
  ];
  let level: CheckLevel = 'ok';
  for (const c of checks) level = worst(level, c.level);
  return { level, checks };
}
