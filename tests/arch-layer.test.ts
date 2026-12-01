// ADR-151：设计契约的「层」—— 环判据从「图上成环」改成「跨层成环」
//
// 这个文件测的是**判据本身有没有牙**：
//
//   - 同层互依 → 不算环，但**必须可见**（软偏离）
//   - 跨层真成环 → 仍然是环，仍然被拦（缺省 deny）
//   - 没声明层 → 行为与 ADR-151 之前**一字不差**
//
// 「反证」用例（同组第 6 条）是关键：把层去掉，环必须重新出现 ——
// 这证明判据不是把环一刀切掉。

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import {
  buildArchitectureReport,
  judgeArchGuard,
  type ModuleSpec,
  scanArchitecture,
} from '../src/core/arch/index.js';
import { parseDesignModules } from '../src/core/design/parse.js';
import { patchDesignBody } from '../src/core/design/patch.js';

/** 建一个临时项目：路径 → 内容 */
async function makeProject(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'zelto-arch-layer-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    await mkdir(join(full, '..'), { recursive: true });
    await writeFile(full, content, 'utf-8');
  }
  return root;
}

/**
 * 两个互相依赖的模块（同层时不该成环）。
 *
 * `core` 与 `plugins` 互相 import —— 正是 nimrtc-v14 那个
 * `core → plugins` 单点 include 的形状。
 *
 * 注意：这两个模块**互相声明了依赖** —— 否则会额外触发
 * `undeclared_dependency`（硬偏离），那是另一条判据的事，
 * 会把「同层互依是软偏离」这条结论淹没掉。
 * 「同层不放宽依赖声明」另有专门的用例覆盖（见下文）。
 */
const PEER_MODULES: ModuleSpec[] = [
  {
    name: 'core',
    description: '',
    filePatterns: ['src/core/**'],
    dependencies: ['plugins'],
    layer: 'stable-types',
  },
  {
    name: 'plugins',
    description: '',
    filePatterns: ['src/plugins/**'],
    dependencies: ['core'],
    layer: 'stable-types',
  },
];

const PEER_FILES: Record<string, string> = {
  'src/core/index.ts': "import { p } from '../plugins/index';\nexport const c = p;\n",
  'src/plugins/index.ts': "import { c } from '../core/index';\nexport const p = c;\n",
};

describe('ADR-151：同层互依不算环', () => {
  test('同层的两个模块互相依赖 → 不进 cycles，但有 layer_peer_dependency', async () => {
    const root = await makeProject(PEER_FILES);
    const scan = scanArchitecture(root, PEER_MODULES);
    const report = buildArchitectureReport(PEER_MODULES, scan);

    assert.equal(report.cycles.length, 0, '同层互依不该被当成环');

    const peers = report.deviations.filter((d) => d.kind === 'layer_peer_dependency');
    assert.equal(peers.length, 2, '两条边（core→plugins、plugins→core）都该可见');
    assert.equal(report.layerPeerDependencies.length, 2);
    assert.ok(
      report.layerPeerDependencies.includes('core→plugins'),
      `layerPeerDependencies 应含 core→plugins，实际 ${JSON.stringify(report.layerPeerDependencies)}`,
    );

    await rm(root, { recursive: true, force: true });
  });

  test('同层互依是软偏离 → report.ok 仍为 true，护栏不拦', async () => {
    const root = await makeProject(PEER_FILES);
    const scan = scanArchitecture(root, PEER_MODULES);
    const report = buildArchitectureReport(PEER_MODULES, scan);

    assert.equal(report.ok, true, '同层互依不该让报告变成「不一致」');

    const verdict = judgeArchGuard(report);
    assert.equal(verdict.blocked, false, '同层互依不该被拦');
    assert.equal(verdict.needsConfirm, false, '软偏离不该待确认');

    await rm(root, { recursive: true, force: true });
  });
});

describe('ADR-151：跨层真成环仍然被拦', () => {
  test('不同层的两个模块互相依赖 → 是 cycle，护栏拦', async () => {
    const root = await makeProject(PEER_FILES);
    // plugins 在**另一个**层
    const crossLayer: ModuleSpec[] = PEER_MODULES.map((m) =>
      m.name === 'plugins' ? { ...m, layer: 'impl' } : m,
    );
    const scan = scanArchitecture(root, crossLayer);
    const report = buildArchitectureReport(crossLayer, scan);

    assert.equal(report.cycles.length, 1, '跨层成环必须被找出来');
    assert.ok(
      report.deviations.some((d) => d.kind === 'cycle'),
      '应有 cycle 偏离',
    );
    assert.equal(
      report.deviations.filter((d) => d.kind === 'layer_peer_dependency').length,
      0,
      '跨层不该同时报同层互依',
    );

    const verdict = judgeArchGuard(report);
    assert.equal(verdict.blocked, true, '跨层真环必须被拦（缺省 deny）');

    await rm(root, { recursive: true, force: true });
  });

  test('部分声明层 → 层名不跨模块传染（没声明的自成一层）', async () => {
    const root = await makeProject(PEER_FILES);
    // 只有 core 声明了层，plugins 没声明 → 不同层 → 仍然是环
    const partial: ModuleSpec[] = PEER_MODULES.map((m) =>
      m.name === 'plugins' ? { ...m, layer: undefined } : m,
    );
    const scan = scanArchitecture(root, partial);
    const report = buildArchitectureReport(partial, scan);

    assert.equal(report.cycles.length, 1, '只有一个声明层 → 另一个自成一层 → 仍是环');

    await rm(root, { recursive: true, force: true });
  });
});

describe('ADR-151：缺省行为与 ADR-151 之前一字不差', () => {
  test('都没声明层 → 判成 cycle（存量设计零影响）', async () => {
    const root = await makeProject(PEER_FILES);
    const noLayer: ModuleSpec[] = PEER_MODULES.map((m) => ({ ...m, layer: undefined }));
    const scan = scanArchitecture(root, noLayer);
    const report = buildArchitectureReport(noLayer, scan);

    assert.equal(report.cycles.length, 1, '没声明层 = 各成一层 = 与之前一致');
    assert.ok(report.deviations.some((d) => d.kind === 'cycle'));
    assert.equal(report.layerPeerDependencies.length, 0);

    await rm(root, { recursive: true, force: true });
  });
});

describe('ADR-151：同层不放宽依赖声明', () => {
  test('同层互依但设计没声明 → 仍然报 undeclared_dependency', async () => {
    const root = await makeProject(PEER_FILES);
    // 两个模块都声明了层，但**都没声明依赖**
    const noDeps: ModuleSpec[] = PEER_MODULES.map((m) => ({ ...m, dependencies: [] }));
    const scan = scanArchitecture(root, noDeps);
    const report = buildArchitectureReport(noDeps, scan);

    const undeclared = report.deviations.filter((d) => d.kind === 'undeclared_dependency');
    assert.equal(undeclared.length, 2, '放同一层不等于豁免依赖声明 —— 该声明还得声明');

    await rm(root, { recursive: true, force: true });
  });
});

describe('ADR-151：层内成环仍可见', () => {
  test('同层的三个模块互相依赖 → 不进 cycles，但三条边都可见', async () => {
    const root = await makeProject({
      'src/a/index.ts': "import { b } from '../b/index';\nexport const a = b;\n",
      'src/b/index.ts': "import { c } from '../c/index';\nexport const b = c;\n",
      'src/c/index.ts': "import { a } from '../a/index';\nexport const c = a;\n",
    });
    const specs: ModuleSpec[] = [
      { name: 'a', description: '', filePatterns: ['src/a/**'], dependencies: [], layer: 'L1' },
      { name: 'b', description: '', filePatterns: ['src/b/**'], dependencies: [], layer: 'L1' },
      { name: 'c', description: '', filePatterns: ['src/c/**'], dependencies: [], layer: 'L1' },
    ];
    const scan = scanArchitecture(root, specs);
    const report = buildArchitectureReport(specs, scan);

    assert.equal(report.cycles.length, 0, '同层成环不算架构成环');
    assert.equal(report.layerPeerDependencies.length, 3, '三条边都可见');

    await rm(root, { recursive: true, force: true });
  });
});

// ─── 契约面：设计正文的「**层**」那一行 ────────────────────────────────────

describe('ADR-151：设计正文里的「**层**」', () => {
  test('解析「**层**」那一行', () => {
    const modules = parseDesignModules(
      [
        '### 核心基础层 (core)',
        '- **职责**：基础类型',
        '- **文件路径**：`src/core/**`',
        '- **依赖模块**：[无]',
        '- **层**：stable-types',
        '',
        '### 插件层 (plugins/hw)',
        '- **职责**：插件 seam',
        '- **文件路径**：`src/plugins/**`',
        '- **依赖模块**：[core]',
        '',
      ].join('\n'),
    );

    assert.equal(modules.length, 2);
    assert.equal(modules[0].layer, 'stable-types');
    // 没写「**层**」的那个模块 → 字段**缺席**（不是空串）
    assert.equal(modules[1].layer, undefined);
    assert.ok(!('layer' in modules[1]), '没声明层时字段应当缺席');
  });

  test('「**层**」写成散文时只取第一行', () => {
    const modules = parseDesignModules(
      [
        '### A',
        '- **职责**：x',
        '- **文件路径**：`src/a/**`',
        '- **依赖模块**：[无]',
        '- **层**：L1',
        '  这是补充说明，不属于层名',
        '',
      ].join('\n'),
    );
    assert.equal(modules[0].layer, 'L1');
  });

  test('没写「**层**」→ 与 ADR-151 之前完全一致（字段缺席）', () => {
    const modules = parseDesignModules(
      ['### A', '- **职责**：x', '- **文件路径**：`src/a/**`', '- **依赖模块**：[无]', ''].join(
        '\n',
      ),
    );
    assert.equal(modules[0].layer, undefined);
    assert.deepEqual(Object.keys(modules[0]).sort(), [
      'dependencies',
      'description',
      'filePatterns',
      'name',
    ]);
  });
});

describe('ADR-151：设计修正通道能设层', () => {
  const BODY = [
    '### 核心基础层 (core)',
    '- **职责**：基础类型',
    '- **文件路径**：`src/core/**`',
    '- **依赖模块**：[无]',
    '',
    '### 插件层 (plugins/hw)',
    '- **职责**：插件 seam',
    '- **文件路径**：`src/plugins/**`',
    '- **依赖模块**：[core]',
    '',
  ].join('\n');

  test('给已存在的模块补上层 → 正文里多出「**层**」那一行', () => {
    const result = patchDesignBody(BODY, [{ module: '核心基础层 (core)', layer: 'stable-types' }]);

    assert.equal(result.missing.length, 0);
    assert.ok(result.body.includes('- **层**：stable-types'), result.body);
    const layerChange = result.changed.find((c) => c.field === 'layer');
    assert.ok(layerChange, '应记一次层变更');
    assert.deepEqual(layerChange?.before, [], '之前没有层');
    assert.deepEqual(layerChange?.after, ['stable-types']);
  });

  test('改层 → 替换已有的那一行，不新增', () => {
    const first = patchDesignBody(BODY, [{ module: '核心基础层 (core)', layer: 'L1' }]);
    const second = patchDesignBody(first.body, [{ module: '核心基础层 (core)', layer: 'L2' }]);

    const occurrences = second.body.split('- **层**：').length - 1;
    assert.equal(occurrences, 1, '层那一行只该有一行');
    assert.ok(second.body.includes('- **层**：L2'));
    const layerChange = second.changed.find((c) => c.field === 'layer');
    assert.deepEqual(layerChange?.before, ['L1']);
    assert.deepEqual(layerChange?.after, ['L2']);
  });

  test('设层为空 → 删掉那一行（回到「自成一层」）', () => {
    const first = patchDesignBody(BODY, [{ module: '核心基础层 (core)', layer: 'L1' }]);
    const second = patchDesignBody(first.body, [{ module: '核心基础层 (core)', layer: '' }]);

    assert.ok(!second.body.includes('**层**'), second.body);
    const modules = parseDesignModules(second.body);
    assert.equal(modules[0].layer, undefined);
  });

  test('改完层 → 重新推导的 modules 与正文一致（body 是真源）', () => {
    const result = patchDesignBody(BODY, [{ module: '核心基础层 (core)', layer: 'stable-types' }]);
    const modules = parseDesignModules(result.body);
    assert.equal(modules[0].layer, 'stable-types');
    // result.modules 是重新推导的结果 —— 与正文一致
    assert.equal(result.modules[0].layer, 'stable-types');
  });
});

describe('ADR-151：连续设层不会插错段落', () => {
  // 实战证据（nimrtc-v14）：一条命令里连续给三个模块设层，
  // 第三个的「**层**」跑到了**自己**的「**文件路径**」前面 ——
  // 因为段落行号是快照，前一次插入把后面的行号全顶偏了。
  //
  // 这条用例就是那个 bug 的反证。

  const THREE = [
    '### A',
    '- **职责**：x',
    '- **文件路径**：`src/a/**`',
    '- **依赖模块**：无',
    '',
    '### B',
    '- **职责**：y',
    '- **文件路径**：`src/b/**`',
    '- **依赖模块**：无',
    '',
    '### C',
    '- **职责**：z',
    '- **文件路径**：`src/c/**`',
    '- **依赖模块**：无',
    '',
  ].join('\n');

  test('一次改三个模块 → 每个的「**层**」都落在自己段落里', () => {
    const result = patchDesignBody(THREE, [
      { module: 'A', layer: 'stable-types' },
      { module: 'B', layer: 'stable-types' },
      { module: 'C', layer: 'stable-types' },
    ]);

    assert.equal(result.changed.length, 3);

    const modules = parseDesignModules(result.body);
    assert.equal(modules.length, 3);
    for (const mod of modules) {
      assert.equal(mod.layer, 'stable-types', `${mod.name} 的层应当落对位置`);
    }

    // 「**层**」那一行必须在「**依赖模块**」之后、「### 下一个段」之前
    for (const section of result.body.split(/^### /m).slice(1)) {
      const lines = section.split('\n');
      const depIdx = lines.findIndex((l) => l.includes('**依赖模块**'));
      const layerIdx = lines.findIndex((l) => l.includes('**层**'));
      assert.ok(layerIdx > depIdx, `层行应在依赖行之后：${section.slice(0, 40)}`);
    }
  });

  test('一次改三个模块 → 每个的层值都写对了（没串）', () => {
    const result = patchDesignBody(THREE, [
      { module: 'A', layer: 'L1' },
      { module: 'B', layer: 'L2' },
      { module: 'C', layer: 'L3' },
    ]);

    const modules = parseDesignModules(result.body);
    assert.deepEqual(
      modules.map((m) => m.layer),
      ['L1', 'L2', 'L3'],
    );
  });
});
