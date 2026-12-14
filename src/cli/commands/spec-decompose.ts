// `zelto spec-decompose` —— 规格自动分解草稿（slice: v2-spec-decompose）
//
// 借助 `src/llm/**` 把大型规格自动拆成可执行的切片草稿，遵守 C7：
// 产物永远是**草稿**（status: 'draft'），必须经人 `confirm` 后才可进入版本计划；
// 草稿生成 / 确认 / 作废 全部写审计事件（复用既有 `draft.*` 事件类型）。
//
// 子命令：
//   - `zelto spec-decompose draft <specPath>`  —— 生成分解草稿（无 LLM 时确定性降级）
//   - `zelto spec-decompose list [--json]`      —— 列出草稿
//   - `zelto spec-decompose show <draftId>`     —— 查看草稿详情
//   - `zelto spec-decompose confirm <draftId>`  —— 人工确认草稿（C7 的门）
//   - `zelto spec-decompose discard <draftId>`  —— 作废草稿
//
// 命令在 index.ts 之外注册（同 mcp.ts / notify.ts 先例）：index.ts / catalog.ts
// 不在本片写集内，改不动命令导入清单 —— 本文件自带 register() 副作用，
// 一旦后续切片把它接进命令导入链，`zelto spec-decompose` 即生效。

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  confirmDecompositionDraft,
  createDecompositionDraft,
  discardDecompositionDraft,
} from '../../core/decompose/engine.js';
import { DecomposeDraftStore } from '../../core/decompose/store.js';
import { EventStream } from '../../core/events/stream.js';
import type { LlmAdapter } from '../../core/ports/llm.js';
import { generateDecomposition } from '../../llm/generators/decompose.js';
import { createLlmFromConfig, EVENTS_DIR, optionValue, register, ZELTO_DIR } from './shared.js';

/** 可注入的运行上下文 —— 验收测试用它把根目录与 LLM 指到临时环境。 */
export interface SpecDecomposeContext {
  /** 项目根（默认 process.cwd()） */
  cwd?: string;
  /** 分解草稿存储（缺省按 cwd 构造） */
  store?: DecomposeDraftStore;
  /** 事件流（缺省按 cwd 构造） */
  events?: EventStream;
  /** LLM 适配器（缺省从配置解析；传 null 强制确定性降级） */
  llm?: LlmAdapter | null;
}

function printUsage(): void {
  console.error('Usage: zelto spec-decompose <draft|list|show|confirm|discard> …');
  console.error('');
  console.error('  draft <specPath>       Generate a decomposition draft for a spec file');
  console.error('  list [--json]          List decomposition drafts');
  console.error('  show <draftId>         Show a decomposition draft');
  console.error('  confirm <draftId>      Confirm a draft (human gate, C7)');
  console.error('  discard <draftId>      Discard a draft');
}

/**
 * spec-decompose 命令主体。
 *
 * 导出（而非只 register）是为了让验收测试能在**进程内**以指定 cwd 直调，
 * 绕开「本片无法把命令接进 CLI 导入链」的写集限制。
 */
export async function specDecomposeCli(
  args: string[],
  ctx: SpecDecomposeContext = {},
): Promise<number> {
  const cwd = ctx.cwd ?? process.cwd();
  const store = ctx.store ?? new DecomposeDraftStore(join(cwd, ZELTO_DIR));
  const events = ctx.events ?? new EventStream(join(cwd, EVENTS_DIR));

  const [sub, ...rest] = args;

  if (!sub || sub === '--help' || sub === '-h') {
    printUsage();
    return sub === '--help' || sub === '-h' ? 0 : 1;
  }

  if (sub === 'draft') return handleDraft(rest, ctx, cwd, store, events);
  if (sub === 'list') return handleList(rest, store);
  if (sub === 'show') return handleShow(rest, store);
  if (sub === 'confirm') return handleConfirm(rest, store, events);
  if (sub === 'discard') return handleDiscard(rest, store, events);

  console.error(`Unknown spec-decompose subcommand: ${sub}`);
  printUsage();
  return 1;
}

async function handleDraft(
  args: string[],
  ctx: SpecDecomposeContext,
  cwd: string,
  store: DecomposeDraftStore,
  events: EventStream,
): Promise<number> {
  const specArg = args[0];
  if (!specArg || specArg.startsWith('--')) {
    console.error('Usage: zelto spec-decompose draft <specPath>');
    return 1;
  }

  const specPath = resolve(cwd, specArg);
  if (!existsSync(specPath)) {
    console.error(`Spec file not found: ${specPath}`);
    return 1;
  }
  let specContent: string;
  try {
    specContent = readFileSync(specPath, 'utf-8');
  } catch (err) {
    console.error(`Failed to read spec file: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  const llm = ctx.llm !== undefined ? ctx.llm : createLlmFromConfig('spec-decompose', 'zelto');
  const result = await generateDecomposition(llm, {
    specPath: specArg,
    specContent,
  });

  const draft = await createDecompositionDraft(
    { store, events },
    { specPath: specArg, specContent },
    result,
  );

  console.log(`分解草稿已生成：${draft.id}`);
  console.log(`  规格：${draft.specPath}`);
  console.log(`  来源：${draft.source}${draft.model ? `（模型 ${draft.model}）` : ''}`);
  console.log(`  切片数：${draft.slices.length}`);
  console.log(`  状态：${draft.status}（C7：必须经人 confirm 后才可进入版本计划）`);
  if (draft.note) console.log(`  说明：${draft.note}`);
  return 0;
}

async function handleList(args: string[], store: DecomposeDraftStore): Promise<number> {
  const drafts = await store.list();
  if (args.includes('--json')) {
    console.log(
      JSON.stringify(
        drafts.map((d) => ({
          id: d.id,
          specPath: d.specPath,
          source: d.source,
          status: d.status,
          sliceCount: d.slices.length,
          createdAt: d.createdAt,
        })),
        null,
        2,
      ),
    );
    return 0;
  }

  if (drafts.length === 0) {
    console.log('No decomposition drafts.');
    return 0;
  }
  for (const d of drafts) {
    console.log(
      `${d.id.padEnd(24)} ${d.status.padEnd(10)} ${d.specPath} (${d.source}, ${d.slices.length} slices)`,
    );
  }
  return 0;
}

async function handleShow(args: string[], store: DecomposeDraftStore): Promise<number> {
  const id = args[0];
  if (!id || id.startsWith('--')) {
    console.error('Usage: zelto spec-decompose show <draftId>');
    return 1;
  }
  if (!(await store.exists(id))) {
    console.error(`Decompose draft "${id}" not found.`);
    return 1;
  }
  console.log(JSON.stringify(await store.read(id), null, 2));
  return 0;
}

async function handleConfirm(
  args: string[],
  store: DecomposeDraftStore,
  events: EventStream,
): Promise<number> {
  const id = args[0];
  if (!id || id.startsWith('--')) {
    console.error('Usage: zelto spec-decompose confirm <draftId> [--reason <text>]');
    return 1;
  }
  const reason = optionValue(args, '--reason', '');
  const outcome = await confirmDecompositionDraft({ store, events }, id, reason);
  if (!outcome.ok) {
    console.error(outcome.reason);
    return 1;
  }
  console.log(`已确认分解草稿 ${id} —— 可进入版本计划。`);
  return 0;
}

async function handleDiscard(
  args: string[],
  store: DecomposeDraftStore,
  events: EventStream,
): Promise<number> {
  const id = args[0];
  if (!id || id.startsWith('--')) {
    console.error('Usage: zelto spec-decompose discard <draftId> [--reason <text>]');
    return 1;
  }
  const reason = optionValue(args, '--reason', '');
  const outcome = await discardDecompositionDraft({ store, events }, id, reason);
  if (!outcome.ok) {
    console.error(outcome.reason);
    return 1;
  }
  console.log(`已作废分解草稿 ${id}。`);
  return 0;
}

register('spec-decompose', (args) => specDecomposeCli(args));
