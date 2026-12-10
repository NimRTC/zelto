// Write-set reservation — 切片的写集预约
//
// C1: 状态只落在文件里（.zelto/locks/<sliceId>.json），不引入数据库
// C2/C6: 只用 Node 内置模块，不依赖 adapters/
// C3: 纯本地判定，不调模型、不触网
//
// 预约是「切片只允许写自己 writes 内路径」这件事的**运行时凭据**：
// agent 运行期间，hook 读这份预约来判定某次写入是否越界（ADR-014 §3）。
// 没有预约就没有写集约束，因此预约缺失时一律拒绝（fail closed）。

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** 预约目录（相对项目根） */
export const LOCKS_DIR = join('.zelto', 'locks');

export interface WriteReservation {
  /** 切片 id */
  sliceId: string;
  /** 该切片允许写入的路径（glob / 目录前缀） */
  writes: string[];
  /** agent 实际工作的目录（worktree 绝对路径）；null 表示在项目根执行 */
  worktree: string | null;
  /** 项目根绝对路径 */
  projectRoot: string;
  /** 预约时刻 */
  acquiredAt: string;
  /** 释放时刻；null 表示仍然有效 */
  releasedAt: string | null;
  /** 持有预约的进程 pid —— 用于识别上次崩溃遗留的僵尸预约 */
  pid: number;
  /**
   * 真正的 agent 进程 pid（Windows 上与 `pid` 不同：`pid` 是 zelto/包装进程，
   * agent 是其后代）。回收判据以它为准（`agentPid ?? pid`，与 liveness 同口径）；
   * agent 起跑后由 `attachAgentPid` 回填。老预约文件没有此字段。
   */
  agentPid?: number;
}

export interface AcquireOptions {
  writes: string[];
  worktree?: string | null;
  projectRoot?: string;
  /** 覆盖已存在的预约（重新运行同一切片时） */
  replace?: boolean;
  /** 真 agent pid（取预约时通常还没有，起跑后经 attachAgentPid 回填） */
  agentPid?: number;
}

export class ReservationStore {
  private readonly baseDir: string;

  constructor(baseDir: string = LOCKS_DIR) {
    this.baseDir = baseDir;
  }

  private pathFor(sliceId: string): string {
    return join(this.baseDir, `${sliceId}.json`);
  }

  /**
   * 取得写集预约。同一切片重复预约会覆盖旧预约（replace 默认 true），
   * 因为同一时刻只能有一个 agent 在跑这个切片。
   */
  async acquire(sliceId: string, options: AcquireOptions): Promise<WriteReservation> {
    const existing = await this.read(sliceId);
    if (existing && !options.replace && !existing.releasedAt) {
      throw new Error(
        `切片 "${sliceId}" 已有生效中的写集预约（pid ${existing.pid}）。` +
          `若确认是上一次运行遗留的，先执行 zelto reservation release ${sliceId}。`,
      );
    }

    const reservation: WriteReservation = {
      sliceId,
      writes: [...options.writes],
      worktree: options.worktree ?? null,
      projectRoot: options.projectRoot ?? process.cwd(),
      acquiredAt: new Date().toISOString(),
      releasedAt: null,
      pid: process.pid,
      ...(typeof options.agentPid === 'number' ? { agentPid: options.agentPid } : {}),
    };

    await mkdir(this.baseDir, { recursive: true });
    await writeFile(this.pathFor(sliceId), JSON.stringify(reservation, null, 2), 'utf-8');
    return reservation;
  }

  /** 释放预约。返回 false 表示该切片本来就没有预约。 */
  async release(sliceId: string): Promise<boolean> {
    const existing = await this.read(sliceId);
    if (!existing) return false;
    existing.releasedAt = new Date().toISOString();
    await writeFile(this.pathFor(sliceId), JSON.stringify(existing, null, 2), 'utf-8');
    return true;
  }

  /** 读取预约；不存在或已损坏时返回 null。 */
  async read(sliceId: string): Promise<WriteReservation | null> {
    if (!existsSync(this.pathFor(sliceId))) return null;
    try {
      const raw = await readFile(this.pathFor(sliceId), 'utf-8');
      // Windows 编辑器可能带 BOM —— 去掉再解析（仓库惯例：读时容错、写时不动）
      const parsed = JSON.parse(raw.replace(/^\uFEFF/, '')) as WriteReservation;
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.writes)) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  /** 列出全部预约（含已释放的）。 */
  async list(): Promise<WriteReservation[]> {
    let names: string[];
    try {
      names = await readdir(this.baseDir);
    } catch {
      return [];
    }
    const results: WriteReservation[] = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const sliceId = name.replace(/\.json$/, '');
      const reservation = await this.read(sliceId);
      if (reservation) results.push(reservation);
    }
    return results;
  }

  /** 列出仍然生效的预约。 */
  async active(): Promise<WriteReservation[]> {
    return (await this.list()).filter((r) => r.releasedAt === null);
  }

  /**
   * 回填真正的 agent pid（agent 起跑后，此时才知道）。
   *
   * 预约在 agent 起跑**之前**取得，取时只有 zelto 自己的 pid；
   * Windows 上那是外层包装（cmd.exe），agent 是孙进程 —— 按它判死活
   * 会误放仍在工作的 agent 的预约。起跑后把 agentPid 写进预约文件，
   * 回收判据改认 agent 本人（与 liveness 的 `agentPid ?? pid` 同口径）。
   * 预约已释放 → 不回填（返回 false），不复活已释放的预约。
   */
  async attachAgentPid(sliceId: string, agentPid: number): Promise<boolean> {
    if (!Number.isInteger(agentPid) || agentPid <= 0) return false;
    const existing = await this.read(sliceId);
    if (!existing || existing.releasedAt !== null) return false;
    existing.agentPid = agentPid;
    await writeFile(this.pathFor(sliceId), JSON.stringify(existing, null, 2), 'utf-8');
    return true;
  }

  /**
   * 运行中扩写集：把新 writes 同步进预约文件（钩子每次判定都重读它）。
   *
   * `zelto set --field writes` 在 agent 运行中改切片记录时，不碰这份文件
   * 的话钩子仍按起跑时的镜像拦截 —— 人批了扩写集、agent 却反复被同一处
   * 卡住。只动 writes，不动 pid/agentPid/worktree（持有关系不变）。
   * 预约已释放/不存在 → false（如实说没同步，不假装）。
   */
  async updateWrites(sliceId: string, writes: string[]): Promise<boolean> {
    const existing = await this.read(sliceId);
    if (!existing || existing.releasedAt !== null) return false;
    existing.writes = [...writes];
    await writeFile(this.pathFor(sliceId), JSON.stringify(existing, null, 2), 'utf-8');
    return true;
  }
}

/**
 * 判断一个 pid 是否还活着。
 *
 * 用于识别上一次运行崩溃后遗留的僵尸预约 —— 进程没了，预约就不该再约束人。
 * 判定失败（无权限等）时保守地认为进程仍存活。
 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM = 进程存在但当前用户无权发信号
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * 预约持有者是否还活着 —— **唯一判据**（回收与 `reservation list` 共用）。
 *
 * 优先认 `agentPid`（agent 本人）；老预约没有它，再去项目根的会话/任务
 * 记录里按 sliceId 反查 `agentPid ?? pid`（记录由适配器/主管持续写入，
 * 是当时真 pid 的落盘）。两者都没有才退回预约的 `pid`。
 *
 * 为什么不能只看预约 `pid`：Windows 上它是外层包装（cmd.exe），
 * agent 还在烧 token 时它先退了 → 误判 STALE → 回收掉仍在工作的
 * agent 的预约，另一切片可抢同一 worktree。
 *
 * @returns true=确认活着；false=确认不在了；undefined=无任何 pid 可查（不猜）
 */
export function agentProcessAliveFor(
  reservation: Pick<WriteReservation, 'sliceId' | 'pid' | 'agentPid' | 'projectRoot'>,
  isAlive: (pid: number) => boolean = isProcessAlive,
  projectRootOverride?: string,
): boolean | undefined {
  const direct = reservation.agentPid ?? reservation.pid;
  if (typeof direct === 'number' && Number.isInteger(direct) && direct > 0) {
    // 有 agentPid 就以它为准（它才是 agent 本人）；没有才查记录补正包装 pid。
    if (typeof reservation.agentPid === 'number') return isAlive(reservation.agentPid);
    const fromRecord = lookupRecordAgentPid(
      projectRootOverride ?? reservation.projectRoot,
      reservation.sliceId,
    );
    if (fromRecord !== null) return isAlive(fromRecord);
    return isAlive(direct);
  }
  const fromRecord = lookupRecordAgentPid(
    projectRootOverride ?? reservation.projectRoot,
    reservation.sliceId,
  );
  return fromRecord === null ? undefined : isAlive(fromRecord);
}

/** 在 `.zelto/sessions|tasks` 里按 sliceId 反查最近一条 running 记录的 `agentPid ?? pid`。 */
function lookupRecordAgentPid(projectRoot: string, sliceId: string): number | null {
  let best: { pid: number; at: number } | null = null;
  for (const dirRel of [join('.zelto', 'sessions'), join('.zelto', 'tasks')]) {
    const dir = join(projectRoot, dirRel);
    if (!existsSync(dir)) continue;
    let files: string[];
    try {
      files = readdirSync(dir);
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      try {
        const raw = readFileSync(join(dir, f), 'utf-8').replace(/^\uFEFF/, '');
        const rec = JSON.parse(raw) as Record<string, unknown>;
        if (rec.sliceId !== sliceId) continue;
        if (rec.status !== undefined && rec.status !== 'running') continue;
        const pid =
          typeof rec.agentPid === 'number'
            ? rec.agentPid
            : typeof rec.pid === 'number'
              ? rec.pid
              : null;
        if (pid === null) continue;
        const at = Date.parse(typeof rec.lastActivityAt === 'string' ? rec.lastActivityAt : '');
        const ts = Number.isFinite(at) ? at : 0;
        if (best === null || ts >= best.at) best = { pid, at: ts };
      } catch {
        /* 单份坏文件不影响其它候选 */
      }
    }
  }
  return best?.pid ?? null;
}

/**
 * 清理僵尸预约：持有者（agent 本人）已经不在了，就把释放时间补上。
 * 返回被清理的切片 id 列表。
 *
 * 只有在**确认**持有者已死时才收：判据读不出来（undefined）不动手
 * —— 宁可留一份可疑预约，也不放行第二切片抢同一 worktree。
 */
export async function reapStaleReservations(
  store: ReservationStore,
  options?: { isProcessAlive?: (pid: number) => boolean },
): Promise<string[]> {
  const isAlive = options?.isProcessAlive ?? isProcessAlive;
  const reaped: string[] = [];
  for (const reservation of await store.active()) {
    if (reservation.pid === process.pid || reservation.agentPid === process.pid) continue;
    const alive = agentProcessAliveFor(reservation, isAlive, reservation.projectRoot);
    if (alive !== false) continue;
    await store.release(reservation.sliceId);
    reaped.push(reservation.sliceId);
  }
  return reaped;
}
