// ZD-066 回归测试 —— 规格「范围」章节里**一条 bullet 多个路径**不许被静默截断
//
// 病灶（NimRTC 1.4.x / Track R R1，2026-12-02）：
//
//   规格「范围」章节把多个路径写在**同一个列表条目**里：
//
//     ## 范围
//
//     - `src/engine/CMakeLists.txt`、`tests/CMakeLists.txt`（构建接线）
//     - `tests/test_r1_redundancy.cpp`、`tests/test_r1_redundancy_engine.cpp`（测试）
//
//   解析器**只收进第一个路径**，第二个被静默丢弃：
//
//     paths   = ["src/engine/CMakeLists.txt"]
//     dropped = []          ← 连 dropped 都没进
//
//   于是 `--refreeze` 报「规格提到 `tests/CMakeLists.txt`，但它不在写集里」，
//   而 `tests/CMakeLists.txt` **明明就写在规格里**。
//
// ── 为什么这是「授权边界被缩小」，不是「解析不完整」────────────────────
//
//   `freeze.ts` 的 `resolveEffectiveWrites()` 在 `--refreeze` 时
//   **用解析器的输出当写集的全部来源**（ADR-122 决策 1）。
//
//   所以丢路径 = **静默缩小 C9 的授权边界**：
//   规格里写了、人以为授权了、实际上 agent 改那个文件会被写集守卫拦下。
//
//   更糟的是报错信息把矛头指向**规格**（「规格提到 X，但它不在写集里」），
//   而规格是**对的** —— 人的第一反应是改规格 → 而 refreeze 会**再次从规格重推**
//   写集 → 新加的写集条目被覆盖 → 死循环。
//
//   实测代价：R1 切片在 `--refreeze` 阶段连续失败 3 次，
//   最终靠「一条列表只写一个路径」的人工改写绕过。
//
// ── 修法 ─────────────────────────────────────────────────────────────
//
//   改在**解析层**（与 ZD-020 / ZD-024 同取向 —— 解析层是唯一能拿到
//   确切证据的地方）：一条 bullet 内的**全部**反引号段都算候选路径。
//
// 这条测试独立成文件（不并进 ZD-024 那份）：
//   ZD-024 关心的是「裸文件名借同行的目录上下文」，
//   本条关心的是「一条 bullet 里多个反引号段」——判据不同。

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { parseScopePathsWithDrops } from '../src/core/spec/scope.js';
import { evaluateWriteSetCoverage } from '../src/core/spec/write-set.js';

/** 造一份「范围」章节 —— 只有这一章会被解析。 */
function scope(bullets: string[]): string {
  return ['## 范围', '', ...bullets, ''].join('\n');
}

describe('ZD-066 · 一条 bullet 多个路径', () => {
  it('顿号分隔：两个路径都要收进', () => {
    const r = parseScopePathsWithDrops(scope(['- `a.cpp`、`b.cpp`（说明）']));
    assert.deepEqual(r.paths, ['a.cpp', 'b.cpp'], `实际：${JSON.stringify(r.paths)}`);
  });

  it('顿号分隔 + 带目录：两个都要收进', () => {
    const r = parseScopePathsWithDrops(scope(['- `src/x/a.cpp`、`src/x/b.cpp`（说明）']));
    assert.deepEqual(r.paths, ['src/x/a.cpp', 'src/x/b.cpp'], `实际：${JSON.stringify(r.paths)}`);
  });

  it('空格分隔：两个都要收进（分隔符用空格也一样）', () => {
    const r = parseScopePathsWithDrops(scope(['- `src/x/a.cpp` `src/x/b.cpp`（说明）']));
    assert.deepEqual(r.paths, ['src/x/a.cpp', 'src/x/b.cpp'], `实际：${JSON.stringify(r.paths)}`);
  });

  it('跨目录：两个都要收进', () => {
    const r = parseScopePathsWithDrops(scope(['- `src/x/a.cpp`、`src/y/b.cpp`']));
    assert.deepEqual(r.paths, ['src/x/a.cpp', 'src/y/b.cpp'], `实际：${JSON.stringify(r.paths)}`);
  });

  it('glob + 具体路径混写：两个都要收进', () => {
    const r = parseScopePathsWithDrops(scope(['- `src/x/**`、`src/y/b.cpp`']));
    assert.deepEqual(r.paths, ['src/x/**', 'src/y/b.cpp'], `实际：${JSON.stringify(r.paths)}`);
  });

  it('一条里三个：全都要收进', () => {
    const r = parseScopePathsWithDrops(scope(['- `a.cpp`、`b.cpp`、`c.cpp`（说明）']));
    assert.deepEqual(r.paths, ['a.cpp', 'b.cpp', 'c.cpp'], `实际：${JSON.stringify(r.paths)}`);
  });

  it('端到端：解析结果喂给覆盖判据 → uncovered 为空（refreeze 能收全）', () => {
    // 这一条是**病灶的直接证词**：写集只有第一个路径时，
    // 覆盖判据会报第二个「不在写集里」——而规格明明写了它。
    const root = mkdtempSync(join(tmpdir(), 'zelto-zd066-'));
    try {
      mkdirSync(join(root, 'src', 'engine'), { recursive: true });
      mkdirSync(join(root, 'tests'), { recursive: true });
      writeFileSync(join(root, 'src', 'engine', 'CMakeLists.txt'), '', 'utf-8');
      writeFileSync(join(root, 'tests', 'CMakeLists.txt'), '', 'utf-8');

      const spec = scope(['- `src/engine/CMakeLists.txt`、`tests/CMakeLists.txt`（构建接线）']);
      const { paths } = parseScopePathsWithDrops(spec);

      // 写集 = 解析结果（refreeze 的真实语义）
      const coverage = evaluateWriteSetCoverage(paths, paths, root);
      assert.deepEqual(
        coverage.uncovered,
        [],
        `规格里的两个路径都必须被写集覆盖：${JSON.stringify(coverage.uncovered)}`,
      );
      assert.ok(
        paths.includes('tests/CMakeLists.txt'),
        '第二个路径必须进写集 —— 否则 refreeze 会静默缩小授权边界',
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('ZD-066 · 不许放松真判据（反向用例）', () => {
  it('一条里只有一个反引号段 → 行为与修复前一致', () => {
    const r = parseScopePathsWithDrops(scope(['- `src/x/a.cpp`']));
    assert.deepEqual(r.paths, ['src/x/a.cpp'], `实际：${JSON.stringify(r.paths)}`);
    assert.deepEqual(r.dropped, [], '不该有 dropped');
  });

  it('含空白的反引号段仍**不**被当成路径（ZD-006 语义不许被破坏）', () => {
    // 「`node --test tests/acceptance/x/acceptance.test.cjs`」是一整条命令。
    // 收进写集 → 冻结报「它不在写集里」→ 规格完全没问题却被拦。
    const r = parseScopePathsWithDrops(
      scope(['- `node --test tests/acceptance/x/acceptance.test.cjs`']),
    );
    assert.deepEqual(r.paths, [], `命令不该被当成路径：${JSON.stringify(r.paths)}`);
  });

  it('混合：命令 + 真路径 → 只收真路径', () => {
    const r = parseScopePathsWithDrops(scope(['- `node --test tests/a.test.js`、`src/x/a.cpp`']));
    assert.deepEqual(r.paths, ['src/x/a.cpp'], `实际：${JSON.stringify(r.paths)}`);
  });

  it('平路径分支行为不变：`src/modules/opus/**` 要收进', () => {
    const r = parseScopePathsWithDrops(scope(['- src/modules/opus/**']));
    assert.deepEqual(r.paths, ['src/modules/opus/**'], `实际：${JSON.stringify(r.paths)}`);
  });

  it('平路径分支行为不变：`Read the config file` 不收进（散文不是写集）', () => {
    const r = parseScopePathsWithDrops(scope(['- Read the config file']));
    assert.deepEqual(r.paths, [], `散文不该被收进：${JSON.stringify(r.paths)}`);
  });

  it('散文说明里的裸路径仍**不**被误收', () => {
    const r = parseScopePathsWithDrops(scope(['- 这个模块依赖 engine 的实现，不动别的']));
    assert.deepEqual(r.paths, [], `实际：${JSON.stringify(r.paths)}`);
  });

  it('多条目各一个路径：不受影响', () => {
    const r = parseScopePathsWithDrops(
      scope(['- `src/x/a.cpp`（说明）', '- `src/y/b.cpp`（说明）']),
    );
    assert.deepEqual(r.paths, ['src/x/a.cpp', 'src/y/b.cpp'], `实际：${JSON.stringify(r.paths)}`);
  });

  it('去重：同一个路径在一条里出现两次只收一次', () => {
    const r = parseScopePathsWithDrops(scope(['- `src/x/a.cpp`、`src/x/a.cpp`']));
    assert.deepEqual(r.paths, ['src/x/a.cpp'], `实际：${JSON.stringify(r.paths)}`);
  });
});
