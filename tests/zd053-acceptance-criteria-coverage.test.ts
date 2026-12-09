// ZD-053 / ADR-166 回归测试：验收标准的编号与覆盖核对
//
// 钉住的语义：
//   - 编号是 opt-in：一条编号都没有 → 不适用（老规格零变化）；
//   - 一旦开始编号就必须完整：有编号条目时，没编号的条目判 missing；
//   - 断言名里带同一编号即算覆盖，`test.todo` 不算；
//   - 非测试可表达的条目由规格声明验证方（gate / checker / human），不判失败；
//   - 摘要逐条输出，不许省略。

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  type AcceptanceSourceFile,
  evaluateCriteriaCoverage,
  extractAcIdsFromAssertions,
  extractNumberedCriteria,
  formatCriteriaCoverage,
  normalizeAcId,
} from '../src/core/gate/criteria-coverage.js';

const SPEC_NUMBERED = [
  '## 目的',
  '',
  '演示。',
  '',
  '## 验收标准',
  '',
  '1. AC-01 用户可见的错误提示是中文。',
  '2. AC-02 门禁摘要逐条输出结论；验证方：gate。',
  '3. AC-3 非测试条目；验证方式：人工核对。',
  '4. AC-04 断言名里要有这个编号。',
].join('\n');

function file(content: string): AcceptanceSourceFile {
  return { path: 'tests/acceptance/x/acceptance.test.cjs', content };
}

describe('ZD-053 · 编号解析', () => {
  it('AC-1 / ac-01 归一成 AC-01', () => {
    assert.equal(normalizeAcId('AC-1'), 'AC-01');
    assert.equal(normalizeAcId('ac-01'), 'AC-01');
    assert.equal(normalizeAcId('AC_12'), 'AC-12');
  });

  it('抽条目时带出编号与验证方，续行并入上一条', () => {
    const spec = [
      '## 验收标准',
      '',
      '1. AC-01 第一条',
      '   续行说明。',
      '2. 没有编号的一条',
      '3. AC-03 人工验的一条；验证方：human',
    ].join('\n');
    const criteria = extractNumberedCriteria(spec);
    assert.equal(criteria.length, 3);
    assert.equal(criteria[0].id, 'AC-01');
    assert.match(criteria[0].text, /续行说明/);
    assert.equal(criteria[0].verifier, 'test');
    assert.equal(criteria[1].id, null);
    assert.equal(criteria[2].verifier, 'human');
  });

  it('没有验收标准章节 → 空', () => {
    assert.deepEqual(extractNumberedCriteria('## 目的\n\n内容\n'), []);
  });
});

describe('ZD-053 · 从断言名里取编号', () => {
  it('认 test / it / describe 和 .only 的名字', () => {
    const ids = extractAcIdsFromAssertions([
      file(
        [
          "test('AC-01 甲', () => {});",
          "it('AC-02 乙', () => {});",
          "describe.only('AC-03 丙', () => {});",
        ].join('\n'),
      ),
    ]);
    assert.deepEqual([...ids].sort(), ['AC-01', 'AC-02', 'AC-03']);
  });

  it('test.todo 和 test.skip 不算', () => {
    const ids = extractAcIdsFromAssertions([
      file(["test.todo('AC-05 还没写');", "test.skip('AC-06 跳过');"].join('\n')),
    ]);
    assert.equal(ids.size, 0);
  });
});

describe('ZD-053 · 覆盖判定', () => {
  it('一条编号都没有 → 不适用（老规格零变化）', () => {
    const spec = ['## 验收标准', '', '1. 第一条', '2. 第二条'].join('\n');
    const report = evaluateCriteriaCoverage(spec, [file("test('甲', () => {});")]);
    assert.equal(report.applicable, false);
    assert.equal(report.missing, 0);
    assert.match(report.reason ?? '', /opt-in/);
  });

  it('编号完整覆盖时全部 verified', () => {
    const spec = ['## 验收标准', '', '1. AC-01 甲', '2. AC-02 乙'].join('\n');
    const report = evaluateCriteriaCoverage(spec, [
      file(["test('AC-01 甲', () => {});", "test('AC-02 乙', () => {});"].join('\n')),
    ]);
    assert.equal(report.applicable, true);
    assert.equal(report.total, 2);
    assert.equal(report.verified, 2);
    assert.equal(report.missing, 0);
  });

  it('缺一个编号断言 → missing，门禁据此判失败', () => {
    const spec = ['## 验收标准', '', '1. AC-01 甲', '2. AC-02 乙'].join('\n');
    const report = evaluateCriteriaCoverage(spec, [file("test('AC-01 甲', () => {});")]);
    assert.equal(report.missing, 1);
    assert.equal(report.findings.find((f) => f.id === 'AC-02')?.status, 'missing');
  });

  it('有编号条目时，没编号的条目也算 missing（半套编号 = 不完整）', () => {
    const spec = ['## 验收标准', '', '1. AC-01 甲', '2. 忘了编号'].join('\n');
    const report = evaluateCriteriaCoverage(spec, [file("test('AC-01 甲', () => {});")]);
    assert.equal(report.missing, 1);
    assert.equal(report.findings[1].id, null);
    assert.match(report.findings[1].note ?? '', /没有编号/);
  });

  it('声明 gate / checker / human 的条目不判失败，但摘要是 unverified', () => {
    const report = evaluateCriteriaCoverage(SPEC_NUMBERED, [
      file(["test('AC-01 中文提示', () => {});", "test('AC-04 断言名', () => {});"].join('\n')),
    ]);
    assert.equal(report.verified, 2);
    assert.equal(report.unverified, 2);
    assert.equal(report.missing, 0);
  });

  it('todo 占位的编号不算覆盖', () => {
    const spec = ['## 验收标准', '', '1. AC-01 甲'].join('\n');
    const report = evaluateCriteriaCoverage(spec, [file("test.todo('AC-01 甲');")]);
    assert.equal(report.missing, 1);
  });
});

describe('ZD-053 · 摘要', () => {
  it('逐条输出，不省略', () => {
    const report = evaluateCriteriaCoverage(SPEC_NUMBERED, [file("test('AC-01 甲', () => {});")]);
    const lines = formatCriteriaCoverage(report);
    assert.match(lines[0], /验收编号覆盖/);
    // 首行 + 每条一行
    assert.equal(lines.length, report.findings.length + 1);
    for (const f of report.findings) {
      assert.ok(
        lines.some((l) => l.includes(f.id ?? '（无编号）')),
        `摘要必须包含 ${f.id ?? '（无编号）'}`,
      );
    }
  });

  it('不适用时只输出一行原因', () => {
    const report = evaluateCriteriaCoverage(['## 验收标准', '', '1. 甲'].join('\n'), []);
    const lines = formatCriteriaCoverage(report);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /不适用/);
  });
});
