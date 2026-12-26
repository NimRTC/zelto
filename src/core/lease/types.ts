// 资源租约 —— 共享资源（设备、构建目录、模拟器）的互斥凭据
//
// ## 为什么需要它（与写集预约不是一回事）
//
// `core/sched/reservation.ts` 管的是**写集**：某个切片只允许写自己 `writes` 里的路径，
// 它是 hook 判定越界的运行时凭据（C9）。它的键是「切片」，判据是「路径」。
//
// 这里管的是**出借中的东西**：一台 Apple TV、一台 iPhone 模拟器、一个构建目录、
// 一台远端编译机。它的键是「资源」，判据是「谁还占着」。
//
// 两者的共同点只有一个：**崩溃会留下不该留的东西**。不同点在于，
// 写集预约可以按切片重新规划，而设备被占着时，别的窗口**根本没有替代品** ——
// 这正是多窗口并行里最容易把人卡住的那一类故障。
//
// ## 依据
//
// C1：状态只落文件（`.zelto/leases/*.json`），不引数据库、不起服务。
// C2/C3：只用 Node 内置模块，纯本地判定，不调模型、不触网。
// C6：core/ 内，不依赖 adapters/。
//
// 探活只认本机 pid。跨机的租约**判不了**（`unprobeable`）——
// 判不了就**不动**，这是这条链上唯一的 fail-closed 选择：
// 误回收别人正在用的设备，比多留一条脏记录坏得多。

/** 已知的资源类别。键是自由字符串，这几个是约定值（写进 `lease list` 的分组）。 */
export const LEASE_KINDS = ['build', 'build-reader', 'device', 'file-set', 'custom'] as const;

export type LeaseKind = (typeof LEASE_KINDS)[number] | (string & {});

/** 谁占着这份租约。 */
export interface LeaseOwner {
  /** 拿租约的进程 pid（通常是 zelto 自己，或它拉起的 supervisor）。 */
  pid: number;
  /** 真正干活的那个进程 pid（包装进程先退、agent 还活着时的真身）。 */
  agentPid?: number;
  /** 取得租约的机器名。跨机租约只看得到这个名字，判不了活。 */
  hostname: string;
  /** 人类可读的持有者标签，如 `slice:v1-halt` / `window:3`。 */
  label?: string;
}

/** 一份资源租约（落盘形态）。 */
export interface ResourceLease {
  version: 1;
  /** 资源键，如 `device:apple-tv-1`。**原值**保存，文件名是它的安全映射（见 store）。 */
  key: string;
  kind: LeaseKind;
  owner: LeaseOwner;
  acquiredAt: string;
  /** 最近一次心跳；租约续期只改这一个字段。 */
  heartbeatAt: string;
  /** 过期秒数；0 表示不按时间判，只看 pid 死活。 */
  ttlSec: number;
  releasedAt: string | null;
  /** 被回收时留下的凭据 —— 回收是**删掉了别人的占位**，必须留痕。 */
  reclaimed?: {
    at: string;
    by: string;
    reason: string;
  };
  note?: string;
}

/** 租约的判定结果。`status` 是事实，`reclaimable` 是**能不能动它**。 */
export type LeaseStatus =
  | 'active'
  | 'released'
  | 'reclaimed'
  | 'stale'
  | 'unprobeable'
  | 'unreadable';

export interface LeaseJudgement {
  lease: ResourceLease | null;
  /** 判定用的键（`lease` 读坏了也要能报出是哪个键坏了）。 */
  key: string;
  status: LeaseStatus;
  /** 一句话说明为什么这么判（`lease list` 直接打印）。 */
  reason: string;
  /** 默认回收器会不会动它。 */
  reclaimable: boolean;
}

export function isLeaseKind(value: string): value is LeaseKind {
  return value.length > 0;
}
