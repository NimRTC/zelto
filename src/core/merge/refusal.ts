// 合并拒绝的原因码 —— 判定与呈现的唯一口径（ADR-158）
//
// 为什么要有这一份：
//
// 「合并为什么没成」今天散落在**十几处** `return 1` 里，
// 每处各写一句人话。后果有两个：
//
// 1. **机器读不了** —— `error` 是自由文本，驾驶舱只能去**解析人话**
//    （`api.ts` 拿 `run.reason` 当最终答案，而 `run.reason` 来自
//    `extractError(data)` 读 `error` 字段）。ADR-147 决策十二要消除的
//    正是这条链；
// 2. **各处结论可能不一致** —— 同一个事实（「没签字」），一处说
//    「未签字」，另一处说「签字请求不存在」，人分不清是不是一回事。
//
// 这一份把「拒绝」定成**可判定的码**：
// 调用方只报**事实**（哪片、什么情况），**分类与渲染在这里收口**。
//
// C3: 纯查表，零模型调用、零网络、零文件读取 —— 判定是确定性纯计算。
// C2: 只用 Node 内置，不 import `adapters/`。
//
// 码表是**契约** —— 进 `--json` 输出 = 前端不许解析人话（ADR-147）。
// 枚举在 `contracts/schemas/merge-refusal.json` 有薄 schema 对账
// （只约束 enum，结构留在本文件的 TS 类型里 —— 抄结构就是两份真源）。

/**
 * 拒绝的原因码。
 *
 * **稳定契约**：码一改，前端就瞎 —— 所以它必须显式版本化。
 * 增删码要同步 `contracts/schemas/merge-refusal.json` 与本文件
 * （有测试对账）。
 *
 * 分类依据是**实测源码**：`src/cli/commands/merge.ts` 的 17 处 `return 1`
 * 与 `src/cli/commands/merge-executor.ts` 的 2 处中止。
 */
export type RefusalCode =
  // ── 人给错输入（改一下参数就好）────────────────────────────
  /** 切片不存在（id 查不到） */
  | 'slice-not-found'
  /** `--strategy` 传了非法值 */
  | 'invalid-strategy'
  // ── 合并「没资格开始」—— 不是合并失败，是前置条件不满足 ──────
  /** 没有已批准的签字（ADR-018：签字与合并必须分开执行） */
  | 'not-signed'
  /** 归属歧义 —— 命中多个版本计划 */
  | 'ownership-ambiguous'
  /** 归属解析不出来（ADR-121：版本上下文里停下，不许兜底合主干） */
  | 'ownership-unresolved'
  /** 同批切片归属不同的合并目标 */
  | 'target-divergent'
  /** 合并目标目录不是它自己的 git 工作区（空壳目录 / 无 .git / 向上找到父仓） */
  | 'target-not-worktree'
  /** 既无分支、产物也不在目标分支 */
  | 'artifacts-missing'
  // ── 合并「动了但没成」—— git 事实挡住了 ─────────────────────
  /** 目标工作区有未提交改动 */
  | 'worktree-dirty'
  /** 真冲突（ADR-157：合并期 `merge-tree` 实测出来的） */
  | 'merge-conflict'
  /** 真实合并失败（看 stderr） */
  | 'merge-failed'
  /** 构建合并计划失败（依赖成环等） */
  | 'plan-build-failed'
  /** 计划里有切片，但一片都没合进去（D-11 修过的「假成功」） */
  | 'no-slices-merged'
  // ── 不是拒绝 —— 是「没什么可合」─────────────────────────────
  /** 没有待合并的切片 */
  | 'nothing-to-merge';

/**
 * 谁该动手 —— 归因的第一层。
 *
 * **为什么要分层**：单层分类有个致命问题 ——
 * 「真冲突」与「工作区脏」放在一起看是同一类（都是「合并没成」），
 * 但**排查方向完全不同**：前者要解冲突，后者只要提交。
 * 而「没签字」「归属说不清」是另一类：它们不是「合并失败」，
 * 是**合并根本没资格开始**。
 *
 * `none` 单列 —— 「没什么可合」不是错误，不该显示成红色。
 */
export type RefusalActor = 'human' | 'system' | 'none';

/**
 * 一键修的动作 —— **判别联合**（ADR-158 决策二，2026-12-04 拍板）。
 *
 * 字段名是 `type` 不是 `kind`：自由字符串让拼写错误（「sgin」）
 * **编译期发现不了**，而漏改一个 switch 分支同样编译不过。
 * 前端的 `default` 分支可以明确报「未知动作」，而不是默默不显示按钮。
 *
 * 同族先例：`core/pending/types.ts` 的 `PendingItem`。
 */
export type MergeRemedyAction =
  /**
   * 调签字端点 —— **必须走签字自己的四项确认闸门**（D-48 / ADR-072 §5.2）
   *
   * `signId` 是**待签**的签字请求 id —— 签字端点认的是它，不是 sliceId。
   * 没有待签请求时（片还没发起签字）**不该**给这个动作 ——
   * 没有对象可指，给了就是指向虚空。
   */
  | { type: 'sign'; sliceId: string; signId?: string }
  /** `git stash` —— 可逆，不需二次确认 */
  | { type: 'stash'; targetDir: string }
  /** 用 `--plan <planId>` 重跑（归属消歧） */
  | { type: 'merge-with-plan'; sliceId: string; planId: string }
  /** 用 `--target <target>` 重跑（归属说不清时，人挑具体值） */
  | { type: 'merge-with-target'; sliceId: string; target: string };

/** 一条拒绝 —— 逐片粒度。 */
export interface MergeRefusal {
  /** 切片 id（批次级拒绝可空） */
  sliceId?: string;
  /** 原因码 */
  code: RefusalCode;
  /** 谁该动手 */
  actor: RefusalActor;
  /** 人话（给人看） */
  message: string;
  /** 修法：该敲的命令（人能自己修的才有） */
  remedy?: string;
  /** 一键修：驾驶舱能直接调的端点（人能自己修的才有） */
  remedyAction?: MergeRemedyAction;
  /** 冲突类的证据：哪些文件撞了 */
  files?: string[];
}

/**
 * 码 → 归因的映射。
 *
 * **这是本模块的核心真源** —— `actor` 不由调用方自己填，
 * 否则「同一个码在两处被归成不同的 actor」就是 D-11 的同款病。
 */
const CODE_ACTOR: Record<RefusalCode, RefusalActor> = {
  // 人给错输入
  'slice-not-found': 'human',
  'invalid-strategy': 'human',
  // 没资格开始 —— 都是人要动
  'not-signed': 'human',
  'ownership-ambiguous': 'human',
  'ownership-unresolved': 'human',
  'target-divergent': 'human',
  'target-not-worktree': 'human',
  'artifacts-missing': 'system',
  // 动了但没成
  'worktree-dirty': 'human',
  'merge-conflict': 'system',
  'merge-failed': 'system',
  'plan-build-failed': 'system',
  'no-slices-merged': 'system',
  // 没什么可合
  'nothing-to-merge': 'none',
};

/**
 * 码 → 人话模板。
 *
 * **为什么渲染在 `core/`**：CLI 与驾驶舱要给**同一码同一人话**。
 * 各处各写一句 = D-11 的同款病（同一结论两处产出，且可能不一致）。
 *
 * **模板里不写 `{sliceId}`**：切片 id 由 {@link messageOf} **前置**加上 ——
 * 写进模板的话，没有 id 时占位符会**原样留在人话里**（「切片 {sliceId} 不存在」），
 * 那不是人话，是模板漏了。
 *
 * `{strategy}` / `{targetDir}` 等占位符由 {@link messageOf} 替换。
 */
const CODE_MESSAGE: Record<RefusalCode, string> = {
  'slice-not-found': '切片不存在',
  'invalid-strategy':
    '合并策略 {strategy} 不合法（合法值：sequential_ff、merge_commit、rebase_onto、manual）',
  'not-signed': '没有已批准的签字 —— 签字与合并必须分开执行',
  'ownership-ambiguous': '归属歧义：命中多个版本计划',
  'ownership-unresolved': '解析不出归属',
  'target-divergent': '这批切片归属不同的合并目标，不能一次合',
  'target-not-worktree':
    '合并目标目录不是有效的 git 工作区（可能只是空壳目录，无 .git），合并已中止',
  'artifacts-missing': '既没有对应分支，产物也不在目标分支',
  'worktree-dirty': '目标工作区有未提交改动，合并已中止',
  'merge-conflict': '合并冲突',
  'merge-failed': '合并失败',
  'plan-build-failed': '构建合并计划失败',
  'no-slices-merged': '计划里有切片，但一片都没合进去',
  'nothing-to-merge': '没有待合并的切片',
};

/**
 * 码 → 修法模板（人话命令）。
 *
 * **不是每个码都有修法** —— 例如 `merge-conflict` 没有「一条命令」能解开：
 * 解冲突是**判断**不是**操作**（ADR-018 的精神延伸）。
 */
const CODE_REMEDY: Partial<Record<RefusalCode, string>> = {
  'not-signed': 'zelto sign {sliceId} --approve',
  'ownership-ambiguous': 'zelto merge {sliceId} --plan <plan-id>',
  'ownership-unresolved': 'zelto merge {sliceId} --target version/<label>',
  'target-not-worktree':
    'zelto version start <label>（先删掉空壳目录 {targetDir}，再重跑建出真正的版本工作区）',
  'worktree-dirty': 'git -C {targetDir} stash',
  'invalid-strategy': 'zelto merge {sliceId} --strategy merge_commit',
};

/**
 * 码 → 一键修动作的**构造器**。
 *
 * 只有明确且安全的几类才给（ADR-158 决策五）：
 *
 * | 码 | 动作 | 可逆？ | 要二次确认？ |
 * |---|---|---|---|
 * | `not-signed` | 调签字端点 | ❌ | **要** —— 但走签字**自己的**四项闸门 |
 * | `worktree-dirty` | `git stash` | ✅ | 不要 |
 * | `ownership-ambiguous` | `--plan` 重跑 | ✅ | 不要 |
 * | `ownership-unresolved` | `--target` 重跑 | ✅ | 不要（但 `target` 值要人挑） |
 *
 * **为什么 `sign` 不在这里「直接签」**：签字已经有自己的确认机制
 * （CLI 的 `sign --approve` 跑四项确认 D-48；Web 侧 `approveSign`
 * 服务端重算四项、前端传的 `clientChecks` 只当凭据，ADR-072 §5.2）。
 * 驾驶舱**直接调签字端点**，让端点自己的闸门去判 ——
 * 而不是替人弹个「确定要签吗」然后直接签。绕开它就是倒退。
 */
const CODE_REMEDY_ACTION: Partial<
  Record<
    RefusalCode,
    (ctx: {
      sliceId?: string;
      target?: string;
      targetDir?: string;
      signId?: string;
    }) => MergeRemedyAction
  >
> = {
  'not-signed': (ctx) => ({
    type: 'sign',
    sliceId: ctx.sliceId ?? '',
    // 有待签请求才带 `signId` —— 签字端点认的是它。
    // 没有待签请求时**不给这个动作**（见下）。
    ...(ctx.signId ? { signId: ctx.signId } : {}),
  }),
  'worktree-dirty': (ctx) => ({ type: 'stash', targetDir: ctx.targetDir ?? ctx.target ?? '' }),
  'ownership-ambiguous': (ctx) => ({
    type: 'merge-with-plan',
    sliceId: ctx.sliceId ?? '',
    planId: '',
  }),
  'ownership-unresolved': (ctx) => ({
    type: 'merge-with-target',
    sliceId: ctx.sliceId ?? '',
    target: ctx.target ?? '',
  }),
};

/** 渲染一条拒绝所需的上下文。 */
export interface RefusalContext {
  /** 切片 id */
  sliceId?: string;
  /** 目标分支 / 目标目录 */
  target?: string;
  /** 目标工作目录（一键修 `stash` 要用） */
  targetDir?: string;
  /** 非法策略名（`invalid-strategy` 用） */
  strategy?: string;
  /** 待签的签字请求 id（`not-signed` 的一键修要指到具体的签字请求） */
  signId?: string;
}

/**
 * 取一个码的归因。
 *
 * @param code 原因码
 * @returns 谁该动手
 */
export function actorOf(code: RefusalCode): RefusalActor {
  return CODE_ACTOR[code];
}

/**
 * 取一个码的人话。
 *
 * **切片 id 前置**而不是放进模板 —— 模板里写 `{sliceId}` 的话，
 * 没传 id 时占位符会**原样留在人话里**（「切片 {sliceId} 不存在」）。
 * 那不是人话，是模板漏了。
 *
 * @param code 原因码
 * @param context 上下文（占位符替换）
 * @returns 人话
 */
export function messageOf(code: RefusalCode, context: RefusalContext = {}): string {
  const template = CODE_MESSAGE[code];
  const body = template.replace(/\{(\w+)\}/g, (_whole, key: string) => {
    const value = (context as Record<string, unknown>)[key];
    // 占位符没值 → **去掉整段**，不留下 `{strategy}` 这种模板残渣。
    // 留着比不留更糟：人话里出现花括号，人会以为是变量名。
    if (value === undefined || value === null || value === '') {
      return key === 'strategy' ? '（未指定）' : '';
    }
    return String(value);
  });
  const sliceId = context.sliceId;
  return sliceId ? `切片 ${sliceId}：${body}` : body;
}

/**
 * 取一个码的修法命令。
 *
 * @param code 原因码
 * @param context 上下文（占位符替换）
 * @returns 修法命令；该码没有修法时 `undefined`
 */
export function remedyOf(code: RefusalCode, context: RefusalContext = {}): string | undefined {
  const template = CODE_REMEDY[code];
  if (!template) return undefined;
  return template.replace(/\{(\w+)\}/g, (_whole, key: string) => {
    const value = (context as Record<string, unknown>)[key];
    // 没值 → 保留原占位符：**修法命令**里留 `{sliceId}` 是有意义的 ——
    // 它告诉人「把这里换成你的片 id」。这跟人话不同（人话要的是自然语言）。
    if (value === undefined || value === null || value === '') return _whole;
    return String(value);
  });
}

/**
 * 构造一条拒绝 —— 归因、人话、修法、一键修**全在这里收口**。
 *
 * 调用方只提供**事实**（哪个码、哪片、什么上下文），
 * 不自己决定 actor、不自己写人话 —— 那正是要消除的漂移来源。
 *
 * @param code 原因码
 * @param context 上下文
 * @param extra 额外字段（证据文件等）
 * @returns 一条完整的拒绝
 */
export function buildRefusal(
  code: RefusalCode,
  context: RefusalContext = {},
  extra: { files?: string[] } = {},
): MergeRefusal {
  const refusal: MergeRefusal = {
    code,
    actor: actorOf(code),
    message: messageOf(code, context),
  };
  if (context.sliceId) refusal.sliceId = context.sliceId;

  const remedy = remedyOf(code, context);
  if (remedy) refusal.remedy = remedy;

  const actionBuilder = CODE_REMEDY_ACTION[code];
  if (actionBuilder) {
    // **`sign` 没有待签请求时不给这个动作** ——
    // 签字端点认的是 `signId`，没有它就是指向虚空：
    // 驾驶舱点了会得到一个说不清的失败，比没有按钮更糟。
    // 这时只留命令（`zelto sign <id> --approve`），让人自己发起签字。
    const signId = context.signId;
    if (code === 'not-signed' && !signId) {
      // 不给一键修 —— 但命令还在上面。
    } else {
      refusal.remedyAction = actionBuilder({
        sliceId: context.sliceId,
        target: context.target,
        targetDir: context.targetDir,
        signId,
      });
    }
  }

  if (extra.files && extra.files.length > 0) refusal.files = extra.files;

  return refusal;
}

/**
 * 一键修要不要二次确认 —— **按可逆性分**（ADR-158 决策五，2026-12-04 拍板）。
 *
 * | 动作 | 可逆？ | 确认？ |
 * |---|---|---|
 * | `stash` | ✅（`git stash pop`） | **不要** |
 * | `sign` | ❌ | **要** —— 但走签字**自己的**四项确认闸门（D-48） |
 * | `merge-with-plan` | ✅（换参数重试） | 不要 |
 * | `merge-with-target` | ✅ | 不要 |
 *
 * **为什么 `stash` 不确认**：ADR-147 已确立「动主干 / 打不可变 tag 的事
 * 必须两步」的纪律。`stash` 两样都不沾（不动分支、不打 tag、
 * `git stash pop` 能完整撤销）。为它加确认框是**摩擦通胀**，
 * 而且会稀释确认框的严肃性（点多了就成肌肉记忆）。
 *
 * **为什么 `sign` 必须确认**：签字是**人**的动作，不确认 = 违反
 * zelto 的立身之本（「不替你签字」）。
 *
 * @param action 一键修动作
 * @returns 是否需要二次确认
 */
export function remedyNeedsConfirmation(action: MergeRemedyAction): boolean {
  return action.type === 'sign';
}

/**
 * 终端里怎么呈现一条拒绝（ADR-158 决策七）。
 *
 * ── 为什么渲染也在 `core/` ────────────────────────────────────────
 *
 * 驾驶舱要「按码分色」，CLI 要「按码给人话」—— **同一码同一人话**。
 * 各处各写一句 = D-11 的同款病（同一结论两处产出，且可能不一致）。
 *
 * 放在 `core/` 是因为 `core/pending/types.ts` 已有同族先例 ——
 * `core/pending/collect.ts` 与驾驶舱共用同一份判定。这里是合并侧的同款。
 *
 * ── 为什么终端不按 actor 分色 ──────────────────────────────────────
 *
 * 终端是**单色**的（或只有有限的粗体）。分色是**视觉**手段，
 * 而终端里可靠的分法是**结构**：谁该动手写在最前面。
 *
 * 所以这里按 actor **分组排序**（先人该动的），但不靠颜色区分 ——
 * 驾驶舱有颜色，它用颜色；CLI 没颜色，它用顺序和标记。
 *
 * @param refusals 拒绝清单
 * @returns 终端可直接打印的行
 */
export function formatRefusals(refusals: readonly MergeRefusal[]): string[] {
  if (refusals.length === 0) return [];

  const lines: string[] = [];

  // 按归因分组，顺序固定：**先人该动的**，再系统的，最后「不用管」。
  const order: RefusalActor[] = ['human', 'system', 'none'];
  const groups = new Map<RefusalActor, MergeRefusal[]>();
  for (const r of refusals) {
    const list = groups.get(r.actor) ?? [];
    list.push(r);
    groups.set(r.actor, list);
  }

  const heading: Record<RefusalActor, string> = {
    human: '👤 该你动手',
    system: '🔧 需要先解决',
    none: 'ℹ️ 不用管',
  };

  for (const actor of order) {
    const items = groups.get(actor);
    if (!items || items.length === 0) continue;
    lines.push('');
    lines.push(`${heading[actor]}（${items.length} 项）`);
    for (const r of items) {
      // 码**要看得见** —— 它是契约的一部分，人报障时会报码。
      lines.push(`  [${r.code}] ${r.message}`);
      if (r.sliceId) lines.push(`     切片：${r.sliceId}`);
      if (r.remedy) lines.push(`     修法：${r.remedy}`);
      if (r.files && r.files.length > 0) {
        lines.push('     涉及文件：');
        for (const f of r.files.slice(0, 10)) lines.push(`       - ${f}`);
        if (r.files.length > 10) lines.push(`       …（共 ${r.files.length} 个）`);
      }
    }
  }

  return lines;
}
