import type { PolicyPackTemplate } from './types.js';

/**
 * security —— 密钥与依赖安全。
 *
 * 拦下密钥文件写入版本库（deny 规则），门禁扫描暂存区里的明文密钥
 * 并审计依赖漏洞。全部规则都不触及保护域（AC-06）。
 */
export const securityPack: PolicyPackTemplate = {
  name: 'security',
  description: '密钥与依赖安全：拦下密钥文件写入，门禁扫描暂存区并审计依赖。',
  rules: [
    {
      id: 'security-deny-env',
      match: { path: '**/.env', operation: 'write' },
      action: 'deny',
      basis: 'policy-pack:security#security-deny-env',
      guidance: '密钥文件不许进版本库。',
    },
    {
      id: 'security-deny-credentials',
      match: { path: '**/credentials*.json', operation: 'write' },
      action: 'deny',
      basis: 'policy-pack:security#security-deny-credentials',
      guidance: '凭据文件不许进版本库。',
    },
  ],
  gateCommands: [
    {
      name: 'secret-scan',
      run: "git diff --cached | grep -niE 'secret|password|api[_-]?key|token' || true",
      phase: 'default',
    },
    {
      name: 'dep-audit',
      run: 'npm audit --audit-level=high',
      phase: 'default',
    },
  ],
};
