// `zelto lease` —— 共享资源的租约（ADR-188）
//
// ## 这条命令解决什么
//
// 多窗口并行开发时，最烦的故障不是代码写错，而是「上一轮崩溃后没释放的东西」：
// Apple TV 被一个已经死掉的进程占着、构建目录被一个不存在的读者锁着，
// 于是**别的窗口全部卡住**，而卡住的原因在代码里根本看不到。
//
// 以前这类事只有一条出路：人找文件、确认 pid 是死的、手动 `rm`。
// 上一轮实测就是这样解卡的（`.build-lock-readers/reader-1492.json`）。
//
// ## 四个动作
//
// ```
// zelto lease list                       看谁占着什么
// zelto lease acquire <key> [--kind] [--ttl] [--label] [--force]
// zelto lease release <key>              自己用完了还回去
// zelto lease heartbeat <key>            长任务续期
// zelto lease reclaim [--dry-run] [--force] [--build-readers]
// ```
//
// ## 不做的事
//
// - **不自动回收到期但活着的租约**：进程活着不等于它退得掉，收不收由人 `--force` 决定。
// - **不动跨机租约**：本机判不了另一台机器上的 pid，判不了就不碰。
// - **不删租约文件**（build-lock 的读者租约除外 —— 那个格式由别人读，只能删）。
//
// ## `acquire` 记谁的 pid
//
// 记的是**调用者**（`process.ppid`），不是 CLI 自己：`zelto lease acquire` 取完就退出，
// 拿它自己的 pid 当持有者会让租约落地即成 `stale` —— 下一个窗口一取就把它接管走，
// 而真正在跑的那个窗口还以为自己占着设备。`--pid <n>` 可以显式指定持有者
// （长任务/子进程代理持有设备时用它）。

import { resolve } from 'node:path';
import {
  acquireLease,
  heartbeatLease,
  judgeLease,
  judgeStore,
  LEASE_DIR,
  LeaseStore,
  type ResourceLease,
  reclaimBuildReaders,
  reclaimLeases,
  releaseLease,
} from '../../core/lease/index.js';
import { events, optionValue, optionValueStrict, register } from './shared.js';

const USAGE =
  'Usage: zelto lease [list|acquire|release|heartbeat|reclaim] [key] ' +
  '[--kind <k>] [--ttl <sec>] [--label <text>] [--note <text>] [--pid <n>] [--force] [--dry-run] [--json]';

/** 持有者 pid：默认调用者进程（CLI 自己取完就退，拿自己的 pid 会立刻变 stale）。 */
function resolveHolderPid(raw: string | undefined): number | null {
  if (raw === undefined) return process.ppid;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) return null;
  return n;
}

function store(): LeaseStore {
  return new LeaseStore(resolve(process.cwd(), LEASE_DIR));
}

function statusIcon(status: string): string {
  switch (status) {
    case 'active':
      return '●';
    case 'stale':
      return '✗';
    case 'unprobeable':
      return '?';
    case 'released':
      return '○';
    case 'reclaimed':
      return '⤺';
    default:
      return '!';
  }
}

function printLease(lease: ResourceLease, status: string, reason: string): void {
  const who = lease.owner.label ? `${lease.owner.label} ` : '';
  console.log(`  ${statusIcon(status)} ${lease.key}  [${lease.kind}]`);
  console.log(`    owner: ${who}pid ${lease.owner.pid} @ ${lease.owner.hostname}`);
  console.log(`    since: ${lease.acquiredAt}${lease.ttlSec > 0 ? `  ttl ${lease.ttlSec}s` : ''}`);
  console.log(`    state: ${status} — ${reason}`);
  if (lease.note) console.log(`    note:  ${lease.note}`);
}

export async function leaseCommand(args: string[]): Promise<number> {
  const [action = 'list', key] = args;
  const json = args.includes('--json');
  const leases = store();

  switch (action) {
    case 'list': {
      const judged = judgeStore(leases.readAll());
      if (json) {
        console.log(JSON.stringify(judged, null, 2));
        return 0;
      }
      if (judged.length === 0) {
        console.log('No resource leases.');
        return 0;
      }
      console.log('Resource leases:');
      for (const j of judged) {
        if (j.lease) printLease(j.lease, j.status, j.reason);
        else
          console.log(
            `  ${statusIcon('unreadable')} ${j.key}\n    state: unreadable — ${j.reason}`,
          );
      }
      const held = judged.filter((j) => j.status === 'active').length;
      const stale = judged.filter((j) => j.reclaimable).length;
      console.log(`\n${judged.length} lease(s): ${held} active, ${stale} reclaimable.`);
      if (stale > 0) console.log('回收确死的租约：zelto lease reclaim');
      return 0;
    }

    case 'acquire': {
      if (!key) {
        console.error(USAGE);
        return 1;
      }
      const ttlRaw = optionValueStrict(args, '--ttl');
      const ttlSec = ttlRaw === undefined ? 0 : Number(ttlRaw);
      if (!Number.isFinite(ttlSec) || ttlSec < 0) {
        console.error('--ttl 必须是非负秒数');
        return 1;
      }
      const holderPid = resolveHolderPid(optionValueStrict(args, '--pid'));
      if (holderPid === null) {
        console.error('--pid 必须是正整数进程号');
        return 1;
      }
      const result = acquireLease(leases, {
        key,
        kind: optionValueStrict(args, '--kind'),
        ttlSec,
        label: optionValueStrict(args, '--label'),
        note: optionValueStrict(args, '--note'),
        pid: holderPid,
        force: args.includes('--force'),
      });
      if (!result.ok || !result.lease) {
        // 撞上车：把「谁占着、凭什么还活着」原样报出来，别只说拿不到。
        console.error(`❌ 租约 ${key} 已被占用：${result.conflict?.reason ?? '原因未知'}`);
        console.error('   确认对方已经不在了再 `--force`，或换一个资源键。');
        return 1;
      }
      const takeover = result.replaced === 'stale' ? '（接管了崩溃遗留的租约）' : '';
      console.log(
        `✅ 已取得 ${key} [${result.lease.kind}] pid ${result.lease.owner.pid}${takeover}`,
      );
      console.log(`   用完还回去：zelto lease release ${key}`);
      return 0;
    }

    case 'release': {
      if (!key) {
        console.error(USAGE);
        return 1;
      }
      const existing = leases.get(key);
      if (!existing) {
        console.error(`没有租约 ${key}。`);
        return 1;
      }
      const judged = judgeLease(existing);
      const mine = existing.owner.pid === process.pid || existing.owner.pid === process.ppid;
      if (judged.status === 'active' && !mine && !args.includes('--force')) {
        console.error(
          `租约 ${key} 由 pid ${existing.owner.pid} 持有，不是本进程。要强放请 --force。`,
        );
        return 1;
      }
      const released = releaseLease(leases, key);
      console.log(released ? `✅ 已释放 ${key}（${released.releasedAt}）` : `没有租约 ${key}。`);
      return released ? 0 : 1;
    }

    case 'heartbeat': {
      if (!key) {
        console.error(USAGE);
        return 1;
      }
      const next = heartbeatLease(leases, key);
      if (!next) {
        console.error(`租约 ${key} 不存在或已不再是 active（被回收/释放的租约不会因为心跳复活）。`);
        return 1;
      }
      console.log(`✅ ${key} 心跳已更新：${next.heartbeatAt}`);
      return 0;
    }

    case 'reclaim': {
      const dryRun = args.includes('--dry-run');
      const force = args.includes('--force');
      const withBuildReaders = args.includes('--build-readers') || args.includes('--all');
      const by = optionValue(args, '--by', 'cli');

      const entries = reclaimLeases(leases, { by, dryRun, force });
      const build = withBuildReaders ? reclaimBuildReaders(process.cwd(), { dryRun }) : [];

      if (json) {
        console.log(JSON.stringify({ leases: entries, buildReaders: build, dryRun }, null, 2));
      } else {
        const taken = entries.filter((e) => e.action === 'reclaimed');
        const kept = entries.filter((e) => e.action === 'skipped');
        for (const e of taken) {
          console.log(`${dryRun ? '（演练）' : ''}⤺ 收回 ${e.key} [${e.kind}] — ${e.reason}`);
        }
        for (const e of kept) {
          console.log(`○ 保留 ${e.key} — ${e.reason}`);
        }
        for (const b of build) {
          const verb = b.action === 'deleted' ? (dryRun ? '（演练）将删除' : '已删除') : '保留';
          console.log(
            `${b.action === 'deleted' ? '⤺' : '○'} ${verb}构建读者租约 ${b.file} — ${b.reason}`,
          );
        }
        if (taken.length === 0 && build.every((b) => b.action === 'skipped')) {
          console.log(kept.length === 0 ? '没有租约。' : '没有可回收的租约。');
        }
      }

      // 回收是唯一有副作用的动作 —— 每条都进事件流（改了状态就要留痕）。
      if (!dryRun) {
        for (const e of entries.filter((x) => x.action === 'reclaimed')) {
          await events.append('lease', 'lease.reclaimed', by, {
            key: e.key,
            kind: e.kind,
            reason: e.reason,
            by,
          });
        }
        for (const b of build.filter((x) => x.action === 'deleted')) {
          await events.append('lease', 'lease.reclaimed', by, {
            key: b.file,
            kind: 'build-reader',
            reason: b.reason,
            by,
          });
        }
      }
      return 0;
    }

    default:
      console.error(USAGE);
      return 1;
  }
}

register('lease', leaseCommand);
