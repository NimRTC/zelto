import type { PolicyPackTemplate } from './types.js';

/**
 * tdd —— 先写验收测试再实现。
 *
 * 放行测试与规格文件写入（TDD 的写测试/写规格阶段不该被当越界拦下），
 * 门禁先跑验收测试再跑全量测试。
 */
export const tddPack: PolicyPackTemplate = {
  name: 'tdd',
  description: '先写验收测试再实现：放行测试与规格写入，门禁先跑验收测试。',
  rules: [
    {
      id: 'tdd-allow-tests',
      match: { path: 'tests/**', operation: 'write' },
      action: 'allow',
      basis: 'policy-pack:tdd#tdd-allow-tests',
      guidance: 'TDD：验收测试先于实现写就，写测试不许被当越界拦下。',
    },
    {
      id: 'tdd-allow-specs',
      match: { path: 'specs/**', operation: 'write' },
      action: 'allow',
      basis: 'policy-pack:tdd#tdd-allow-specs',
      guidance: 'TDD：规格先行。',
    },
  ],
  gateCommands: [{ name: 'acceptance', run: 'node --test tests/acceptance/', phase: 'test' }],
};
