// 验收测试 —— adr181-a-server-ownership-metadata（ADR-181 一期 A：服务端归属元数据与序位）。
// 真断言，无 todo/skip。跑 dist 产物（AGENTS.md：验收测试用真实构建）。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const DIST = path.join(ROOT, 'dist');

const { groupAndOrderSlices } = require(path.join(DIST, 'adapters', 'web', 'api.js'));

function ownershipOf(over) {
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

const ADR181_PLANS = [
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

test('AC-01 归属元数据：SliceSummary 携带 group 全字段；分类失败保留 unknown', () => {
  const out = groupAndOrderSlices(
    [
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
      { id: 'x1', updatedAt: '2026-02-01T00:00:00.000Z' },
    ],
    ADR181_PLANS,
  );

  const g = out[0].group;
  assert.equal(g.key, 'plan-a/v1');
  assert.equal(g.category, 'planned');
  assert.equal(g.reason, null);
  assert.equal(g.source, 'plan');
  assert.equal(g.planId, 'plan-a');
  assert.equal(g.planStatus, 'confirmed');
  assert.equal(g.version, 'v1');
  assert.equal(g.branch, 'version/v1');
  assert.equal(g.order.group, 0);
  assert.equal(g.order.slice, 0);

  const u = out[1].group;
  assert.equal(u.category, 'unknown');
  assert.equal(u.key, 'unknown');
  assert.notEqual(u.category, 'unassigned');
  assert.equal(u.planId, null);
  assert.equal(u.planStatus, null);
  assert.equal(u.version, null);
  assert.equal(u.branch, null);
  assert.equal(u.order.group, 5);
  assert.equal(u.order.slice, -1);
});

test('AC-02 服务端序位：计划内按数组位置排序与 updatedAt 无关，非计划按类别序', () => {
  const rows = [
    {
      id: 'h1',
      updatedAt: '2026-03-01T00:00:00.000Z',
      ownership: ownershipOf({
        category: 'hotfix',
        source: 'delivery',
        branch: 'version/v1',
        delivery: {
          kind: 'hotfix',
          targetBranch: 'version/v1',
          fixesRef: 'r1',
          reason: '急修',
        },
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
    '计划内按 slices[] 数组序，非计划按类别固定序，均与 updatedAt 无关',
  );
  assert.equal(out[1].group.order.slice, 1, 's2 是 v1 的第二片');
  assert.equal(out[2].group.order.group, 1, 'v2 是第二个计划组');
  assert.equal(out[3].group.order.slice, -1, 'hotfix 没有版本数组位置');

  const timestamps = rows.map((r) => r.updatedAt).sort();
  const mirror = new Map(timestamps.map((t, i) => [t, timestamps[timestamps.length - 1 - i]]));
  const flipped = rows.map((r) => ({ ...r, updatedAt: mirror.get(r.updatedAt) ?? r.updatedAt }));
  const reversed = groupAndOrderSlices(flipped, ADR181_PLANS).map((r) => r.id);
  assert.deepEqual(reversed, ['s1', 's2', 's3', 'h1', 'b1', 'u1'], '时间戳全反转后行序不变');

  const category = groupAndOrderSlices(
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
    category.map((r) => r.id),
    ['h-new', 'h-old', 'st1', 'b1', 'u1'],
    '类别序：hotfix→standalone→baseline→unassigned；hotfix 组内 updatedAt 倒序',
  );
});

test('AC-03 测试：tests/web-slices-cockpit.test.ts 断言字段齐备、保留 unknown、反转时间戳行序不变', () => {
  const src = fs.readFileSync(path.join(ROOT, 'tests', 'web-slices-cockpit.test.ts'), 'utf-8');
  assert.ok(
    src.includes('assert.equal(s1.order.group, 0)'),
    'AC-01 字段齐备断言：order.group 必须有',
  );
  assert.ok(
    src.includes("assert.notEqual(g.category, 'unassigned')"),
    'AC-01 分类失败保留 unknown、不伪装成 unassigned 的断言必须有',
  );
  assert.ok(
    src.includes('assert.deepEqual(reversed, forward,'),
    'AC-03 反转时间戳后行序不变的断言必须有',
  );
});
