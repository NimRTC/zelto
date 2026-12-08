// `zelto merge` 的**参数解析** —— 从 800 行闭包里拆出来的那份判据
//
// ── 为什么单独测 ────────────────────────────────────────────────────────
//
// 「什么算切片 id」这条判据此前埋在 `merge.ts` 的主处理函数深处
// （ADR-158 实施后是 863 行的闭包）。改别处都不会注意到它 ——
// 而它一旦漂移，后果是**用户可见的**：
//
//     zelto merge slice-a --target version/v2
//
// 若「version/v2」被当成切片 id，就会报
// 「Slice(s) not found: version/v2」——
// 而用户明明指定了一个**合法**的目标分支。
//
// 拆成独立模块后，这条判据**能被单独测** —— 不用起一整个 CLI 进程。

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { parseMergeArgs } from '../src/cli/commands/merge-args.js';

describe('zelto merge 的参数解析', () => {
  it('裸 id 就是 id', () => {
    const a = parseMergeArgs(['slice-a', 'slice-b']);
    assert.deepEqual(a.ids, ['slice-a', 'slice-b']);
  });

  it('选项本身不是 id', () => {
    const a = parseMergeArgs(['slice-a', '--json', '--dry-run']);
    assert.deepEqual(a.ids, ['slice-a']);
  });

  it('**带值选项的值**不是 id —— 这是最容易漂的一条', () => {
    // 病灶：`--target version/v2` 的「version/v2」被当成切片 id。
    const a = parseMergeArgs(['slice-a', '--target', 'version/v2']);
    assert.deepEqual(a.ids, ['slice-a'], '「version/v2」是 --target 的值，不是切片 id');
    assert.equal(a.targetOverride, 'version/v2');
  });

  it('每个带值选项的值都不算 id', () => {
    const a = parseMergeArgs([
      'slice-a',
      '--strategy',
      'merge_commit',
      '--target',
      'version/v2',
      '--plan',
      'plan-1',
      '--depends-on',
      'slice-a=slice-b',
    ]);
    assert.deepEqual(a.ids, ['slice-a'], `实际：${JSON.stringify(a.ids)}`);
    assert.equal(a.strategyOverride, 'merge_commit');
    assert.equal(a.targetOverride, 'version/v2');
    assert.equal(a.planArg, 'plan-1');
  });

  it('子命令名不是 id', () => {
    const a = parseMergeArgs(['plan', 'slice-a']);
    assert.deepEqual(a.ids, ['slice-a']);
    assert.equal(a.isPlanOnly, true);
    assert.equal(a.isStashOnly, false);
  });

  it('`stash` 子命令名不是 id', () => {
    const a = parseMergeArgs(['stash', 'slice-a']);
    assert.deepEqual(a.ids, ['slice-a']);
    assert.equal(a.isStashOnly, true);
    assert.equal(a.isPlanOnly, false);
  });

  it('布尔标志各归各位', () => {
    const a = parseMergeArgs(['slice-a', '--json', '--dry-run', '--push']);
    assert.equal(a.asJson, true);
    assert.equal(a.isDryRun, true);
    assert.equal(a.doPush, true);
  });

  it('没给的选项是「没有」而不是「空串」', () => {
    const a = parseMergeArgs(['slice-a']);
    assert.equal(a.asJson, false);
    assert.equal(a.isDryRun, false);
    assert.equal(a.doPush, false);
    assert.equal(a.strategyOverride, undefined);
    assert.equal(a.targetOverride, null);
    assert.equal(a.planArg, null);
  });

  it('选项**缺值**时不当成有值（fail closed —— 不猜）', () => {
    // `zelto merge slice-a --target` （后面没跟值）
    // → 不该把 `null` 当成「目标就是 null」，也不该把 undefined 当成有值。
    const a = parseMergeArgs(['slice-a', '--target']);
    assert.equal(a.targetOverride, null, '缺值 → 当作没给');
    assert.deepEqual(a.ids, ['slice-a']);
  });

  it('`--target` 后面跟的是选项时，那一项不是 id', () => {
    const a = parseMergeArgs(['slice-a', '--target', '--json']);
    assert.deepEqual(a.ids, ['slice-a'], '「--json」是选项，不是 --target 的值');
    assert.equal(a.targetOverride, '--json', '但值确实读到了（不猜，事实是什么就是什么）');
  });
});
