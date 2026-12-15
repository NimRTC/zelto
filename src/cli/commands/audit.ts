/**
 * audit.ts — `zelto audit` command
 *
 * Shows the audit trail for a slice, generated from the event stream.
 * Uses the existing AuditTrail class from core/audit/.
 *
 * C6: cli/ may depend on core/, but not vice versa.
 * C4: every action writes append-only events — audit reads them
 */

import { resolve } from 'node:path';
import {
  type AuditChainReport,
  type AuditExportFormat,
  collectAuditExport,
  serializeAuditExport,
} from '../../core/audit/export.js';
import { AuditTrail } from '../../core/audit/trail.js';
import { checkSliceId } from '../../core/slice/store.js';
import { checkVersionLabel, readVersionPlans } from '../../core/version/branch.js';
import { colors } from '../color.js';
import { writeOutput } from '../output.js';
import { getDefaultFormatter, OutputFormat } from '../output-formatter.js';
import { EVENTS_DIR, events, optionValueStrict, register, store, ZELTO_DIR } from './shared.js';

register('audit', async (args) => {
  // `zelto audit export ...` —— 只读导出事件流为结构化数据（slice/audit-export 切片）。
  if (args[0] === 'export') {
    return auditExport(args.slice(1));
  }

  // `zelto audit verify <slice-id> [--json]` —— 只读校验事件哈希链（ADR-100 §4）。
  // 只读：全程只调 `EventStream.verifyChain`（读文件、纯计算），不写任何文件（C1/C4）。
  if (args[0] === 'verify') {
    const sliceId = args[1];
    const isJson = args.includes('--json');
    if (!sliceId || sliceId.startsWith('--')) {
      console.error('Usage: zelto audit verify <slice-id> [--json]');
      return 1;
    }
    const verdict = await events.verifyChain(sliceId);
    if (isJson) {
      writeOutput({ slice: sliceId, ...verdict }, undefined, { json: true });
      return verdict.ok ? 0 : 1;
    }
    console.log(`Audit verify: ${sliceId}`);
    // **三态**（ADR-105），不是布尔：
    //   OK       —— 链完整
    //   BROKEN   —— 断链
    //   NO CHAIN —— 没有已上链事件可验（不判假，但也不是「验过了」）
    //
    // 为什么不能只打 OK/BROKEN：`no-chain` 与 `ok` 的布尔值都是 true，
    // 合成一个「OK」就等于宣称「证据没被动过」—— 而实际上**什么都没验**。
    // 外部读者据此判断就会踩空。
    console.log(
      `Chain: ${verdict.status === 'ok' ? 'OK' : verdict.status === 'broken' ? 'BROKEN' : 'NO CHAIN'}`,
    );
    console.log(
      `Checked: ${verdict.checked}  Unchained(老事件): ${verdict.unchained}  Head: ${verdict.head ?? '(none)'}`,
    );
    if (verdict.failures.length > 0) {
      console.log('Failures:');
      for (const f of verdict.failures) {
        console.log(
          `  #${f.index} (runSeq ${f.runSeq ?? '?'}) — ${f.reason}${f.ts ? ` @ ${f.ts}` : ''}`,
        );
      }
      // **断点时间**（ADR-149 决策五）——
      // 修好 hook 之后，历史那 10 片仍然是 `broken`
      // （ADR-100 §5「历史追补：本次不做」）。
      // 不标出时间的话，人看到还是 BROKEN 会以为没修好。
      if (verdict.earliestBreakTs) {
        console.log(`Earliest break: ${verdict.earliestBreakTs}`);
        console.log('ℹ️  这条断链是**历史遗留**（不在修复落地之前产生）——ADR-100 §5 不补历史链。');
        console.log('    修复后新写的事件不再造成断链；历史事件文件保持原样（改它就是篡改证据）。');
      }
      return 1;
    }
    if (verdict.status === 'no-chain') {
      // 明确说清「没东西可验」，而不是让人以为「验过了」。
      console.log(
        'ℹ️  该流没有已上链事件（流不存在、为空，或全是上链前的老格式事件）——无链可验，不判假。',
      );
      console.log('    ⚠️  这**不是**「证据没被动过」的结论：本次没有验到任何链。');
    }
    return 0;
  }

  const sliceId = args[0];

  if (!sliceId || sliceId === '--help' || sliceId === '-h') {
    console.log(`
${'Usage:'}
  zelto audit <slice-id> [--json]

${'Description:'}
  Show the audit trail for a slice — every state change, gate result,
  sign request, and other event recorded in the event stream.

${'Options:'}
  --json  Output in JSON format
    `);
    return 0;
  }

  const isJson = args.includes('--json');

  // Verify slice exists
  try {
    await store.read(sliceId);
  } catch {
    console.error(`Slice "${sliceId}" not found.`);
    console.error('Run "zelto slices" to list all slices.');
    return 1;
  }

  const audit = new AuditTrail(events);
  const report = await audit.forSlice(sliceId);

  if (isJson) {
    writeOutput(report, undefined, { json: true });
    return 0;
  }

  // Text output
  const text = await audit.toText(sliceId);
  console.log(text);

  // Show summary
  if (report.entries.length > 0) {
    const lastEntry = report.entries[report.entries.length - 1];
    console.log('');
    console.log(
      `  ${colors.dim('Latest:')} ${lastEntry.summary} ${colors.dim(`(${lastEntry.eventType})`)}`,
    );
  }

  return 0;
});

// ─── `audit export`（slice/audit-export：R1–R5）─────────────────────────────

const AUDIT_EXPORT_USAGE =
  'Usage: zelto audit export --slice <id> | --version <label> | --all ' +
  '[--format json|jsonl] [--since <ISO>] [--until <ISO>] [--type <event-type> ...] [--verify]';

/**
 * `zelto audit export` —— 把事件流导出为结构化数据（JSONL / JSON）。
 *
 * 只读（C4）：全程只读事件文件，不写任何状态；导出不改动、不裁剪、不重排事件。
 *
 * 三种范围（R1）互斥，至少一种必选：`--slice <id>` / `--version <label>` / `--all`。
 * 过滤（R3）：`--since` / `--until`（ISO，含端点）、`--type`（可重复，OR）。
 * 链状态（R4）：`--verify` 附带链校验三态（ok / broken / no-chain，ADR-105），
 *   断链不拒绝导出，只在输出头标注。
 * 脱敏（R5）：credential 类事件默认不导出明文载荷，只导出元数据 + 脱敏占位。
 */
async function auditExport(rest: string[]): Promise<number> {
  // ── 范围（R1）：三种互斥，至少一种 ──────────────────────────────────
  const sliceIdx = rest.indexOf('--slice');
  const versionIdx = rest.indexOf('--version');
  const hasAll = rest.includes('--all');
  const scopeCount = Number(sliceIdx >= 0) + Number(versionIdx >= 0) + Number(hasAll);
  if (scopeCount === 0) {
    console.error(
      'zelto audit export: 必须指定一种范围：--slice <id>、--version <label> 或 --all（AC-01）',
    );
    console.error(AUDIT_EXPORT_USAGE);
    return 1;
  }
  if (scopeCount > 1) {
    console.error('zelto audit export: --slice / --version / --all 互斥，只能选一种（AC-01）');
    console.error(AUDIT_EXPORT_USAGE);
    return 1;
  }

  // ── 格式（R2）：默认 jsonl ──────────────────────────────────────────
  // runCLI 派发前把顶层 `--format <值>` 剥掉并换算成全局输出格式（见 commands/index.ts）。
  // `--format json` 到不了这里 —— 从全局 formatter 状态还原它；`--format jsonl` 同理被剥，
  // 但默认就是 jsonl，无需还原。`--format` 末尾无值时也会留在这里，交给 optionValueStrict 处理。
  let format = (optionValueStrict(rest, '--format') ?? 'jsonl') as AuditExportFormat;
  if (format === 'jsonl' && getDefaultFormatter().getFormat() === OutputFormat.JSON) {
    format = 'json';
  }
  if (format !== 'jsonl' && format !== 'json') {
    console.error(`zelto audit export: 未知格式 "${format}" —— 只支持 json|jsonl`);
    console.error(AUDIT_EXPORT_USAGE);
    return 1;
  }

  // ── 过滤（R3）──────────────────────────────────────────────────────
  const since = optionValueStrict(rest, '--since');
  const until = optionValueStrict(rest, '--until');
  if (since !== undefined && Number.isNaN(Date.parse(since))) {
    console.error(`zelto audit export: --since 不是合法的 ISO 时间："${since}"`);
    return 1;
  }
  if (until !== undefined && Number.isNaN(Date.parse(until))) {
    console.error(`zelto audit export: --until 不是合法的 ISO 时间："${until}"`);
    return 1;
  }
  const types: string[] = [];
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] !== '--type') continue;
    const value = rest[i + 1];
    if (value === undefined || value.startsWith('--')) {
      console.error('zelto audit export: --type 需要一个事件类型值（可重复）');
      console.error(AUDIT_EXPORT_USAGE);
      return 1;
    }
    types.push(value);
    i += 1;
  }

  const verify = rest.includes('--verify');

  // ── 解析范围 → 切片 id 列表 ───────────────────────────────────────
  let sliceIds: string[];
  if (sliceIdx >= 0) {
    const id = optionValueStrict(rest, '--slice');
    if (!id) {
      console.error('zelto audit export: --slice 需要一个切片 id');
      console.error(AUDIT_EXPORT_USAGE);
      return 1;
    }
    const check = checkSliceId(id);
    if (!check.valid) {
      console.error(`zelto audit export: ${check.reason}`);
      return 1;
    }
    sliceIds = [id];
  } else if (versionIdx >= 0) {
    const label = optionValueStrict(rest, '--version');
    if (!label) {
      console.error('zelto audit export: --version 需要一个版本 label');
      console.error(AUDIT_EXPORT_USAGE);
      return 1;
    }
    const check = checkVersionLabel(label);
    if (!check.valid) {
      console.error(`zelto audit export: ${check.reason}`);
      return 1;
    }
    sliceIds = slicesOfVersion(label);
    if (sliceIds.length === 0) {
      console.error(`zelto audit export: 版本 "${label}" 不在任何版本计划里`);
      return 1;
    }
  } else {
    sliceIds = await listEventSliceIds();
  }

  // ── 导出（只读）＋ 可选链校验（R4）────────────────────────────────
  const records = await collectAuditExport(events, sliceIds, {
    since: since ?? null,
    until: until ?? null,
    types,
  });
  let chains: AuditChainReport[] | null = null;
  if (verify) {
    chains = [];
    for (const id of sliceIds) {
      const verdict = await events.verifyChain(id);
      chains.push({ slice: id, verdict });
    }
  }
  const serialized = serializeAuditExport(records, format, chains);
  if (serialized.length > 0) process.stdout.write(`${serialized}\n`);
  return 0;
}

/**
 * 版本 label → 切片 id 列表。
 *
 * 从 `.zelto/versions/` 的计划文件里扫：label 与 `Version.version` 精确匹配。
 */
function slicesOfVersion(label: string): string[] {
  const plans = readVersionPlans(`${ZELTO_DIR}/versions`);
  const ids: string[] = [];
  for (const plan of plans) {
    for (const version of plan.versions) {
      if (version.version !== label) continue;
      for (const s of version.slices) ids.push(s.id);
    }
  }
  return [...new Set(ids)];
}

/**
 * 全部有事件文件的切片 id（`--all`）。
 *
 * 以事件目录为准（`<cwd>/.zelto/events/<id>/events.jsonl`）——
 * 导出的对象是事件流本身（C4），不在切片登记表里的历史事件也该能导出。
 * 排序是为了确定性输出（C3）。
 */
async function listEventSliceIds(): Promise<string[]> {
  const { readdir } = await import('node:fs/promises');
  try {
    const entries = await readdir(resolve(process.cwd(), EVENTS_DIR), { withFileTypes: true });
    return entries
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}
