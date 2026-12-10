// ADR-171：起跑前夹具预检与支持目录默认授权（规格模板层）
//
// 病灶（NimRTC B1，2026-12-10）：规格点名 examples/demo-p2p/** 的二进制为
// 视频源，但夹具不在写集内、起跑前无预检 —— agent 跑了约 90 分钟才撞墙。
// 撞墙时刻本应是第 0–2 分钟。
//
// 本文件钉住 ADR-171 的四条决策：
//   1. 目录分级写进模板（支持目录可写、产品目录严格、保护域不可授权）；
//   2. 夹具依赖清单结构化（文件级路径 + 可写/只读标注）；
//   3. freeze 时代码校验夹具与写集一致（可写须在写集、只读须显式、保护域拒绝）；
//   4. 规格声明的 preflight 烟雾命令由 `zelto run` 起跑前强制执行，失败拒跑。
//
// C3：判定确定性 —— 同样的输入永远得到同样的结论。

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { describePreflightFailure, runPreflightCommands } from '../src/cli/commands/core-slice.js';
import { evaluateFixtureConsistency } from '../src/core/lifecycle/freeze.js';
import { parseFixtureDependencies, parsePreflightCommands } from '../src/core/spec/scope.js';
import {
  buildAcceptanceSkeleton,
  DIRECTORY_GRADING,
  renderDirectoryGrading,
} from '../src/core/spec/skeleton.js';

const ROOT = process.cwd();
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf-8');

// ══════════════════════════════════════════════════════════════════════
// 验收 1 / 2 / 3 / 7：模板目录分级 + 夹具清单 + 不自动扩写集
// ══════════════════════════════════════════════════════════════════════

describe('ADR-171 决策一：目录分级写进模板', () => {
  const skeleton = buildAcceptanceSkeleton('adr-171', ['一条验收标准']);

  it('分级表包含支持目录（可写）', () => {
    const table = renderDirectoryGrading().join('\n');
    for (const dir of ['interop/**', 'tests/**', 'examples/**', 'tools/**', 'docs/**']) {
      assert.match(table, new RegExp(dir.replace(/[*]/g, '\\*')), `${dir} 必须在分级表里`);
    }
  });

  it('本片模块可写，其它产品 src 只读', () => {
    const table = renderDirectoryGrading().join('\n');
    assert.match(table, /src\/modules\/<本片模块>\/\*\*.*可写/);
    assert.match(table, /src\/\*\*（其他产品模块）.*只读/);
  });

  it('硬保护域标成不可授权（不是「可写」）', () => {
    const table = renderDirectoryGrading().join('\n');
    for (const dir of ['policy/**', '.zelto/**', '.github/workflows/**']) {
      const line = table.split('\n').find((l) => l.includes(dir));
      assert.ok(line, `${dir} 必须在分级表里`);
      assert.match(line as string, /硬保护域（不可授权）/);
    }
  });

  it('保护域即便误写进规格也不能当默认可写', () => {
    const protectedEntries = DIRECTORY_GRADING.filter((g) => g.level === 'protected');
    assert.equal(protectedEntries.length, 3);
    for (const g of protectedEntries) {
      assert.notEqual(g.level, 'writable');
    }
  });

  it('分级只落模板文字，不产出任何写集条目', () => {
    // 分级是**语义说明**，不是写集。它不该以任何「- 路径」形态进规格范围。
    const guideLines = skeleton.split('\n').filter((l) => /^\s*[-*]\s+`?[a-z]/.test(l));
    for (const line of guideLines) {
      assert.doesNotMatch(line, /^\s*[-*]\s+`?(interop|examples|tools|docs)\/\*\*`?\s*$/);
    }
  });
});

describe('ADR-171 决策二：夹具依赖清单到文件级', () => {
  const skeleton = buildAcceptanceSkeleton('adr-171', ['一条验收标准']);

  it('模板有夹具清单段与 preflight 段', () => {
    assert.match(skeleton, /## 夹具依赖清单/);
    assert.match(skeleton, /## 起跑前预检/);
  });

  it('示例含文件级条目与可写性标注', () => {
    assert.match(skeleton, /夹具：demo-p2p 二进制 \(examples\/demo-p2p\/\*\*\) —— 可写/);
    assert.match(skeleton, /夹具：参考音频 \(tests\/fixtures\/audio\.wav\) —— 只读/);
  });

  it('解析：可写夹具', () => {
    const spec = [
      '## 夹具依赖清单',
      '',
      '- 夹具：demo-p2p 二进制 (examples/demo-p2p/**) —— 可写（本片视频发送路径依赖它）',
    ].join('\n');
    const fixtures = parseFixtureDependencies(spec);
    assert.equal(fixtures.length, 1);
    assert.equal(fixtures[0].path, 'examples/demo-p2p/**');
    assert.equal(fixtures[0].writable, true);
    assert.equal(fixtures[0].readonlyExplicit, false);
  });

  it('解析：只读夹具与未表态夹具', () => {
    const spec = [
      '## 夹具依赖清单',
      '- 夹具：参考音频 (tests/fixtures/audio.wav) —— 只读',
      '- 夹具：模型权重 (tests/fixtures/model.bin)',
    ].join('\n');
    const [audio, model] = parseFixtureDependencies(spec);
    assert.equal(audio.readonlyExplicit, true);
    assert.equal(audio.writable, false);
    assert.equal(model.readonlyExplicit, false, '没标注 ≠ 只读');
    assert.equal(model.writable, false);
  });

  it('只读参考文档不会被误读成夹具', () => {
    const spec = ['## 范围', '- `examples/demo-p2p/demo-p2p.cpp`'].join('\n');
    assert.deepEqual(parseFixtureDependencies(spec), []);
  });
});

describe('ADR-171 决策三：preflight 声明解析', () => {
  it('反引号命令原样保留（含空格）', () => {
    const spec = [
      '## 起跑前预检',
      '',
      '- `node examples/demo-p2p/smoke.mjs --assert-frames`',
      '',
      '## 验收标准',
    ].join('\n');
    assert.deepEqual(parsePreflightCommands(spec), [
      'node examples/demo-p2p/smoke.mjs --assert-frames',
    ]);
  });

  it('「无」不算命令；未声明时为空', () => {
    assert.deepEqual(parsePreflightCommands('## 起跑前预检\n\n- 无\n'), []);
    assert.deepEqual(parsePreflightCommands('# Slice\n\n## 目的\n\n内容\n'), []);
  });

  it('裸命令按顺序解析，前一条失败即停', () => {
    const spec = [
      '## 起跑前预检',
      '- node -e "process.exit(0)"',
      '- node -e "process.exit(0)"',
    ].join('\n');
    const commands = parsePreflightCommands(spec);
    assert.equal(commands.length, 2);
  });
});

// ══════════════════════════════════════════════════════════════════════
// 验收 5：夹具声明与写集一致性由代码校验
// ══════════════════════════════════════════════════════════════════════

describe('ADR-171 决策二/四：夹具 × 写集一致性（freeze）', () => {
  const fixture = (
    path: string,
    extra: Partial<{ writable: boolean; readonlyExplicit: boolean }> = {},
  ) => ({
    name: path,
    path,
    writable: extra.writable ?? false,
    readonlyExplicit: extra.readonlyExplicit ?? true,
    line: `- 夹具：${path}`,
    lineNumber: 1,
  });

  it('可写夹具在写集内 → 通过', () => {
    const result = evaluateFixtureConsistency(
      [fixture('examples/demo-p2p/**', { writable: true })],
      ['examples/demo-p2p/demo-p2p.cpp'],
      ROOT,
    );
    assert.equal(result.ok, true, result.issues.join('\n'));
  });

  it('可写夹具不在写集内 → 拒绝，并给出两条出路', () => {
    const result = evaluateFixtureConsistency(
      [fixture('examples/demo-p2p/**', { writable: true })],
      ['src/core/spec/scope.ts'],
      ROOT,
    );
    assert.equal(result.ok, false);
    assert.match(result.issues[0], /不在写集内/);
    assert.ok(result.advisories.some((a) => a.includes('加进写集')));
  });

  it('只读夹具没显式标只读 → 拒绝（不表态 ≠ 只读）', () => {
    const result = evaluateFixtureConsistency(
      [fixture('tests/fixtures/audio.wav', { readonlyExplicit: false })],
      [],
      ROOT,
    );
    assert.equal(result.ok, false);
    assert.match(result.issues[0], /没有标注可写性/);
  });

  it('只读夹具显式标只读 → 通过（不需要在写集里）', () => {
    const result = evaluateFixtureConsistency([fixture('tests/fixtures/audio.wav')], [], ROOT);
    assert.equal(result.ok, true);
  });

  it('夹具落保护域 → 拒绝冻结（即便写集包含它，C5）', () => {
    for (const path of ['policy/fixture.json', '.zelto/fixture.bin', '.github/workflows/x.yml']) {
      const result = evaluateFixtureConsistency([fixture(path, { writable: true })], [path], ROOT);
      assert.equal(result.ok, false, `${path} 必须被拒`);
      assert.match(result.issues[0], /保护域/);
    }
  });

  it('freeze 编排真的接上了这道校验', () => {
    assert.match(read('src/core/lifecycle/freeze.ts'), /evaluateFixtureConsistency\(/);
  });
});

// ══════════════════════════════════════════════════════════════════════
// 验收 4：起跑前预检强制执行
// ══════════════════════════════════════════════════════════════════════

describe('ADR-171 决策三：preflight 由 zelto 确定性执行', () => {
  it('未声明命令 → 不强制（ok，且不跑任何东西）', () => {
    const result = runPreflightCommands([], ROOT);
    assert.equal(result.ok, true);
    assert.equal(result.results.length, 0);
    assert.equal(result.failed, null);
  });

  it('命令成功 → ok', () => {
    const result = runPreflightCommands(['node -e "process.exit(0)"'], ROOT);
    assert.equal(result.ok, true);
    assert.equal(result.results[0].exitCode, 0);
  });

  it('命令失败 → 拒绝，带退出码与输出', () => {
    const result = runPreflightCommands(
      ['node -e "console.error(\'fixture broken\'); process.exit(3)"'],
      ROOT,
    );
    assert.equal(result.ok, false);
    assert.equal(result.failed?.exitCode, 3);
    assert.match(result.failed?.output ?? '', /fixture broken/);
    assert.match(describePreflightFailure(result.failed!), /退出码 3/);
  });

  it('前一条失败即停（顺序是语义）', () => {
    const result = runPreflightCommands(
      ['node -e "process.exit(1)"', 'node -e "process.exit(0)"'],
      ROOT,
    );
    assert.equal(result.ok, false);
    assert.equal(result.results.length, 1, '失败之后不该继续跑');
  });

  it('zelto run 起跑前真的调用它，并写事件', () => {
    const source = read('src/cli/commands/core-slice.ts');
    assert.match(source, /parsePreflightCommands\(/);
    assert.match(source, /runPreflightCommands\(/);
    assert.match(source, /phase: 'preflight'/);
  });
});

// ══════════════════════════════════════════════════════════════════════
// 验收 6：amendment 通道闭环
// ══════════════════════════════════════════════════════════════════════

describe('ADR-171 决策四：amendment 通道同步核对', () => {
  it('同步核对函数存在且复用预约真源', () => {
    const source = read('src/cli/commands/write-set-sync.ts');
    assert.match(source, /export async function checkWriteSetSync/);
    assert.match(source, /ReservationStore/);
    // 缺预约必须被说出来（C9：fail closed）
    assert.match(source, /缺预约 fail closed/);
  });

  it('answer 路径仍在续跑前同步写集', () => {
    assert.match(read('src/cli/commands/question.ts'), /await syncWriteSet\(sliceId\)/);
  });
});
