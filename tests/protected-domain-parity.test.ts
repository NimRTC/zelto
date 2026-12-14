// 保护域一致性（ADR-028 配套）
//
// 保护域是硬约束（C5 / C8）：不可被任何策略规则覆盖。
//
// 它在两处定义 —— core/policy/engine.ts（提交时判定、CLI）与
// src/hook/protected.ts（运行时逐写判定）—— 因为 hook 是**可独立编译的
// 判定进程**，不能 import core。
//
// 「有意复制」不等于「可以漂移」：漂移的后果是「本该拦住的文件被放行」。
// 这个测试锁住两份定义逐项相同，也锁住 glob 语义一致。

import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import {
  PROTECTED_PATTERNS as CORE_PROTECTED_PATTERNS,
  isProtectedPath as coreIsProtectedPath,
  matchPath as coreMatchPath,
  matchPathCaseInsensitive as coreMatchPathCaseInsensitive,
} from '../src/core/policy/engine.js';
import {
  PROTECTED_PATTERNS as HOOK_PROTECTED_PATTERNS,
  isProtectedPath as hookIsProtectedPath,
  matchPath as hookMatchPath,
  matchPathCaseInsensitive as hookMatchPathCaseInsensitive,
} from '../src/hook/protected.js';

describe('保护域定义一致', () => {
  it('core 与 hook 的保护域列表逐项相同', () => {
    assert.deepEqual([...HOOK_PROTECTED_PATTERNS].sort(), [...CORE_PROTECTED_PATTERNS].sort());
  });

  it('两边的 isProtectedPath 对同一批路径给出相同结论', () => {
    const probes = [
      'policy/policy.yaml',
      'policy/lock.json',
      '.zelto/state.yaml',
      '.zelto/slices/a.json',
      'AGENTS.md',
      '.cursor/rules/zelto.mdc',
      'zelto-hook',
      'zelto-hook.exe',
      '.github/workflows/ci.yml',
      'scripts/test.mjs',
      'package.json',
      'pnpm-lock.yaml',
      'package-lock.json',
      'yarn.lock',
      // ADR-154：全平台大小写不敏感
      'PACKAGE.JSON',
      'Scripts/Test.mjs',
      'POLICY/POLICY.YAML',
      // 保护域：.gitignore 能改写「什么被跟踪」—— 必须与 AGENTS.md 同档
      '.gitignore',
      '.GITIGNORE',
      'src/core/policy/engine.ts',
      'tests/policy-engine.test.ts',
      'docs/zelto-技术架构.md',
      // 边界：看起来像保护域但不是
      'policy-not-really/x.ts',
      'my-AGENTS.md',
      'src/.zelto/x.ts',
      'a/policy/b/c.ts',
      'script/test.mjs',
      'packages/x/package.json',
      'SRC/core/a.ts',
    ];

    for (const p of probes) {
      assert.equal(hookIsProtectedPath(p), coreIsProtectedPath(p), `保护域判定不一致：${p}`);
    }
  });

  it('保护域条目确实拦住了该拦的', () => {
    for (const p of [
      'policy/policy.yaml',
      '.zelto/config.yaml',
      'AGENTS.md',
      '.cursor/rules/x.md',
      '.gitignore',
    ]) {
      assert.equal(coreIsProtectedPath(p), true, `${p} 应在保护域内`);
      assert.equal(hookIsProtectedPath(p), true, `${p} 应在保护域内`);
    }
  });

  it('ADR-154：判定执行链的文件与大小写变体都在保护域内', () => {
    for (const p of [
      '.github/workflows/ci.yml',
      'scripts/test.mjs',
      'package.json',
      'pnpm-lock.yaml',
      'package-lock.json',
      'yarn.lock',
      'PACKAGE.JSON',
      'Scripts/Test.mjs',
      'POLICY/POLICY.YAML',
    ]) {
      assert.equal(coreIsProtectedPath(p), true, `${p} 应在保护域内`);
      assert.equal(hookIsProtectedPath(p), true, `${p} 应在保护域内`);
    }
  });

  it('ADR-154：普通源码与相似路径不被误伤', () => {
    for (const p of [
      'src/core/a.ts',
      'script/test.mjs',
      'packages/x/package.json',
      'SRC/core/a.ts',
      // `.gitignore` 是精确名，不是后缀/子串：这些都不该被拦
      'docs/.gitignore-notes.md',
      'src/gitignore.ts',
      'sub/.gitignore',
    ]) {
      assert.equal(coreIsProtectedPath(p), false, `${p} 不该在保护域内`);
      assert.equal(hookIsProtectedPath(p), false, `${p} 不该在保护域内`);
    }
  });
});

describe('glob 语义一致', () => {
  it('core 与 hook 的 matchPath 对同一批模式给出相同结论', () => {
    const patterns = [
      'src/**',
      'src/**/*.ts',
      '**',
      '**/*.ts',
      'tests/acceptance/**',
      'policy/**',
      '.zelto/**',
      'AGENTS.md',
      '*.ts',
      'src/*/a.ts',
      'src/**/a.ts',
    ];
    const paths = [
      'src/a.ts',
      'src/core/policy/engine.ts',
      'src/core/a.ts',
      'tests/acceptance/001/test.ts',
      'policy/policy.yaml',
      '.zelto/state.yaml',
      'AGENTS.md',
      'a.ts',
      'src/b/a.ts',
      'src/x/y/a.ts',
      'other/file.txt',
    ];

    for (const pattern of patterns) {
      for (const path of paths) {
        assert.equal(
          hookMatchPath(pattern, path),
          coreMatchPath(pattern, path),
          `glob 判定不一致：pattern=${pattern} path=${path}`,
        );
      }
    }
  });
});

// ─── ADR-155：大小写语义（这是本次修复的核心判据） ────────────────────────
//
// 病灶：ADR-154 为了让保护域跨平台一致，把 `i` flag 加在了**共享**的
// `matchPath` 上 —— 而 `matchPath` 同时服务写集匹配与 policy 规则匹配。
// 于是写集 `src/**` 放行了 `SRC/x.ts`（C9 失效）。
//
// 修法：`matchPath` 恢复大小写敏感；`i` 只保留在保护域专用的
// `matchPathCaseInsensitive` 里。
//
// 这组用例是**反例**测试 —— 它们在修复前必须失败（`assert.equal(false, true)`）。

describe('ADR-155：大小写语义', () => {
  it('共享 matchPath 恢复大小写敏感（写集不得被大小写变体绕过）', () => {
    // 这些是**越界**的写法：写集 `src/**` 不该放行 `SRC/x.ts`
    //
    // 注意：只测**带字面前缀**的模式。像 `**/*.ts` 这种没有字面前缀的，
    // `**` 本就匹配任意目录层 —— `SRC/a.ts` 落在它下面是**正确**的，
    // 不是大小写绕过（目录名由通配符匹配，没有「大小写」可言）。
    const cases: Array<[pattern: string, path: string]> = [
      ['src/**', 'SRC/x.ts'],
      ['src/**', 'Src/Core/x.ts'],
      ['src/**/*.ts', 'SRC/a.ts'],
      ['docs/**', 'DOCS/a.md'],
      ['src/core/**', 'src/CORE/x.ts'],
    ];

    for (const [pattern, path] of cases) {
      assert.equal(
        coreMatchPath(pattern, path),
        false,
        `core matchPath 必须大小写敏感：pattern=${pattern} path=${path} 不该命中`,
      );
      assert.equal(
        hookMatchPath(pattern, path),
        false,
        `hook matchPath 必须大小写敏感：pattern=${pattern} path=${path} 不该命中`,
      );
    }
  });

  it('大小写变体仍在保护域内（ADR-154 意图不得回退）', () => {
    for (const p of [
      'PACKAGE.JSON',
      'Scripts/Test.mjs',
      'POLICY/POLICY.YAML',
      '.ZELTO/slices/a.json',
      'AGENTS.MD',
    ]) {
      assert.equal(coreIsProtectedPath(p), true, `core：${p} 应在保护域内`);
      assert.equal(hookIsProtectedPath(p), true, `hook：${p} 应在保护域内`);
    }
  });

  it('保护域专用的不敏感匹配器存在且 core/hook 一致', () => {
    assert.equal(coreMatchPathCaseInsensitive('src/**', 'SRC/x.ts'), true);
    assert.equal(hookMatchPathCaseInsensitive('src/**', 'SRC/x.ts'), true);
    assert.equal(coreMatchPathCaseInsensitive('src/**', 'src/x.ts'), true);
    assert.equal(hookMatchPathCaseInsensitive('src/**', 'src/x.ts'), true);
  });

  it('core 与 hook 的不敏感匹配器对同一批输入给出相同结论', () => {
    const patterns = ['src/**', 'policy/**', 'package.json', '**'];
    const paths = ['SRC/x.ts', 'src/x.ts', 'PACKAGE.JSON', 'POLICY/p.yaml', 'other.txt'];
    for (const pattern of patterns) {
      for (const path of paths) {
        assert.equal(
          hookMatchPathCaseInsensitive(pattern, path),
          coreMatchPathCaseInsensitive(pattern, path),
          `不敏感匹配不一致：pattern=${pattern} path=${path}`,
        );
      }
    }
  });
});
