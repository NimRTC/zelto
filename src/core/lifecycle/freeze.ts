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
import { isAbsolute, join, join as pathJoin, relative, resolve } from 'node:path';
import { hashContent, hashFileContent } from '../io/atomic-write.js';
import { loadPolicy } from '../policy/data-access.js';
import { PROTECTED_PATTERNS } from '../policy/engine.js';
import { resolveRepoRoot } from '../project/repo-root.js';
// ADR-181: freeze-time ownership gate (single classifier, no guessing)
import { classifySliceOwnership, ownershipFreezeBlock } from '../slice/ownership.js';
import type { SliceData } from '../slice/store.js';
import { evaluateFixtureConsistency, parseFixtureDeclarations } from '../spec/fixtures.js';
import { parseReferencedPaths } from '../spec/reference.js';
import { parseMentionedPaths, parseScopePaths, parseScopePathsWithDrops } from '../spec/scope.js';
import { evaluateFreezeTrace } from '../spec/trace-extract.js';
import { evaluateWriteSetCoverage } from '../spec/write-set.js';
import { evaluateWriteSetAgainstPolicy } from '../spec/write-set-policy.js';
import { branchOfVersion, readVersionFromSpec, readVersionPlans } from '../version/branch.js';
import { attributeSpecDrift, describeSpecDrift } from './spec-drift-attribution.js';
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

  // v3-run-preflight-guard（R4 / AC-05）：refreeze 不得静默重锚 ——
  // 在 refreeze 分支里算出规格漂移归因证据，随成功输出带给人的是
  // 「为什么哈希对不上」的事实，而不是一笔带过的重钉。
  let refreezeDrift: string[] = [];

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
    //
    // ── R4：refreeze 不得静默重锚 ────────────────────────────────────
    // 这里 `slice` 还是冻结时的对象（frozenHash / frozenAt 都还在），
    // 趁清空之前算「今天的规格 ≠ 冻结时钉的规格」的归因证据
    // （复用 gate 同一份 attributeSpecDrift / describeSpecDrift 输出，
    // 措辞与门禁同一口径）。哈希对不上才归因 —— 对得上说明规格没漂，
    // refreeze 只是在重锚边界（写集 / 门禁命令）。
    if (options.refreeze === true) {
      const specPath = slice.spec.path;
      const frozenHash = slice.spec.frozenHash;
      const frozenAt = slice.spec.frozenAt ?? null;
      if (specPath && frozenHash) {
        const currentHash = currentSpecHash(ctx.repoRoot, specPath);
        if (currentHash !== frozenHash) {
          const evidence = attributeSpecDrift(specPath, frozenAt, ctx.repoRoot);
          refreezeDrift = [`规格漂移归因（重锚前）：${describeSpecDrift(evidence)}`];
        }
      }
    }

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
  // ADR-181: ownership gate at freeze (not create). Drafts may be unassigned;
  // freezing requires confirmed plan membership or a valid delivery declaration.
  // Baseline slices are exempt (they describe current state, ADR-111).
  {
    const plans = readVersionPlans(pathJoin(ctx.repoRoot, '.zelto', 'versions'));
    let evts: import('../events/stream.js').EventEnvelope[] | null = null;
    try {
      evts = await ctx.events.read(sliceId);
    } catch {
      evts = null;
    }
    const cls = classifySliceOwnership({
      slice,
      events: evts,
      plans,
      specVersion: slice.spec.path
        ? readVersionFromSpec(resolveSpecPath(ctx.repoRoot, slice.spec.path))
        : null,
      branchOfVersionFn: branchOfVersion,
    });
    // Governance opt-in: only enforce when project uses version plans. No-plan projects keep legacy freeze behavior (ADR-181 compat).
    const block = plans.length > 0 ? ownershipFreezeBlock(cls) : null;
    if (block) {
      await events.append(sliceId, 'spec.checked', actor, {
        sliceId,
        issues: 1,
        passed: false,
        details: [block],
        phase: 'freeze',
        ownership: {
          category: cls.category,
          reason: cls.reason,
          planId: cls.planId,
          version: cls.version,
        },
        via,
      });
      return fail(
        '切片归属未声明，拒绝冻结',
        [block],
        [
          `zelto slice assign ${sliceId} --plan <plan-id> --version <v>`,
          `zelto slice assign ${sliceId} --hotfix --fixes <ref> --reason "..."`,
          `zelto slice assign ${sliceId} --standalone --reason "..."`,
        ],
      );
    }
    (slice as unknown as Record<string, unknown>).__ownership = cls;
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

  // ── 3b. ADR-171：夹具声明 × 写集一致性 ────────────────────────────
  // 可写夹具必须在写集内，落保护域拒绝冻结（C5）。放在 D-4 之前：
  // D-4 只看「提到的路径」，这里看结构化声明的「可写」意图，两者互补。
  const fixtureDeclarations = parseFixtureDeclarations(specContent);
  const fixtureGate = evaluateFixtureConsistency(
    fixtureDeclarations,
    effectiveWrites,
    ctx.repoRoot,
  );
  if (!fixtureGate.ok) {
    await events.append(sliceId, 'spec.checked', actor, {
      sliceId,
      issues: fixtureGate.issues.length,
      passed: false,
      details: fixtureGate.issues,
      phase: 'freeze',
      via,
    });
    return fail('夹具声明与写集不一致，拒绝冻结', fixtureGate.issues, [
      '可写夹具加进写集，或改标只读（两种改法方向相反，先想清楚本片会不会改它）',
      '落保护域的夹具不可授权（C5）—— 请去掉该声明',
    ]);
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
  // ADR-171：结构化声明为只读的夹具不算「规格要求修改」——与可写夹具的
  // 一致性校验互补，避免只读夹具路径被 D-4 当成未授权修改误报。
  for (const f of fixtureDeclarations) {
    if (!f.writable) referencedPaths.add(f.path);
  }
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

  // ADR-162 决策 1：**规格文件读不到就不许冻结**（fail closed）。
  //
  // 原来这里写的是 `specHash ?? \`sha256:${Date.now()}\`` ——
  // 规格文件**不存在或读不出来**时，存一个**永远对不上的假哈希**。
  //
  // 那个假哈希的坏处不是「算错了」，是**判定静默失效**：
  //   - `drift` 拿今天的真哈希和它比 → 必不等 → 报 `spec.hash_mismatch`，
  //     但归因成「规格被改过」，而真相是「规格**从来没被钉住**」；
  //   - 人看到「规格被改过」就去查谁改了规格 —— 查不到，因为没人改过；
  //   - `hashSpecFile` 返回 `null` 是**常态**（规格文件还没写、路径写错）。
  //
  // 追溯链的基线必须是**真的**。钉不住就**当场拒绝**，让人去把规格放好 ——
  // 而不是留一个「看起来钉住了」的假锚点。
  if (!specHash) {
    const details = [
      `规格文件读不到：${specPath}`,
      '冻结哈希必须是**真的**哈希 —— 钉不住就不能冻结。',
    ];
    await events.append(sliceId, 'spec.checked', actor, {
      sliceId,
      issues: 1,
      passed: false,
      details,
      phase: 'freeze',
      via,
    });
    return fail('规格文件读不到，拒绝冻结', details, [
      `确认规格文件在：${specPath}`,
      '规格路径按**仓库根**解析（不是 cwd）—— 在子目录里跑 CLI 时别用相对路径。',
    ]);
  }

  slice.spec.frozenHash = specHash;
  slice.spec.frozenAt = new Date().toISOString();
  // ADR-122 决策 1：refreeze 时把从规格重推的写集写回切片文件 ——
  // 否则 boundaryHash 钉住的是「有效写集」，JSON 里留的却是旧写集，
  // 两者分叉（这正是本 ADR 要消灭的静默失效）。
  // 非 refreeze 保持原语义（有效写集只是判定输入，不落盘）。
  if (options.refreeze === true) slice.writes = effectiveWrites;
  // ADR-092：边界摘要（writes + gateCommands）随冻结一起钉住。
  // frozenHash 只覆盖规格文件；边界是切片 JSON 字段 / 外部文件 —— 不钉住就能被事后偷改。
  slice.spec.boundaryHash = computeBoundaryHash(slice, ctx.repoRoot);
  // ADR-159：验收目录的内容摘要**单独**物化。
  //
  // 为什么不在 boundaryHash 里（ADR-153 那样做）：冻结时验收目录通常是
  // **空的**（验收套件是 agent 在 run 阶段的隔离工作树里写的，
  // 合并进主库之后才出现在这里）。把「冻结时为空」和「校验时有内容」
  // 的同一个目录算进同一个字段 —— 摘要必然不同，每一片都报漂移。
  //
  // 单独物化后，两个摘要的**基准点与计算点对齐**了：都是「冻结时物化、
  // 今天重算」。验收套件在冻结**之后**落地导致的差异，由**重锚**
  // （REANCHOR）由人确认后消解 —— 不自动重锚，因为验收套件是
  // **人批准的验收标准**，自动重锚 = 事后放宽断言不留痕。
  slice.spec.acceptanceDigest = computeAcceptanceDigest(slice, ctx.repoRoot);
  slice.spec.acceptanceDigestAt = slice.spec.frozenAt;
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
    ownership: (slice as unknown as Record<string, unknown>).__ownership ?? undefined,
    frozenHash: slice.spec.frozenHash,
    boundaryHash: slice.spec.boundaryHash,
    frozenAt: slice.spec.frozenAt,
    materializedRequirements: traceGate.requirements.length,
    traceSource: materialized ? 'spec' : 'declared',
    via,
  });

  return ok(
    '切片已冻结',
    {
      sliceId,
      state: 'frozen',
      frozenHash: slice.spec.frozenHash,
      boundaryHash: slice.spec.boundaryHash,
      frozenAt: slice.spec.frozenAt,
      materializedRequirements: traceGate.requirements.length,
      traceSource: materialized ? 'spec' : 'declared',
    },
    // R4（AC-05）：refreeze 的输出带规格漂移归因证据 —— 不是静默重锚。
    refreezeDrift,
  );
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
 * 当前规格文件的哈希 —— 按 `repoRoot` 解析（C1：不绑进程 cwd）。
 *
 * 与 `hashSpecFile` 同一哈希函数（`hashContent`），但**不**用
 * `resolveRepoRoot()` 兜底 —— refreeze 归因场景下 repoRoot 由调用方显式给出
 * （测试用临时目录），上溯 cwd 会读错文件。
 */
function currentSpecHash(repoRoot: string, specPath: string): string | null {
  try {
    return hashContent(readFileSync(resolveSpecPath(repoRoot, specPath), 'utf-8'));
  } catch {
    return null;
  }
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
  const baseStats = lstatSync(base);
  if (baseStats.isSymbolicLink()) return [];
  if (baseStats.isFile()) {
    const rel = relative(repoRoot, base).replace(/\\/g, '/');
    return [`${rel}\u0000${hashFileContent(base)}`];
  }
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
 * 验收目录的内容摘要（ADR-159）。
 *
 * ## 为什么它必须与 `boundaryHash` 分开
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
 * 于是摘要必然不同 —— 每一片都报漂移，而 10/12 片的漂移是**结构性**的
 * （与「空验收列表」算出的摘要**逐字相同**）。
 *
 * 真漂移（验收套件在冻结后被改过）淹没在假漂移里 —— 恰好让 ADR-153
 * 想挡的那件事更难被发现。
 *
 * ## 这个函数解决什么
 *
 * 它算的是**验收目录自己的摘要**，与 `boundaryHash`（写集 + 门禁命令）
 * **分开物化**。校验时的判据变成两个摘要**各自**比对：
 *
 * ```
 * 漂移 = (今天的 acceptanceDigest ≠ 冻结时物化的 acceptanceDigest)
 *      或 (今天的 boundaryHash  ≠ 冻结时物化的 boundaryHash)
 * ```
 *
 * 两者都是「冻结时物化、今天重算」—— **基准点与计算点对齐了**。
 *
 * ## 仍然会漂移的那一半
 *
 * 如果 `freeze` 时目录是空的，物化的摘要就是「空摘要」，
 * 而校验时目录有内容 → **仍然报漂移**。
 *
 * 这一半由**重锚**（`REANCHOR`）解决：验收套件落地后，人确认一次
 * 「这份验收套件就是我要的验收标准」，然后重新锚定摘要。
 *
 * **为什么不自动重锚**：验收套件是**人批准的验收标准**，
 * 自动重锚 = ADR-153 §1 要挡的那件事（事后放宽断言不留痕）。
 *
 * 返回 `null` 表示「验收目录没设置 / 不存在」——
 * 与「目录存在但为空」**区分开**（ADR-153 决策 3 的同款问题，
 * 但这次要能区分「冻结时就没有验收目录」与「冻结时目录是空的」）。
 */
export function computeAcceptanceDigest(
  slice: { acceptance?: { dir?: string | null } | null },
  repoRoot: string = resolveRepoRoot(),
): string | null {
  const raw = (slice.acceptance?.dir ?? '').trim();
  if (!raw) return null;
  const base = isAbsolute(raw) ? raw : join(repoRoot, raw);
  if (!existsSync(base)) return null;
  const entries = collectAcceptanceEntries(raw, repoRoot);
  // 目录存在但没有普通文件 → 空摘要（**不是** null）
  return hashContent(entries.join('\n'));
}

/**
 * 门禁边界的规范化摘要（ADR-092）。
 *
 * ## ADR-159：口径回到 ADR-092
 *
 * 覆盖两样东西 —— 它们都不在规格文件里，所以 `frozenHash` 管不到：
 *   - `writes`：写集（C9 运行时强制用的就是它，冻结时做过策略预检 / D-4 覆盖）；
 *   - `spec.gateCommands`：本片专属门禁命令（ADR-051）。
 *
 * **验收目录的内容摘要不在这里** —— 它由 `computeAcceptanceDigest`
 * 单独物化到 `spec.acceptanceDigest`。理由见该函数的注释：
 * 把「冻结时为空、校验时有内容」的目录算进这个字段，
 * 必然让每一片都报漂移。
 *
 * 规范化口径（必须确定性、与实现无关）：
 *   - `writes`：正斜杠归一 + 去重 + **排序**（顺序无意义）；
 *   - `gateCommands`：按**原顺序**（顺序是语义，ADR-045），每项 `<name>\0<run>`；
 *   - 空 gateCommands 与「未设置」视为同一（都 = 用项目级命令）。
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
  // ADR-159：验收目录从这个摘要里搬走了，这个参数**现在用不上**。
  //
  // 保留它（而不是删掉）是为了不破坏 20+ 处调用点的签名 ——
  // 其中不少是 `computeBoundaryHash(slice, repoRoot)` 这种传参写法。
  // 加下划线前缀是 biome 对「有意保留的未用参数」的约定。
  _repoRoot: string = resolveRepoRoot(),
): string {
  const writes = Array.from(new Set((slice.writes ?? []).map((w) => w.replace(/\\/g, '/')))).sort();
  const gate = (slice.spec.gateCommands ?? []).map((c) => `${c.name}\u0000${c.run}`);
  // ADR-159：验收目录**不在**这个摘要里 —— 它由 `computeAcceptanceDigest`
  // 单独物化。理由见该函数的注释（冻结时目录为空、校验时有内容，
  // 算在一起必然让每一片都报漂移）。
  const payload = `${writes.join('\n')}\n--\n${gate.join('\n')}`;
  return hashContent(payload);
}

/**
 * **ADR-153 算法**（冻结边界含验收目录内容摘要）。
 *
 * 存在的唯一理由：让 ADR-159 的一次性迁移脚本能**分辨**两种情况 ——
 *
 *   - 「生命周期错位，验收内容没被动过」→ 用**空**验收列表按本算法重算
 *     == 存的哈希 → 允许迁移；
 *   - 「验收内容被人改过了」→ 不等 → **拒绝**迁移。
 *
 * 为什么必须在这里**具名保留**而不是在迁移脚本里现写一遍：
 * 迁移脚本是唯一能重置冻结基线的地方 —— 它一旦自己抄一份算法，
 * 抄错的方向恰恰是「误判成算法升级」→ 放行篡改。
 * 单一真源在这里，脚本只调用。
 *
 * **不要在别处用这个函数** —— 它只服务于迁移校验。
 */
export function computeBoundaryHashV2(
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

// ═══ 重锚（ADR-159）══════════════════════════════════════════════════════
//
// ## 为什么要有这个动作
//
// ADR-153 把验收目录的内容摘要算进了 `boundaryHash`。但 `boundaryHash` 是
// **冻结时物化、校验时重算**的字段 —— 两个时刻读的是**同一个目录路径**，
// 而那个路径的内容在这两个时刻**不一样**：
//
// | 时刻 | `acceptance.dir` 的状态 |
// |---|---|
// | `freeze` | **不存在或为空**（验收套件还在 agent 的隔离工作树里） |
// | `gate` / `drift` | **存在且有内容**（合并进主库了） |
//
// 算在一起 → 摘要必然不同 → **每一片都报漂移**。实测（nimrtc）：
// 12 片带 `boundaryHash` 的切片里 10 片的漂移是**结构性**的
// （与「空验收列表」算出的摘要**逐字相同**）。
//
// 真漂移（验收套件在冻结后被人改过）淹没在假漂移里 ——
// 恰好让 ADR-153 想挡的那件事更难被发现。
//
// ## 这个动作做什么
//
// 验收套件在 `run` 阶段落地、**进主库之后**，人确认一次
// 「这份验收套件就是我要的验收标准」，然后**重新锚定验收摘要**。
//
// ## 它**只**动一件事
//
// 只改 `spec.acceptanceDigest` —— 规格、写集、门禁命令、`boundaryHash`
// **一个字都不动**。
//
// 与 `REFREEZE` 的区别（为什么是两个动作，不是一个）：
// `REFREEZE` 重新锚定的是**规格与写集**，要重过门禁①；
// 重锚只重锚**验收摘要**。混在一起会让「这次到底重锚了什么」不可审计。
//
// ## 它**不是**什么
//
// - **不是**「验收套件被改过」的追认 —— 那是 `sign --revise` 的活；
// - **不是**自动的 —— 自动重锚 = 事后放宽断言不留痕（ADR-153 §1 要挡的）；
// - **不是**橡皮图章 —— 重锚**之后**再改验收内容，仍会报漂移
//   （摘要被重锚到那一刻的内容，不是「以后都不管」）。

/** 重锚的选项。 */
export interface ReanchorOptions {
  /**
   * 人给的重锚理由 —— **必填**（ADR-159 决策 6 / §7.3）。
   *
   * 为什么**必填**（而不是「可选、给了就记」）：
   * 重锚会让「验收摘要变了」这件事**消失** —— 事后审计只能知道
   * 「有人重锚过」，不知道「凭什么重锚」。
   *
   * 理由进事件流（append-only，C4），审计才答得出
   * 「当时凭什么认为这份验收套件是对的」。
   *
   * 口径与 ADR-146 决策四、ADR-018 同形：
   * **人做的决定必须留下人给的理由**。
   *
   * ⚠️ **实现与 ADR 曾经不一致** —— 原实现用 `options.reason ?? ''`，
   * 空理由照样重锚成功，事件里 `reason: null`。
   * 那等于「必填」只写在文档里，闸门是敞开的：
   * 人可以在不留任何理由的情况下重锚 —— 而重锚正是
   * 「事后放宽断言不留痕」那个后门（ADR-153 §1 要挡的那件事）。
   */
  reason: string;
}

/**
 * 重锚一片切片的验收摘要。
 *
 * `frozen` / `running` / `completed` 都能重锚：
 * - `draft` / `clarifying`：还没冻结过，没有摘要可重锚 —— 走 `freeze`；
 * - `abandoned`：终态，人明确放弃了 —— 重锚等于推翻那个决定。
 *
 * ## 为什么 `completed` 也能重锚（ADR-159 决策 9）
 *
 * 验收套件是 agent 在 `run` 阶段的隔离工作树里写的 —— 冻结时它**不在**主库里。
 * 于是「冻结时物化的摘要」与「今天重算的摘要」必然不同（ADR-159 §1.2）。
 *
 * 而验收套件落地、并进主库、跑过门禁②、交付签字，**整条链都在冻结之后** ——
 * 也就是说「片已 completed，但验收套件刚落地」是 ADR-153 之后的**常态**，
 * 不是边缘形态。若 `completed` 不能重锚，人就**无处安放**「我确认过这份验收套件」
 * 这个动作 —— 只能改完验收套件，眼睁睁看着片报漂移。
 *
 * 语义与 `frozen`/`running` **完全一致**：只改验收摘要，
 * 规格、写集、门禁命令、交付物、**切片状态**一个字都不动。
 * 特别地：不撤销签字、不作废批准 —— 重锚不是退回。
 */
export async function reanchorSlice(
  ctx: LifecycleContext,
  sliceId: string,
  options: ReanchorOptions,
): Promise<LifecycleOutcome> {
  const { store, events, actor, via } = ctx;
  const reason = (options.reason ?? '').trim();

  // ── 理由必填（ADR-159 决策 6 / §7.3）────────────────────────────
  //
  // 为什么这道闸门必须在**最前面**：
  // 重锚会让「验收摘要变了」这件事**消失** —— 事后审计只能知道
  // 「有人重锚过」，不知道「凭什么重锚」。
  //
  // 少了理由，事件流里就只剩一条没有来由的「重锚」——
  // 而重锚正是「事后放宽断言不留痕」那个后门
  // （ADR-153 §1 要挡的那件事）。
  //
  // 放在最前面而不是最后面：没有理由时**什么都不该发生** ——
  // 不改摘要、不重算边界、不写事件。
  if (!reason) {
    return fail('重锚必须给理由', [
      '`--reason "<为什么现在重锚这一片>"` —— 理由进事件流，事后审计要能知道「凭什么重锚」。',
      '重锚 = 人确认「这份验收套件就是我要的验收标准」。没有理由 = 没人确认过。',
    ]);
  }

  // ── 切片存在吗 ──────────────────────────────────────────────────
  let slice: SliceData;
  try {
    slice = await store.read(sliceId);
  } catch {
    return fail(`切片 "${sliceId}" 不存在`, ['zelto slices --json 看看有哪些切片。']);
  }

  // ── 状态允许重锚吗 ──────────────────────────────────────────────
  //
  // `completed` **允许**重锚（ADR-159 决策 9）：验收套件在冻结**之后**落地，
  // 而「落地 → 进主库 → 跑门禁② → 交付签字」整条链都在冻结之后 ——
  // 也就是说「片已完成、但验收套件刚落地」是**常态**，不是边缘形态。
  //
  // 不放行 `abandoned`：终态，人明确放弃了它，重锚等于推翻那个决定。
  if (slice.state !== 'frozen' && slice.state !== 'running' && slice.state !== 'completed') {
    return fail(
      `切片 "${sliceId}" 处于 ${slice.state}，不能重锚`,
      [
        slice.state === 'abandoned'
          ? '它已被放弃 —— 重锚等于推翻那个决定，请开新切片。'
          : slice.state === 'draft' || slice.state === 'clarifying'
            ? '它还没冻结过 —— 直接 `zelto freeze <id>` 即可。'
            : '',
      ].filter(Boolean),
    );
  }

  // ── 验收目录在吗 ────────────────────────────────────────────────
  //
  // 目录**不存在或没有普通文件** → 拒绝：锚一个「空摘要」等于抹掉验收标准。
  const acceptDir = (slice.acceptance?.dir ?? '').trim();
  if (!acceptDir) {
    return fail(`切片 "${sliceId}" 没有验收目录，没有可重锚的验收摘要`, [
      '本片没有 `acceptance.dir` —— 验收标准不在文件里，重锚无意义。',
    ]);
  }
  if (!acceptanceTargetHasFiles(acceptDir, ctx.repoRoot)) {
    return fail(`切片 "${sliceId}" 的验收目录 "${acceptDir}" 不存在或没有文件，不能重锚`, [
      '验收目录必须**存在且有文件**才能重锚 —— 锚一个空摘要等于抹掉验收标准。',
      '如果验收套件还没写出来，先写它；写完再重锚。',
    ]);
  }

  // ── 摘要 ────────────────────────────────────────────────────────
  //
  // 只重锚 `acceptanceDigest` —— 其它东西一个字都不动。
  const previous = slice.spec.acceptanceDigest ?? null;
  const current = computeAcceptanceDigest(slice, ctx.repoRoot);

  // ── 真的变了吗 ──────────────────────────────────────────────────
  //
  // 没变就不写 —— 事件流是 append-only，噪音事件不可逆。
  if (previous === current) {
    return ok(`切片 "${sliceId}" 的验收摘要已经是当前内容，无需重锚`, {
      sliceId,
      state: slice.state,
      acceptanceDigest: current,
      reanchored: false,
    });
  }

  // ── 状态迁移 ────────────────────────────────────────────────────
  //
  // `REANCHOR` 转换（`core/slice/state.ts`）：
  //   - `frozen`/`running` → `frozen`：验收套件落地了，规格已经定了，
  //     这一片应当回到「等人跑门禁」的状态，而不是继续停在 running。
  //   - `completed` → `completed`：**状态不变** —— 片已交付，重锚只承认
  //     「人确认过这份验收套件」，**不**改交付状态、**不**撤销签字。
  //
  // completed 这一支**不走** `store.transit` ——
  // transit 会写一条 `slice.state.changed` 事件，而状态**根本没变**。
  // 「状态没变却记了一条状态变更」= 事件流说假话（C4）：
  // 事后审计会看到「completed → completed」这种无意义的状态变更记录。
  const previousState = slice.state;
  const stateUnchanged = slice.state === 'completed';
  // 边界摘要的旧值 —— 记进事件，审计才看得见「边界摘要也变了」（ADR-159 决策 7）。
  const previousBoundaryHash = slice.spec.boundaryHash ?? null;

  if (!stateUnchanged) {
    await store.transit(sliceId, 'REANCHOR', actor);
  }

  // 字段修改必须在 transit **之后**（`store.transit` 会重新读盘并整份覆写）。
  const refreshed = await store.read(sliceId);
  refreshed.spec.acceptanceDigest = current;
  refreshed.spec.acceptanceDigestAt = new Date().toISOString();
  // ADR-159 决策 7：重锚时**一并重算** `boundaryHash`。
  //
  // 为什么必须重算：旧片（ADR-153 时代冻结的）存的是**含验收目录**的边界摘要，
  // 而 `computeBoundaryHash` 现在是 ADR-092 口径（不含验收目录）——
  // 两者**永远不等**。不重算的话，验收摘要漂移消除了，边界漂移却还在 ——
  // 「重锚完了还是红的」等于没解决（ADR-159 决策 7 的原话）。
  //
  // 注意这**只重算摘要，不改写集、不改门禁命令** ——
  // 写集与门禁命令一个字都不动，所以这个摘要的语义仍然是「钉住当前边界」。
  refreshed.spec.boundaryHash = computeBoundaryHash(refreshed, ctx.repoRoot);
  await store.write(refreshed);

  // ── 事件 ────────────────────────────────────────────────────────
  //
  // 事件类型 `acceptance.reanchored`。必须带 `previous` / `current` ——
  // 审计要能回答「重锚前后的摘要各是什么」（C4）。
  await events.append(sliceId, 'acceptance.reanchored', actor, {
    sliceId,
    previousState,
    previous,
    current,
    // ADR-159 决策 7：重锚同时重算了边界摘要 —— 审计要能看出这一点，
    // 否则「边界摘要怎么变了」在事件流里是个**空白**。
    previousBoundaryHash: previousBoundaryHash ?? null,
    boundaryHash: refreshed.spec.boundaryHash ?? null,
    acceptanceDir: acceptDir,
    reason: reason || null,
    via,
  });

  // 状态迁移事件 —— 与常规流程一样留痕（C4）。
  //
  // **completed 态不写这条**：状态没变，写了就是谎报状态变更。
  // 「重锚了验收摘要」这件事本身已由 `acceptance.reanchored` 完整留痕 ——
  // 审计要能从事件流看出「这片重锚过、状态没动」。
  if (!stateUnchanged) {
    await events.append(sliceId, 'slice.state.changed', actor, {
      sliceId,
      from: previousState,
      to: 'frozen',
      event: 'REANCHOR',
      via,
    });
  }

  return ok(
    `切片 "${sliceId}" 已重锚验收摘要（${previousState} → ${stateUnchanged ? previousState : 'frozen'}）`,
    {
      sliceId,
      previousState,
      state: stateUnchanged ? previousState : 'frozen',
      previous,
      acceptanceDigest: current,
      acceptanceDigestAt: refreshed.spec.acceptanceDigestAt,
      boundaryHash: refreshed.spec.boundaryHash ?? null,
      reanchored: true,
    },
    [
      '重锚记的是「人确认过这份验收套件，重新锚定摘要」—— 它**不代表**验收通过。',
      '重锚之后**再改**验收内容，仍会报漂移 —— 它不是橡皮图章。',
    ],
  );
}

/**
 * 验收目录在吗，且**有普通文件**吗。
 *
 * 为什么不用「目录存在」就放行：目录存在但**空**的时候，锚上去的是
 * 「空摘要」—— 那等于说「本片的验收标准就是没有标准」。
 *
 * 符号链接不跟随（与 ADR-134 同口径）。
 */
function acceptanceTargetHasFiles(dir: string, repoRoot: string): boolean {
  const base = isAbsolute(dir) ? dir : join(repoRoot, dir);
  if (!existsSync(base)) return false;
  try {
    const stats = lstatSync(base);
    if (stats.isSymbolicLink()) return false;
    if (stats.isFile()) return true;
    if (!stats.isDirectory()) return false;
  } catch {
    return false;
  }
  let found = false;
  const walk = (current: string): void => {
    if (found) return;
    let entries: string[];
    try {
      entries = readdirSync(current);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (found) return;
      const full = join(current, entry);
      let stats: import('node:fs').Stats;
      try {
        stats = lstatSync(full);
      } catch {
        continue;
      }
      if (stats.isSymbolicLink()) continue;
      if (stats.isDirectory()) walk(full);
      else if (stats.isFile()) {
        found = true;
        return;
      }
    }
  };
  walk(base);
  return found;
}
