// ADR-086 / ADR-092：门禁必须校验冻结基线。
//
// 病灶：冻结后改规格文件、改 writes / gateCommands，再跑 zelto gate
// 照跑不误 —— 门禁验的是「另一份东西」，绿了也是假的。
// 原来只有 zelto check 比哈希；gate 不比。本文件钉住 gate 这条判定。

import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { EventStream } from '../src/core/events/stream.js';
import { computeBoundaryHash, hashSpecFile } from '../src/core/lifecycle/freeze.js';
import { runGate } from '../src/core/lifecycle/gate.js';
import { SliceStore } from '../src/core/slice/store.js';

const DIR = join(
  tmpdir(),
  `zelto-gate-baseline-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
);
const SLICES = join(DIR, '.zelto', 'slices');
const EVENTS = join(DIR, '.zelto', 'events');
const SPEC = join(DIR, 'specs', 'slices', 'baseline.md');

const SPEC_V1 = '# 规格 v1\n冻结时的内容。\n';
const SPEC_V2 = '# 规格 v2\n冻结后被改了。\n';

describe('ADR-086/092 · gate 冻结基线校验', () => {
  let store: SliceStore;
  let events: EventStream;

  before(async () => {
    await mkdir(SLICES, { recursive: true });
    await mkdir(EVENTS, { recursive: true });
    await mkdir(join(DIR, 'specs', 'slices'), { recursive: true });
    store = new SliceStore(SLICES);
    events = new EventStream(EVENTS);
  });

  after(async () => {
    await rm(DIR, { recursive: true, force: true });
  });

  function config() {
    return {
      commands: [{ name: 'noop', run: 'node -e ""' }],
      timeoutSec: 30,
      retryMax: 0,
      gateRoot: DIR,
      requestSign: false,
    };
  }

  async function frozenSlice(id: string) {
    await writeFile(SPEC, SPEC_V1, 'utf-8');
    const s = store.create(id, 'e2e');
    s.state = 'frozen';
    s.writes = ['src/a.ts'];
    s.spec.path = SPEC.replace(/\\/g, '/');
    s.spec.frozenHash = hashSpecFile(SPEC);
    s.spec.frozenAt = new Date().toISOString();
    s.spec.gateCommands = [{ name: 'noop', run: 'node -e ""' }];
    s.spec.boundaryHash = computeBoundaryHash(s);
    await store.write(s);
    return s;
  }

  it('基线未变 → gate 正常放行（dry-run 不拦）', async () => {
    await frozenSlice('baseline-ok');
    const out = await runGate(
      { store, events, actor: 'cli', via: 'cli', repoRoot: DIR },
      'baseline-ok',
      config(),
      { dryRun: true },
    );
    assert.equal(out.ok, true, out.reason);
  });

  it('冻结后改规格文件 → gate 拒绝（code=frozen_baseline_drift）', async () => {
    const s = await frozenSlice('spec-drift');
    await writeFile(SPEC, SPEC_V2, 'utf-8');
    const out = await runGate(
      { store, events, actor: 'cli', via: 'cli', repoRoot: DIR },
      'spec-drift',
      config(),
      { dryRun: true },
    );
    assert.equal(out.ok, false);
    assert.equal(out.facts?.code, 'frozen_baseline_drift');
    // ADR-162 决策 2：措辞**不许断言未经证实的原因**。
    //
    // 原来这里断言「规格在冻结后被修改」—— 那是在**没查过**的情况下
    // 断言「有人改了规格」。真相可能是「基线从来没钉住」。
    // 所以现在的措辞只说**查得到的事实**（哈希对不上）+ 归因结果。
    const issues = (out.facts?.issues as string[] | undefined) ?? [];
    assert.ok(
      issues.some((i) => i.includes('规格内容与冻结基线不一致')),
      `issue 应说明「哈希对不上」这个事实，实际：${JSON.stringify(issues)}`,
    );
    assert.ok(
      !issues.some((i) => i.includes('规格在冻结后被修改')),
      '不许断言未经证实的「被修改」',
    );
    // 恢复，避免污染后面的用例
    await writeFile(SPEC, SPEC_V1, 'utf-8');
    await store.write(s);
  });

  it('冻结后改 writes → gate 拒绝（boundaryHash 漂移）', async () => {
    const s = await frozenSlice('writes-drift');
    s.writes = ['src/b.ts'];
    await store.write(s);
    const out = await runGate(
      { store, events, actor: 'cli', via: 'cli', repoRoot: DIR },
      'writes-drift',
      config(),
      { dryRun: true },
    );
    assert.equal(out.ok, false);
    assert.equal(out.facts?.code, 'frozen_baseline_drift');
    assert.ok(
      ((out.facts?.issues as string[] | undefined) ?? []).some((i) =>
        i.includes('门禁边界在冻结后被修改'),
      ),
    );
    s.writes = ['src/a.ts'];
    await store.write(s);
  });

  it('冻结后改 gateCommands → gate 拒绝（boundaryHash 漂移）', async () => {
    const s = await frozenSlice('cmd-drift');
    s.spec.gateCommands = [{ name: 'other', run: 'node -e "1"' }];
    await store.write(s);
    const out = await runGate(
      { store, events, actor: 'cli', via: 'cli', repoRoot: DIR },
      'cmd-drift',
      config(),
      { dryRun: true },
    );
    assert.equal(out.ok, false);
    assert.equal(out.facts?.code, 'frozen_baseline_drift');
    assert.ok(
      ((out.facts?.issues as string[] | undefined) ?? []).some((i) =>
        i.includes('门禁边界在冻结后被修改'),
      ),
    );
    s.spec.gateCommands = [{ name: 'noop', run: 'node -e ""' }];
    await store.write(s);
  });

  it('--retry 不绕过基线漂移', async () => {
    const s = await frozenSlice('retry-drift');
    s.writes = ['src/c.ts'];
    await store.write(s);
    const out = await runGate(
      { store, events, actor: 'cli', via: 'cli', repoRoot: DIR },
      'retry-drift',
      config(),
      { dryRun: true, retry: 2 },
    );
    assert.equal(out.ok, false);
    assert.equal(out.facts?.code, 'frozen_baseline_drift');
    s.writes = ['src/a.ts'];
    await store.write(s);
  });

  it('老切片没有 boundaryHash → 跳过边界校验（向后兼容）', async () => {
    const s = await frozenSlice('old-slice');
    s.spec.boundaryHash = null;
    s.writes = ['src/z.ts'];
    await store.write(s);
    const out = await runGate(
      { store, events, actor: 'cli', via: 'cli', repoRoot: DIR },
      'old-slice',
      config(),
      { dryRun: true },
    );
    assert.equal(out.ok, true, out.reason);
  });
});
