// MCP 工具层 —— 10 个工具，全部调用 core/ 既有实现（C3：判定不许分叉）
//
// 分层纪律（spec R3 / R5）：
//   - 只读工具（list_slices / get_slice / list_events / get_audit /
//     list_stalls / get_budget）只读文件，不写任何状态；
//   - 写工具（create_session / submit_review / answer_question / request_merge）
//     **不自实现业务逻辑**：create_session 调 core/lifecycle 的 freezeSlice
//     编排（与 `zelto freeze` 同一份），submit_review 调 SignManager.request
//     （与 `zelto sign --request` 同一份），answer_question 走 QuestionStore
//     （与 Web 驾驶舱同一份），request_merge 只追加一条事件、绝不执行合并。
//   - **不暴露** merge / approve-sign / bypass-policy（R4）：合并与批准
//     必须由人在终端显式执行，MCP 只能「请求」。

import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { AuditTrail } from '../../core/audit/trail.js';
import type { BudgetCollector } from '../../core/budget/collector.js';
import { UNLIMITED_BUDGET } from '../../core/budget/collector.js';
import type { EventStream } from '../../core/events/stream.js';
import type { SignManager } from '../../core/gate/sign.js';
import { freezeSlice } from '../../core/lifecycle/index.js';
import type { QuestionStore } from '../../core/question/index.js';
import type { QuestionRecord } from '../../core/question/types.js';
import type { SliceStore } from '../../core/slice/store.js';
import { checkSliceId } from '../../core/slice/store.js';
import { isSliceStalled } from '../../core/stall/classifier.js';
import { stallFacts } from '../../core/stall/facts.js';
import type { McpToolDefinition, McpToolResult } from './protocol.js';

/** 工具上下文 —— 绑定到某个项目根，与 Web 驾驶舱同构（core 只读文件、不绑 cwd）。 */
export interface ToolContext {
  repoRoot: string;
  store: SliceStore;
  events: EventStream;
  signs: SignManager;
  audit: AuditTrail;
  budget: BudgetCollector;
  questions: QuestionStore;
  /**
   * 调用者归因（ADR-184）—— MCP 写工具写出的事件与签字请求都记这个。
   *
   * 为什么不是 'human'：MCP 客户端是 agent，不是人。写 human 会让事后审计
   * 无法区分「人确实做了」与「agent 借人的名义做了」（C4 事件是追溯的唯一证据载体）。
   * 取 'mcp-client' 而不是 'agent'：服务器只知道「这是一次 MCP 客户端调用」，
   * 不知道调用者是不是 agent；与 hook / zelto / cli 同形（通道名，不是身份）。
   */
  actor: string;
  /** initialize 的 clientInfo（客户端名与版本）；未知时为空对象，不编造。 */
  caller: { name?: string; version?: string };
}

type ToolHandler = (args: Record<string, unknown>, ctx: ToolContext) => Promise<McpToolResult>;

/** 结构化结果 —— 文本就是 JSON，客户端按需解析。 */
function textResult(data: unknown): McpToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

/** 工具层的预期失败 —— 以 isError 结果返回，而不是协议级错误。 */
function errorResult(message: string): McpToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify({ ok: false, error: message }, null, 2) }],
    isError: true,
  };
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

function strArray(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.map((x) => str(x)).filter(Boolean);
}

/**
 * 调用者信息（ADR-184）—— 有 clientInfo 才带上，没有就不写。
 *
 * 为什么不写 `{ name: 'unknown' }`：审计要能区分「客户端没说」与
 * 「客户端叫 unknown」；编造一个名字比缺字段更糟。
 */
function callerOf(ctx: ToolContext): { caller?: { name?: string; version?: string } } {
  const entries = Object.entries(ctx.caller).filter(([, v]) => typeof v === 'string' && v);
  return entries.length > 0 ? { caller: Object.fromEntries(entries) } : {};
}

/** create_session 生成的规格正文 —— 只引用写集内的路径（D-4），验收标准就是需求出处。 */
function buildSessionSpec(
  id: string,
  title: string,
  writes: string[],
  requirements: string[],
): string {
  const lines = [
    `# Slice: ${id}`,
    '',
    '## 目的',
    title,
    '',
    '## 范围',
    ...writes.map((w) => `- \`${w}\``),
    '',
    '## 验收标准',
    ...requirements.map((r, i) => `${i + 1}. ${r.replace(/\s*\n\s*/g, ' ')}`),
    '',
  ];
  return lines.join('\n');
}

// ─── 只读工具 ───────────────────────────────────────────────────────────────

async function listSlices(
  _args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<McpToolResult> {
  const slices: unknown[] = [];
  for (const id of await ctx.store.list()) {
    try {
      slices.push(await ctx.store.read(id));
    } catch {
      // 状态文件坏了 —— 跳过（与 CLI `slices` 同口径）
    }
  }
  // 与 CLI `zelto slices --json` 同口径：{ slices, total, showing }
  return textResult({ slices, total: slices.length, showing: slices.length });
}

async function getSlice(args: Record<string, unknown>, ctx: ToolContext): Promise<McpToolResult> {
  const id = str(args.slice_id);
  if (!id) return errorResult('slice_id 必填');
  try {
    return textResult(await ctx.store.read(id));
  } catch {
    return errorResult(`切片 "${id}" 不存在`);
  }
}

async function listEvents(args: Record<string, unknown>, ctx: ToolContext): Promise<McpToolResult> {
  const id = str(args.slice_id);
  if (!id) return errorResult('slice_id 必填');
  if (!(await ctx.store.exists(id))) return errorResult(`切片 "${id}" 不存在`);
  const evts = await ctx.events.read(id);
  // 与 CLI `zelto events <id> --json` 同口径：{ sliceId, total, displayed, events }
  return textResult({ sliceId: id, total: evts.length, displayed: evts.length, events: evts });
}

async function getAudit(args: Record<string, unknown>, ctx: ToolContext): Promise<McpToolResult> {
  const id = str(args.slice_id);
  if (!id) return errorResult('slice_id 必填');
  if (!(await ctx.store.exists(id))) return errorResult(`切片 "${id}" 不存在`);
  // 与 CLI `zelto audit <id> --json` 同一份 AuditTrail 报告
  return textResult(await ctx.audit.forSlice(id));
}

async function listStalls(
  _args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<McpToolResult> {
  // 与 Web 驾驶舱 `/api/stalls` 同构：原因/数字/下一步的唯一实源在 core/stall/facts.ts
  const out: unknown[] = [];
  for (const id of await ctx.store.list()) {
    try {
      const slice = await ctx.store.read(id);
      const stall = slice.stall ?? { class: null, autoResolved: 0, gateRetries: 0 };
      if (!isSliceStalled({ stall: { ...stall, class: stall.class ?? null } })) continue;
      const facts = stallFacts(stall.class ?? null, await ctx.events.read(id).catch(() => []), {
        autoResolved: stall.autoResolved,
        gateRetries: stall.gateRetries,
      });
      out.push({
        id: slice.id,
        title: slice.title,
        state: slice.state,
        stallClass: stall.class ?? null,
        stallLabel: facts.label,
        stallSummary: facts.summary,
        stallDetails: facts.details,
        nextStep: facts.nextStep,
        updatedAt: slice.updatedAt,
        scope: 'repo',
      });
    } catch {
      // 状态文件坏了 —— 跳过
    }
  }
  return textResult(out);
}

async function getBudget(_args: Record<string, unknown>, ctx: ToolContext): Promise<McpToolResult> {
  // 与 Web 驾驶舱 `/api/budget` 同构：spent 来自 BudgetCollector（budget.spent 事件），
  // 上限来自 .zelto/config.yaml 的 budgetLimitUsd。
  const rawLimit = await ctx.budget.getLimit('');
  const unlimited = rawLimit === UNLIMITED_BUDGET;

  let spentUsd = 0;
  const topSpenders: Array<{ id: string; title: string; spentUsd: number }> = [];
  const unmeasuredSlices: string[] = [];
  const checkedNoUsageSlices: string[] = [];

  for (const id of await ctx.store.list()) {
    try {
      const slice = await ctx.store.read(id);
      const detail = await ctx.budget.getSpentDetail(id);
      spentUsd += detail.spent;
      if (detail.measurement === 'unmeasured') unmeasuredSlices.push(id);
      if (detail.measurement === 'unavailable') checkedNoUsageSlices.push(id);
      if (detail.spent > 0) topSpenders.push({ id, title: slice.title, spentUsd: detail.spent });
    } catch {
      // 读不动的切片不参与统计（与 Web 侧同口径）
    }
  }
  topSpenders.sort((a, b) => b.spentUsd - a.spentUsd);

  return textResult({
    spentUsd,
    limitUsd: unlimited ? null : rawLimit,
    unlimited,
    exhausted: !unlimited && spentUsd >= rawLimit,
    spendRatio: unlimited ? null : rawLimit > 0 ? spentUsd / rawLimit : 0,
    topSpenders: topSpenders.slice(0, 10),
    unmeasuredSlices,
    checkedNoUsageSlices,
  });
}

// ─── 写工具（全部走既有 core 实现） ────────────────────────────────────────

async function createSession(
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<McpToolResult> {
  const id = str(args.id);
  const title = str(args.title);
  const writes = strArray(args.writes);
  const requirements = strArray(args.requirements);

  const idCheck = checkSliceId(id);
  if (!idCheck.valid) return errorResult(idCheck.reason ?? 'Invalid slice ID');
  if (!title) return errorResult('title 必填');
  if (writes.length === 0) return errorResult('writes 必填（至少一条写集路径）');
  if (requirements.length === 0) {
    return errorResult(
      'requirements 必填（至少一条验收标准）—— 冻结门禁要求追溯出处（ADR-032），空需求会被拒绝冻结',
    );
  }
  if (await ctx.store.exists(id)) return errorResult(`切片 "${id}" 已存在`);

  // 1. 建切片状态 —— 与 `zelto create` 同一份 store.create + store.write
  const slice = ctx.store.create(id, title, {
    writes,
    trace: { requirements, contracts: [], tests: [] },
  });
  await ctx.store.write(slice);

  // 2. 写规格文件 —— freeze 的哈希基线必须是真的（fail closed），规格必须存在
  const specAbs = join(ctx.repoRoot, slice.spec.path);
  await mkdir(dirname(specAbs), { recursive: true });
  await writeFile(specAbs, buildSessionSpec(id, title, writes, requirements), 'utf-8');

  // 3. 事件 —— 与 `zelto create` 同一条 spec.drafted
  //
  // actor 是 `mcp-client`，不是 `human`（ADR-184）：MCP 客户端是 agent，不是人。
  await ctx.events.append(id, 'spec.drafted', ctx.actor, {
    sliceId: id,
    title,
    specPath: slice.spec.path,
    via: 'mcp',
    ...callerOf(ctx),
  });

  // 4. 冻结 —— 与 `zelto freeze` 同一份 core/lifecycle 编排（含追溯/写集/策略/D-4 判定）
  const outcome = await freezeSlice(
    { repoRoot: ctx.repoRoot, store: ctx.store, events: ctx.events, actor: ctx.actor, via: 'mcp' },
    id,
    {},
  );
  if (!outcome.ok) {
    return errorResult([outcome.reason, ...outcome.details, ...outcome.advisories].join('\n'));
  }

  return textResult({
    ok: true,
    id,
    title,
    state: 'frozen',
    spec: slice.spec.path,
    writes,
    requirements,
    ...(outcome.facts ?? {}),
  });
}

async function submitReview(
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<McpToolResult> {
  const id = str(args.slice_id);
  if (!id) return errorResult('slice_id 必填');
  if (!(await ctx.store.exists(id))) return errorResult(`切片 "${id}" 不存在`);
  try {
    // 与 `zelto sign <id> --request` 同一份 SignManager.request。
    // requestedBy 是 `mcp-client`（ADR-184）：发起者是 MCP 客户端，不是人。
    // 对照 core/lifecycle/gate.ts：门禁自动发起时写 'zelto' 而非 actor，
    // 两者一致的地方是「不写 human」。
    const req = await ctx.signs.request(id, ctx.actor);
    return textResult({
      ok: true,
      signId: req.id,
      sliceId: req.sliceId,
      status: req.status,
      requestedAt: req.requestedAt,
      requestedBy: req.requestedBy,
      nextStep:
        '签字请求已提交。实际批准必须由人在终端执行：zelto sign <id> --approve（MCP 不暴露批准）',
    });
  } catch (err) {
    return errorResult(`提交签字请求失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

async function answerQuestion(
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<McpToolResult> {
  const id = str(args.slice_id);
  const answer = str(args.answer);
  if (!id) return errorResult('slice_id 必填');
  if (!answer) return errorResult('answer 为空');

  // 与 Web 驾驶舱 answerQuestion 同一份实现：只记录，不续跑（续跑必须在终端）
  let pending: QuestionRecord[];
  try {
    pending = await ctx.questions.listPending(id);
  } catch (err) {
    return errorResult(`读待答问题失败：${err instanceof Error ? err.message : String(err)}`);
  }
  if (pending.length === 0) return errorResult(`切片 "${id}" 没有待答的问题`);
  if (pending.length > 1) {
    return errorResult(
      `切片 "${id}" 有 ${pending.length} 个待答问题，无法确定回答哪一个（${pending.map((q) => q.id).join(', ')}）`,
    );
  }

  const question = pending[0];
  try {
    await ctx.questions.answer(question.id, answer);
  } catch (err) {
    return errorResult(`记录答案失败：${err instanceof Error ? err.message : String(err)}`);
  }
  await ctx.events.append(id, 'question.answered', ctx.actor, {
    sliceId: id,
    questionId: question.id,
    answer,
    answeredBy: ctx.actor,
    via: 'mcp',
    ...callerOf(ctx),
  });

  return textResult({
    ok: true,
    questionId: question.id,
    nextStep: `答案已记录。续跑请在终端执行：zelto answer ${question.id} "${answer}"`,
  });
}

async function requestMerge(
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<McpToolResult> {
  const id = str(args.slice_id);
  const reason = str(args.reason);
  if (!id) return errorResult('slice_id 必填');
  if (!(await ctx.store.exists(id))) return errorResult(`切片 "${id}" 不存在`);

  // R4：只写事件、绝不执行合并。merge.planned 是既有事件类型（schema 是契约真源，
  // 新增类型需要 ADR），payload 明说这是「经 MCP 的请求」，未执行。
  await ctx.events.append(id, 'merge.planned', ctx.actor, {
    slices: [id],
    strategy: 'requested-via-mcp',
    reason: reason || null,
    executed: false,
    via: 'mcp',
    ...callerOf(ctx),
  });

  return textResult({
    ok: true,
    sliceId: id,
    nextStep:
      '合并请求已记录（仅事件，未执行任何合并）。实际合并必须由人在终端执行：zelto merge <id>',
  });
}

// ─── 工具清单 + 分发 ────────────────────────────────────────────────────────

const TOOLS: Array<McpToolDefinition & { handler: ToolHandler }> = [
  {
    name: 'list_slices',
    description:
      '列出所有切片（只读）。返回 { slices, total, showing }，与 `zelto slices --json` 同口径。',
    inputSchema: { type: 'object', properties: {} },
    handler: listSlices,
  },
  {
    name: 'get_slice',
    description: '查看单个切片的完整状态（只读）。参数 slice_id 必填。',
    inputSchema: {
      type: 'object',
      properties: { slice_id: { type: 'string' } },
      required: ['slice_id'],
    },
    handler: getSlice,
  },
  {
    name: 'list_events',
    description:
      '查看切片的事件流（只读，append-only）。返回 { sliceId, total, displayed, events }，与 `zelto events <id> --json` 同口径。',
    inputSchema: {
      type: 'object',
      properties: { slice_id: { type: 'string' } },
      required: ['slice_id'],
    },
    handler: listEvents,
  },
  {
    name: 'get_audit',
    description: '查看切片的审计报告（只读）。与 `zelto audit <id> --json` 同一份报告。',
    inputSchema: {
      type: 'object',
      properties: { slice_id: { type: 'string' } },
      required: ['slice_id'],
    },
    handler: getAudit,
  },
  {
    name: 'list_stalls',
    description:
      '列出所有停机中的切片（只读）。分类、原因、下一步建议来自 core/stall/facts，与驾驶舱 /api/stalls 同构。',
    inputSchema: { type: 'object', properties: {} },
    handler: listStalls,
  },
  {
    name: 'get_budget',
    description:
      '查看项目预算使用情况（只读）。上限来自 .zelto/config.yaml 的 budgetLimitUsd，花费来自 budget.spent 事件。',
    inputSchema: { type: 'object', properties: {} },
    handler: getBudget,
  },
  {
    name: 'create_session',
    description:
      '创建隔离会话（等价于 zelto create + 写规格 + zelto freeze）。参数 id / title / writes / requirements 均必填：' +
      'writes 是写集路径数组（本会话允许改动的边界）；requirements 是验收标准数组（至少一条，' +
      '冻结门禁要求追溯出处），会被写入规格的「验收标准」章节并物化为需求追溯。' +
      'id 只允许字母、数字、下划线、连字符。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        title: { type: 'string' },
        writes: { type: 'array', items: { type: 'string' }, minItems: 1 },
        requirements: { type: 'array', items: { type: 'string' }, minItems: 1 },
      },
      required: ['id', 'title', 'writes', 'requirements'],
    },
    handler: createSession,
  },
  {
    name: 'submit_review',
    description:
      '提交签字请求（等价于 `zelto sign <id> --request`）。只发起请求，不批准：实际批准必须由人在终端执行 zelto sign --approve。',
    inputSchema: {
      type: 'object',
      properties: { slice_id: { type: 'string' } },
      required: ['slice_id'],
    },
    handler: submitReview,
  },
  {
    name: 'answer_question',
    description:
      '回答 agent 的提问（只记录答案，不续跑）。与 Web 驾驶舱同一份实现；续跑必须在终端执行 zelto answer。',
    inputSchema: {
      type: 'object',
      properties: {
        slice_id: { type: 'string' },
        answer: { type: 'string' },
      },
      required: ['slice_id', 'answer'],
    },
    handler: answerQuestion,
  },
  {
    name: 'request_merge',
    description:
      '登记一条合并请求事件（只写事件，绝不执行合并）。实际合并必须由人在终端执行 zelto merge。',
    inputSchema: {
      type: 'object',
      properties: {
        slice_id: { type: 'string' },
        reason: { type: 'string', description: '可选的请求理由' },
      },
      required: ['slice_id'],
    },
    handler: requestMerge,
  },
];

/** 工具定义的纯 schema 部分（给 tools/list 用）—— 不带 handler。 */
export const TOOL_DEFINITIONS: McpToolDefinition[] = TOOLS.map(
  ({ handler: _handler, ...def }) => def,
);

/** 分发工具调用（协议层在查过「工具存在」之后调这里）。 */
export async function callTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<McpToolResult> {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) {
    return errorResult(`未知工具：${name}`);
  }
  return tool.handler(args, ctx);
}
