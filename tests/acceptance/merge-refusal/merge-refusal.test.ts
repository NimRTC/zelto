// ADR-158：合并拒绝的分类 —— CLI 进程级验收
//
// 为什么要有这份验收：
//
// `tests/adr-158-refusal-classification.test.ts` 测的是**码表本身**
// （分类、人话、一键修、契约对账）。但 ADR-158 真正的价值在**接线**：
//
//   · `zelto merge --json` 的输出里**真的有** `refusals` 数组；
//   · 每条拒绝**真的**带上了码与归因（不是只有一句人话）；
//   · 拒绝**真的**写了 `merge.refused` 事件（C4 —— 追溯链不能在这里断）。
//
// 这三件事都是「接线」层面的 —— 单元测试测不到，
// 而它们恰恰是最容易漏的地方（码表写得再全，没接上等于没做）。
//
// 跑的是**真实 CLI 进程**（`dist/cli/index.js`）—— 与 ADR-147 决策十二
// 同一路径：驾驶舱走的就是这条路。

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';

const ZELTO_CLI = join(process.cwd(), 'dist', 'cli', 'index.js');
const TEST_DIR = join(tmpdir(), `zelto-accept-adr158-${Date.now()}`);
const ZELTO_DIR = join(TEST_DIR, '.zelto');
const SLICES_DIR = join(ZELTO_DIR, 'slices');
const EVENTS_DIR = join(ZELTO_DIR, 'events');
const LOCKS_DIR = join(ZELTO_DIR, 'locks');
const CONFIG_PATH = join(ZELTO_DIR, 'config.yaml');
const SPEC_DIR = join(TEST_DIR, 'specs', 'slices');
const POLICY_DIR = join(TEST_DIR, 'policy');

interface Refusal {
  sliceId?: string;
  code: string;
  actor: 'human' | 'system' | 'none';
  message: string;
  remedy?: string;
  remedyAction?: { type: string };
  files?: string[];
}

interface MergeJson {
  ok: boolean;
  error: string | null;
  refusals?: Refusal[];
}

function zeltoJson(...args: string[]): { stdout: string; status: number | null } {
  const result = spawnSync('node', [ZELTO_CLI, ...args], {
    cwd: TEST_DIR,
    encoding: 'utf-8',
    env: { ...process.env, ZELTO_DIR: TEST_DIR },
  });
  return { stdout: result.stdout, status: result.status };
}

/** 跑 `zelto merge ... --json` 并解析出结构化结论。 */
function mergeJson(...args: string[]): { data: MergeJson; status: number | null } {
  const result = zeltoJson('merge', ...args, '--json');
  try {
    return { data: JSON.parse(result.stdout) as MergeJson, status: result.status };
  } catch {
    throw new Error(
      `merge --json 的输出不是合法 JSON（退出码 ${result.status}）：\n${result.stdout}`,
    );
  }
}

async function setupSlice(id: string, writes: string[] = ['src/**/*.ts']) {
  const slice = {
    id,
    title: `Slice ${id}`,
    state: 'frozen',
    spec: {
      path: `specs/slices/${id}.md`,
      frozenHash: `sha256:${id}-hash`,
      frozenAt: new Date().toISOString(),
    },
    acceptance: { dir: `tests/acceptance/${id}/`, oracleSrc: null },
    baseCommit: null,
    drift: { detected: false, reason: null, at: null },
    trace: { requirements: ['REQ-1'], contracts: ['CT-1'], tests: [`tests/${id}.test.ts`] },
    traceWaiver: null,
    writes,
    runs: [],
    stall: { class: null, autoResolved: 0, gateRetries: 0 },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  await writeFile(join(SLICES_DIR, `${id}.json`), JSON.stringify(slice, null, 2), 'utf-8');
  await writeFile(join(SPEC_DIR, `${id}.md`), `# ${id}\n`, 'utf-8');
}

/**
 * 给一片造一个**待签**（未批准）的签字请求。
 *
 * 为什么要有这个 helper（ADR-158 决策五补遗一）：
 * 一键修的 `sign` 动作指向**签字请求的 id**（`signId`）——
 * 签字端点认的是它，不是切片 id。
 * 所以「片还没发起过签字」时**没有** `signId` 可指 →
 * 那种情况下**不该**给 `sign` 一键修（给了就是指向虚空，比没有按钮更糟）。
 *
 * 状态字段的形状照 `core/gate/sign.ts` 的 `SignRequest`：
 * `decidedAt` / `decidedBy` 在 pending 时是 `null`。
 */
async function signPending(sliceId: string) {
  const id = `sign-${sliceId}-${Date.now()}`;
  const request = {
    id,
    sliceId,
    requestedAt: new Date().toISOString(),
    requestedBy: 'zelto',
    status: 'pending',
    decidedAt: null,
    decidedBy: null,
    comment: null,
  };
  await writeFile(join(LOCKS_DIR, `${id}.json`), JSON.stringify(request, null, 2), 'utf-8');
}

/**
 * 给一片造一个**已批准**的签字请求。
 *
 * 签字门判据只读 `.zelto/locks/sign-*.json`（文件状态，C1）——
 * 所以直接写那个文件就是「签过了」。
 */
async function signApproved(sliceId: string) {
  const id = `sign-${sliceId}-${Date.now()}`;
  const request = {
    id,
    sliceId,
    requestedAt: new Date().toISOString(),
    requestedBy: 'zelto',
    status: 'approved',
    decidedAt: new Date().toISOString(),
    decidedBy: 'tester',
    comment: null,
  };
  await writeFile(join(LOCKS_DIR, `${id}.json`), JSON.stringify(request, null, 2), 'utf-8');
}

/**
 * 读某个切片的事件流。
 *
 * 事件落在 `events/<sliceId>/events.jsonl` —— **每片一个目录**，
 * 不是平铺的 `<sliceId>.jsonl`（共享上链原语 ADR-149 需要同目录存链头）。
 */
async function readEvents(
  sliceId: string,
): Promise<Array<{ type: string; payload: Record<string, unknown> }>> {
  const path = join(EVENTS_DIR, sliceId, 'events.jsonl');
  const raw = await readFile(path, 'utf-8').catch(() => '');
  return raw
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as { type: string; payload: Record<string, unknown> });
}

describe('zelto merge —— 拒绝分类（ADR-158）', { concurrency: false }, () => {
  before(async () => {
    await mkdir(SLICES_DIR, { recursive: true });
    await mkdir(EVENTS_DIR, { recursive: true });
    await mkdir(LOCKS_DIR, { recursive: true });
    await mkdir(SPEC_DIR, { recursive: true });
    await mkdir(POLICY_DIR, { recursive: true });
    await writeFile(
      CONFIG_PATH,
      `agent:
  command: npx claude-code
gate:
  commands:
    - name: test
      run: node --test
  timeoutSec: 120
  retry:
    max: 2
`,
      'utf-8',
    );
  });

  after(async () => {
    await rm(TEST_DIR, { recursive: true, force: true });
  });

  beforeEach(async () => {
    const entries = await readdir(SLICES_DIR).catch(() => []);
    for (const entry of entries) {
      await rm(join(SLICES_DIR, entry), { force: true });
    }
    const events = await readdir(EVENTS_DIR).catch(() => []);
    for (const entry of events) {
      // 事件按片分目录（`events/<sliceId>/events.jsonl`）—— 递归删。
      await rm(join(EVENTS_DIR, entry), { force: true, recursive: true });
    }
  });

  it('没签字的拒绝带 `not-signed` 码 + `human` 归因', async () => {
    // 切片存在但**没有** approved 的签字请求 → 签字门拦下。
    //
    // **要有待签请求** —— 一键修的 `sign` 动作指向签字请求的 id
    // （`signId`），签字端点认的是它，不是切片 id。
    await setupSlice('adr158-unsigned');
    await signPending('adr158-unsigned');

    const { data, status } = mergeJson('adr158-unsigned');

    assert.equal(status, 1, '没签字就该拒绝（退出码 1）');
    assert.equal(data.ok, false);
    assert.ok(Array.isArray(data.refusals), '输出里必须有 refusals 数组');

    const refusal = data.refusals?.find((r) => r.code === 'not-signed');
    assert.ok(refusal, `应有一条 not-signed 拒绝，实际：${JSON.stringify(data.refusals)}`);
    assert.equal(refusal!.actor, 'human', '没签字是「人要动手」');
    assert.equal(refusal!.sliceId, 'adr158-unsigned', '逐片粒度：要说清是哪片');
    assert.ok(refusal!.message.length > 0, '必须有人话');
    assert.equal(refusal!.remedy, 'zelto sign adr158-unsigned --approve');
    assert.equal(refusal!.remedyAction?.type, 'sign', '一键修是调签字端点');
  });

  it('没有待签请求 → **不给**一键修，但命令还在', async () => {
    // **反过来也该钉住**：片压根没发起过签字时，没有 `signId` 可指 ——
    // 驾驶舱点了会得到一个说不清的失败，比没有按钮更糟。
    // 这时只给命令，让人自己发起签字。
    await setupSlice('adr158-no-pending');

    const { data } = mergeJson('adr158-no-pending');

    const refusal = data.refusals?.find((r) => r.code === 'not-signed');
    assert.ok(refusal, '应有 not-signed 拒绝');
    assert.equal(refusal!.remedyAction, undefined, '没有待签请求时不该给一键修（指向虚空）');
    assert.equal(
      refusal!.remedy,
      'zelto sign adr158-no-pending --approve',
      '但命令要给 —— 人自己能敲',
    );
  });

  it('拒绝要写 `merge.refused` 事件 —— 追溯链不能断在这里', async () => {
    await setupSlice('adr158-event');

    mergeJson('adr158-event');

    const log = await readEvents('adr158-event');
    const refused = log.find((e) => e.type === 'merge.refused');
    assert.ok(refused, `应有 merge.refused 事件，实际事件：${log.map((e) => e.type).join(', ')}`);
    assert.equal(refused!.payload.code, 'not-signed');
    assert.equal(refused!.payload.actor, 'human');
    assert.equal(refused!.payload.sliceId, 'adr158-event');
  });

  it('切片不存在 → `slice-not-found` 码', async () => {
    const { data } = mergeJson('adr158-nonexistent');

    const refusal = data.refusals?.find((r) => r.code === 'slice-not-found');
    assert.ok(refusal, `应有一条 slice-not-found 拒绝，实际：${JSON.stringify(data.refusals)}`);
    assert.equal(refusal!.actor, 'human');
    assert.equal(refusal!.sliceId, 'adr158-nonexistent');
  });

  it('非法策略 → `invalid-strategy` 码，且人话里带出策略名', async () => {
    await setupSlice('adr158-strategy');

    // **必须先过签字门** —— 签字门在源码顺序上更早（ADR-018 的闸门），
    // 所以这里要先把片签了，非法策略才会成为**真正**的拒绝原因。
    // 否则测到的会是 `not-signed`（更早那道门先拦下了）。
    await signApproved('adr158-strategy');

    const { data, status } = mergeJson('adr158-strategy', '--strategy', 'nonsense');

    assert.equal(status, 1);
    const refusal = data.refusals?.find((r) => r.code === 'invalid-strategy');
    assert.ok(refusal, `应有一条 invalid-strategy 拒绝，实际：${JSON.stringify(data.refusals)}`);
    assert.equal(refusal!.actor, 'human');
    assert.ok(
      refusal!.message.includes('nonsense'),
      `人话里应带出策略名，实际：${refusal!.message}`,
    );
  });

  it('签字门比策略校验更早 —— 没签字时先报「没签字」', async () => {
    // 这条钉住**拒绝顺序**：两处都拒时，先撞到的门先报。
    // 顺序不是随意的 —— ADR-018 的签字门是「合并的资格线」，
    // 比「策略名写对了没」更根本。
    await setupSlice('adr158-order');

    const { data } = mergeJson('adr158-order', '--strategy', 'nonsense');

    const refusal = data.refusals?.find((r) => r.code === 'not-signed');
    assert.ok(refusal, `应先报 not-signed，实际：${JSON.stringify(data.refusals)}`);
  });

  it('`error` 仍然是人话摘要 —— 机器读 refusals，人读 error', async () => {
    await setupSlice('adr158-both');

    const { data } = mergeJson('adr158-both');

    assert.ok(data.error, 'error 字段要保留（人话摘要，给人看）');
    assert.ok(data.refusals && data.refusals.length > 0, 'refusals 要在（给机器看）');
  });

  // ── 人话模式也必须留痕（ADR-158 决策六 · C4）────────────────────────
  //
  // **为什么这条要单独钉**：决策六说「拒绝要写事件（C4）」，
  // 但如果 `refuse()` 被嵌在 `if (asJson)` 里，**人话模式就一条不留**。
  //
  // 而人话模式是**默认路径** —— 绝大多数人跑 `zelto merge` 不加 `--json`。
  // 那时事后审计翻事件流，看到的是「这个切片签了字，但没有任何合并记录」，
  // 人分不清它是「合过但记录丢了」还是「压根没合过」。**追溯链断在这里。**
  //
  // 「输出模式是给人看的还是给机器看的」不该影响「有没有留痕」——
  // 记账与呈现必须分开。

  it('人话模式（不加 --json）也要写 `merge.refused` 事件', async () => {
    await setupSlice('adr158-human-mode');

    const result = zeltoJson('merge', 'adr158-human-mode');

    assert.equal(result.status, 1, '没签字就该拒绝');

    const log = await readEvents('adr158-human-mode');
    const refused = log.find((e) => e.type === 'merge.refused');
    assert.ok(
      refused,
      `人话模式也必须写 merge.refused（C4），实际事件：${log.map((e) => e.type).join(', ')}`,
    );
    assert.equal(refused!.payload.code, 'not-signed');
    assert.equal(refused!.payload.actor, 'human');
    assert.equal(refused!.payload.sliceId, 'adr158-human-mode');
  });

  it('人话模式：拒绝信息进事件流，但人话输出仍走 stderr（不污染 stdout）', async () => {
    await setupSlice('adr158-human-stdout');

    const result = spawnSync('node', [ZELTO_CLI, 'merge', 'adr158-human-stdout'], {
      cwd: TEST_DIR,
      encoding: 'utf-8',
      env: { ...process.env, ZELTO_DIR: TEST_DIR },
    });

    assert.equal(result.status, 1);
    // 人话模式下 stdout **不该**有 JSON —— 那是 `--json` 模式的契约。
    // 混进去会让「人话输出」这条线变得不可解析。
    assert.ok(
      !result.stdout.trim().startsWith('{'),
      `人话模式的 stdout 不该是 JSON，实际：${result.stdout.slice(0, 200)}`,
    );
    // 人话错误走 stderr。
    assert.ok(
      result.stderr.includes('没有已批准的签字'),
      `人话模式应把拒绝说明打到 stderr，实际：${result.stderr.slice(0, 300)}`,
    );
  });

  // ── 决策七：人话模式**按码渲染** ───────────────────────────────────
  //
  // **为什么这条要钉**：ADR-158 决策七说「同一码给出同一人话」。
  // 人话模式若还各写各的（各调用点自己拼句子），
  // 那 CLI 与驾驶舱就会给出**两句不同的话**说同一件事 ——
  // 那正是 D-11 的同款病（同一结论两处产出）。
  //
  // 判据：**码**要出现在人话输出里。
  // 码是契约的一部分 —— 人报障时会报码，看不到码就无从对账。

  it('人话模式按码渲染 —— 输出里看得见原因码', async () => {
    await setupSlice('adr158-render-code');

    const result = spawnSync('node', [ZELTO_CLI, 'merge', 'adr158-render-code'], {
      cwd: TEST_DIR,
      encoding: 'utf-8',
      env: { ...process.env, ZELTO_DIR: TEST_DIR },
    });

    assert.equal(result.status, 1);
    assert.ok(
      result.stderr.includes('not-signed'),
      `人话输出里应看得见原因码，实际：${result.stderr.slice(0, 400)}`,
    );
  });

  it('人话模式按码渲染 —— 给出「谁该动手」的分组', async () => {
    await setupSlice('adr158-render-group');

    const result = spawnSync('node', [ZELTO_CLI, 'merge', 'adr158-render-group'], {
      cwd: TEST_DIR,
      encoding: 'utf-8',
      env: { ...process.env, ZELTO_DIR: TEST_DIR },
    });

    assert.equal(result.status, 1);
    assert.ok(
      result.stderr.includes('该你动手'),
      `人话输出应按归因分组，实际：${result.stderr.slice(0, 400)}`,
    );
  });

  it('人话模式按码渲染 —— 给出修法命令（人不用猜下一步）', async () => {
    await setupSlice('adr158-render-remedy');

    const result = spawnSync('node', [ZELTO_CLI, 'merge', 'adr158-render-remedy'], {
      cwd: TEST_DIR,
      encoding: 'utf-8',
      env: { ...process.env, ZELTO_DIR: TEST_DIR },
    });

    assert.equal(result.status, 1);
    assert.ok(
      result.stderr.includes('zelto sign adr158-render-remedy --approve'),
      `人话输出应给出修法命令，实际：${result.stderr.slice(0, 400)}`,
    );
  });
});
