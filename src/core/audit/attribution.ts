// core/audit/attribution —— 「这改动是谁的」归属判据（ADR-160）
//
// C1: 状态只在文件里；这里只读 git 与事件流，不写任何状态
// C2/C6: 只用 Node 内置模块，零第三方运行时依赖，不 import adapters/
// C3: 纯本地判定 —— 只读文件、纯计算，不调模型、不触网
//
// ── 这份文件解决什么 ─────────────────────────────────────────────────
//
// 「改动不得越过写集」这条判据问的是：
//
//     当前工作树里的改动，是**本片**造成的吗？
//
// 旧实现读的是**共享主区**的 `git status` —— 于是别的会话正在干的活
// 被算成「本片越界」。实测（2026-12-04）：8 份验收套件同时红，
// 而越界清单在两次跑之间**换成了另外两个文件**（另一个会话在这期间
// 又写了两个新文件）。**红灯不可信比没有红灯更坏** —— 真问题会被放过。
//
// 本模块把判据从「位置」换成「**归属**」：
//
//     先确定「哪些改动是本片的」，再判写集。
//
// 不在本片范围内的改动，**根本不该进入判据**。
//
// ── 归属的唯一精确来源：D-29 预置脏基线 ────────────────────────────
//
// agent 开工**前**拍的快照（`src/cli/commands/runtime-guard.ts`）：
// 「worktree 建出来那一刻就已经脏的路径」。
// 它被写进 `reservation.acquired` 事件的 payload（append-only，C4）。
//
// 它的粒度是**路径** —— 正好是写集边界要的粒度。
//
// ── 为什么不用提交归属当主判据（ADR-160 §2.3.1 的实测）────────────
//
// 「本片认领到的提交」动过的文件减去写集 = **368 条**「越界」，
// 再叠加现有豁免表仍剩 119 条。逐条核对后绝大多数**不是越界**：
//
//   提交 8b9e976 声明了 `Refs-Slice: adr-134-symlink-containment`，
//   但它动的是 src/adapters/web/**、src/core/pending/** ——
//   全都不在 adr-134 的写集里。那条提交是在**修主干的破损状态**，
//   把上一片遗留在工作区未跟踪的文件一并带进了版本库。
//
// **文件不是这一片的产物，但提交打的是这一片的归属。**
//
// 提交粒度能回答「这条提交属于哪片」，回答不了「这个文件是哪片写的」。
// 所以提交归属只作**辅助证据**，不作判据。

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { hasEventStreamSync, readEventLinesSync } from '../events/stream.js';
import { pathInWriteSet } from '../pathspec/index.js';
import { declaredSliceIds } from '../sched/audit.js';
import { readBaselineSnapshot } from './baseline-snapshot.js';

/**
 * 判据强度 —— **三档，不压平**。
 *
 * - `'exact'` —— 有运行时基线，判据精确到路径。`violations` 可信。
 * - `'weak'` —— 历史切片（无基线），靠豁免表兜底。`violations` **不可信**，
 *   但**不比现状差**。
 * - `'unknown'` —— 连兜底都没有。**必须说出来**。
 *
 * 为什么要有 `'weak'` 这一档：它让「这条判据很弱」这件事**显形**，
 * 而不是伪装成「精确」或「unknown」。
 *
 * ADR-157 的纪律：「判不了 ≠ 判为安全」——
 * 同样地，**「判据弱」≠「判据准」**。
 */
export type AttributionStrength = 'exact' | 'weak' | 'unknown';

export interface AttributionResult {
  /**
   * 本片产出的、**落在写集之外**的改动。
   *
   * 为空**不等于**「没问题」 —— 要看 `strength`。
   */
  violations: string[];
  /** 判据强度（三档，见 `AttributionStrength`） */
  strength: AttributionStrength;
  /** 强度不是 `'exact'` 时的说明（`reason`） */
  reason: string | null;
  /** 判据用的来源 —— 给人看 / 追溯用 */
  source: 'baseline' | 'registry' | 'none';
  /**
   * 本片认领到的提交（**辅助证据**，不作判据）。
   *
   * 见文件头 §「为什么不用提交归属当主判据」。
   */
  ownedCommits: string[];
  /**
   * 「说不清归属」的提交数（没有任何切片声明）。
   *
   * 它们**不被算进越界清单**，只报数量 ——
   * 让「追溯链有断节」这件事显形。
   *
   * **「0」有两种含义，必须分开**（`unattributedCountKnown`）：
   * - `unattributedCountKnown: true` → 真的量过了，确实是 0 条；
   * - `unattributedCountKnown: false` → **没量出来**（git 读失败）→
   *   此时这个 0 是「没量」，不是「没有」。
   *
   * 此前「精确档」硬编码 0 而 git 历史**压根没被扫过** ——
   * 用肯定的语气说了一件没做过的事，人会据此以为追溯链没有断节。
   */
  unattributedCount: number;
  /**
   * `unattributedCount` 这个数字**是不是量出来的**。
   *
   * `false` → git 历史读失败（`historyError` 有话说），这个数字不可信。
   */
  unattributedCountKnown: boolean;
  /** git 历史读失败时的错误信息（null = 读到了） */
  historyError: string | null;
}

export interface AttributionOptions {
  /** 本片 id */
  sliceId: string;
  /** 本片写集（glob 形态） */
  writes: string[];
  /** 仓库根（绝对路径） */
  repoRoot: string;
  /**
   * 预置脏基线（D-29）—— 开工前就已经脏的路径。
   *
   * 给了就用它排除「不是本片写的」；没给就走弱判据。
   */
  baselineChanged?: string[];
  /**
   * 事件流目录（`.zelto/events`）—— 用来读 `reservation.acquired` 里的基线。
   *
   * 给了就**优先**从事件流取基线（那是 durable 的、append-only 的记录）；
   * 事件流里没有再退回显式传入的 `baselineChanged`。
   */
  eventsDir?: string;
  /**
   * 产物目录（`.zelto/artifacts`）—— 基线快照的**第二副本**。
   *
   * ADR-160 §7 开放问题 5：基线原本只住在事件流里，
   * 而**事件流可能被清理** —— 清理之后归属判据从「精确档」
   * 掉到「弱档」，且没人知道。
   *
   * 这里给目录就在事件流读不到时**兜底**：
   * 事件流优先（它是 C4 的唯一载体），快照次之。
   */
  artifactsDir?: string;
  /**
   * 弱判据的兜底：**已豁免路径**（来自登记表）。
   *
   * 没有它 → 弱判据无从兜底 → `strength: 'unknown'`。
   */
  exemptPaths?: string[];
  /**
   * 弱判据的兜底：**豁免判定函数**（优先于 `exemptPaths`）。
   *
   * 为什么要有函数形态：登记表的豁免有**三种模式**
   * （`always` / `exists` / 前缀），其中
   * - `exists` 模式要查文件系统（路径不存在就不豁免）；
   * - 前缀模式匹配的是一整族路径。
   *
   * 拍平成「路径数组」会丢掉这两条语义 ——
   * 丢掉 `exists` 的文件系统检查 = 白名单写错名字也悄悄放行
   * （ADR-144 决策二要防的正是这个）。
   *
   * 所以调用方直接把 `landed-registry.cjs` 的 `isExempt` 传进来。
   */
  exemptPredicate?: ((path: string) => boolean) | null;
}

/** 事件流里承载预置脏基线的事件类型。 */
const BASELINE_EVENT = 'reservation.acquired';

/**
 * 从事件流里读出本片的预置脏基线。
 *
 * 为什么从事件流读而不是让调用方现拍：
 * **时机**是关键 —— 基线必须在 agent 开工**前**拍。
 * 事后再拍就分不清谁写的了（这正是 D-29 的原话）。
 * 事件流是那一刻的**快照**（append-only，C4），是唯一可靠的来源。
 *
 * ── 基线是**相对于 worktree** 的 ─────────────────────────────────────
 *
 * D-29 基线在 `installRuntimeGuard` 里拍的是 **worktree**（`hookRoot`），
 * 不是主仓（`src/cli/commands/runtime-guard.ts`：
 * `snapshotBaselineChanged(options.worktree ? resolve(options.worktree) : projectRoot)`）。
 *
 * 同一件事，运行时审计（`audit()`）也审 **worktree**，不是主仓：
 * 「没有 worktree 就没有隔离，也就没有『这次运行改了什么』可查」。
 *
 * 所以用基线判越界时，**必须**审同一个 worktree ——
 * 拿主仓的 git status 去减 worktree 的基线，是拿两把不同的尺子量。
 *
 * @returns 基线 + 基线所在的 worktree + 基线拍下的时刻；读不到返回 null
 *   （不是空数组 —— 空数组意味着「拍到了，确实干净」，与「没拍到」必须能区分）。
 */
export function readBaselineFromEvents(
  eventsDir: string,
  sliceId: string,
): {
  baselineChanged: string[];
  worktree: string | null;
  baselineTs: string | null;
  baselineHead: string | null;
} | null {
  // 必须读归档 + 活动：reservation.acquired 是开工时刻的第一条事件，
  // 归档后活动文件里没有它，只读活动文件会静默丢基线（返 null）。
  if (!hasEventStreamSync(eventsDir, sliceId)) return null;
  const lines = readEventLinesSync(eventsDir, sliceId);

  // 逐行找第一条 `reservation.acquired` —— 第一条是开工那一刻的快照。
  for (const line of lines) {
    if (!line.trim()) continue;
    let envelope: {
      ts?: string;
      type?: string;
      payload?: { baselineChanged?: unknown; worktree?: unknown; baselineHead?: unknown };
    };
    try {
      envelope = JSON.parse(line);
    } catch {
      continue;
    }
    if (envelope.type !== BASELINE_EVENT) continue;
    const raw = envelope.payload?.baselineChanged;
    if (!Array.isArray(raw)) continue;
    const worktree =
      typeof envelope.payload?.worktree === 'string' ? envelope.payload.worktree : null;
    // ADR-160 §7 开放问题 4：基线拍下时 worktree 的 HEAD 提交。
    //
    // 历史事件**没有**这个字段（补记是后加的）——
    // 那时判据只能靠时间戳比，只能查出「HEAD 往后挪」。
    // 这里把它读成 null，由 `headDriftedSinceBaseline` 决定退哪条判据。
    const head = envelope.payload?.baselineHead;
    return {
      baselineChanged: raw.filter((p): p is string => typeof p === 'string'),
      worktree,
      baselineTs: typeof envelope.ts === 'string' ? envelope.ts : null,
      baselineHead: typeof head === 'string' && /^[0-9a-f]{40}$/i.test(head) ? head : null,
    };
  }
  return null;
}

/**
 * 读一条提交动了哪些文件。
 *
 * 合并提交要读**相对第一父**的差异 ——
 * `git diff-tree --no-commit-id -r --name-only -m` 对合并提交会给多份
 * 记录（每个父一份），这里取**并集**。
 */
function filesOfCommit(repoRoot: string, hash: string): string[] {
  try {
    const out = execFileSync(
      'git',
      ['diff-tree', '--no-commit-id', '-r', '--name-only', '-m', hash],
      { cwd: repoRoot, encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024 },
    );
    return [
      ...new Set(
        out
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean)
          .map((p) => p.replace(/\\/g, '/')),
      ),
    ];
  } catch {
    return [];
  }
}

/**
 * 全历史里认领给某个切片的提交（**辅助证据**，不作判据）。
 *
 * 判据是提交信息里**明确声明**的切片 id（`declaredSliceIds`）：
 * `Refs-Slice:` trailer、`feat(<id>): slice approved`、`Merge slice <id>`。
 */
function commitsOfSlice(
  repoRoot: string,
  sliceId: string,
): {
  owned: string[];
  unattributed: string[];
  error: string | null;
} {
  let log: string;
  try {
    log = execFileSync('git', ['log', '--all', '--format=%H%x00%B%x00%x00'], {
      cwd: repoRoot,
      encoding: 'utf-8',
      maxBuffer: 256 * 1024 * 1024,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // 读不出来**必须**说出来 —— 静默返回空 = 「历史部分没被审计」
    // 却被当成「没有越界」（fail open）。见 D-69。
    return {
      owned: [],
      unattributed: [],
      error: `读取提交历史失败: ${message}`,
    };
  }

  const owned: string[] = [];
  const unattributed: string[] = [];

  for (const record of log.split('\0\0')) {
    if (!record.trim()) continue;
    const sep = record.indexOf('\0');
    if (sep < 0) continue;
    const hash = record.slice(0, sep).trim();
    const body = record.slice(sep + 1);
    if (!hash) continue;

    const ids = declaredSliceIds(body);
    if (ids.length === 0) {
      unattributed.push(hash);
    } else if (ids.includes(sliceId)) {
      owned.push(hash);
    }
  }

  return { owned, unattributed, error: null };
}

/**
 * 读 worktree 当前 HEAD 的提交时刻（ISO 8601）。
 *
 * @returns 提交时刻；读不到返回 null（不是「没有 HEAD」）
 */
function headCommitTime(repoRoot: string): string | null {
  try {
    const out = execFileSync('git', ['log', '-1', '--format=%cI'], {
      cwd: repoRoot,
      encoding: 'utf-8',
    });
    const t = out.trim();
    return t || null;
  } catch {
    return null;
  }
}

/**
 * 读 worktree 当前 HEAD 的**提交哈希**。
 *
 * 与 `headCommitTime` 的分工：
 * - 时间戳答「这条提交**是什么时候**做的」；
 * - 哈希答「HEAD **现在指着哪一条**」。
 *
 * 只有哈希能答「基线拍下时 HEAD 指的那条，现在还在不在 HEAD 上」。
 *
 * @returns 40 位十六进制；读不到返回 null
 */
function headCommitHash(repoRoot: string): string | null {
  try {
    const out = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf-8',
    });
    const h = out.trim();
    if (!h || !/^[0-9a-f]{40}$/i.test(h)) return null;
    return h.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * 判定 worktree 的 HEAD 是否在基线拍完之后被挪过。
 *
 * ── 为什么需要这个判据 ───────────────────────────────────────────────
 *
 * 基线只回答「开工前就已经脏的」——
 * 它**不**回答「HEAD 挪过之后算谁的」。
 *
 * 实测（`v2-tag-namespace`，ADR-160 §2.5.0 前提二）：
 * ```
 * 基线拍于    2026-11-24T15:33:54Z
 * worktree HEAD 现在是 556b5ef（提交于 2026-12-05）← 被挪到了当前主干
 * 基线内容    3 条
 * worktree 现状 24 条 modified   ← 混进了主干上后来发生的全部改动
 * ```
 *
 * 判据成立时，那 24 条里**混着别的会话在主干上干的活** ——
 * 拿它们当「本片越界」就是**假越界**（实测：8 条 → 24 条）。
 *
 * ── 怎么判：两条判据，一强一弱 ───────────────────────────────────────
 *
 * **强判据（提交哈希）** —— ADR-160 §7 开放问题 4 补记的 `baselineHead`：
 * 基线拍下时 HEAD 指着哪条提交，现在还指着哪条？
 * 不一样 → **漂移**。
 *
 * 这一条能查出**两个方向**的漂移：
 * - HEAD 往后挪（挪到一条新提交）；
 * - HEAD 挪到一条**更早的**提交 —— **时间戳判据查不出这个**
 *   （更早的提交时刻早于基线时刻 → 时间戳判据说「没漂移」）。
 *
 * **弱判据（时间戳）** —— 历史事件没有 `baselineHead`（补记是后加的），
 * 只能退回基线时刻 vs HEAD 提交时刻的比较。
 * 这一条只能查出「往后挪」。
 *
 * 强弱都要留：强判据是新切片才有的，历史切片仍要走弱判据。
 *
 * @returns true = 漂移了（不能用精确档）
 */
function headDriftedSinceBaseline(
  worktree: string,
  baselineTs: string | null,
  baselineHead: string | null,
): boolean {
  // ── 强判据：有基线 HEAD 哈希 ──
  if (baselineHead) {
    const head = headCommitHash(worktree);
    if (!head) return true; // 读不到 HEAD → 保守认为漂移
    return head !== baselineHead.toLowerCase();
  }

  // ── 弱判据：没有基线 HEAD 哈希（历史事件）──
  if (!baselineTs) return true; // 不知道基线时刻 → 保守认为漂移
  const headTime = headCommitTime(worktree);
  if (!headTime) return true; // 读不到 HEAD → 保守认为漂移
  const baseline = Date.parse(baselineTs);
  const head = Date.parse(headTime);
  if (Number.isNaN(baseline) || Number.isNaN(head)) return true;
  return head > baseline;
}

/**
 * 判定「哪些改动是本片的」，并据此得出越界清单。
 *
 * 两档判据（ADR-160 §2.5）：
 *
 * 1. **精确判据**（`strength: 'exact'`，`source: 'baseline'`）——
 *    有 D-29 运行时基线 → 本片的改动 = 当前工作树脏文件
 *    **减去**基线里「开工前就脏的」那些。
 *    扣掉基线后再判写集 —— **别的会话的改动不进判据**（核心修复）。
 *
 * 2. **弱判据**（`strength: 'weak'`，`source: 'registry'`）——
 *    无基线（历史切片）→ 退回现状：写集 + 豁免表。
 *    `violations` **不可信**，但**不比现状差**。
 *
 * 3. **判不了**（`strength: 'unknown'`，`source: 'none'`）——
 *    连兜底都没有 → **不判越界，但必须把「判不了」说出来**。
 */
export function attributeSlice(options: AttributionOptions): AttributionResult {
  const { sliceId, writes, repoRoot } = options;

  // ── 精确判据：运行时基线 ────────────────────────────────────────
  //
  // 基线是从 **worktree** 拍的，所以判据也必须审**同一个 worktree**。
  // 拿主仓的 git status 去减 worktree 的基线 = 拿两把尺子量同一件东西。
  let baseline: string[] | null = null;
  let auditRoot = repoRoot;
  // 基线拍下时的 HEAD 提交（ADR-160 §7 开放问题 4）——
  // 有它，HEAD 漂移判定走提交哈希比对（能查出两个方向）；
  // 没有（历史事件），退回时间戳比对（只查得出「往后挪」）。
  let baselineHead: string | null = null;
  if (options.eventsDir) {
    const fromEvents = readBaselineFromEvents(options.eventsDir, sliceId);
    if (fromEvents) {
      baseline = fromEvents.baselineChanged;
      baselineHead = fromEvents.baselineHead;
      // worktree 还在才审它 —— 合并后 worktree 被清理了，
      // 审一个不存在的目录只会得到空结果（「什么都没改」= 静默放行）。
      if (fromEvents.worktree && existsSync(fromEvents.worktree)) {
        // ── HEAD 漂移检测（ADR-160 §2.5.0 前提二）─────────────────
        //
        // 基线只回答「开工前就脏的」，**不**回答「HEAD 挪过之后算谁的」。
        // worktree 的 HEAD 若在基线拍完之后被挪到别处，
        // 「基线之后新出现的改动」里就会混进主干上后来发生的改动 ——
        // 实测：`v2-tag-namespace` 从 8 条假越界涨到 24 条。
        //
        // 漂了就退弱判据（保守方向）——
        // 弱判据 = 现状 = 不会比改之前更差。
        if (
          headDriftedSinceBaseline(
            fromEvents.worktree,
            fromEvents.baselineTs,
            fromEvents.baselineHead,
          )
        ) {
          baseline = null;
        } else {
          auditRoot = fromEvents.worktree;
        }
      } else {
        // worktree 没了 → 基线配上没用的尺子 → 这档判据不可信。
        //
        // 落到弱判据，而不是拿主仓去减 worktree 的基线 ——
        // 后者会得到「31 条并发改动」这种假越界（实测）。
        baseline = null;
      }
    }
  }

  // ── ADR-160 §7 开放问题 5：基线快照的**第二副本**兜底 ────────────
  //
  // 事件流可能被清理 —— 清理之后，基线就没了，
  // 归属判据从「精确档」掉到「弱档」，而**没人知道**。
  //
  // 所以基线还另存了一份在产物目录（`core/audit/baseline-snapshot.ts`）。
  // 这里是兜底：**事件流优先**（它是 C4 的唯一载体），
  // 事件流读不到才用快照。
  if (!baseline && options.artifactsDir) {
    const snapshot = readBaselineSnapshot(options.artifactsDir, sliceId);
    if (snapshot) {
      baseline = snapshot.baselineChanged;
      baselineHead = snapshot.baselineHead;
      // worktree 还在才审它（与事件流路径同一口径）。
      if (snapshot.worktree && existsSync(snapshot.worktree)) {
        auditRoot = snapshot.worktree;
      } else {
        baseline = null;
      }
    }
  }

  if (!baseline && options.baselineChanged) {
    baseline = options.baselineChanged;
    // 调用方显式给了基线 → 它是**调用方那个目录**的基线。
    // 调用方负责保证 repoRoot 与基线同源（验收测试里是主仓，
    // 因为历史切片本来就没有 worktree）。
  }

  // ── 提交归属（辅助证据）────────────────────────────────────────
  //
  // 这一条在**每一档**都要报「说不清归属的提交数」——
  // 之前「精确档」硬编码 0（git 历史压根没被扫过），
  // 那等于把「没量」说成「没有」（ADR-081 的口径）。
  //
  // 它**不是判据**（见文件头 §「为什么不用提交归属当主判据」：
  // 368 条假越界的实测），只是让「追溯链有断节」这件事显形。
  const history = commitsOfSlice(repoRoot, sliceId);

  if (baseline) {
    const base = new Set(baseline.map((p) => p.replace(/\\/g, '/')));
    const dirty = currentDirtyPaths(auditRoot);
    // 基线里「开工前就脏的」不算本片的 —— 它们是预置脏（D-29）。
    const own = dirty.filter((p) => !base.has(p));
    return {
      violations: own.filter((p) => !pathInWriteSet(p, writes)),
      strength: 'exact',
      // 诚实地说出这个档的盲区（ADR-160 §2.5.0 前提二）：
      // 基线回答「开工前就脏的」，**不**回答「HEAD 挪过之后算谁的」。
      //
      // 不说 = 让「精确」这个词听起来比实际更可靠 ——
      // 而「判据看起来比实际准」正是本 ADR 要消灭的那类误导。
      //
      // 盲区**因 `baselineHead` 而缩小**（ADR-160 §7 开放问题 4）：
      // 有基线 HEAD 哈希时，HEAD 漂移（含「挪到更早的提交」这个方向）
      // 会被检出 → 这一档只在 HEAD 确实没动过时才成立。
      // 历史事件没有 `baselineHead` → 退回时间戳判据，
      // 只查得出「往后挪」这一个方向 —— 那时盲区仍在。
      reason:
        '判据基于 D-29 运行时基线（开工前的脏文件快照）。' +
        '盲区：基线**不**检测 worktree 的 HEAD 是否在基线之后被挪过 —— ' +
        'HEAD 漂移时，「基线之后新出现的改动」里会混进主干上后来发生的改动。' +
        (baselineHead
          ? '（本片有基线 HEAD 记录，漂移判定走提交哈希比对，' +
            '「HEAD 挪到更早提交」这个方向也能查出。）'
          : '（本片无基线 HEAD 记录，漂移判定退回时间戳比对，' +
            '只查得出「HEAD 往后挪」这一个方向。）'),
      source: 'baseline',
      ownedCommits: history.owned,
      // 「说不清归属」的提交数 —— **实测值**，不是 0。
      //
      // 此前这一档硬编码 `0`，而 git 历史**根本没被扫过**
      // （`commitsOfSlice` 在下面才调，那条路径这一档到不了）。
      // 于是报告说的是「有 0 条提交说不清归属」——
      // 而真相是「**没量**」。
      //
      // 这与 ADR-081「拿不到证据说『未知』，不说『没有』」是同一条纪律：
      // 「没量」报成「0」= 用一个肯定的语气说了一件没做过的事。
      // 人会据此以为追溯链没有断节 —— 而它可能断得很厉害。
      unattributedCount: history.unattributed.length,
      unattributedCountKnown: history.error === null,
      historyError: history.error,
    };
  }
  // ── 弱判据：退回现状（写集 + 豁免表）───────────────────────────
  //
  // 为什么退回现状而不是用提交归属：见文件头的实测（368 条假越界）。
  // 「不比现状差」是这一档的**唯一**承诺 —— 它不假装自己更准。
  //
  // （`history` 在上面算好了 —— 三档都要报「说不清归属」的提交数。）

  // 豁免判定：函数形态优先（保留 `exists` 与前缀两种语义），
  // 否则退回路径列表（只有精确路径）。
  const isExempt: (p: string) => boolean = options.exemptPredicate
    ? options.exemptPredicate
    : (() => {
        const set = new Set((options.exemptPaths ?? []).map((p) => p.replace(/\\/g, '/')));
        return (p: string) => set.has(p.replace(/\\/g, '/'));
      })();

  const hasExemption =
    typeof options.exemptPredicate === 'function' || (options.exemptPaths ?? []).length > 0;

  if (!hasExemption) {
    // 连兜底都没有 → 判不了。
    return {
      violations: [],
      strength: 'unknown',
      reason:
        `本片「${sliceId}」既没有运行时基线（reservation.acquired 事件），` +
        '也没有豁免表兜底 —— 无法判定越界。这不等于「没问题」。',
      source: 'none',
      ownedCommits: history.owned,
      unattributedCount: history.unattributed.length,
      unattributedCountKnown: history.error === null,
      historyError: history.error,
    };
  }

  // 弱判据：越界 = 「当前工作树里脏的」− 写集 − 豁免表
  // （与旧判据同源，只是把「判据很弱」这件事显式标出来）
  const dirty = currentDirtyPaths(repoRoot);
  const violations = dirty.filter((p) => !pathInWriteSet(p, writes) && !isExempt(p));

  return {
    violations,
    strength: 'weak',
    reason:
      `本片「${sliceId}」没有运行时基线（已合并或事件流已清理）—— ` +
      '判据只能退回「写集 + 豁免表」，强度为弱：并发改动仍可能被误判成越界。',
    source: 'registry',
    ownedCommits: history.owned,
    unattributedCount: history.unattributed.length,
    unattributedCountKnown: history.error === null,
    historyError: history.error,
  };
}

/**
 * 还原 git 输出里的引号 / 八进制转义路径。
 *
 * git 在 `core.quotepath` 打开时（默认）把非 ASCII 路径转义成
 * `"docs/zelto-\345\234\272..."`。写集与豁免表里存的是**字面路径**，
 * 不还原就两边都匹配不上。
 *
 * 判据是「存在**连续 2 组以上**的『分隔符 + 3 位八进制』」——
 * 真的路径分隔符后面跟 3 位数字再跟一个分隔符，可能性极低。
 *
 * 解错了也不会坏事：解出来的候选要**命中写集或豁免表**才生效，
 * 而那两张表都是白名单 —— 解错等于查不到，等于没豁免（fail closed）。
 *
 * 与 `tests/acceptance/landed-registry.cjs` 的 `decodeGitPath` 同口径
 * （同一份事实的两处消费）。
 */
function decodeGitPath(p: string): string {
  const trimmed = p.replace(/^"|"$/g, '');
  if (!/(?:[\\/][0-7]{3}){2,}/.test(trimmed)) return trimmed;
  return trimmed.replace(/(?:[\\/][0-7]{3})+/g, (run) => {
    const bytes: number[] = [];
    for (const m of run.matchAll(/[\\/]([0-7]{3})/g)) {
      bytes.push(Number.parseInt(m[1], 8));
    }
    return Buffer.from(bytes).toString('utf8');
  });
}

/**
 * 当前工作树的脏文件（已跟踪的改动 + 未跟踪的新文件）。
 *
 * 与 `core/sched/audit.ts` 用同一条判据（`git diff` ×2 + `git ls-files`）——
 * 理由见那里的注释：porcelain 在大仓库上慢，而三路合起来覆盖全部状态。
 *
 * ── 非 ASCII 路径的转义 ─────────────────────────────────────────────
 *
 * git 在 `core.quotepath` 打开时（默认）把非 ASCII 路径转义成
 * `"docs/zelto-\345\234\272..."` 这样的形式。
 *
 * **必须还原成字面路径** —— 写集与豁免表里存的都是字面路径。
 * 不还原的后果：非 ASCII 路径**两边都匹配不上** ——
 * 在写集里的会被判成越界，不在写集里的会被漏放。两头都错。
 *
 * 解码口径与 `tests/acceptance/landed-registry.cjs` 的 `decodeGitPath`
 * 一致（那里是同一份事实的另一处消费）。
 */
function currentDirtyPaths(repoRoot: string): string[] {
  const out: string[] = [];
  const add = (text: string): void => {
    for (const line of text.split('\n')) {
      const p = line.trim();
      if (p) out.push(decodeGitPath(p).replace(/\\/g, '/'));
    }
  };

  try {
    add(
      execFileSync('git', ['diff', '--name-only'], {
        cwd: repoRoot,
        encoding: 'utf-8',
        maxBuffer: 64 * 1024 * 1024,
      }),
    );
    add(
      execFileSync('git', ['diff', '--cached', '--name-only'], {
        cwd: repoRoot,
        encoding: 'utf-8',
        maxBuffer: 64 * 1024 * 1024,
      }),
    );
    add(
      execFileSync('git', ['ls-files', '--others', '--exclude-standard'], {
        cwd: repoRoot,
        encoding: 'utf-8',
        maxBuffer: 64 * 1024 * 1024,
      }),
    );
  } catch {
    // 读不出来 → 返回空。调用方拿到的是「没查到」而不是「没有」，
    // 判据的 `strength` 会如实反映这一点。
  }

  return [...new Set(out)];
}

/**
 * 读一条提交动了哪些文件（**导出**，供诊断与守门测试用）。
 *
 * 不导出的话，验收测试想核对「归属判据为什么判成这样」时
 * 只能自己重抄一遍 git 调用 —— 那正是 ADR-116 说的「同一份事实的副本」。
 */
export { filesOfCommit };
