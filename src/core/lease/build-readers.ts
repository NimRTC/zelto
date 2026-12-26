// 外来租约源：build-lock 的读者租约（`.build-lock-readers/*.json`）
//
// ## 为什么单独一个文件
//
// 这份租约不是 zelto 写的，是 `scripts/build-lock.mjs` 写的 —— 格式、生命周期、
// 归属都在那支脚本里。zelto 若把它「合并」进自己的租约目录，就得同时维护两套写入方，
// 最终两边判据漂移。所以这里是**只读适配 + 唯一的破坏性动作**（删掉确死的租约文件），
// 且只按它自己公开的字段（pid / hostname / label）判。
//
// ## 为什么删文件而不是写标记
//
// 构建锁的判据是「目录里有没有读者文件」。它读不懂我们在 JSON 里加的
// `reclaimed` 字段 —— 留着文件，它仍然认为有人在读，构建继续卡 60s 后失败。
// 这也是上一轮实测踩到的形状：pid 早已死掉，人得手动 `rm`
// `.build-lock-readers/reader-1492.json` 才能继续构建。
//
// 所以这一处的语义只能是「把确死的租约文件删掉」，删了什么由调用方
// 写进事件与报告（证据在事件流里，不在文件里）。
//
// C3：读文件 + 本机 pid 探活，不调模型、不触网。

import { existsSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { hostname as osHostname } from 'node:os';
import { join } from 'node:path';
import { isProcessAlive } from '../sched/reservation.js';
import { isSameHostname } from './judge.js';

export const BUILD_READERS_DIR = '.build-lock-readers';

export type BuildReaderStatus = 'active' | 'stale' | 'unprobeable' | 'unreadable';

export interface BuildReaderLease {
  file: string;
  pid: number | null;
  hostname: string | null;
  label?: string;
  status: BuildReaderStatus;
  reason: string;
}

export interface BuildReaderOptions {
  hostname?: string;
}

/** 扫一遍读者租约目录（只读）。缺目录返回空数组（正常：没人建过读者租约）。 */
export function scanBuildReaders(
  root: string,
  options: BuildReaderOptions = {},
): BuildReaderLease[] {
  const host = options.hostname ?? osHostname();
  const dir = join(root, BUILD_READERS_DIR);
  if (!existsSync(dir)) return [];
  const out: BuildReaderLease[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith('.json')) continue;
    const file = join(dir, name);
    let parsed: { pid?: unknown; hostname?: unknown; label?: unknown };
    try {
      parsed = JSON.parse(readFileSync(file, 'utf-8').replace(/^\uFEFF/, '')) as typeof parsed;
    } catch {
      out.push({
        file,
        pid: null,
        hostname: null,
        status: 'unreadable',
        reason: 'JSON 读不出来（不自动删）',
      });
      continue;
    }
    if (typeof parsed.pid !== 'number') {
      out.push({
        file,
        pid: null,
        hostname: null,
        status: 'unreadable',
        reason: '没有 pid 字段（不自动删）',
      });
      continue;
    }
    const leaseHost = typeof parsed.hostname === 'string' ? parsed.hostname : null;
    const label = typeof parsed.label === 'string' ? parsed.label : undefined;
    if (leaseHost !== null && !isSameHostname(leaseHost, host)) {
      out.push({
        file,
        pid: parsed.pid,
        hostname: leaseHost,
        label,
        status: 'unprobeable',
        reason: `读者在 ${leaseHost}，本机（${host}）判不了死活`,
      });
      continue;
    }
    if (!isProcessAlive(parsed.pid)) {
      out.push({
        file,
        pid: parsed.pid,
        hostname: leaseHost,
        label,
        status: 'stale',
        reason: `读者 pid ${parsed.pid} 已不在（构建锁会因此卡住）`,
      });
      continue;
    }
    out.push({
      file,
      pid: parsed.pid,
      hostname: leaseHost,
      label,
      status: 'active',
      reason: `读者 pid ${parsed.pid} 仍在读`,
    });
  }
  return out;
}

export interface BuildReaderReclaimEntry {
  file: string;
  pid: number | null;
  status: BuildReaderStatus;
  reason: string;
  action: 'deleted' | 'skipped';
}

/** 删掉确死的读者租约；活着 / 跨机的**一律不碰**。 */
export function reclaimBuildReaders(
  root: string,
  options: BuildReaderOptions & { dryRun?: boolean } = {},
): BuildReaderReclaimEntry[] {
  return scanBuildReaders(root, options).map((lease) => {
    if (lease.status !== 'stale') {
      return {
        file: lease.file,
        pid: lease.pid,
        status: lease.status,
        reason: lease.reason,
        action: 'skipped',
      };
    }
    if (!options.dryRun) {
      try {
        unlinkSync(lease.file);
      } catch (error) {
        return {
          file: lease.file,
          pid: lease.pid,
          status: lease.status,
          reason: `删除失败：${(error as Error).message}`,
          action: 'skipped',
        };
      }
    }
    return {
      file: lease.file,
      pid: lease.pid,
      status: lease.status,
      reason: lease.reason,
      action: 'deleted',
    };
  });
}
