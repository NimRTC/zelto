// Write-set reservation — 切片的写集预约
//
// C1: 状态只落在文件里（.zelto/locks/<sliceId>.json），不引入数据库
// C2/C6: 只用 Node 内置模块，不依赖 adapters/
// C3: 纯本地判定，不调模型、不触网
//
// 预约是「切片只允许写自己 writes 内路径」这件事的**运行时凭据**：
// agent 运行期间，hook 读这份预约来判定某次写入是否越界（ADR-014 §3）。
// 没有预约就没有写集约束，因此预约缺失时一律拒绝（fail closed）。

import { existsSync } from 'node:fs';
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
   * 真正的 agent 进程 pid（P0：预约回收必须看它，不能只看包装 pid）。
   *
   * Windows 上 `pid` 是外层 `cmd.exe`，包装进程先退但 agent 还活着时，
   * 只看 `pid` 会把活着 agent 的预约误释放 —— 下一个 agent 就能抢同一
   * worktree。agent 启动后由 supervisor 回填（`setAgentPid`）。
   */
  agentPid?: number;
}

export interface AcquireOptions {
  writes: string[];
  worktree?: string | null;
  projectRoot?: string;
  /** 真 agent pid（起跑时已经知道才填；通常由 supervisor 启动后回填） */
  agentPid?: number | null;
  /** 覆盖已存在的预约（重新运行同一切片时） */
  replace?: boolean;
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
      ...(typeof options.agentPid === 'number' && options.agentPid > 0
        ? { agentPid: options.agentPid }
        : {}),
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

  /**
   * 回填真 agent pid（agent 启动后才拿得到）。
   *
   * 预约在 agent 起跑**前**就已落盘（装守卫时），那时只有包装 pid。
   * agent 起来后 supervisor 把真 pid 写回来 —— 之后回收判定以
   * 「agentPid 或 pid 任一活着」为准（见文件头病灶说明）。
   * 写失败不抛给运行主路径（回填是增强，不是判据本身）。
   */
  async setAgentPid(sliceId: string, agentPid: number): Promise<boolean> {
    if (!Number.isInteger(agentPid) || agentPid <= 0) return false;
    const existing = await this.read(sliceId);
    if (!existing || existing.releasedAt) return false;
    existing.agentPid = agentPid;
    await writeFile(this.pathFor(sliceId), JSON.stringify(existing, null, 2), 'utf-8');
    return true;
  }

  /**
   * 同步写集到既有预约（P0：人批准扩写集后，正在跑的 agent 的钩子
   * 读的就是这份文件 —— 不同步它，agent 会反复撞同一道墙）。
   *
   * 只改 `writes`，不动 pid/acquiredAt —— 预约身份不变。
   * 返回 false 表示没有生效中的预约（无可同步，不是错误）。
   */
  async updateWrites(sliceId: string, writes: string[]): Promise<boolean> {
    const existing = await this.read(sliceId);
    if (!existing || existing.releasedAt) return false;
    existing.writes = [...writes];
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
 * 清理僵尸预约：预约的持有进程已经不在了，就把释放时间补上。
 * 返回被清理的切片 id 列表。
 */
export async function reapStaleReservations(
  store: ReservationStore,
  options: {
    /** 整棵进程树判定（同步版；异步进程表版本在 CLI 层传入前先解析好） */
    isProcessTreeAlive?: (pid: number) => boolean;
  } = {},
): Promise<string[]> {
  const reaped: string[] = [];
  for (const reservation of await store.active()) {
    // P0：**两个 pid 都要看** —— agentPid 活着就绝不释放，哪怕包装 pid 已退；
    // pid 活着（supervisor 还在管）也绝不释放，哪怕 agentPid 已退。
    // 只看包装 pid 是误释放的根源：agent 还在 worktree 里干活，
    // 预约被收走 → 准入放行第二个 agent → 两个 agent 抢同一 worktree。
    const pids = [reservation.agentPid, reservation.pid].filter(
      (p): p is number => typeof p === 'number' && p > 0,
    );
    if (pids.includes(process.pid)) continue;
    if (pids.some((p) => isProcessAlive(p))) continue;
    const treeAlive = options.isProcessTreeAlive;
    if (treeAlive && pids.some((p) => treeAlive(p))) continue;
    await store.release(reservation.sliceId);
    reaped.push(reservation.sliceId);
  }
  return reaped;
}
