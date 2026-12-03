// 冻结编排（ADR-086）
//
// 为什么编排要下沉到 core：
// ADR-072 §4 / ADR-084 §1 排除 Web 侧做 freeze 的理由是
// 「CLI 侧有完整实现，Web 侧再实现一份会分叉判定」（C3 的隐患）。
//
// 但核实后发现：**判据本来就在 core 里，编排序列在 CLI 里**。
// 于是「Web 侧再实现一份」的真实成本不是「重写判据」，
// 而是「把编排序列抄第二遍」—— 那才是分叉的来源。
//
// 所以本模块把**编排序列**收进 core，让 CLI 与 Web 调同一份。
//
// 编排顺序（与 CLI 原实现严格同序 —— 顺序本身就是语义）：
//   1. 状态检查（draft / clarifying；frozen + --refreeze → REFREEZE）
//   2. 追溯物化（evaluateFreezeTrace）
//   3. 写集 × 策略预检（先问「策略放行吗」—— 病根在策略时，
//      让人去改写集是治错了地方）
//   4. D-4 规格提到的文件必须在写集里
//   5. 追溯合格判定
//   6. 写冻结哈希 + FREEZE 转换 + 事件
//
// C3: 判定确定性 —— 只读文件、纯计算 + 文件写，不调模型、不触网。
// C2: 零第三方依赖、不 import adapters/。

import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { hashContent, hashFileContent } from '../io/atomic-write.js';
import { loadPolicy } from '../policy/data-access.js';
import { PROTECTED_PATTERNS } from '../policy/engine.js';
import { resolveRepoRoot } from '../project/repo-root.js';
import { parseReferencedPaths } from '../spec/reference.js';
import { parseMentionedPaths, parseScopePaths, parseScopePathsWithDrops } from '../spec/scope.js';
import { evaluateFreezeTrace } from '../spec/trace-extract.js';
import { evaluateWriteSetCoverage } from '../spec/write-set.js';
import { evaluateWriteSetAgainstPolicy } from '../spec/write-set-policy.js';
import type { LifecycleContext, LifecycleOutcome } from './types.js';
import { fail, ok } from './types.js';

/** 冻结的选项。 */
export interface FreezeOptions {
  /**
   * 允许对已冻结的切片重新冻结。
   *
   * 为什么需要：规格冻结之后人可能还要改它 —— 最常见的是
   * **写集越界之后扩写集**（写集写在规格的「范围」章节里，改规格 = 改哈希）。
   * 没有这条路径，那个切片就永久卡住：check 报 hash mismatch，
   * freeze 又说「已经是 frozen，不能 freeze」。
   */
  refreeze?: boolean;
}

/**
 * 冻结一片切片。
 *
 * 与 CLI `zelto freeze` **同一份判定、同一份编排**（ADR-086 §1）。
 * CLI 侧改成调本函数 —— 输出保持不变。
 */
export async function freezeSlice(
  ctx: LifecycleContext,
  sliceId: string,
  options: FreezeOptions = {},
): Promise<LifecycleOutcome> {
  const { store, events, actor, via } = ctx;

  // ── 1. 状态检查 ────────────────────────────────────────────────────
  let slice = await store.read(sliceId);

  if (slice.state !== 'draft' && slice.state !== 'clarifying') {
    // 只有 frozen 能重新冻结。running / completed / abandoned 的规格
    // 变了要另走流程 —— 那些状态里可能已经有 agent 的产物了。
    const canRefreeze = options.refreeze === true && slice.state === 'frozen';
    if (!canRefreeze) {
      return fail(
        `切片 "${sliceId}" 处于 ${slice.state}，不能冻结`,
        [],
        [
          slice.state === 'frozen'
            ? '规格已改？重新冻结请用 refreeze 选项（zelto freeze <id> --refreeze）'
            : '',
        ].filter(Boolean),
      );
    }

    // 重新冻结 = 人确认了新规格。退回 draft 让 FREEZE 转换合法可用。
    //
    // 顺序要紧：`store.transit` 会重新读盘并整份覆写，
    // 所以字段修改必须在 transit **之后**再做（否则刚改的字段会被冲掉）。
    await store.transit(sliceId, 'REFREEZE', actor);

    const refreshed = await store.read(sliceId);
    refreshed.spec.frozenHash = null;
    refreshed.spec.frozenAt = null;
    // ADR-092：边界摘要一并清空 —— 重新冻结会重算
    refreshed.spec.boundaryHash = null;
    // 追溯重新物化：规格改了，需求条目也可能变了
    refreshed.trace.requirements = [];
    await store.write(refreshed);
    // 后面基于这个对象继续 —— 不换掉的话局部变量还停在旧状态（frozen），
    // FREEZE 转换会直接抛 Invalid transition。
    slice = refreshed;

    await events.append(sliceId, 'slice.state.changed', actor, {
      sliceId,
      from: 'frozen',
      to: 'draft',
      event: 'REFREEZE',
      via,
    });
  }

  // ── 2. 追溯物化 ────────────────────────────────────────────────────
  //
  // 人显式声明过的追溯优先；没声明时，从规格正文的「验收标准」物化 ——
  // 那份验收标准就是人批准的出处。
  // 物化只读规格、不改规格，也不替人写需求。
  const specPath = resolveSpecPath(ctx.repoRoot, slice.spec.path);
  let specContent = '';
  try {
    specContent = await readFile(specPath, 'utf-8');
  } catch {
    specContent = '';
  }
  const traceGate = evaluateFreezeTrace(slice, specContent);
  const materialized = traceGate.requirements.length !== slice.trace.requirements.length;
  if (materialized) {
    slice.trace.requirements = traceGate.requirements;
    await store.write(slice);
  }

  // ── 3. 写集 × 策略的预检 ───────────────────────────────────────────
  //
  // 放在 D-4 检查**之前**：D-4 问「规格提到的文件在写集里吗」，
  // 这条问「写集里的路径 policy 放行吗」。**先问后者**——
  // 写集整体被策略挡住时，D-4 报「某文件不在写集里」只是症状，
  // 病根在策略。顺序反了会让人去改写集，而真正该改的是策略。
  //
  // 冻结 = 把规格钉成「基线」。钉一个**注定跑不起来**的基线没有意义：
  // 后面每一条事件都会指向这个基线，而基线对应的活根本交不出来。
  const writesResult = await resolveEffectiveWrites(ctx, slice, options.refreeze === true);
  if (!writesResult.ok) {
    await events.append(sliceId, 'spec.checked', actor, {
      sliceId,
      issues: writesResult.issues.length,
      passed: false,
      details: writesResult.issues,
      phase: 'freeze',
      via,
    });
    return fail('写集解析失败，拒绝冻结', writesResult.issues);
  }
  const effectiveWrites = writesResult.writes;
  const priorWrites = [...slice.writes];
  const policyVerdict = evaluateWriteSetAgainstPolicyAgainstProjectPolicy(
    effectiveWrites,
    ctx.repoRoot,
  );
  if (!policyVerdict.ok) {
    await events.append(sliceId, 'spec.checked', actor, {
      sliceId,
      issues: policyVerdict.details.length,
      passed: false,
      details: policyVerdict.details,
      phase: 'freeze',
      via,
    });
    return fail('写集与策略互相矛盾，拒绝冻结', policyVerdict.details, policyVerdict.advisories);
  }

  // ── 4. D-4：规格提到的文件必须在写集里 ────────────────────────────
  //
  // 「规格说要改 + 写集不允许改」这个矛盾，在冻结时就能看出来 ——
  // 写集守卫（C9）会正确地拦住 agent，但代价是 agent 建了新文件
  // 却无法登记，链接期才炸。
  //
  // **只读引用要豁免**：规格里「对应 `docs/plan/xxx.md` §5.1」这种
  // **指路**不是「要改它」—— 那份规划文档恰恰是 agent 不该动的
  // （它是人批准的出处）。把指路当成要求修改 → 冻结被误报。
  const mentionedPaths = parseMentionedPaths(specContent);
  const referencedPaths = new Set(parseReferencedPaths(specContent));
  const requiredPaths = mentionedPaths.filter((p) => !referencedPaths.has(p));
  const coverage = evaluateWriteSetCoverage(requiredPaths, effectiveWrites, ctx.repoRoot);
  if (coverage.uncovered.length > 0) {
    // ZD-033：报错必须**给出路**，不能只说「你有问题」。
    //
    // 病灶（ADR-098 实测）：五片规格阶段共 23.93h，其中 97.8% 是
    // 「人在改规格与改写集」的往返，而 97% 的闸门失败都是同一句
    // 「规格提到「X」，但它不在写集里 —— agent 改不了它」。
    //
    // 这句话**没告诉人该怎么改**。人得自己判断：
    //   - X 是本片要改的 → 要加进写集
    //   - X 只是拿来参考的 → 要在规格里标成只读
    // 两种修法方向完全相反，人猜错了就是再等几小时被门禁打回。
    //
    // 所以每条未覆盖路径都带上**两条出路**（ADR-098 决策五：
    // 工具**不**自动改写集 —— 写集是人批准的边界，C9）。
    const details = coverage.uncovered.map((p) => {
      const exists = existsSync(resolve(ctx.repoRoot, p));
      return (
        `规格提到「${p}」，但它不在写集里 —— agent 改不了它` +
        (exists ? '' : '（该文件当前不存在，可能是本片要新建的）')
      );
    });
    const advisories = [
      `每个路径都要选一条出路（先想清楚它是「要改的」还是「只读参考的」）：`,
      `  ① 本片确实要改它 → 加进写集：` +
        `zelto set ${sliceId} --field writes --value '["${coverage.uncovered[0]}", …]'` +
        `（写集是本片**允许改动**的边界，加进来的路径 agent 就能改了）`,
      `  ② 只是拿来参考 / 仿照 → 在规格的「范围」章节写成「只读 <路径>」：` +
        `把该路径前面加上「只读」两个字（如「- 只读 \`${coverage.uncovered[0]}\` —— 参考它的实现」），` +
        `再冻结`,
      `两种改法方向相反，选错会被门禁打回 —— 判据：「这行代码本片会不会改？」会改 → ①；不会 → ②`,
    ];
    await events.append(sliceId, 'spec.checked', actor, {
      sliceId,
      issues: details.length,
      passed: false,
      details,
      advisories,
      phase: 'freeze',
      via,
    });
    return fail('规格与写集不一致，拒绝冻结', details, advisories);
  }

  // ── 5. 追溯合格判定 ───────────────────────────────────────────────
  if (traceGate.blocking.length > 0) {
    const details = traceGate.blocking.map((v) => v.message);
    await events.append(sliceId, 'spec.checked', actor, {
      sliceId,
      issues: traceGate.blocking.length,
      passed: false,
      details,
      phase: 'freeze',
      via,
    });
    return fail('追溯不合格，拒绝冻结', details);
  }

  // ── 6. 写冻结哈希 + 转换 + 事件 ───────────────────────────────────
  //
  // 物化追溯也是一次状态变更（C4）：留痕挂在同一次冻结动作的事件上 ——
  // 单独再写一条 spec.checked 会让「本片 check 过几次」这种统计失真。
  const specHash = hashSpecFile(specPath);
  slice.spec.frozenHash = specHash ?? `sha256:${Date.now()}`;
  slice.spec.frozenAt = new Date().toISOString();
  // ADR-122 决策 1：refreeze 时把从规格重推的写集写回切片文件 ——
  // 否则 boundaryHash 钉住的是「有效写集」，JSON 里留的却是旧写集，
  // 两者分叉（这正是本 ADR 要消灭的静默失效）。
  // 非 refreeze 保持原语义（有效写集只是判定输入，不落盘）。
  if (options.refreeze === true) slice.writes = effectiveWrites;
  // ADR-092 + ADR-153：边界摘要（writes + gateCommands + 验收文件内容）随冻结一起钉住。
  // frozenHash 只覆盖规格文件；边界是切片 JSON 字段 / 外部文件 —— 不钉住就能被事后偷改。
  slice.spec.boundaryHash = computeBoundaryHash(slice, ctx.repoRoot);
  await store.write(slice);

  // ADR-122 决策 3：写集边界变了就留痕（append-only）。
  // diff 为空不写，避免噪音；只追加、不改不删（C4）。
  if (options.refreeze === true) {
    const from = [...priorWrites].sort();
    const to = [...effectiveWrites].sort();
    if (JSON.stringify(from) !== JSON.stringify(to)) {
      await events.append(sliceId, 'spec.writeset.changed', actor, {
        sliceId,
        from: priorWrites,
        to: effectiveWrites,
        reason: 'refreeze',
        via,
      });
    }
  }

  await store.transit(sliceId, 'FREEZE', actor);
  await events.append(sliceId, 'spec.frozen', actor, {
    sliceId,
    frozenHash: slice.spec.frozenHash,
    boundaryHash: slice.spec.boundaryHash,
    frozenAt: slice.spec.frozenAt,
    materializedRequirements: traceGate.requirements.length,
    traceSource: materialized ? 'spec' : 'declared',
    via,
  });

  return ok('切片已冻结', {
    sliceId,
    state: 'frozen',
    frozenHash: slice.spec.frozenHash,
    boundaryHash: slice.spec.boundaryHash,
    frozenAt: slice.spec.frozenAt,
    materializedRequirements: traceGate.requirements.length,
    traceSource: materialized ? 'spec' : 'declared',
  });
}

/**
 * 求本片的**有效写集**。
 *
 * 三级来源（与 `run-support.ts` 的 `resolveWriteSet` 同口径）：
 *   1. `slice.writes`（已显式给）→ 原样
 *   2. 规格「范围」章节 → 解析
 *   3. 目录探测 → 兜底
 *
 * 为什么不算 `slice.writes` 就判「D-4 未覆盖」：
 * 写集有三级来源，切片没显式给 `--writes` 时写集要从规格里推。
 * 只看 `slice.writes` 会把「写集由规格推导出来」的正常切片误判成缺授权。
 *
 * 注意：本函数**不落盘** —— 冻结路径下写入由调用方决定
 * （CLI 的 `resolveWriteSet(persist=true)` 会写回，Web 侧走同一条）。
 */
export async function resolveEffectiveWrites(
  ctx: LifecycleContext,
  slice: { id: string; writes: string[]; spec: { path: string } },
  refreeze: boolean = false,
): Promise<{ ok: boolean; writes: string[]; issues: string[] }> {
  // ADR-122 决策 1：refreeze 以规格为真源，跳过第 1 级「已有 writes 原样返回」。
  // 否则第一次 freeze 把规格解析结果写回 slice.writes 后，后续 refreeze
  // 永远短路，规格「范围」章节再改也看不见 —— 这是 C9 授权边界的静默失真。
  if (refreeze) {
    let specContent = '';
    try {
      specContent = await readFile(resolveSpecPath(ctx.repoRoot, slice.spec.path), 'utf-8');
    } catch {
      // 规格读不出来 → 报错停下（见下方 issue）
    }
    const { paths, dropped } = parseScopePathsWithDrops(specContent);
    const issues: string[] = [];
    if (paths.length === 0) {
      issues.push(
        'refreeze 时规格「范围」章节为空：请补「范围」章节，' +
          '或显式 `zelto set <id> --field writes`（ADR-122 决策 1）',
      );
    }
    if (dropped.length > 0) {
      issues.push(
        `规格「范围」章节里这些行看起来像路径却没被收进写集，refreeze 拒绝冻结：` +
          dropped.map((d) => `\n  - ${d}`).join(''),
      );
    }
    if (issues.length > 0) return { ok: false, writes: [], issues };
    return { ok: true, writes: paths, issues: [] };
  }

  if (slice.writes.length > 0) return { ok: true, writes: slice.writes, issues: [] };

  try {
    const content = await readFile(resolveSpecPath(ctx.repoRoot, slice.spec.path), 'utf-8');
    const specWrites = parseScopePaths(content);
    if (specWrites.length > 0) return { ok: true, writes: specWrites, issues: [] };
  } catch {
    // 规格读不出来 → 往下走目录探测
  }

  return { ok: true, writes: detectDefaultWrites(ctx.repoRoot), issues: [] };
}

/**
 * 把规格路径解析成**能真的读到文件的**绝对/完整路径。
 *
 * 为什么需要这一步：切片文件里记的规格路径是**相对的**
 * （`specs/slices/<id>.md`）—— 相对谁，取决于进程的工作目录。
 *
 * - CLI 侧：cwd 就是项目根，相对路径直接能用；
 * - Web 侧：驾驶舱的 `repoRoot` 是**参数**（可能是临时目录、可能是别的仓），
 *   而进程的 cwd 未必是它 —— 于是相对路径会读到**别的项目**的规格，
 *   或者读不到。
 *
 * 症状很隐蔽：规格读不出来时 `specContent` 是空串，
 * 追溯物化拿不到任何需求 → 冻结报「追溯不合格」——
 * **人明明写了验收标准，却被告知没写。**
 *
 * 所以这里统一按 `repoRoot` 解析：绝对路径原样保留，相对路径拼到 `repoRoot` 下。
 */
export function resolveSpecPath(repoRoot: string, specPath: string): string {
  if (!specPath) return specPath;
  if (isAbsolute(specPath)) return specPath;
  return join(repoRoot, specPath);
}

/**
 * 写集 × 策略判定 —— 只认**项目自己的**策略。
 *
 * 为什么不用兜底策略阻断（ADR-042 的同一个坑）：
 * 项目没有自己的 `policy/policy.yaml` 时，兜底策略是给 TypeScript 项目用的
 * （`src/**` 下的 `.ts` 与 `tests/**` 下的 `.ts`）。拿它去判一个 C++ 项目的写集
 * 会得出「不在任何允许规则覆盖范围内」—— **一个纯误判**：
 * 那个路径在项目自己的策略里很可能被允许，只是这个项目还没写策略而已。
 *
 * 「还没写策略」和「策略不允许」是两件事。前者不该拦人。
 */
export function evaluateWriteSetAgainstPolicyAgainstProjectPolicy(
  writes: string[],
  repoRoot: string,
): { ok: boolean; details: string[]; advisories: string[] } {
  const loaded = loadPolicy(repoRoot);
  // 没有项目策略 = 没有判据 = 放行。
  // 读策略失败不该让流程卡死：判不了就说「判不了」，
  // 而不是编一个「跑不起来」的结论。
  if (!loaded) {
    return { ok: true, details: [], advisories: [] };
  }

  const result = evaluateWriteSetAgainstPolicy(writes, {
    rules: loaded.rules as never,
    protected: [...PROTECTED_PATTERNS],
  });
  return {
    ok: result.conflicts.length === 0,
    details: result.conflicts.map((c) => c.message),
    advisories: result.advisories.map((a) => a.message),
  };
}

/**
 * 规格文件的哈希 —— 冻结基线的凭据。
 *
 * 读不出来时返回 null（调用方决定怎么办），
 * **不**编一个假哈希 —— 假哈希会让「规格变了没有」这个判定永远为假。
 *
 * **格式必须与 CLI 侧 `hashSpecFile` 一致**：`sha256:<hex>`。
 *
 * 为什么强调这个：`hashContent()` **已经**带 `sha256:` 前缀了，
 * 这里再拼一次就成了 `sha256:sha256:<hex>` ——
 * 而 `zelto check` 用的是 CLI 侧那份（`sha256:<hex>`），
 * 于是**冻结时写的哈希与 check 算的哈希永远对不上**，
 * 表现为「规格刚冻结完就报 hash mismatch」。
 * 这种「同一个东西两份实现、格式悄悄不一样」的坑，
 * 是判定分叉的典型形态（C3）—— 所以这里**直接复用**同一个哈希函数。
 *
 * 相对路径按**仓库根**解析（ADR-156 决策 3）—— 规格路径在切片 JSON 里
 * 存的是相对仓库根的形式（`specs/slices/<id>.md`），
 * 若按 cwd 解析，在子目录跑 CLI 时就读不到 → 假漂移。
 */
export function hashSpecFile(specPath: string): string | null {
  try {
    return hashContent(readFileSync(resolveSpecPath(resolveRepoRoot(), specPath), 'utf-8'));
  } catch {
    return null;
  }
}

/**
 * ADR-153：验收目录内容摘要。
 *
 * 对 `acceptance.dir` 下每个普通文件算一个 `<相对路径>\0<摘要>`：
 *   - 不跟随符号链接（与 ADR-134 同口径）；
 *   - 一律算**内容哈希**，大文件用**分块读取**（ADR-156 决策 1）——
 *     不用「size + mtime」弱摘要：那是可伪造的量（`touch -r` + 等长替换
 *     可让摘要逐字不变），且 checkout/复制会改 mtime 而产生假漂移；
 *   - 目录不存储 / 为空 → 空数组（与「未设置」视为同一）。
 *
 * 结果按整项排序 —— 遍历顺序不影响最终哈希（C3 确定性）。
 */

function collectAcceptanceEntries(dir: string | null | undefined, repoRoot: string): string[] {
  const raw = (dir ?? '').trim();
  if (!raw) return [];
  const base = isAbsolute(raw) ? raw : join(repoRoot, raw);
  if (!existsSync(base)) return [];

  const found: string[] = [];
  const walk = (current: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(current);
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(current, entry);
      let stats: import('node:fs').Stats;
      try {
        stats = lstatSync(full);
      } catch {
        continue;
      }
      if (stats.isSymbolicLink()) continue;
      if (stats.isDirectory()) {
        walk(full);
      } else if (stats.isFile()) {
        const rel = relative(repoRoot, full).replace(/\\/g, '/');
        // 分块哈希算出的 sha256 与整文件哈希**逐字相同** ——
        // 所以这次改动**不会**让已有切片产生漂移，也不需要重新冻结。
        found.push(`${rel}\u0000${hashFileContent(full)}`);
      }
    }
  };
  walk(base);
  return found.sort();
}

/**
 * 门禁边界的规范化摘要（ADR-092 + ADR-153）。
 *
 * 覆盖三样东西 —— 它们都不在规格文件里，所以 `frozenHash` 管不到：
 *   - `writes`：写集（C9 运行时强制用的就是它，冻结时做过策略预检 / D-4 覆盖）；
 *   - `spec.gateCommands`：本片专属门禁命令（ADR-051）；
 *   - `acceptance.dir` 下所有文件内容（ADR-153）—— 验收标准本身也必须钉住。
 *
 * 规范化口径（必须确定性、与实现无关）：
 *   - `writes`：正斜杠归一 + 去重 + **排序**（顺序无意义）；
 *   - `gateCommands`：按**原顺序**（顺序是语义，ADR-045），每项 `<name>\0<run>`；
 *   - 空 gateCommands 与「未设置」视为同一（都 = 用项目级命令）；
 *   - 目录不存在 / 为空与「未设置」视为同一（ADR-153 决策 3）。
 *
 * `repoRoot` 用于解析相对 `acceptance.dir`（C1：状态在文件里，不绑进程 cwd）。
 *
 * 默认值是 `resolveRepoRoot()`（上溯 `.git`）而不是 `process.cwd()`
 * —— ADR-156 决策 3：cwd 可能落在仓库子目录，此时验收目录解析不到，
 * 摘要变空 → **假漂移**。「人在哪个目录敲命令」是习惯，不是契约。
 *
 * 与 `frozenHash` 同前缀（`sha256:`），避免真假哈希分叉（见 ADR-075 §2）。
 */
export function computeBoundaryHash(
  slice: {
    writes: string[];
    spec: { gateCommands?: Array<{ name: string; run: string }> };
    acceptance?: { dir?: string | null } | null;
  },
  repoRoot: string = resolveRepoRoot(),
): string {
  const writes = Array.from(new Set((slice.writes ?? []).map((w) => w.replace(/\\/g, '/')))).sort();
  const gate = (slice.spec.gateCommands ?? []).map((c) => `${c.name}\u0000${c.run}`);
  const acceptance = collectAcceptanceEntries(slice.acceptance?.dir, repoRoot);
  const payload = `${writes.join('\n')}\n--\n${gate.join('\n')}\n--\n${acceptance.join('\n')}`;
  return hashContent(payload);
}

/**
 * **旧算法**（ADR-092 原始口径）：只覆盖 `writes` + `spec.gateCommands`，
 * **不含** `acceptance.dir` 的内容摘要。
 *
 * 存在的唯一理由：让 ADR-153 的一次性迁移脚本能**分辨**两种情况 ——
 *
 *   - 「算法升级了，但内容没动过」→ 旧算法重算 == 存的哈希 → 允许迁移；
 *   - 「内容被人改过了」→ 旧算法重算 != 存的哈希 → **拒绝**迁移。
 *
 * 为什么必须在这里**具名保留**而不是在迁移脚本里现写一遍：
 * 迁移脚本是唯一能重置冻结基线的地方 —— 它一旦自己抄一份算法，
 * 抄错的方向恰恰是「误判成算法升级」→ 放行篡改。
 * 单一真源在这里，脚本只调用。
 *
 * **不要在别处用这个函数** —— 它只服务于迁移校验。
 */
export function computeBoundaryHashV1(slice: {
  writes: string[];
  spec: { gateCommands?: Array<{ name: string; run: string }> };
}): string {
  const writes = Array.from(new Set((slice.writes ?? []).map((w) => w.replace(/\\/g, '/')))).sort();
  const gate = (slice.spec.gateCommands ?? []).map((c) => `${c.name}\u0000${c.run}`);
  const payload = `${writes.join('\n')}\n--\n${gate.join('\n')}`;
  return hashContent(payload);
}

/**
 * 目录探测 —— 写集的最后一级兜底。
 *
 * 扫项目根下常见的源码目录名。**只读目录，不递归**。
 */
export function detectDefaultWrites(repoRoot: string): string[] {
  const candidates = [
    'src',
    'lib',
    'app',
    'tools',
    'scripts',
    'tests',
    'docs',
    'include',
    'assets',
    'public',
    'components',
    'pages',
  ];
  const found: string[] = [];
  try {
    const entries = readdirSync(repoRoot);
    for (const entry of entries) {
      if (candidates.includes(entry)) {
        try {
          if (statSync(join(repoRoot, entry)).isDirectory()) {
            found.push(`${entry}/**`);
          }
        } catch {
          // 某个条目 stat 失败 —— 跳过，不影响其它条目
        }
      }
      if (
        entry === 'CMakeLists.txt' ||
        entry === 'Makefile' ||
        entry === 'package.json' ||
        entry === 'Cargo.toml' ||
        entry === 'go.mod'
      ) {
        if (!found.includes(entry)) found.push(entry);
      }
    }
  } catch {
    // 目录读不出来 → 没有兜底写集
  }
  return found;
}
