// ADR-156 的回归测试 —— 三条「判定不该依赖不该依赖的东西」
//
// 这个文件钉住三件事，每一件都是**可证伪**的：
//
//   1. **弱摘要已死**（决策 1）
//      验收摘要不再用 `size + mtime`。那是个**可伪造的量**：
//      `touch -r` 保持 mtime 不变 + 等长内容替换 → 摘要逐字不变 →
//      冻结校验形同虚设。这个用例直接**改内容**（不改 size、不改 mtime）
//      然后断言摘要**变了**。
//
//   2. **分块哈希 == 整文件哈希**（决策 1）
//      分块只是**读取方式**不同，不是摘要算法不同。
//      所以已有切片的 `boundaryHash` **不需要重冻**，也不会产生漂移。
//      这个用例把这两条钉住 —— 将来谁改成分块「另一种算法」，这里会红。
//
//   3. **子目录跑 CLI 不假漂移**（决策 3）
//      `acceptance.dir` 是相对**仓库根**的路径。若 `repoRoot` 取
//      `process.cwd()`，人在仓库子目录跑 CLI 时验收目录解析不到 →
//      摘要变空 → 与冻结值不符 → **报假漂移**。
//      这个用例在子目录里算摘要，断言与仓库根算出的**逐字相同**。

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { hashContent, hashFileContent } from '../src/core/io/atomic-write.js';
import { computeAcceptanceDigest } from '../src/core/lifecycle/freeze.js';
import { resolveRepoRoot } from '../src/core/project/repo-root.js';

const TEST_DIR = join(tmpdir(), `zelto-adr156-${Date.now()}`);

before(async () => {
  await mkdir(join(TEST_DIR, 'acceptance'), { recursive: true });
  await mkdir(join(TEST_DIR, 'repo', '.git'), { recursive: true });
});

after(async () => {
  await rm(TEST_DIR, { recursive: true, force: true });
});

describe('ADR-156 决策 1：验收摘要一律内容哈希，没有弱摘要', () => {
  it('改了内容（size 不变、mtime 不变）→ 摘要必须变', async () => {
    const file = join(TEST_DIR, 'acceptance', 'case.test.ts');
    const original = 'export const a = 1;\n';
    await writeFile(file, original, 'utf-8');

    // ADR-159：验收内容由 `computeAcceptanceDigest` 单独承载
    // （不再混在 `computeBoundaryHash` 里 —— 见 ADR-159 §1.2）。
    // 被验的性质没变：**强摘要**，改内容必变。
    const before = computeAcceptanceDigest({ acceptance: { dir: 'acceptance' } }, TEST_DIR);

    // 等长替换 + 把 mtime 拨回原值 —— 这是弱摘要挡不住的那一手。
    await writeFile(file, 'export const a = 2;\n', 'utf-8');
    const stat = await import('node:fs/promises').then((fs) => fs.stat(file));
    await utimes(file, stat.atime, stat.mtime);

    const after = computeAcceptanceDigest({ acceptance: { dir: 'acceptance' } }, TEST_DIR);

    assert.notEqual(before, after, '内容改了、size 与 mtime 都没变，摘要却没变 → 弱摘要还在');
  });

  it('弱摘要标记已从实现里消失', async () => {
    const file = join(TEST_DIR, 'acceptance', 'case2.test.ts');
    await writeFile(file, 'export const b = 1;\n', 'utf-8');

    const slice = { writes: [], spec: {}, acceptance: { dir: 'acceptance' } };
    const digest = computeAcceptanceDigest(slice, TEST_DIR);

    assert.ok(digest !== null, '验收目录存在 → 摘要不该是 null');
    assert.ok(!digest.includes('weak:'), '摘要里出现了 weak: 标记 → 弱摘要还在');
  });
});

describe('ADR-156 决策 1：分块哈希 == 整文件哈希', () => {
  it('两种读法算出同一个 sha256（⇒ 已有切片无需重冻）', async () => {
    const file = join(TEST_DIR, 'acceptance', 'big.txt');
    // 造一个跨越分块边界的内容（分块 = 1MB）
    const content = 'x'.repeat(1024 * 1024 + 12345);
    await writeFile(file, content, 'utf-8');

    const chunked = hashFileContent(file);
    const whole = hashContent(content);

    assert.equal(chunked, whole, '分块哈希与整文件哈希不一致 → 已有切片会假漂移');
  });

  it('摘要格式与其它哈希一致（sha256: 前缀）', async () => {
    const file = join(TEST_DIR, 'acceptance', 'fmt.txt');
    await writeFile(file, 'hello\n', 'utf-8');

    assert.match(hashFileContent(file), /^sha256:[0-9a-f]{64}$/);
  });
});

describe('ADR-156 决策 3：仓库根统一，子目录跑不假漂移', () => {
  it('从子目录上溯能找到仓库根', async () => {
    const deep = join(TEST_DIR, 'repo', 'a', 'b', 'c');
    await mkdir(deep, { recursive: true });

    assert.equal(resolveRepoRoot(deep), join(TEST_DIR, 'repo'));
  });

  it('不在仓库里 → 退回起始目录（不编造一个根）', () => {
    const outside = join(TEST_DIR, 'not-a-repo');
    assert.equal(resolveRepoRoot(outside), outside);
  });

  it('子目录与仓库根算出的验收摘要相同', async () => {
    const repo = join(TEST_DIR, 'repo');
    await mkdir(join(repo, 'acceptance'), { recursive: true });
    await writeFile(join(repo, 'acceptance', 'a.test.ts'), 'export const x = 1;\n', 'utf-8');

    const slice = { acceptance: { dir: 'acceptance' } };

    // ADR-159：验收摘要由 `computeAcceptanceDigest` 承载。
    const fromRoot = computeAcceptanceDigest(slice, repo);
    const fromSub = computeAcceptanceDigest(slice, resolveRepoRoot(join(repo, 'src')));

    assert.equal(fromSub, fromRoot, '子目录算出的摘要与仓库根不同 → 假漂移还在');
  });
});

describe('ADR-156 决策 2：acceptance.frozenHash 死字段已清除', () => {
  it('切片读出来时不再带 acceptance.frozenHash', async () => {
    const { SliceStore } = await import('../src/core/slice/store.js');
    const slicesDir = await mkdtemp(join(tmpdir(), 'zelto-adr156-store-'));
    const store = new SliceStore(slicesDir);

    try {
      // 老切片的形态：JSON 里还留着那个死字段。
      const legacy = {
        id: 'legacy-slice',
        title: '老切片',
        state: 'draft',
        spec: { path: 'specs/slices/legacy-slice.md', frozenHash: null, frozenAt: null },
        acceptance: { dir: 'tests/acceptance/legacy-slice/', oracleSrc: null },
        baseCommit: null,
        drift: { detected: false, reason: null, at: null },
        trace: { requirements: [], contracts: [], tests: [] },
        traceWaiver: null,
        baseline: false,
        writes: [],
        runs: [],
        clarifyRounds: 0,
        stall: { class: null, autoResolved: 0, gateRetries: 0 },
        createdAt: '2026-12-03T00:00:00.000Z',
        updatedAt: '2026-12-03T00:00:00.000Z',
      };
      await writeFile(
        join(slicesDir, 'legacy-slice.json'),
        JSON.stringify(legacy, null, 2),
        'utf-8',
      );

      const read = await store.read('legacy-slice');
      assert.ok(
        !('frozenHash' in read.acceptance),
        '读出来还带 acceptance.frozenHash → 死字段没摘掉',
      );
    } finally {
      await rm(slicesDir, { recursive: true, force: true });
    }
  });

  it('新建切片不再写入 acceptance.frozenHash', async () => {
    const { SliceStore } = await import('../src/core/slice/store.js');
    const slicesDir = await mkdtemp(join(tmpdir(), 'zelto-adr156-create-'));
    const store = new SliceStore(slicesDir);

    try {
      const created = store.create('fresh-slice', '新切片');
      assert.ok(!('frozenHash' in created.acceptance), '新建切片还带 acceptance.frozenHash');
    } finally {
      await rm(slicesDir, { recursive: true, force: true });
    }
  });
});
