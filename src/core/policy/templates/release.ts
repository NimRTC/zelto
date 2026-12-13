import type { PolicyPackTemplate } from './types.js';

/**
 * release —— 发版门禁。
 *
 * 放行变更日志与版本计划写入，门禁依次跑全量测试、契约检查、策略锚点校验。
 *
 * 锚点校验（`zelto policy lock`）是 AC-05 的落地：策略被改过但没重新锚定时
 * `policy lock` 退出非零 —— 未锚定的策略直接让门禁拒绝开跑。
 */
export const releasePack: PolicyPackTemplate = {
  name: 'release',
  description: '发版门禁：全量测试 + 契约检查 + 策略锚点校验，过了才准发。',
  rules: [
    {
      id: 'release-allow-changelog',
      match: { path: 'CHANGELOG.md', operation: 'write' },
      action: 'allow',
      basis: 'policy-pack:release#release-allow-changelog',
      guidance: '发版需要维护变更日志。',
    },
    {
      id: 'release-allow-versions',
      match: { path: 'versions/**', operation: 'write' },
      action: 'allow',
      basis: 'policy-pack:release#release-allow-versions',
      guidance: '发版需要记录版本计划（ADR-056）。',
    },
  ],
  gateCommands: [
    { name: 'full-test', run: 'npm test', phase: 'test' },
    { name: 'contract-check', run: 'zelto contract check', phase: 'default' },
    { name: 'policy-anchor', run: 'zelto policy lock', phase: 'default' },
  ],
};
