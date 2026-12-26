// ADR-189 跨后端改绑 —— 校验、一次性、以及「谁赢」
//
// 这组用例守三件事：
//   1. 建的时候不猜：非法后端 / 同一后端 / 未知原因一律拒绝；
//   2. 用的时候不越权：`--adapter` 永远赢过盘上的指令；
//   3. 一次性：用过的记录不再被下一轮读到（否则「换过一次」会悄悄变成「以后都换」）。

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import {
  describeRebind,
  REBIND_DIR,
  type RebindRecord,
  RebindStore,
  resolveRunAdapter,
  validateRebindRequest,
} from '../src/core/rebind/index.js';

const KNOWN = ['claude-agent', 'claude-agent-sdk', 'cursor-agent', 'acp'] as const;

let root: string;

before(() => {
  root = mkdtempSync(join(tmpdir(), 'zelto-rebind-'));
});

after(() => {
  rmSync(root, { recursive: true, force: true });
});

function record(over: Partial<RebindRecord> = {}): RebindRecord {
  return {
    version: 1,
    sliceId: 'v1-halt',
    from: 'claude-agent',
    to: 'cursor-agent',
    reason: 'usage_limit',
    createdAt: '2026-12-27T00:00:00.000Z',
    createdBy: 'cli',
    consumedAt: null,
    consumedByRun: null,
    ...over,
  };
}

describe('建改绑的校验', () => {
  const base = {
    sliceId: 'v1-halt',
    to: 'cursor-agent',
    reason: 'usage_limit',
    knownAdapters: KNOWN,
    existing: null,
  };

  it('合法的请求通过', () => {
    assert.deepEqual(validateRebindRequest(base), []);
  });

  it('未知后端被拒，并列出可选值', () => {
    const problems = validateRebindRequest({ ...base, to: 'codex' });
    assert.equal(problems.length, 1);
    assert.match(problems[0] ?? '', /未知后端/);
    assert.match(problems[0] ?? '', /claude-agent/);
  });

  it('换到同一个后端被拒（那不是换人）', () => {
    const problems = validateRebindRequest({ ...base, from: 'cursor-agent', to: 'cursor-agent' });
    assert.ok(problems.some((p) => p.includes('正是原来的后端')));
  });

  it('未知原因被拒', () => {
    const problems = validateRebindRequest({ ...base, reason: 'because' });
    assert.ok(problems.some((p) => p.includes('未知原因')));
  });

  it('切片 id 带路径分隔符被拒', () => {
    const problems = validateRebindRequest({ ...base, sliceId: '../escape' });
    assert.ok(problems.some((p) => p.includes('只能包含')));
  });

  it('已有指向别处的未消费改绑时被拒（先 clear）', () => {
    const problems = validateRebindRequest({
      ...base,
      to: 'acp',
      existing: record({ to: 'cursor-agent' }),
    });
    assert.ok(problems.some((p) => p.includes('未消费的改绑')));
  });

  it('已有同目标的改绑可以重写（改的是理由）', () => {
    assert.deepEqual(
      validateRebindRequest({
        ...base,
        to: 'cursor-agent',
        existing: record({ to: 'cursor-agent' }),
      }),
      [],
    );
  });
});

describe('这一轮到底用谁', () => {
  it('--adapter 永远赢过盘上的指令', () => {
    const resolved = resolveRunAdapter('acp', record());
    assert.equal(resolved.adapter, 'acp');
    assert.equal(resolved.source, 'flag');
    assert.equal(resolved.notice, null);
  });

  it('没给 --adapter 时用待消费的改绑，并带一句解释', () => {
    const resolved = resolveRunAdapter(undefined, record({ why: 'Claude 额度见底' }));
    assert.equal(resolved.adapter, 'cursor-agent');
    assert.equal(resolved.source, 'rebind');
    assert.match(resolved.notice ?? '', /usage_limit/);
    assert.match(resolved.notice ?? '', /Claude 额度见底/);
  });

  it('已消费的改绑不再生效（一次性）', () => {
    const resolved = resolveRunAdapter(
      undefined,
      record({ consumedAt: '2026-12-27T01:00:00.000Z' }),
    );
    assert.equal(resolved.adapter, undefined);
    assert.equal(resolved.source, 'default');
  });

  it('什么都没有时交给默认值', () => {
    const resolved = resolveRunAdapter(undefined, null);
    assert.equal(resolved.adapter, undefined);
    assert.equal(resolved.source, 'default');
  });
});

describe('改绑记录落盘', () => {
  it('目录在 .zelto/rebind', () => {
    assert.equal(REBIND_DIR, join('.zelto', 'rebind'));
  });

  it('写入 / 读回 / 列出 / 清掉', () => {
    const store = new RebindStore(join(root, 'store'));
    store.put(record());
    assert.equal(store.get('v1-halt')?.to, 'cursor-agent');
    assert.equal(store.list().length, 1);

    const consumed = {
      ...record(),
      consumedAt: '2026-12-27T02:00:00.000Z',
      consumedByRun: 'run-1',
    };
    store.put(consumed);
    assert.equal(store.get('v1-halt')?.consumedByRun, 'run-1');

    assert.equal(store.clear('v1-halt'), true);
    assert.equal(store.get('v1-halt'), null);
    assert.equal(store.clear('v1-halt'), false);
  });

  it('切片 id 非法时读写都抛错（不静默写到别处）', () => {
    const store = new RebindStore(join(root, 'escape'));
    assert.throws(() => store.get('../etc/passwd'));
    assert.throws(() => store.put(record({ sliceId: '../etc/passwd' })));
  });

  it('列表里能看出待消费 / 已消费', () => {
    assert.match(describeRebind(record()), /待消费/);
    assert.match(describeRebind(record({ consumedAt: '2026-12-27T03:00:00.000Z' })), /已消费/);
  });
});
