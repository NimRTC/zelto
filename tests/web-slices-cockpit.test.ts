// 切片页三层信息架构守卫（提案 A1–A10）+ ADR-181 一期 C：切片页消费服务端分组
// 守源码形状 + 后端派生纯函数单测；端到端 DOM 行为需浏览器，本仓无自动化依赖。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { deriveAttention, groupAndOrderSlices } from '../src/adapters/web/api.js';
import type { SliceOwnershipClassification } from '../src/core/slice/ownership.js';
import type { VersionPlan } from '../src/core/version/types.js';

const here = dirname(fileURLToPath(import.meta.url));
function readSrc(...parts: string[]): string {
  let dir = here;
  for (let i = 0; i < 10; i++) {
    try {
      readFileSync(join(dir, 'package.json'));
      return readFileSync(join(dir, 'src', ...parts), 'utf-8');
    } catch {
      dir = dirname(dir);
    }
  }
  throw new Error('找不到仓库根');
}
const APP = readSrc('adapters', 'web', 'frontend', 'app.js');
const CSS = readSrc('adapters', 'web', 'frontend', 'styles.css');
const ROUTER = readSrc('adapters', 'web', 'router.ts');

const baseRow = {
  state: 'running',
  stalled: false,
  stallClass: null,
  stallLabel: null,
  stallSummary: null,
  watchdogGaveUp: false,
  elapsedIdleMs: null,
  liveness: 'active',
  lastActivityAt: '2026-12-16T00:00:00.000Z',
  updatedAt: '2026-12-16T00:00:00.000Z',
};

describe('切片页提案 A1–A10', () => {
  it('A1/A2 需要我层 + 空状态文案 + 排序契约', () => {
    assert.match(APP, /需要我处理/);
    assert.match(APP, /没有需要你处理的事。正在跑的/);
    assert.match(APP, /sortAttention/);
    assert.match(APP, /attentionPriority/);
  });

  it('A2 行动队列封顶 8 条且不重复成完整表格', () => {
    // 需要我行动队列最多 8 条（ADR-181 一期 AC-02）。
    assert.match(APP, /needs\.slice\(0, 8\)/);
    assert.match(APP, /其余 \$\{needs\.length - 8\} 片在下方分组中。/);
    // 行动项在工作地图里是紧凑行，不是又一张 COCKPIT 完整表格。
    assert.match(APP, /function attentionRow\(s\)/);
    assert.match(APP, /attention-row/);
    assert.match(
      APP,
      /for \(const s of needs\.slice\(0, 8\)\) needsFold\.foldBody\.appendChild\(attentionRow\(s\)\)/,
    );
    assert.ok(!/needsFold\.foldBody\.appendChild\(table/.test(APP), '需要我层不得渲染完整表格');
  });

  it('A3 六列行规格 + title==id 弱化', () => {
    assert.match(APP, /COCKPIT_HEADERS/);
    for (const h of ['状态', '切片', '标题', '下一步', '时间', '花费']) {
      assert.ok(APP.includes(`'${h}'`), `缺列 ${h}`);
    }
    assert.match(APP, /标题同 id/);
    assert.match(APP, /未计量/);
  });

  it('A4 列表瘦身：路由剥掉 progressLine 与 trace 全文', () => {
    assert.match(ROUTER, /progressLine: undefined/);
    assert.match(ROUTER, /trace: \{ counts: r\.trace\.counts \}/);
  });

  it('A5 只消费服务端 group 分组 + 完成度文案（ADR-181 AC-01）', () => {
    assert.match(APP, /当前版本/);
    assert.match(APP, /已完成 \$\{done\} \/ 共 \$\{list\.length\}/);
    // 分组键取自服务端 group.key，序位取自 group.order —— 前端不自算归属。
    assert.match(APP, /r\.group\?\.key/);
    assert.match(APP, /group\.order\.group/);
    // 组内行序不重排：服务端已按 group.order 排好（计划内 = 计划文件序位，与 updatedAt 无关）。
    assert.match(APP, /if \(list\[0\]\?\.group\) return list;/);
    // 不再按 id 正则猜版本：groupLabelOf 已删除。
    assert.ok(!APP.includes('groupLabelOf'), '源码不得存在 groupLabelOf');
    // 物理根信息降为行内徽标（随切片 id 展示）。
    assert.match(APP, /const idBox = el\('span', 'slice-id-root'\);/);
  });

  it('A2 归档只收终态：frozen 留在所属组的待执行行', () => {
    // 归档过滤只认 completed / abandoned —— frozen（待执行）不进归档。
    assert.match(APP, /x\.state === 'completed' \|\| x\.state === 'abandoned'/);
    // 组内「进行中」判定含 frozen：frozen 留在所属组的待执行行。
    assert.match(APP, /x\.state !== 'completed' && x\.state !== 'abandoned'/);
  });

  it('A6/A7/A8 搜索 + 筛选计数 + URL 持久化', () => {
    assert.match(APP, /filter-chips/);
    assert.match(APP, /spec-only/);
    assert.match(APP, /p2\.set\('filter'/);
    assert.match(APP, /p2\.set\('q'/);
    assert.match(APP, /sliceFilter\.view = f/);
    assert.match(APP, /没有找到匹配的切片/);
  });

  it('AC-03 过滤状态写入 hash：group 参数读写', () => {
    assert.match(APP, /p2\.set\('group'/);
    assert.match(APP, /sliceFilter\.group = p\.get\('group'\)/);
  });

  it('AC-03 版本里程碑点击跳切片页并预置 group 过滤', () => {
    assert.match(APP, /sliceFilter\.group = `\$\{plan\.id\}\/\$\{v\.version\}`/);
    assert.match(APP, /render\('slices'\)/);
  });

  it('A9 详情仍保留验收/写集/运行/花费（详情接口全量）', () => {
    assert.match(APP, /规格说了什么/);
    assert.match(APP, /追溯链/);
    assert.match(APP, /写集/);
  });

  it('A10 归档懒渲染 + 仅规格标注', () => {
    assert.match(APP, /仅规格未启动/);
    assert.match(APP, /archiveTable/);
    assert.match(APP, /加载更多/);
    assert.ok(CSS.includes('.s-dot-spec'), '仅规格状态点样式缺失');
  });

  it('§7.2 派生：提问类优先于卡住类，待签次之', () => {
    const q = deriveAttention(
      { ...baseRow, stalled: true, stallClass: 'agent_question', stallLabel: '提问' },
      { pendingQuestionSince: '2026-12-16T01:00:00.000Z' },
    );
    assert.equal(q.needsAttention, true);
    assert.equal(q.nextActionKind, 'answer');
    assert.equal(q.attentionPriority, 0);

    const g = deriveAttention({
      ...baseRow,
      stalled: true,
      stallClass: 'gate_retry',
      stallLabel: '门禁',
    });
    assert.equal(g.nextActionKind, 'gate');
    assert.equal(g.nextActionLabel, '门禁重试耗尽');

    const s = deriveAttention(baseRow, { pendingSignSince: '2026-12-16T02:00:00.000Z' });
    assert.equal(s.nextActionKind, 'sign');

    const ok = deriveAttention(baseRow);
    assert.equal(ok.needsAttention, false);
  });

  it('§3.1 异常静默：running 且长时间无输出进需要我', () => {
    const silent = deriveAttention({ ...baseRow, elapsedIdleMs: 2 * 3600000 });
    assert.equal(silent.needsAttention, true);
    assert.ok(silent.nextActionLabel.includes('已静默 2 小时'));
  });
});

// ── ADR-181 一期：服务端归属元数据与序位（AC-01 / AC-02 / AC-03）──────────
function ownershipOf(
  over: Partial<SliceOwnershipClassification> & Pick<SliceOwnershipClassification, 'category'>,
): SliceOwnershipClassification {
  return {
    reason: null,
    source: 'none',
    planId: null,
    planStatus: null,
    version: null,
    branch: null,
    hits: [],
    delivery: null,
    ...over,
  };
}

type GroupRow = { id: string; updatedAt: string; ownership?: SliceOwnershipClassification };

const ADR181_PLANS: VersionPlan[] = [
  {
    id: 'plan-a',
    designId: 'design-a',
    title: '计划 A',
    versions: [
      {
        version: 'v1',
        dependsOn: [],
        description: '版本一',
        slices: [
          {
            id: 's1',
            module: 'm',
            title: 'S1',
            writes: [],
            specPath: 'specs/slices/s1.md',
            state: 'frozen',
          },
          {
            id: 's2',
            module: 'm',
            title: 'S2',
            writes: [],
            specPath: 'specs/slices/s2.md',
            state: 'draft',
          },
        ],
        integrationTestDir: '',
        status: 'planned',
      },
      {
        version: 'v2',
        dependsOn: [],
        description: '版本二',
        slices: [
          {
            id: 's3',
            module: 'm',
            title: 'S3',
            writes: [],
            specPath: 'specs/slices/s3.md',
            state: 'frozen',
          },
        ],
        integrationTestDir: '',
        status: 'planned',
      },
    ],
    status: 'confirmed',
    createdAt: '2026-01-01T00:00:00.000Z',
    confirmedAt: '2026-01-02T00:00:00.000Z',
  },
];

describe('ADR-181 一期：服务端归属元数据与序位', () => {
  it('AC-01/AC-02：group 字段齐备，计划内按 planId+version+slices[] 排序（与 updatedAt 无关）', () => {
    const rows: GroupRow[] = [
      {
        id: 'h1',
        updatedAt: '2026-03-01T00:00:00.000Z',
        ownership: ownershipOf({
          category: 'hotfix',
          source: 'delivery',
          branch: 'version/v1',
          delivery: { kind: 'hotfix', targetBranch: 'version/v1', fixesRef: 'r1', reason: '急修' },
        }),
      },
      {
        id: 's2',
        updatedAt: '2026-02-01T00:00:00.000Z',
        ownership: ownershipOf({
          category: 'planned',
          source: 'plan',
          planId: 'plan-a',
          planStatus: 'confirmed',
          version: 'v1',
          branch: 'version/v1',
          hits: [{ planId: 'plan-a', version: 'v1' }],
        }),
      },
      {
        id: 'b1',
        updatedAt: '2026-04-01T00:00:00.000Z',
        ownership: ownershipOf({ category: 'baseline', source: 'baseline' }),
      },
      {
        id: 's1',
        updatedAt: '2026-01-01T00:00:00.000Z',
        ownership: ownershipOf({
          category: 'planned',
          source: 'plan',
          planId: 'plan-a',
          planStatus: 'confirmed',
          version: 'v1',
          branch: 'version/v1',
          hits: [{ planId: 'plan-a', version: 'v1' }],
        }),
      },
      {
        id: 's3',
        updatedAt: '2026-05-01T00:00:00.000Z',
        ownership: ownershipOf({
          category: 'planned',
          source: 'plan',
          planId: 'plan-a',
          planStatus: 'confirmed',
          version: 'v2',
          branch: 'version/v2',
          hits: [{ planId: 'plan-a', version: 'v2' }],
        }),
      },
      {
        id: 'u1',
        updatedAt: '2026-06-01T00:00:00.000Z',
        ownership: ownershipOf({ category: 'unassigned', reason: 'draft', source: 'none' }),
      },
    ];
    const out = groupAndOrderSlices(rows, ADR181_PLANS);
    assert.deepEqual(
      out.map((r) => r.id),
      ['s1', 's2', 's3', 'h1', 'b1', 'u1'],
      '计划内按数组序，非计划按类别固定序（旧 updatedAt 排序会是 u1,s3,b1,h1,s2,s1）',
    );

    const s1 = out[0].group;
    assert.equal(s1.key, 'plan-a/v1');
    assert.equal(s1.category, 'planned');
    assert.equal(s1.reason, null);
    assert.equal(s1.source, 'plan');
    assert.equal(s1.planId, 'plan-a');
    assert.equal(s1.planStatus, 'confirmed');
    assert.equal(s1.version, 'v1');
    assert.equal(s1.branch, 'version/v1');
    assert.equal(s1.order.group, 0);
    assert.equal(s1.order.slice, 0);

    assert.equal(out[1].group.key, 'plan-a/v1');
    assert.equal(out[1].group.order.slice, 1, 's2 是 v1 的第二片');
    assert.equal(out[2].group.key, 'plan-a/v2');
    assert.equal(out[2].group.order.group, 1);
    assert.equal(out[2].group.order.slice, 0);

    const h1 = out[3].group;
    assert.equal(h1.key, 'hotfix');
    assert.equal(h1.category, 'hotfix');
    assert.equal(h1.order.slice, -1, '非计划切片没有版本数组位置');
  });

  it('AC-01：分类抛出异常时保留 unknown，不伪装成 unassigned', () => {
    // `toSummary` 里 classifySliceOwnership 抛异常 → ownership 缺失 → group 为 unknown
    const out = groupAndOrderSlices(
      [{ id: 'x1', updatedAt: '2026-01-01T00:00:00.000Z' }],
      ADR181_PLANS,
    );
    const g = out[0].group;
    assert.equal(g.category, 'unknown');
    assert.equal(g.key, 'unknown');
    assert.notEqual(g.category, 'unassigned');
    assert.equal(g.planId, null);
    assert.equal(g.planStatus, null);
    assert.equal(g.version, null);
    assert.equal(g.branch, null);
    assert.equal(g.order.group, 5, 'unknown 排在最后');
    assert.equal(g.order.slice, -1);
  });

  it('AC-03：反转时间戳后行序不变', () => {
    const base: GroupRow[] = [
      {
        id: 's2',
        updatedAt: '2026-06-01T00:00:00.000Z',
        ownership: ownershipOf({
          category: 'planned',
          source: 'plan',
          planId: 'plan-a',
          planStatus: 'confirmed',
          version: 'v1',
          branch: 'version/v1',
          hits: [{ planId: 'plan-a', version: 'v1' }],
        }),
      },
      {
        id: 'h1',
        updatedAt: '2026-05-01T00:00:00.000Z',
        ownership: ownershipOf({
          category: 'hotfix',
          source: 'delivery',
          branch: 'version/v1',
          delivery: { kind: 'hotfix', targetBranch: 'version/v1', fixesRef: 'r1', reason: '急修' },
        }),
      },
      {
        id: 's1',
        updatedAt: '2026-02-01T00:00:00.000Z',
        ownership: ownershipOf({
          category: 'planned',
          source: 'plan',
          planId: 'plan-a',
          planStatus: 'confirmed',
          version: 'v1',
          branch: 'version/v1',
          hits: [{ planId: 'plan-a', version: 'v1' }],
        }),
      },
      {
        id: 'u1',
        updatedAt: '2026-03-01T00:00:00.000Z',
        ownership: ownershipOf({ category: 'unassigned', reason: 'draft', source: 'none' }),
      },
    ];
    const timestamps = base.map((r) => r.updatedAt).sort();
    const mirror = new Map(timestamps.map((t, i) => [t, timestamps[timestamps.length - 1 - i]]));
    const flipped = base.map((r) => ({
      ...r,
      updatedAt: mirror.get(r.updatedAt) ?? r.updatedAt,
    }));

    const forward = groupAndOrderSlices(base, ADR181_PLANS).map((r) => r.id);
    const reversed = groupAndOrderSlices(flipped, ADR181_PLANS).map((r) => r.id);
    assert.deepEqual(forward, ['s1', 's2', 'h1', 'u1'], 's1 先于 s2（数组序），尽管 s2 更新');
    assert.deepEqual(reversed, forward, '时间戳全反转后行序不变');
  });

  it('AC-02：非计划类别按固定类别序，类别内保持现有稳定顺序（updatedAt 倒序）', () => {
    const out = groupAndOrderSlices(
      [
        {
          id: 'h-old',
          updatedAt: '2026-01-01T00:00:00.000Z',
          ownership: ownershipOf({
            category: 'hotfix',
            source: 'delivery',
            branch: 'main',
            delivery: { kind: 'hotfix', targetBranch: 'main', fixesRef: 'r', reason: '急修' },
          }),
        },
        {
          id: 'u1',
          updatedAt: '2026-02-01T00:00:00.000Z',
          ownership: ownershipOf({ category: 'unassigned', reason: 'draft', source: 'none' }),
        },
        {
          id: 'h-new',
          updatedAt: '2026-03-01T00:00:00.000Z',
          ownership: ownershipOf({
            category: 'hotfix',
            source: 'delivery',
            branch: 'main',
            delivery: { kind: 'hotfix', targetBranch: 'main', fixesRef: 'r2', reason: '急修2' },
          }),
        },
        {
          id: 'b1',
          updatedAt: '2026-04-01T00:00:00.000Z',
          ownership: ownershipOf({ category: 'baseline', source: 'baseline' }),
        },
        {
          id: 'st1',
          updatedAt: '2026-05-01T00:00:00.000Z',
          ownership: ownershipOf({
            category: 'standalone',
            source: 'delivery',
            branch: 'main',
            delivery: { kind: 'standalone', targetBranch: 'main', reason: '独立' },
          }),
        },
      ],
      [],
    );
    assert.deepEqual(
      out.map((r) => r.id),
      ['h-new', 'h-old', 'st1', 'b1', 'u1'],
      '类别序：hotfix→standalone→baseline→unassigned；hotfix 组内 updatedAt 倒序',
    );
  });
});
