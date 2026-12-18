import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';

import { skipUnlessContractLayer } from '../../helpers/judge-mode.js';

const ZELTO_CLI = join(process.cwd(), 'dist', 'cli', 'index.js');
const TEST_DIR = join(tmpdir(), `zelto-accept-admit-${Date.now()}`);
const ZELTO_DIR = join(TEST_DIR, '.zelto');
const SLICES_DIR = join(ZELTO_DIR, 'slices');
const EVENTS_DIR = join(ZELTO_DIR, 'events');
const LOCKS_DIR = join(ZELTO_DIR, 'locks');
const CONFIG_PATH = join(ZELTO_DIR, 'config.yaml');
const SPEC_DIR = join(TEST_DIR, 'specs', 'slices');
const POLICY_DIR = join(TEST_DIR, 'policy');

function zelto(...args: string[]): { stdout: string; stderr: string; status: number | null } {
  const result = spawnSync('node', [ZELTO_CLI, ...args], {
    cwd: TEST_DIR,
    encoding: 'utf-8',
    env: { ...process.env, ZELTO_DIR: TEST_DIR },
  });
  return { stdout: result.stdout.trim(), stderr: result.stderr.trim(), status: result.status };
}

function zeltoRaw(...args: string[]): { stdout: string; stderr: string; status: number | null } {
  const result = spawnSync('node', [ZELTO_CLI, ...args], {
    cwd: TEST_DIR,
    encoding: 'utf-8',
    env: { ...process.env, ZELTO_DIR: TEST_DIR },
  });
  return { stdout: result.stdout, stderr: result.stderr, status: result.status };
}

async function setupSlice(id: string, title: string, writes: string[], state: string) {
  const slice = {
    id,
    title,
    state,
    spec: {
      path: `specs/slices/${id}.md`,
      frozenHash: state === 'frozen' || state === 'running' ? `sha256:${id}-hash` : null,
      frozenAt: state === 'frozen' || state === 'running' ? new Date().toISOString() : null,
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
}

describe('zelto admit — acceptance tests', { concurrency: false }, () => {
  before(async () => {
    // Initialize test environment via zelto init
    await mkdir(SLICES_DIR, { recursive: true });
    await mkdir(EVENTS_DIR, { recursive: true });
    await mkdir(LOCKS_DIR, { recursive: true });
    await mkdir(SPEC_DIR, { recursive: true });
    await mkdir(POLICY_DIR, { recursive: true });

    // Write a minimal config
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

    // Write a minimal spec file
    await writeFile(join(SPEC_DIR, 'test-slice.md'), '# Test Slice\n\nTest spec', 'utf-8');
    await writeFile(join(SPEC_DIR, 'conflict-a.md'), '# Conflict A\n\nTest spec', 'utf-8');
    await writeFile(join(SPEC_DIR, 'conflict-b.md'), '# Conflict B\n\nTest spec', 'utf-8');
    await writeFile(join(SPEC_DIR, 'nonoverlap-a.md'), '# Non-overlap A\n\nTest spec', 'utf-8');
    await writeFile(join(SPEC_DIR, 'nonoverlap-b.md'), '# Non-overlap B\n\nTest spec', 'utf-8');
  });

  after(async () => {
    await rm(TEST_DIR, { recursive: true, force: true });
  });

  afterEach(cleanupSlices);

  // Clean up slice files between tests to avoid write-set cross-contamination
  async function cleanupSlices() {
    const entries = await readdir(SLICES_DIR).catch(() => []);
    for (const entry of entries) {
      await rm(join(SLICES_DIR, entry), { force: true });
    }
  }

  it('admits a frozen slice', async () => {
    await setupSlice('test-admit-frozen', 'Frozen slice', ['src/**/*.ts'], 'frozen');

    const result = zelto('admit', 'test-admit-frozen');
    assert.equal(result.status, 0, `Expected exit 0, got ${result.status}: ${result.stderr}`);
    assert.ok(
      result.stdout.includes('Admitted') || result.stdout.includes('admitted'),
      `Expected 'Admitted' in output, got: ${result.stdout}`,
    );
  });

  it('blocks a draft slice', async () => {
    await setupSlice('test-admit-draft', 'Draft slice', ['src/**/*.ts'], 'draft');

    const result = zeltoRaw('admit', 'test-admit-draft');
    assert.equal(result.status, 1, `Expected exit 1, got ${result.status}: ${result.stdout}`);
    assert.ok(
      result.stdout.includes('Blocked') ||
        result.stdout.includes('blocked') ||
        result.stderr.includes('must be'),
      `Expected blocked in output, got: ${result.stdout} ${result.stderr}`,
    );
  });

  // ADR-157 §3.2：准入期硬拦收窄到**契约层**（类型定义 / API 契约）。
  // 普通代码路径重叠不再挡准入 —— 合并期 `git merge-tree` 实测兜底。
  it('detects contract-layer write-set conflict', async () => {
    await setupSlice('test-conflict-a', 'Conflict A', ['src/core/**'], 'running');
    await setupSlice('test-conflict-b', 'Conflict B', ['src/core/types.ts'], 'frozen');

    const result = zeltoRaw('admit', 'test-conflict-b');
    assert.equal(result.status, 1, `Expected exit 1, got ${result.status}: ${result.stdout}`);
    assert.ok(
      result.stdout.includes('Blocked') ||
        result.stdout.includes('conflict') ||
        result.stdout.includes('blocked'),
      `Expected conflict in output, got: ${result.stdout} ${result.stderr}`,
    );
  });

  it('ADR-157: 普通代码路径重叠不再挡准入（放行，合并期实测兜底）', async (t) => {
    // 本断言只在 git ≥ 2.38 时成立（老 git 降级为路径级硬拦，见 ADR-157 §6.1）。
    if (!skipUnlessContractLayer(t)) return;
    await setupSlice('test-code-a', 'Code A', ['src/shared/**'], 'running');
    await setupSlice('test-code-b', 'Code B', ['src/shared/component.ts'], 'frozen');

    const result = zelto('admit', 'test-code-b');
    assert.equal(
      result.status,
      0,
      `普通代码路径重叠应放行 —— 拦住它就是让公共文件把并行度打塌。got ${result.status}: ${result.stdout} ${result.stderr}`,
    );
    assert.ok(
      result.stdout.includes('Admitted') || result.stdout.includes('admitted'),
      `Expected 'Admitted' in output, got: ${result.stdout}`,
    );
  });

  it('admits non-overlapping write-sets', async () => {
    await setupSlice('test-nonoverlap-a', 'Non-overlap A', ['src/core/**'], 'running');
    await setupSlice('test-nonoverlap-b', 'Non-overlap B', ['src/cli/**'], 'frozen');

    const result = zelto('admit', 'test-nonoverlap-b');
    assert.equal(result.status, 0, `Expected exit 0, got ${result.status}: ${result.stderr}`);
    assert.ok(
      result.stdout.includes('Admitted') || result.stdout.includes('admitted'),
      `Expected 'Admitted' in output, got: ${result.stdout}`,
    );
  });

  it('outputs valid JSON with --json flag', async () => {
    await setupSlice('test-admit-json', 'JSON test', ['src/**/*.ts'], 'frozen');

    const result = zelto('admit', 'test-admit-json', '--json');
    assert.equal(result.status, 0, `Expected exit 0, got ${result.status}: ${result.stderr}`);

    let parsed: { sliceId?: string; decision?: string };
    try {
      parsed = JSON.parse(result.stdout) as { sliceId?: string; decision?: string };
    } catch {
      assert.fail(`Expected valid JSON, got: ${result.stdout}`);
    }
    assert.equal(parsed.sliceId, 'test-admit-json');
    assert.ok(parsed.decision === 'admitted' || parsed.decision === 'blocked');
  });
});
