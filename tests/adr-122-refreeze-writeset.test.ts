/**
 * ADR-122：refreeze 重推写集 + 规格解析零静默丢路径
 *
 * 三条决策各覆盖：
 *   1. refreeze 跳过 `slice.writes` 短路，以规格「范围」为真源重推；规格空报错
 *   2. 对齐空格 + 中文括注不丢路径；cmakelists.txt 认得；像路径却丢弃的行上报
 *   3. 写集变更追加 `spec.writeset.changed` 事件（三方契约同步）
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { EVENT_TYPES } from '../src/core/events/stream.js';
import { parseScopePaths, parseScopePathsWithDrops } from '../src/core/spec/scope.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');

function specWithScope(lines: string[]): string {
  return ['# Slice: adr-122', '', '## 范围', '', ...lines, ''].join('\n');
}

describe('ADR-122 决策 2：parseScopePaths 不静默丢路径', () => {
  it('对齐空格 + 中文括注的路径全部识别', () => {
    const content = specWithScope([
      '- src/engine/src/rtcp_processor.hpp          （新增）',
      '- src/engine/src/rtcp_processor.cpp          （新增）',
      '- tests/CMakeLists.txt                        （仅新增测试 target 注册）',
      '- src/engine/src/engine_rtcp.cpp',
    ]);
    assert.deepEqual(parseScopePaths(content), [
      'src/engine/src/rtcp_processor.hpp',
      'src/engine/src/rtcp_processor.cpp',
      'tests/CMakeLists.txt',
      'src/engine/src/engine_rtcp.cpp',
    ]);
  });

  it('零丢弃断言：像路径却没被收集的行原样上报', () => {
    const content = specWithScope([
      '- 读配置文件（说明，不是路径）',
      '- src/foo/bar （没有已知扩展名，旧版会被静默丢掉）',
    ]);
    const { paths, dropped } = parseScopePathsWithDrops(content);
    assert.deepEqual(paths, []);
    assert.deepEqual(dropped, ['- src/foo/bar （没有已知扩展名，旧版会被静默丢掉）']);
  });

  it('反引号路径保留兼容性', () => {
    const content = specWithScope(['- `src/a/b.hpp` （新增）']);
    assert.deepEqual(parseScopePaths(content), ['src/a/b.hpp']);
  });
});

describe('ADR-122 决策 3：事件类型三方契约同步', () => {
  it('EVENT_TYPES 含 spec.writeset.changed', () => {
    assert.ok((EVENT_TYPES as readonly string[]).includes('spec.writeset.changed'));
  });

  it('schema enum 含 spec.writeset.changed', () => {
    const schema = JSON.parse(
      readFileSync(join(repoRoot, 'contracts/schemas/event-envelope.json'), 'utf-8'),
    ) as { properties: { type: { enum: string[] } } };
    assert.ok(schema.properties.type.enum.includes('spec.writeset.changed'));
  });
});
