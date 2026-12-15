// Slice detail command — show single slice details
// Usage: zelto slice <id> [--json]

import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, join as pathJoinAssign } from 'node:path';
import { atomicWriteText } from '../../core/io/atomic-write.js';
import { computeBoundaryHash } from '../../core/lifecycle/freeze.js';
import { resolveRepoRoot } from '../../core/project/repo-root.js';
import { type SliceDelivery, validateDelivery } from '../../core/slice/ownership.js';
import { checkSliceId } from '../../core/slice/store.js';
import { VersionStore } from '../../core/version/store.js';
import { getDefaultFormatter } from '../output-formatter.js';
import { events, hashSpecFile, register, resolveSpecDir, store } from './shared.js';
import { syncWriteSet } from './write-set-sync.js';

// ─── slice (detail) ────────────────────────────────────────────────────────

register('slice', async (args) => {
  const [subcommandOrId, ...rest] = args;
  const f = getDefaultFormatter();

  // Route subcommands
  if (subcommandOrId === 'create') {
    return handleSliceCreate(rest, f);
  }
  if (subcommandOrId === 'validate') {
    return handleSliceValidate(rest, f);
  }
  if (subcommandOrId === 'version') {
    return handleSliceVersion(rest, f);
  }
  if (subcommandOrId === 'assign') {
    return handleSliceAssign(rest, f);
  }

  // Default: show slice detail
  const id = subcommandOrId;
  if (!id || id === '--help' || id === '-h') {
    f.error('USAGE', 'Usage: zelto slice <slice-id> [--json]');
    f.out('       zelto slice create <id> [--title <title>]');
    f.out('       zelto slice validate <id>');
    f.out('       zelto slice version <id>');
    f.out(
      '       zelto slice assign <id> --plan <plan-id> --version <v> | --hotfix --fixes <ref> --reason "..." | --standalone --reason "..."',
    );
    return 1;
  }

  const isJson = args.includes('--json');

  try {
    const slice = await store.read(id);
    const evts = await events.read(id);

    if (isJson) {
      f.data({
        id: slice.id,
        title: slice.title,
        state: slice.state,
        spec: slice.spec,
        acceptance: slice.acceptance,
        baseCommit: slice.baseCommit,
        drift: slice.drift,
        trace: slice.trace,
        writes: slice.writes,
        runs: slice.runs,
        stall: slice.stall,
        createdAt: slice.createdAt,
        updatedAt: slice.updatedAt,
        eventCount: evts.length,
      });
      return 0;
    }

    const specHashOk = slice.spec.frozenHash
      ? hashSpecFile(slice.spec.path) === slice.spec.frozenHash
        ? '✅'
        : '⚠️ changed'
      : '⬜ not frozen';
    // 边界摘要（ADR-092）：冻结时写的 writes/gateCommands 摘要是否还对得上。
    // null = 未钉边界（老切片），不误报 mismatch。
    let boundaryOk = '⬜ not pinned';
    if (slice.state === 'frozen' && slice.spec.boundaryHash) {
      boundaryOk =
        computeBoundaryHash(slice, resolveRepoRoot()) === slice.spec.boundaryHash
          ? '✅'
          : '⚠️ changed';
    }

    const stateIcons: Record<string, string> = {
      draft: '📝',
      clarifying: '❓',
      frozen: '❄️',
      running: '▶️',
      completed: '✅',
      abandoned: '🗑️',
    };

    f.out(`${stateIcons[slice.state] ?? '📄'} ${slice.id}`);
    f.out(`  Title:     ${slice.title}`);
    f.out(`  State:     ${slice.state}`);
    f.out(`  Spec:      ${slice.spec.path} ${specHashOk}`);
    f.out(
      `  Boundary:  ${boundaryOk}${slice.spec.boundaryHash ? ' (writes + gateCommands + acceptance)' : ''}`,
    );
    f.out(`  Created:   ${slice.createdAt.slice(0, 10)}`);
    f.out(`  Updated:   ${slice.updatedAt.slice(0, 10)}`);
    f.out(`  Base:      ${slice.baseCommit ?? '(not set)'}`);
    f.out(`  Writes:    ${slice.writes.length > 0 ? slice.writes.join(', ') : '(none)'}`);
    f.out(`  Events:    ${evts.length}`);

    if (slice.trace.requirements.length > 0) {
      f.out(`  Reqs:      ${slice.trace.requirements.join(', ')}`);
    }
    if (slice.trace.contracts.length > 0) {
      f.out(`  Contracts: ${slice.trace.contracts.join(', ')}`);
    }
    if (slice.trace.tests.length > 0) {
      f.out(`  Tests:     ${slice.trace.tests.join(', ')}`);
    }

    if (slice.drift.detected) {
      f.out(`  Drift:     ⚠️ ${slice.drift.reason}`);
    }

    if (slice.stall.class) {
      f.out(`  Stall:     ⚠️ ${slice.stall.class} (auto-resolved: ${slice.stall.autoResolved})`);
    }

    if (slice.runs.length > 0) {
      f.out(`  Runs:      ${slice.runs.length}`);
      for (const run of slice.runs.slice(-3)) {
        f.out(
          `    - ${run.at.slice(0, 19).replace('T', ' ')}  ${run.ok ? '✔ ok' : '✘ failed'}${run.exitCode !== null ? ` (exit ${run.exitCode})` : ''}`,
        );
      }
      if (slice.runs.length > 3) f.out(`    ... (${slice.runs.length - 3} more)`);
    }

    // Show last 5 events
    if (evts.length > 0) {
      f.out(`\n  Recent events:`);
      for (const e of evts.slice(-5)) {
        f.out(`    [${e.ts?.slice(0, 19) ?? '?'}] ${e.type} (${e.actor})`);
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    f.error('READ_ERROR', `Error reading slice "${id}": ${msg}`);
    return 1;
  }
  return 0;
});

// ─── slice assign (ADR-181 ownership assignment) ──────────────────────────
async function handleSliceAssign(
  args: string[],
  f: ReturnType<typeof getDefaultFormatter>,
): Promise<number> {
  const id = args[0];
  const flag = (name: string) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  if (!id || id.startsWith('--')) {
    f.error(
      'USAGE',
      'Usage: zelto slice assign <id> --plan <plan-id> --version <v> | --hotfix --fixes <ref> --reason "..." | --standalone --reason "..."',
    );
    return 1;
  }
  const slice = await store.read(id);
  if (slice.state === 'frozen' || slice.state === 'running') {
    f.error('NEEDS_REFREEZE', `切片 "${id}" 已冻结/运行中，改归属须先 refreeze — 拒绝直接改`);
    return 1;
  }
  const planId = flag('--plan');
  if (planId) {
    const versionLabel = flag('--version');
    if (!versionLabel) {
      f.error('USAGE', '--plan requires --version <v>');
      return 1;
    }
    const vs = new VersionStore(pathJoinAssign(resolveRepoRoot(), '.zelto'));
    const plan = await vs.read(planId);
    const ver = plan.versions.find((v) => v.version === versionLabel);
    if (!ver) {
      f.error('NOT_FOUND', `计划 "${planId}" 里没有版本 "${versionLabel}"`);
      return 1;
    }
    if (!ver.slices.some((s) => s.id === id)) {
      ver.slices.push({
        id,
        module: '',
        title: slice.title,
        writes: slice.writes,
        specPath: slice.spec.path,
        state: slice.state,
      });
      await vs.save(plan);
    }
    slice.delivery = undefined;
    await store.write(slice);
    await events.append(id, 'slice.ownership_declared', 'cli', {
      sliceId: id,
      category: 'planned',
      planId,
      version: versionLabel,
      branch: ver.branch ?? `version/${versionLabel}`,
      reason: 'slice assign --plan',
    });
    f.out(`已归属计划 ${planId} / ${versionLabel}`);
    return 0;
  }
  let delivery: SliceDelivery | undefined;
  if (args.includes('--hotfix')) {
    delivery = {
      kind: 'hotfix',
      targetBranch: flag('--target') ?? 'main',
      fixesRef: flag('--fixes') ?? flag('--fixes-ref') ?? '',
      reason: flag('--reason') ?? '',
    };
    const bp: string[] = [];
    for (let i = 0; i < args.length; i++)
      if (args[i] === '--backport' && args[i + 1]) bp.push(args[i + 1]);
    if (bp.length) delivery.backportTo = bp;
  } else if (args.includes('--standalone')) {
    delivery = {
      kind: 'standalone',
      targetBranch: flag('--target') ?? 'main',
      reason: flag('--reason') ?? '',
    };
  }
  if (!delivery) {
    f.error('USAGE', 'assign 需要 --plan/--version 或 --hotfix 或 --standalone');
    return 1;
  }
  const errs = validateDelivery(delivery);
  if (errs.length) {
    f.error('INVALID', `交付声明不合法：${errs.join('；')}`);
    return 1;
  }
  slice.delivery = delivery;
  await store.write(slice);
  await events.append(id, 'slice.ownership_declared', 'cli', {
    sliceId: id,
    category: delivery.kind,
    branch: delivery.targetBranch,
    delivery,
    reason: delivery.reason,
  });
  f.out(`已声明 ${delivery.kind} -> ${delivery.targetBranch}`);
  return 0;
}

// ─── slice set (edit slice fields) ─────────────────────────────────────────

/**
 * 读一个可设置字段的当前值（ADR-082：用来判断「有没有真的改」）。
 */
function readFieldValue(slice: Awaited<ReturnType<typeof store.read>>, field: string): unknown {
  if (field === 'writes') return slice.writes;
  if (field === 'trace.requirements') return slice.trace.requirements;
  if (field === 'trace.contracts') return slice.trace.contracts;
  if (field === 'trace.tests') return slice.trace.tests;
  if (field === 'baseline') return slice.baseline;
  if (field === 'title') return slice.title;
  if (field === 'traceWaiver') return slice.traceWaiver;
  if (field === 'acceptance.dir') return slice.acceptance.dir;
  if (field === 'baseCommit') return slice.baseCommit;
  if (field === 'spec.gateCommands') return slice.spec.gateCommands;
  return undefined;
}

const SLICE_SETTABLE_FIELDS = new Set([
  'title',
  'traceWaiver',
  'writes',
  'acceptance.dir',
  'trace.requirements',
  'trace.contracts',
  'trace.tests',
  'baseCommit',
  'baseline',
  'spec.gateCommands',
]);

/**
 * 解析数组字段的 `--value`（ZD-022）。
 *
 * **两种格式都收**：
 *
 * 1. **JSON 数组** —— `["src/a/**","src/b/**"]`。首选格式：无歧义。
 * 2. **逗号分隔** —— `src/a/**,src/b/**`。历史格式，保持可用。
 *
 * 为什么必须两种都收：只支持逗号分隔时，喂 JSON 数组串会**静默**产出
 * 带方括号的垃圾条目（`[src/a/**`）—— 且**报告成功**。
 * 写集里混进这种条目，既覆盖不到任何真实路径，又让「写集写了什么」说不清。
 * 而同一条命令里的 `spec.gateCommands` 早就是 JSON 格式（ADR-051）——
 * 同一个命令的数组字段判据不一致，用户只能靠猜。
 *
 * @throws 两种格式都不匹配时抛错（**不猜** —— 猜错就是静默写坏边界）
 */
function parseArrayField(rawValue: string, field: string): string[] {
  const trimmed = rawValue.trim();

  // 以 `[` 开头 → 当 JSON 数组解析（解析失败就报错，不当逗号串兜底：
  // 兜底会把「JSON 写错了」变成「写集里多了几个奇怪条目」）
  if (trimmed.startsWith('[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw new Error(
        `${field} 的值看起来是 JSON 数组，但解析失败：` +
          `${err instanceof Error ? err.message : String(err)}\n` +
          `  数组字段收两种格式：JSON 数组（推荐，如 ["src/a/**","src/b/**"]）` +
          `或逗号分隔（src/a/**,src/b/**）。\n` +
          `  以 "[" 开头一律按 JSON 解析，解析失败**不会**退回逗号分隔 —— ` +
          `那样会把「JSON 写错了」变成「写集里多了几个奇怪条目」（同一个病）。`,
      );
    }
    if (!Array.isArray(parsed)) {
      throw new Error(`${field} 的值应该是 JSON 数组或逗号分隔的路径列表`);
    }
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item !== 'string') {
        throw new Error(`${field} 的 JSON 数组里只能有字符串，不能有 ${typeof item}`);
      }
      const t = item.trim();
      if (t) out.push(t);
    }
    return out;
  }

  // 兜底：逗号分隔（历史格式）
  return trimmed
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
}

register('set', async (args) => {
  const [id] = args;
  const f = getDefaultFormatter();

  if (!id || id === '--help' || id === '-h') {
    f.error('USAGE', 'Usage: zelto set <slice-id> --field <name> --value <val> [--json]');
    f.out('');
    f.out('Settable fields:');
    for (const field of [...SLICE_SETTABLE_FIELDS].sort()) {
      f.out(`  ${field}`);
    }
    f.out('');
    // ZD-022 剩余问题：数组字段的格式**必须**写在 help 里。
    //
    // 为什么：数组字段收两种格式（JSON 数组 / 逗号分隔），
    // 而 help 里只列字段名的话，下一个人还是会猜 ——
    // 猜错的那一次，zelto 会**静默**把写集写坏（带方括号的垃圾条目，
    // 覆盖不到任何路径，也不报错）。「不说 = 让人猜」在这里是有代价的。
    f.out(
      'Array fields (writes, trace.requirements, trace.contracts, trace.tests, spec.gateCommands)',
    );
    f.out('  accept TWO formats:');
    f.out('    JSON array     --value \'["src/a/**","src/b/**"]\'   (preferred — unambiguous)');
    f.out('    comma-separated --value "src/a/**,src/b/**"            (legacy, still supported)');
    f.out('  A value starting with "[" is parsed as JSON; if it fails to parse,');
    f.out('  zelto reports the error and leaves the field UNCHANGED');
    f.out('  (it never silently falls back to comma-splitting).');
    return 1;
  }

  const isJson = args.includes('--json');
  const fieldIdx = args.indexOf('--field');
  const valueIdx = args.indexOf('--value');

  if (fieldIdx < 0 || valueIdx < 0) {
    f.error('MISSING_ARGS', 'Both --field and --value are required');
    return 1;
  }

  const field = args[fieldIdx + 1];
  const rawValue = args[valueIdx + 1];

  // 只在「值整个缺失」时报错；**空串是合法值**。
  //
  // 有些字段需要清空（`baseCommit` 置 null、`traceWaiver` 置空）。
  // 之前用 `!rawValue` 判定，把空串和 undefined 混为一谈 ——
  // 结果是这些字段**永远清不掉**，只能手改 JSON。
  if (!field || rawValue === undefined) {
    f.error('MISSING_ARGS', 'Both --field and --value require a value');
    return 1;
  }

  if (!SLICE_SETTABLE_FIELDS.has(field)) {
    f.error('INVALID_FIELD', `Unknown field: "${field}". Use --help to list settable fields.`);
    return 1;
  }

  try {
    const slice = await store.read(id);
    const prevState = slice.state;

    // ── 冻结边界保护（ADR-092）──
    //
    // 门禁边界（写集 + 门禁命令）冻结后被钉进 spec.boundaryHash。
    //
    // 危险的是「签字之后再偷改」——签字的凭据是当时的边界。而签字后
    // 切片已是**终态**（completed / abandoned），所以真正要硬拒的是终态改边界。
    //
    // 为什么不用「frozen 下硬拒」：越界退 frozen 后**扩写集重跑**是既有的
    // 官方恢复路径（tests/acceptance/write-set-recovery）。frozen 的切片还
    // 没签字（签字即 completed），此时改边界不会造成「签字与边界脱钩」——
    // 门禁与签字都会重新基于改后的边界。所以 frozen 下允许改，但必须：
    //   1) 重算 boundaryHash（保持摘要一致，避免 check 误报）；
    //   2) 留一条显式事件（不静默）。
    const BOUNDARY_FIELDS = new Set(['writes', 'spec.gateCommands', 'acceptance.dir']);
    const isBoundaryField = BOUNDARY_FIELDS.has(field);
    if (isBoundaryField && (slice.state === 'completed' || slice.state === 'abandoned')) {
      f.error(
        'SIGNED_BOUNDARY',
        `切片 "${id}" 已 ${slice.state === 'completed' ? '签字完成' : '放弃'} —— ${field} 是冻结边界的一部分，不能再改。`,
      );
      f.out('');
      f.out('  签字之后边界已钉死（签字的凭据就是当时的边界）。要改边界请开新切片。');
      return 1;
    }
    // ADR-082：写前留一份**字段值**快照 —— 写完若目标字段没变，
    // 就不能报告成功。（不能比整个 JSON：`store.write` 会刷新 `updatedAt`，
    // 整个 JSON 永远会「变」。）
    const beforeValue = readFieldValue(slice, field);

    // Parse value: comma-separated for array fields, boolean for boolean fields
    if (
      field === 'writes' ||
      field === 'trace.requirements' ||
      field === 'trace.contracts' ||
      field === 'trace.tests'
    ) {
      // ZD-022：数组字段**两种格式都收** —— 逗号分隔 与 JSON 数组。
      //
      // 病灶：只支持逗号分隔时，用户喂 JSON 数组串
      // （`--value '["a/**","b/**"]'`）会**静默**产出带方括号的垃圾条目
      // （`[a/**`）—— 而且**报告成功**。写集里混进 `[src/modules/...`
      // 这种条目，既覆盖不到任何真实路径，又让「写集写了什么」说不清。
      //
      // 同一个文件里 `spec.gateCommands` 已经用 JSON（ADR-051）——
      // 判据不一致本身就是根因：同一个 `set` 命令的数组字段，
      // 一个吃 JSON 一个不吃，用户只能靠猜。
      //
      // 现状（逗号分隔）**保持可用**（很多脚本在用），只是多认一种格式。
      const values = parseArrayField(rawValue, field);
      if (field === 'writes') {
        // 写集路径统一成**正斜杠**并去重（ADR-051 配套）：
        // 写集路径要与策略引擎、hook 的判定对齐，那些地方都按正斜杠归一。
        // 不归一时同一个文件会出现两次（`a/b` 与 `a\b`）——
        // 重复项让「写集覆盖了什么」这件事说不清。
        const seen = new Set<string>();
        slice.writes = values
          .map((v: string) => v.replace(/\\/g, '/'))
          .filter((v: string) => {
            if (seen.has(v)) return false;
            seen.add(v);
            return true;
          });
      } else if (field === 'trace.requirements') slice.trace.requirements = values;
      else if (field === 'trace.contracts') slice.trace.contracts = values;
      else if (field === 'trace.tests') slice.trace.tests = values;
    } else if (field === 'baseline') {
      slice.baseline = rawValue === 'true' || rawValue === '1';
    } else if (field === 'title') {
      slice.title = rawValue;
    } else if (field === 'traceWaiver') {
      slice.traceWaiver = rawValue || null;
    } else if (field === 'acceptance.dir') {
      slice.acceptance.dir = rawValue;
    } else if (field === 'baseCommit') {
      slice.baseCommit = rawValue || null;
    } else if (field === 'spec.gateCommands') {
      // 格式：JSON 数组（ADR-051）。
      //
      // 为什么用 JSON 而不是 `name=run` 逗号分隔：门禁命令里**经常**有逗号
      // （`-DFOO=a,b`、多参数 cmake 调用），也经常有引号（`-G "Visual Studio 17 2022"`）。
      // 任何基于分隔符的格式都会在这里切错 —— 实测就把
      // `-G "Visual Studio 17 2022"` 切成了两半。
      //
      // JSON 是无歧义的：值是一个数组，每项 {name, run}。
      //
      // 还支持 `@<文件路径>`：值从文件读。命令行里的引号经过 shell 转义
      // 会被吃掉（Windows 上尤其明显），文件是可靠的通道。
      let raw = rawValue;
      if (raw.startsWith('@')) {
        raw = readFileSync(raw.slice(1).trim(), 'utf-8');
      }
      let parsed: Array<{ name: string; run: string }>;
      try {
        const rawJson = JSON.parse(raw);
        if (!Array.isArray(rawJson)) throw new Error('期望一个数组');
        parsed = rawJson.map((item: unknown) => {
          if (typeof item === 'string') {
            throw new Error('数组元素应为 {name, run} 对象，不是字符串');
          }
          const entry = item as { name?: unknown; run?: unknown };
          if (typeof entry.name !== 'string' || typeof entry.run !== 'string') {
            throw new Error('每个元素都要有字符串的 name 与 run');
          }
          return { name: entry.name, run: entry.run };
        });
      } catch (err) {
        throw new Error(
          `门禁命令格式应为 JSON 数组，如 [{"name":"build","run":"cmake --build build"}]：` +
            `${err instanceof Error ? err.message : String(err)}`,
        );
      }
      slice.spec.gateCommands = parsed;
    }

    await store.write(slice);

    // ADR-082：目标字段没变 = 失败 —— 不能报「✅ Updated」，也不能写成功事件。
    const afterValue = readFieldValue(slice, field);
    if (JSON.stringify(beforeValue) === JSON.stringify(afterValue)) {
      f.error('NO_CHANGE', `切片 "${id}" 的 ${field} 已经是这个值 —— 没有任何改动，未写入。`);
      return 1;
    }

    // ADR-092：改了冻结边界 → 重算 boundaryHash，并留一条显式事件（不静默）。
    // 这里只管 frozen（签字后是 completed，上面已经硬拒）。frozen 下改边界
    // 的合法场景是「越界后退回 frozen → 扩写集重跑」—— 重算摘要让 check
    // 不再把它当成漂移，事件让「边界何时动过」可追溯。
    let boundaryChanged = false;
    if (isBoundaryField && slice.state === 'frozen') {
      slice.spec.boundaryHash = computeBoundaryHash(slice, resolveRepoRoot());
      await store.write(slice);
      boundaryChanged = true;
    }

    // P0-3 + Issue 3：写集变了必须同步到正在跑的 agent 的判据 —— bundle
    //（主仓+worktree 镜像，原子重建）与生效中的预约（syncWriteSet 一并做）。
    // 只改切片文件的话，钩子还会按旧写集拒绝同一路径。同步成功后
    // bundleSynced 与 writesSynced 同为 true（同一动作完成两件事），
    // 无生效预约时 syncWriteSet 仍刷新 bundle、预约同步返回 false。
    let writesSynced = false;
    let bundleSynced = false;
    if (field === 'writes') {
      writesSynced = await syncWriteSet(id, slice).catch(() => false);
      bundleSynced = true;
    }

    await events.append(id, 'spec.drafted', 'cli', {
      sliceId: id,
      field,
      fromValue: prevState,
      action: 'slice.set',
      ...(field === 'writes' ? { writesSynced, bundleSynced } : {}),
    });

    if (boundaryChanged) {
      await events.append(id, 'spec.checked', 'cli', {
        sliceId: id,
        passed: true,
        phase: 'set-boundary',
        field,
        boundaryHash: slice.spec.boundaryHash,
      });
    }

    if (isJson) {
      f.data({ success: true, id, field, value: rawValue });
      return 0;
    }

    f.out(`zelto set ${id} — ✅ Updated ${field}`);
    f.out(`  ${field}: ${rawValue}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    f.error('SET_ERROR', `Error updating slice "${id}": ${msg}`);
    return 1;
  }
  return 0;
});

// ─── Spec template generator ──────────────────────────────────────────────

/**
 * Generate the standard slice spec markdown template.
 */
function generateSpecTemplate(id: string, title: string): string {
  return [
    `# Slice: ${id}`,
    '',
    '## 目的',
    title,
    '',
    '## 范围',
    '',
    '## 验收标准',
    '',
    '## 风险',
    '- 无',
    '',
    '## 参考',
    '',
  ].join('\n');
}

// ─── slice create ──────────────────────────────────────────────────────────

async function handleSliceCreate(
  args: string[],
  f: ReturnType<typeof getDefaultFormatter>,
): Promise<number> {
  const id = args[0];
  if (!id || id === '--help' || id === '-h') {
    f.error('USAGE', 'Usage: zelto slice create <id> [--title <title>]');
    return 1;
  }

  // id 白名单只有一份定义（core/slice/store.ts 的 `checkSliceId`）。
  const idCheck = checkSliceId(id);
  if (!idCheck.valid) {
    f.error('INVALID_ID', idCheck.reason ?? `Invalid slice ID: "${id}"`);
    return 1;
  }

  const titleIdx = args.indexOf('--title');
  const title = titleIdx >= 0 ? args[titleIdx + 1] : '';

  const specDir = resolveSpecDir();
  const specPath = join(specDir, `${id}.md`);

  if (existsSync(specPath)) {
    f.error('EXISTS', `Spec file already exists: ${specPath}`);
    return 1;
  }

  // Create spec directory if needed
  if (!existsSync(specDir)) {
    mkdirSync(specDir, { recursive: true });
  }

  const content = generateSpecTemplate(id, title);
  // ADR-082：原子写入 + 写完读回验证；失败必抛（不报告成功）。
  await atomicWriteText(specPath, content);

  f.out(`zelto slice create ${id} — ✅ Created`);
  f.out(`  File:  ${specPath}`);
  f.out(`  Title: ${title || '(edit ## 目的 to fill in)'}`);
  f.out(`  Next:  Edit ${specPath} with the spec details, then:`);
  f.out(`         zelto create ${id} --from-spec`);
  return 0;
}

// ─── slice validate ────────────────────────────────────────────────────────

const REQUIRED_SPEC_SECTIONS = ['## 目的', '## 范围', '## 验收标准', '## 风险'];

async function handleSliceValidate(
  args: string[],
  f: ReturnType<typeof getDefaultFormatter>,
): Promise<number> {
  const id = args[0];
  if (!id || id === '--help' || id === '-h') {
    f.error('USAGE', 'Usage: zelto slice validate <id>');
    f.out('       zelto slice validate --all');
    return 1;
  }

  // Validate all specs
  if (id === '--all') {
    return validateAllSpecs(f);
  }

  const specDir = resolveSpecDir();
  const specPath = join(specDir, `${id}.md`);

  if (!existsSync(specPath)) {
    f.error('NOT_FOUND', `Spec file not found: ${specPath}`);
    return 1;
  }

  const content = readFileSync(specPath, 'utf-8');
  const errors = validateSpecContent(id, content);

  if (errors.length === 0) {
    f.out(`zelto slice validate ${id} — ✅ Valid`);
    return 0;
  }

  f.error('VALIDATION_ERRORS', `zelto slice validate ${id} — ❌ ${errors.length} issue(s):`);
  for (const err of errors) {
    f.out(`  - ${err}`);
  }
  return 1;
}

/**
 * Validate a spec file's content against the standard format.
 * Returns a list of error messages (empty = valid).
 */
function validateSpecContent(id: string, content: string): string[] {
  const errors: string[] = [];

  // Check # Slice: <id> header
  if (
    !content.includes(`# Slice: ${id}`) &&
    !content.includes(`# Slice: ${id.replace(/-/g, ' ')}`)
  ) {
    errors.push(`Missing or mismatched "# Slice: ${id}" header`);
  }

  // Check required sections
  for (const section of REQUIRED_SPEC_SECTIONS) {
    if (!content.includes(section)) {
      errors.push(`Missing required section: ${section}`);
    }
  }

  // Check that 范围 has at least one bullet
  const lines = content.split('\n');
  let inScope = false;
  let hasScopeItems = false;
  for (const line of lines) {
    if (line.startsWith('## 范围')) {
      inScope = true;
      continue;
    }
    if (line.startsWith('## ')) {
      inScope = false;
      continue;
    }
    if (inScope && line.trimStart().startsWith('-')) {
      hasScopeItems = true;
    }
  }
  if (!hasScopeItems) {
    errors.push('## 范围 section has no bullet items');
  }

  // Check that 验收标准 has at least one numbered item
  let inAcceptance = false;
  let hasAcceptanceItems = false;
  for (const line of lines) {
    if (line.startsWith('## 验收标准')) {
      inAcceptance = true;
      continue;
    }
    if (line.startsWith('## ')) {
      inAcceptance = false;
      continue;
    }
    if (inAcceptance && /^\s*\d+\.\s+/.test(line)) {
      hasAcceptanceItems = true;
    }
  }
  if (!hasAcceptanceItems) {
    errors.push('## 验收标准 section has no numbered criteria');
  }

  return errors;
}

// ─── slice version ────────────────────────────────────────────────────────────

/**
 * Parse YAML frontmatter from a markdown file.
 * Returns the parsed frontmatter as a record, or null if no frontmatter exists.
 * Frontmatter must be delimited by `---` at the start of the file.
 */
function parseFrontmatter(content: string): Record<string, string> | null {
  if (!content.startsWith('---\n') && !content.startsWith('---\r\n')) return null;

  const endIdx = content.indexOf('\n---', 3);
  if (endIdx < 0) return null;

  const fmLines = content.slice(4, endIdx).split('\n');
  const result: Record<string, string> = {};

  for (const line of fmLines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const sepIdx = trimmed.indexOf(':');
    if (sepIdx < 0) continue;
    const key = trimmed.slice(0, sepIdx).trim();
    let value = trimmed.slice(sepIdx + 1).trim();
    // Strip surrounding quotes
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key) result[key] = value;
  }

  return result;
}

/**
 * Show the version of a slice from its spec file's frontmatter.
 * Usage: zelto slice version <id>
 * Output: <id> v<version>
 */
async function handleSliceVersion(
  args: string[],
  f: ReturnType<typeof getDefaultFormatter>,
): Promise<number> {
  const [id] = args;

  if (!id || id === '--help' || id === '-h') {
    f.error('USAGE', 'Usage: zelto slice version <id>');
    return 1;
  }

  const specDir = resolveSpecDir();
  const specPath = join(specDir, `${id}.md`);

  if (!existsSync(specPath)) {
    f.error('NOT_FOUND', `slice ${id} not found`);
    return 1;
  }

  const content = readFileSync(specPath, 'utf-8');
  const frontmatter = parseFrontmatter(content);

  if (!frontmatter?.version) {
    f.error('NO_VERSION', `slice ${id} has no version`);
    return 1;
  }

  f.out(`${id} v${frontmatter.version}`);
  return 0;
}

/**
 * Validate all spec files in the spec directory.
 */
async function validateAllSpecs(f: ReturnType<typeof getDefaultFormatter>): Promise<number> {
  const { readdirSync } = await import('node:fs');
  const specDir = resolveSpecDir();

  if (!existsSync(specDir)) {
    f.error('NOT_FOUND', `Spec directory not found: ${specDir}`);
    return 1;
  }

  const files = readdirSync(specDir).filter((fn) => fn.endsWith('.md'));
  if (files.length === 0) {
    f.out('No spec files found.');
    return 0;
  }

  let validCount = 0;
  let invalidCount = 0;

  for (const file of files) {
    const sliceId = file.replace(/\.md$/, '');
    const content = readFileSync(join(specDir, file), 'utf-8');
    const errors = validateSpecContent(sliceId, content);
    if (errors.length === 0) {
      f.out(`  ✅ ${sliceId}`);
      validCount++;
    } else {
      f.error('INVALID', `  ❌ ${sliceId}`);
      for (const err of errors) {
        f.out(`      - ${err}`);
      }
      invalidCount++;
    }
  }

  f.out(`\n${validCount} valid, ${invalidCount} invalid`);
  return invalidCount > 0 ? 1 : 0;
}
