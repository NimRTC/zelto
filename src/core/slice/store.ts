// Slice persistence — read/write .zelto/slices/<id>.json

import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { atomicWriteText } from '../io/atomic-write.js';
import { resolveWithin } from '../io/path-safe.js';
import type { StallInfo } from '../stall/types.js';
import type { SliceType } from './kind.js';
import { normalizeDelivery, type SliceDelivery } from './ownership.js';
import { isTerminalState, type SliceEvent, type SliceState, transitionSlice } from './state.js';

/**
 * 切片 id 的合法字符白名单。
 *
 * 允许：字母、数字、下划线、连字符。
 * 拒绝：路径分隔符、点、空格 —— 凡是能被解释成路径结构的字符。
 *
 * 为什么切片 id 不允许点：id 会进 `.zelto/slices/<id>.json`、
 * `specs/slices/<id>.md`、`tests/acceptance/<id>/`、`.zelto/worktrees/<id>/`。
 * 允许 `.` 就等于允许 `..`，而 `join` 会把 `..` 归一化掉 ——
 * 路径会逃出本该在的目录。所以这里连点一起拒。
 *
 * 这条规则以前散在 CLI 的三处（`create` / `slice create` / `slice-detail`），
 * 各写一份。现在只有这一份定义 —— 「什么算合法 id」不该有多个口径。
 */
const SLICE_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;

/**
 * 切片 id 是否合法。
 *
 * 与 CLI 入口的白名单同一套判据 —— 放在 `core/` 是为了让
 * 「从 LLM 产出或版本计划读进来的 id」也走这道闸，而不只是命令行手输的 id。
 */
export function isValidSliceId(id: string): boolean {
  return SLICE_ID_PATTERN.test(id);
}

/** 切片 id 不合法时的原因说明 */
export interface SliceIdCheck {
  valid: boolean;
  /** 不合法的原因（valid 为 true 时为 null） */
  reason: string | null;
}

/**
 * 校验切片 id，给出可读的原因。
 *
 * 与 `isValidSliceId` 同一套判据，只是多说了「为什么」。
 *
 * 原因里保留 "Invalid slice ID" 这个说法：它是 CLI 的既有输出契约
 * （`zelto create` 的错误信息一直长这样），脚本可能在匹配它。
 * 后面补的中文是给人看的新增信息。
 */
export function checkSliceId(id: string): SliceIdCheck {
  if (!id) {
    return { valid: false, reason: 'Invalid slice ID: id 不能为空' };
  }
  if (!SLICE_ID_PATTERN.test(id)) {
    return {
      valid: false,
      reason: `Invalid slice ID: "${id}" 含非法字符 —— 只允许字母、数字、下划线、连字符`,
    };
  }
  return { valid: true, reason: null };
}

/**
 * 规格快照 —— 切片开始时对规格文件做的完整快照（v1-slice-state）。
 *
 * 为什么要有它：`frozenHash` 只记了冻结时刻的**哈希**，执行完成后要回答
 * 「规格在切片执行期间被改了什么」，需要快照时刻的完整内容做逐行对比。
 */
export interface SpecSnapshotRecord {
  /** 快照时刻规格文件的完整内容 */
  content: string;
  /** 内容哈希（`sha256:<hex>`，与 `frozenHash` 同一哈希函数） */
  hash: string;
  /** 快照时刻（ISO 8601） */
  capturedAt: string;
  /** 谁触发的快照（actor） */
  capturedBy: string;
  /** 快照时的规格路径（相对仓库根，与 `SliceSpec.path` 同口径） */
  path: string;
}

/** 规格逐行差异中的一行（v1-slice-state）。 */
export interface SpecDiffLine {
  /** 行的性质：context 上下文 / add 新增 / del 删除 */
  type: 'context' | 'add' | 'del';
  /** 行号（在对应一侧，1 起） */
  line: number;
  /** 行内容 */
  text: string;
}

/**
 * 规格差异 —— 执行完成后与实际提交规格的对比结果（v1-slice-state）。
 */
export interface SpecDiffRecord {
  /** 快照与当前实际规格是否一致 */
  changed: boolean;
  /**
   * 差异性质：
   * - `unchanged` —— 规格未变
   * - `modified` —— 规格内容与快照不同（执行期间被改过）
   * - `missing` —— 规格文件在对比时不存在
   * - `no-snapshot` —— 切片开始时没有捕获快照，无从对比
   */
  kind: 'unchanged' | 'modified' | 'missing' | 'no-snapshot';
  /** 快照哈希（没有快照时为 null） */
  oldHash: string | null;
  /** 当前实际规格哈希（规格文件缺失时为 null） */
  newHash: string | null;
  /** 逐行差异（未变 / 缺失 / 无快照时为空数组） */
  lines: SpecDiffLine[];
  /** 对比时刻（ISO 8601） */
  comparedAt: string;
  /** 给人看的说明（无快照 / 规格缺失等）；没有要说明的为 null */
  note: string | null;
}

export interface SliceSpec {
  path: string;
  frozenHash: string | null;
  frozenAt: string | null;
  /**
   * 本片**专属**的门禁命令（ADR-051）。
   *
   * 为什么需要：项目级 `gate.commands` 只能有一套 —— 在 nimrtc 上它指向
   * `net_feedback` 模块的测试目标。但不同模块的测试目标名字不同
   * （`test_net_feedback_test` vs `test_bwe_feedback_fields_test`），
   * 门禁去构建**别的模块**的目标，既不验本片的产物，又白等一次构建。
   *
   * 本片的门禁命令由**人**写在这里 —— 它是「这片怎么算验过了」的口径，
   * 不该由工具从写集路径猜（猜出来的名字多半不对）。
   *
   * 缺省 = 用项目级命令（`gate.commands` 或对应 profile）。
   */
  gateCommands?: Array<{ name: string; run: string; timeoutSec?: number }>;
  /**
   * 冻结时 `writes` + `gateCommands` 的规范化摘要（ADR-092）。
   *
   * 为什么要有：`frozenHash` 只覆盖规格文件内容，`writes` / `gateCommands`
   * 都是切片 JSON 字段 —— 不纳入摘要的话，冻结后偷改写集或门禁命令，
   * 签字与校验就脱钩了（历史缺陷）。
   *
   * 语义与 `frozenHash` 平行：`sha256:<hex>`。老切片缺省 `null`（类型上可选，
   * 读时归一化成 `null`）。
   */
  boundaryHash?: string | null;
  /**
   * 冻结时 `acceptance.dir` 下所有文件内容的规范化摘要（ADR-159）。
   *
   * ## 为什么它与 `boundaryHash` 分开
   *
   * ADR-153 把验收目录塞进了 `boundaryHash`。但 `boundaryHash` 是
   * **冻结时物化、校验时重算**的字段 —— 两个时刻读的是**同一个目录路径**，
   * 而那个路径的内容在这两个时刻**不一样**：
   *
   * | 时刻 | `acceptance.dir` 的状态 |
   * |---|---|
   * | `freeze` | **不存在或为空**（验收套件还在 agent 的工作树里） |
   * | `gate` / `drift` | **存在且有内容**（合并进主库了） |
   *
   * 算在一起 → 摘要必然不同 → **每一片都报漂移**，而其中大部分是
   * **结构性**的。真漂移（验收套件在冻结后被改过）淹没在假漂移里，
   * 恰好让 ADR-153 想挡的那件事更难被发现。
   *
   * 单独物化后，两个摘要各自「冻结时物化、今天重算」——
   * **基准点与计算点对齐了**。
   *
   * 语义与 `frozenHash` / `boundaryHash` 平行：`sha256:<hex>`。
   * `null` = 冻结时验收目录**没设置或不存在**（与「存在但为空」区分）。
   * 老切片缺省 `null`（类型上可选，读时归一化成 `null`）。
   */
  acceptanceDigest?: string | null;
  /**
   * `acceptanceDigest` 的物化时刻（ISO 8601）。
   *
   * 为什么单独记时刻：重锚（REANCHOR）会改写摘要 —— 事后要能回答
   * 「这份验收摘要是什么时候、由谁、在什么依据下锚定的」。
   */
  acceptanceDigestAt?: string | null;
  /**
   * 切片开始时对规格做的快照（v1-slice-state）。
   *
   * 由 `core/spec-snapshot` 的 `captureSpecSnapshot` 写入，
   * 是执行完成后对比的基准。老切片没有这个字段 ——
   * 读时**不**补 `null`（保持与 CLI 直读文件同口径），消费方用 `?? null` 兜底。
   */
  snapshot?: SpecSnapshotRecord | null;
  /**
   * 执行完成后与实际提交规格的对比结果（v1-slice-state）。
   *
   * 由 `core/spec-snapshot` 的 `applySpecDiff` 写入；差异同时追加为
   * `spec.diff` 事件并提醒人工复核。老切片没有这个字段 ——
   * 读时**不**补 `null`（保持与 CLI 直读文件同口径），消费方用 `?? null` 兜底。
   */
  diff?: SpecDiffRecord | null;
}

export interface SliceAcceptance {
  dir: string;
  oracleSrc: 'external' | 'human' | 'model-transcribed' | null;
}

export interface SliceDrift {
  detected: boolean;
  reason: string | null;
  at: string | null;
}

export interface SliceTrace {
  requirements: string[];
  contracts: string[];
  tests: string[];
}

/**
 * 一次 agent 运行的记录（ADR-041 §3.1，口径统一见 ADR-092）。
 *
 * 「一次运行」的边界：**agent 进程结束** —— 无论成功、失败、被提问挂起、
 * 越界回退、看门狗收走，还是续跑。门禁、签字、合并都不算运行。
 *
 * **口径（ADR-092）**：一次 agent 进程结束 = **一条**记录，前后台一致。
 * 真实仓库经历过「前台按整轮记一条、并行按每次记一条」的分叉 ——
 * 同一片重试 3 次，前台落 1 条、并行落 3 条，北极星的解释变量从此不可比。
 *
 * `ok` 记的是 agent 进程自己的退出结果：退出码 0 为 true。
 * 越界（写集违规）不会翻转这个标志 —— 那是另一次判定的事实，
 * 记在 `run.aborted` 事件里，不在运行记录里重复表达。
 */
export interface SliceRun {
  /** 运行结束的时刻（ISO 8601） */
  at: string;
  /** agent 进程是否正常退出（退出码 0） */
  ok: boolean;
  /** agent 退出码；被信号打断时为 null */
  exitCode: number | null;
  /**
   * 这一条出自哪条执行路径（ADR-092）。
   *
   * 老状态文件没有这个字段 —— 归一化时按 'foreground' 兜底，
   * 不伪造语义（历史上前台是默认路径）。
   */
  phase?: 'foreground' | 'parallel' | 'resume' | 'watchdog' | 'supervisor';
  /**
   * 在本轮（同一会话 / 重试族）里是第几次尝试，从 1 开始（可选）。
   *
   * 缺省 = 1。用来把「每次尝试」与「整轮结论」分开 —— 整轮结论是派生量，
   * 不要再拿 `runs.length` 当「跑了几轮」。
   */
  attempt?: number;
}

export interface SliceData {
  id: string;
  title: string;
  state: SliceState;
  spec: SliceSpec;
  acceptance: SliceAcceptance;
  baseCommit: string | null;
  drift: SliceDrift;
  trace: SliceTrace;
  traceWaiver: string | null;
  baseline: boolean;
  /** ADR-181 delivery declaration (hotfix/standalone). Missing = undeclared. */
  delivery?: SliceDelivery;
  type?: SliceType;
  writes: string[];
  /** 运行记录 —— 每次 agent 运行结束追加一条（ADR-041 §3.1） */
  runs: SliceRun[];
  /** 已经走过的澄清轮次（澄清问题 ID 里带轮次号，必须单调递增） */
  clarifyRounds?: number;
  stall: StallInfo;
  agentTimeout?: number;
  createdAt: string;
  updatedAt: string;
}

export type SliceEventRecord = {
  event: SliceEvent;
  from: SliceState;
  to: SliceState;
  at: string;
  by: string;
};

/**
 * 把 `runs` 归一化成运行记录数组。
 *
 * 老状态文件里 `runs` 是 `string[]` 且从未被写入过（永远是 `[]`），
 * 所以这里不需要做「字符串 → 对象」的迁移：真出现脏数据就丢掉，
 * 宁可少一条也不伪造一条（伪造的 `at` / `ok` 会污染澄清轮次之外的判断）。
 */
function normalizeRuns(raw: unknown): SliceRun[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (r): r is Partial<SliceRun> =>
        !!r &&
        typeof r === 'object' &&
        typeof (r as SliceRun).at === 'string' &&
        typeof (r as SliceRun).ok === 'boolean',
    )
    .map((r) => {
      const run: SliceRun = {
        at: r.at as string,
        ok: r.ok as boolean,
        exitCode: typeof r.exitCode === 'number' ? r.exitCode : null,
      };
      // ADR-092：老记录没有 phase / attempt —— 按缺省兜底，不伪造语义。
      // 不写回磁盘（读时归一化即可）；下一次真写入会带上当前字段。
      if (r.phase) run.phase = r.phase;
      if (typeof r.attempt === 'number' && Number.isFinite(r.attempt)) run.attempt = r.attempt;
      return run;
    });
}

/**
 * 把 `stall` 归一化成完整的 StallInfo。
 *
 * 为什么需要：老状态文件里 `stall` 被写成过 `null`（不是 `{class: null}`）——
 * 那是停机分类落地**之前**的写法。类型上 `stall: StallInfo` 是必填的，
 * 但磁盘上确实存在 `stall: null` 的文件（实测 130 个切片里有 17 个）。
 *
 * 不归一化的后果很具体：`slice.stall.class` 在 `stall` 为 null 时抛
 * `Cannot read properties of null (reading 'class')`，
 * 而调用方（Web 的 listSlices、CLI 的多处）大多用 try/catch 兜着 ——
 * 于是这一片**静默消失**：文件在磁盘上、切片已完成交付，
 * 但人看的列表里查不到。追溯链少了一环，且没人知道少了。
 *
 * 为什么归一化成「没停机」而不是保留 null：
 * `stall: null` 的语义就是「这片没停机」—— 停机分类规则那时还没存在。
 * 归一化成 `{class: null, autoResolved: 0, gateRetries: 0}` 是**如实**的翻译，
 * 不是编造。而且 `class: null` 就是「没有停机分类」的正统写法
 * （`create()` 里的默认值也是它）。
 */
function normalizeStall(raw: unknown): StallInfo {
  if (!raw || typeof raw !== 'object') {
    return { class: null, autoResolved: 0, gateRetries: 0 };
  }
  const s = raw as Partial<StallInfo>;
  return {
    class: typeof s.class === 'string' ? s.class : null,
    autoResolved:
      typeof s.autoResolved === 'number' && Number.isFinite(s.autoResolved) ? s.autoResolved : 0,
    gateRetries:
      typeof s.gateRetries === 'number' && Number.isFinite(s.gateRetries) ? s.gateRetries : 0,
  };
}

export class SliceStore {
  private readonly baseDir: string;

  constructor(baseDir: string) {
    this.baseDir = baseDir;
  }

  /**
   * 切片文件路径。
   *
   * 用 `resolveWithin` 而不是裸 `join`：id 里有 `..` 时 `join` 会归一化掉，
   * 路径就逃出了 `.zelto/slices/`。切片 id 可能来自版本计划里的切片定义
   * （LLM 产出的 id），那条路不经过 CLI 的白名单。
   *
   * 逃出去时**当场抛错** —— 读不到就报错，而不是去仓库根上找一个同名的文件。
   */
  private path(id: string): string {
    return resolveWithin(this.baseDir, `${id}.json`);
  }

  /** 切片文件所在目录 —— 需要自己拼路径的调用方用这个。 */
  get slicesDir(): string {
    return this.baseDir;
  }

  async read(id: string): Promise<SliceData> {
    const content = await readFile(this.path(id), 'utf-8');
    // Windows 编辑器可能带 BOM —— 去掉再解析（仓库惯例：读时容错、写时不动）
    const slice = JSON.parse(content.replace(/^\uFEFF/, '')) as SliceData;
    // 归一化：老状态文件里 `runs` 从未被写入过（永远是空数组），
    // `clarifyRounds` 也不存在。读的时候补齐，避免各处散着做兜底。
    slice.runs = normalizeRuns(slice.runs);
    slice.delivery = normalizeDelivery(slice.delivery);
    // `stall` 同样归一化 —— 老文件里它是 `null`（停机分类落地之前的写法）。
    // 不归一化的话，下面的 `slice.stall.class` 会抛，而调用方的 try/catch
    // 会把这一片**静默吞掉**：文件在、切片已交付，但列表里查不到。
    slice.stall = normalizeStall(slice.stall);
    if (typeof slice.clarifyRounds !== 'number' || !Number.isFinite(slice.clarifyRounds)) {
      slice.clarifyRounds = 0;
    }
    // `spec.boundaryHash`（ADR-092）：老切片没有这个字段 —— 读时补 `null`，
    // 不伪造。`check` 看到 `null` 会显示「未钉边界」而不是误报 mismatch。
    if (slice.spec && (slice.spec.boundaryHash === undefined || slice.spec.boundaryHash === null)) {
      slice.spec.boundaryHash = null;
    }
    // `spec.acceptanceDigest` / `spec.acceptanceDigestAt`（ADR-159）：老切片没有
    // 这两个字段 —— 读时补 `null`，不伪造。
    //
    // 为什么**不**在这里自动物化摘要：读操作**不改基线**。
    // 物化摘要 = 承认「今天的验收内容就是冻结时的验收内容」，
    // 而这恰恰是需要**人确认**的事（REANCHOR）。
    // 读时自动物化 = ADR-159 §3.4 想挡的那件事（事后放宽断言不留痕）。
    if (slice.spec) {
      if (slice.spec.acceptanceDigest === undefined || slice.spec.acceptanceDigest === null) {
        slice.spec.acceptanceDigest = null;
      }
      if (slice.spec.acceptanceDigestAt === undefined || slice.spec.acceptanceDigestAt === null) {
        slice.spec.acceptanceDigestAt = null;
      }
    }
    // `acceptance.frozenHash`（ADR-156 决策 2）：**死字段**，全仓库无任何读取者。
    // 老切片的状态文件里还留着它 —— 读时摘掉，不让它再落回磁盘。
    // 为什么不是「留着无害」：它看起来像个有意义的契约（"验收目录有独立冻结哈希"），
    // 读 schema 的人会误以为验收内容有第二道防线 —— 实际上没有。
    if (slice.acceptance && 'frozenHash' in slice.acceptance) {
      delete (slice.acceptance as { frozenHash?: unknown }).frozenHash;
    }
    // 终态自愈（ADR-041 §3.3）：已经 completed / abandoned 的切片不该还挂着停机分类。
    // 老状态文件是在清账规则落地之前写的 —— 读的时候顺手归正，
    // 免得人看状态得出「它还卡着」的错误结论。
    // 写失败（只读目录等）不阻断读：返回值本身已经是正的。
    if (isTerminalState(slice.state) && slice.stall.class !== null) {
      slice.stall.class = null;
      try {
        await this.write(slice);
      } catch {
        // 写不了就算了 —— 内存里的值已经是正确的
      }
    }
    return slice;
  }

  async write(slice: SliceData): Promise<void> {
    const p = this.path(slice.id);
    await mkdir(dirname(p), { recursive: true });
    // 写之前也归一化 —— 不让 `stall: null` 这种老形态**再落回磁盘**。
    // 读时归一化 + 写时归一化 = 闭环：老文件进来一次就变成正统写法，
    // 之后不再产生新的坏文件。
    slice.stall = normalizeStall(slice.stall);
    slice.updatedAt = new Date().toISOString();
    // ADR-082：统一写入原语 —— 原子替换 + 写完读回验证 + 失败必抛。
    await atomicWriteText(p, JSON.stringify(slice, null, 2));
  }

  /**
   * 该切片是否存在。
   *
   * id 不合法时返回 false（而不是抛错）：这是一个**判据**，
   * 「这个 id 对应的切片在不在」——不存在就是 false。
   * 抛错会让 `store.exists()` 的调用方（遍布 CLI）都要包 try/catch。
   */
  async exists(id: string): Promise<boolean> {
    try {
      return existsSync(this.path(id));
    } catch {
      return false;
    }
  }

  async list(): Promise<string[]> {
    const { readdir } = await import('node:fs/promises');
    const files = await readdir(this.baseDir).catch(() => []);
    return files.filter((f) => f.endsWith('.json')).map((f) => f.replace('.json', ''));
  }

  async transit(id: string, event: SliceEvent, _by: string = 'system'): Promise<SliceData> {
    const slice = await this.read(id);
    const from = slice.state;
    const to = transitionSlice(from, event);
    slice.state = to;
    // 终态清停机分类（ADR-041 §3.3）：停机的语义是「这片现在卡住了，需要人介入」。
    // 一片已经 completed / abandoned 的切片带着停机分类，人看状态会得出错误结论。
    if (isTerminalState(to) && slice.stall.class !== null) {
      slice.stall.class = null;
    }
    slice.updatedAt = new Date().toISOString();
    await this.write(slice);
    return slice;
  }

  /**
   * 记一次运行（ADR-041 §3.1）。
   *
   * 「一次运行」= agent 进程跑完一次。调用点都在 agent 退出之后：
   * 成功、失败、被提问挂起、越界回退 —— 都算一次。
   *
   * 为什么要有它：事件流记的是「发生过什么」，切片状态记的是「这片现在什么样」。
   * `runs` 之前是死字段（永远空数组），人查切片状态得到的是假信息；
   * 澄清轮次也因为读它而永远停在第 1 轮。
   *
   * **口径（ADR-092）**：一次 agent 进程结束 = 一条记录。调用方必须保证
   * 「一次进程只记一次」—— 看门狗收走的那一轮由 watchdog 记，主循环不再记。
   * `phase` / `attempt` 让账本能分清「这是哪条路径的第几次尝试」。
   */
  async recordRun(
    id: string,
    run: {
      ok: boolean;
      exitCode: number | null;
      at?: string;
      phase?: SliceRun['phase'];
      attempt?: number;
    },
  ): Promise<void> {
    const slice = await this.read(id);
    const entry: SliceRun = {
      at: run.at ?? new Date().toISOString(),
      ok: run.ok,
      exitCode: run.exitCode ?? null,
    };
    if (run.phase) entry.phase = run.phase;
    if (typeof run.attempt === 'number' && Number.isFinite(run.attempt))
      entry.attempt = run.attempt;
    slice.runs.push(entry);
    await this.write(slice);
  }

  /**
   * 澄清轮次 +1，返回这一轮是第几轮（从 1 开始）。
   *
   * 轮次号会进澄清问题 ID（`<slice>-<category>-<round>`）——
   * 轮次不单调递增，两轮澄清会撞 ID。
   */
  async nextClarifyRound(id: string): Promise<number> {
    const slice = await this.read(id);
    slice.clarifyRounds = (slice.clarifyRounds ?? 0) + 1;
    await this.write(slice);
    return slice.clarifyRounds;
  }

  create(
    id: string,
    title: string,
    opts?: Partial<Omit<SliceData, 'id' | 'title' | 'state' | 'createdAt' | 'updatedAt'>>,
  ): SliceData {
    const now = new Date().toISOString();
    return {
      id,
      title,
      state: 'draft',
      spec: {
        path: `specs/slices/${id}.md`,
        frozenHash: null,
        frozenAt: null,
        boundaryHash: null,
        acceptanceDigest: null,
        acceptanceDigestAt: null,
        snapshot: null,
        diff: null,
      },
      acceptance: { dir: `tests/acceptance/${id}/`, oracleSrc: null },
      baseCommit: opts?.baseCommit ?? null,
      drift: { detected: false, reason: null, at: null },
      trace: opts?.trace ?? { requirements: [], contracts: [], tests: [] },
      traceWaiver: opts?.traceWaiver ?? null,
      baseline: opts?.baseline ?? false,
      delivery: opts?.delivery ? normalizeDelivery(opts.delivery) : undefined,
      type: opts?.type,
      writes: opts?.writes ?? [],
      runs: opts?.runs ?? [],
      clarifyRounds: opts?.clarifyRounds ?? 0,
      stall: opts?.stall ?? { class: null, autoResolved: 0, gateRetries: 0 },
      agentTimeout: opts?.agentTimeout,
      createdAt: now,
      updatedAt: now,
    };
  }
}
