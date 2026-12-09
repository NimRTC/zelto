// ADR-167 / ZD-052 回归测试 —— 运行期一次性产物不进写集判定
//
// 病灶：写集的语义是「防止 agent 动别人的文件」，但实现上连
// 「构建日志、临时输出」也一起挡住了。守卫拦住的不是有害动作。
//
// 口径（人裁决，ADR-167）：
//   1. git-ignored 的路径算运行期产物；
//   2. 系统临时目录里的写入也算（canonical 落点为准）；
//   3. 显式 deny 规则仍然优先；
//   4. 保护域在产物豁免之前判（C5 一条不动）；
//   5. 判不出就不豁免（fail closed）。

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { judgeWriteTargets, parsePolicyRules } from '../src/hook/pretool.js';

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function makeRepo(gitignore: string): string {
  const root = mkdtempSync(join(tmpdir(), 'zelto-adr167-'));
  git(root, ['init', '-q']);
  writeFileSync(join(root, '.gitignore'), gitignore, 'utf-8');
  return root;
}

function baseCtx(root: string) {
  return {
    projectRoot: root,
    worktreeRoot: root,
    sliceId: 'slice-a',
    writes: ['src/**'],
    rules: null,
    policyVersion: 'sha256:test',
  };
}

describe('ADR-167 · git-ignored 路径算运行期产物', () => {
  it('写集外的 build/ 日志 → 放行（原来被判越界）', () => {
    const root = makeRepo('build/\n');
    try {
      const verdict = judgeWriteTargets([join(root, 'build', 'configure.log')], baseCtx(root));
      assert.equal(verdict.decision, 'allow', verdict.reason);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('写集外的普通文件 → 仍然拒绝（豁免不是全面放开）', () => {
    const root = makeRepo('build/\n');
    try {
      const verdict = judgeWriteTargets([join(root, 'src2', 'a.ts')], baseCtx(root));
      assert.equal(verdict.decision, 'deny');
      assert.equal(verdict.ruleId, 'writes:slice-a');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('不是 git 仓库 → 不豁免（fail closed）', () => {
    const root = mkdtempSync(join(tmpdir(), 'zelto-adr167-nogit-'));
    try {
      mkdirSync(join(root, 'build'));
      const verdict = judgeWriteTargets([join(root, 'build', 'x.log')], baseCtx(root));
      assert.equal(verdict.decision, 'deny');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('ADR-167 · 保护域优先于产物豁免（C5）', () => {
  it('.zelto/ 即使被 gitignore → 保护域照常拦', () => {
    // `.zelto/` 正是被整体忽略的目录 —— 先判产物再判保护域就会把它放行。
    const root = makeRepo('.zelto/\n');
    try {
      const verdict = judgeWriteTargets([join(root, '.zelto', 'slices', 'a.json')], baseCtx(root));
      assert.equal(verdict.decision, 'deny');
      assert.equal(verdict.ruleId, 'protected:0b');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('ADR-167 · 显式 deny 规则仍然优先', () => {
  it('策略显式 deny build/** → 产物照样被拦', () => {
    const root = makeRepo('build/\n');
    try {
      const rules = parsePolicyRules(
        [
          'rules:',
          '  - id: deny-build',
          '    match: { path: "build/**", operation: "write" }',
          '    action: deny',
          '    basis: "policy.yaml#deny-build"',
        ].join('\n'),
      );
      const verdict = judgeWriteTargets([join(root, 'build', 'x.log')], {
        ...baseCtx(root),
        rules,
      });
      assert.equal(verdict.decision, 'deny');
      assert.equal(verdict.ruleId, 'deny-build');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('策略只写 allow src/** → 产物不被兜底 default deny 拦', () => {
    const root = makeRepo('build/\n');
    try {
      const rules = parsePolicyRules(
        [
          'rules:',
          '  - id: allow-src',
          '    match: { path: "src/**", operation: "write" }',
          '    action: allow',
          '    basis: "policy.yaml#allow-src"',
        ].join('\n'),
      );
      const verdict = judgeWriteTargets([join(root, 'build', 'x.log')], {
        ...baseCtx(root),
        rules,
      });
      assert.equal(verdict.decision, 'allow', verdict.reason);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('ADR-167 · 系统临时目录', () => {
  it('临时目录里的日志 → 放行（即使不在写集里）', () => {
    const root = makeRepo('');
    try {
      const logPath = join(tmpdir(), `zelto-adr167-${process.pid}-${Date.now()}.log`);
      const verdict = judgeWriteTargets([logPath], baseCtx(root));
      assert.equal(verdict.decision, 'allow', verdict.reason);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('临时目录下的 `..` 逃逸 → 仍拒绝（判 canonical 落点，不判字符串）', () => {
    const root = makeRepo('');
    try {
      // 词法上以临时目录开头，canonical 后落在仓库根之外的地方。
      const target = join(tmpdir(), '..', `zelto-adr167-escape-${Date.now()}.log`);
      const verdict = judgeWriteTargets([target], baseCtx(root));
      // 落点不在临时目录里（也不在 worktree 里）→ 必须拒绝
      assert.equal(verdict.decision, 'deny');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
