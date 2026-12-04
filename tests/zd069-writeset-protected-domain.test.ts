// ZD-069 回归测试 —— 准入层与运行时守卫必须**从同一个真源派生**
//
// 病灶（NimRTC R7，2026-12-03）：
//
//   `zelto check`（门禁①，准入层）**允许**把 `scripts/**` 写进切片写集，
//   但运行时 hook（policy engine）会**逐条 deny** —— 因为 `scripts/**`
//   是 zelto 内核硬编码的保护域。
//
//   结果：切片能冻结、能启动 agent，agent 却在第一次写文件时被拒，
//   只能把问题抛回来问人。**准入层本该拦住的那一刀，拦在了 agent 跑完之后。**
//
// ── 根因：两层保护域的语义不一致 ─────────────────────────────────────
//
//   内核的硬保护域（`core/policy/engine.ts` 的 `PROTECTED_PATTERNS`）
//   与准入层的判定（`core/spec/write-set.ts` 的 `writeSetHitsProtectedDomain`）
//   如果各维护一份清单，就会漂移。
//
//   病灶报告里说准入层「手写了四条枚举」—— 现在代码**已经**是从
//   `PROTECTED_PATTERNS` 派生的（修法 A 已落地）。
//   但那份**注释**还在写「policy/**、.zelto/**、AGENTS.md、.cursor/rules/**」
//   四条 —— **注释指向的清单与代码实际判定的清单不一致**，
//   而注释是下一个人改这里的依据。这条测试守住「注释不再漂移」。
//
// ── 附带修法 C：裸目录名 vs `目录/**` ────────────────────────────────
//
//   agent 的 `mkdir -p tests/acceptance/v1-4x-r7-measurement` 被拒，
//   理由是「不在写集内（允许：tests/acceptance/v1-4x-r7-measurement/**）」。
//
//   `**` 只匹配**目录下的条目**，不匹配目录本身。
//   这与 `resolveAcceptance()` 不一致 —— 验收那边
//   （`existsSync` + `isDirectory()`）会把裸目录当作合法的验收目标。
//
// ── 附带修法 D：被保护域遮蔽的策略规则必须**可见** ───────────────────
//
//   NimRTC 的 policy.yaml 里有一条明确允许 `scripts/**` 的规则，
//   但它**永远不会生效**（保护域优先级更高）—— 而没有任何地方告诉项目。
//   静默失效的规则比缺失的规则更危险：缺失的规则会让人知道
//   「scripts/ 不在允许范围」，而一条写着 "may write" 的死规则会让人**信了它**。

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { PROTECTED_PATTERNS } from '../src/core/policy/engine.js';
import { findShadowedRules, renderShadowedRules } from '../src/core/policy/shadowed-rules.js';
import { isInWriteSet, writeSetHitsProtectedDomain } from '../src/core/spec/write-set.js';

describe('ZD-069 修法 A · 准入层从 PROTECTED_PATTERNS 派生', () => {
  it('写集指向 scripts/** → 准入层必须拦住', () => {
    // 这是 ZD-069 的核心断言：准入层与运行时 hook 必须一致。
    // 两边都从 PROTECTED_PATTERNS 派生 → 不可能漂移。
    assert.equal(
      writeSetHitsProtectedDomain('scripts/**'),
      true,
      'scripts/** 在内核保护域里 —— 准入层必须与运行时 hook 一致地拦住',
    );
    assert.equal(writeSetHitsProtectedDomain('scripts/measure.py'), true);
    assert.equal(writeSetHitsProtectedDomain('scripts/'), true);
  });

  it('PROTECTED_PATTERNS 里的每一条，准入层都要拦住', () => {
    // **派生**关系的最强保证：对真源里的**每一条**都验一遍。
    // 只要内核往 PROTECTED_PATTERNS 里加一条，准入层就自动跟上 ——
    // 这正是修法 A 要消灭「漂移」的方式。
    const missed = PROTECTED_PATTERNS.filter((p) => !writeSetHitsProtectedDomain(p));
    assert.deepEqual(missed, [], `这些保护域条目准入层没拦住：${JSON.stringify(missed)}`);
  });

  it('不在保护域里的路径 → 准入层放行', () => {
    assert.equal(writeSetHitsProtectedDomain('tools/**'), false);
    assert.equal(writeSetHitsProtectedDomain('docs/out.md'), false);
    assert.equal(writeSetHitsProtectedDomain('src/engine/CMakeLists.txt'), false);
  });

  it('注释里不再列「四条」枚举 —— 指向唯一真源', () => {
    // 注释漂移是下一个人改错地方的原因。
    // 源码里那句「policy/**、.zelto/**、AGENTS.md、.cursor/rules/**」
    // 已经改成指向 `PROTECTED_PATTERNS`。
    // 这里用「行为」守住：真源里有、注释没提的那些条目（如 scripts/**）
    // 依然必须被拦住 —— 这就是「派生」的实际含义。
    assert.ok(PROTECTED_PATTERNS.includes('scripts/**'), 'scripts/** 必须留在内核保护域里');
  });
});

describe('ZD-069 修法 C · 裸目录名按目录语义判定', () => {
  const writes = ['tests/acceptance/v1-4x-r7-measurement/**'];

  it('`目录/**` 覆盖裸目录名本身（mkdir 那个目录）', () => {
    // 病灶：agent 的 `mkdir -p tests/acceptance/v1-4x-r7-measurement`
    // 被拒，理由是「不在写集内（允许：…/**）」。
    assert.equal(
      isInWriteSet('tests/acceptance/v1-4x-r7-measurement', writes),
      true,
      '目录本身落在 `目录/**` 的覆盖范围内 —— 与 resolveAcceptance() 的目录语义对齐',
    );
  });

  it('`目录/**` 仍然覆盖目录里的文件（边界没松）', () => {
    assert.equal(isInWriteSet('tests/acceptance/v1-4x-r7-measurement/a.test.js', writes), true);
  });

  it('**别的**目录仍然不放行（不许把边界放松成前缀匹配）', () => {
    assert.equal(isInWriteSet('tests/acceptance/other-dir', writes), false);
    assert.equal(isInWriteSet('tests/acceptance/other-dir/x.js', writes), false);
    assert.equal(isInWriteSet('src/main.cpp', writes), false);
  });

  it('`目录/` 形式本来就该覆盖裸目录名（既有行为）', () => {
    assert.equal(
      isInWriteSet('tests/acceptance/v1-4x-r7-measurement', [
        'tests/acceptance/v1-4x-r7-measurement/',
      ]),
      true,
    );
  });
});

describe('ZD-069 修法 D · 被保护域遮蔽的策略规则要可见', () => {
  const policy = {
    rules: [
      {
        id: 'allow-write-6',
        match: { path: 'scripts/**', operation: 'write' },
        action: 'allow' as const,
        basis: 'policy.yaml#allow-write-6',
      },
      {
        id: 'allow-src',
        match: { path: 'src/**', operation: 'write' },
        action: 'allow' as const,
        basis: 'policy.yaml#allow-src',
      },
      {
        id: 'deny-scripts',
        match: { path: 'scripts/**', operation: 'write' },
        action: 'deny' as const,
        basis: 'policy.yaml#deny-scripts',
      },
    ],
    protected: [...PROTECTED_PATTERNS],
  };

  it('永不生效的 allow 规则要被找出来', () => {
    const shadowed = findShadowedRules(policy);
    assert.equal(shadowed.length, 1, `实际：${JSON.stringify(shadowed)}`);
    assert.equal(shadowed[0].ruleId, 'allow-write-6');
    assert.equal(shadowed[0].protectedPattern, 'scripts/**');
  });

  it('不在保护域里的 allow 规则**不**算被遮蔽', () => {
    const shadowed = findShadowedRules(policy);
    assert.ok(
      !shadowed.some((s) => s.ruleId === 'allow-src'),
      'src/** 不在保护域里 —— 那条规则是真能生效的',
    );
  });

  it('deny 规则不算被遮蔽（保护域比 deny 更硬，遮蔽它不改变结论）', () => {
    const shadowed = findShadowedRules(policy);
    assert.ok(
      !shadowed.some((s) => s.ruleId === 'deny-scripts'),
      'deny 被遮蔽不改变任何结论 —— 不该报',
    );
  });

  it('只对人生效的规则不算被遮蔽（保护域拦的是 agent）', () => {
    const humanOnly = {
      rules: [
        {
          id: 'allow-human-scripts',
          match: { path: 'scripts/**', operation: 'write', harness: 'human' },
          action: 'allow' as const,
          basis: 'policy.yaml#allow-human-scripts',
        },
      ],
      protected: [...PROTECTED_PATTERNS],
    };
    assert.deepEqual(findShadowedRules(humanOnly), [], '人本来就能改 —— 不是冲突');
  });

  it('消息里要说清「这条规则永远不会生效」', () => {
    const text = renderShadowedRules(findShadowedRules(policy)).join('\n');
    assert.match(text, /永不生效|永远.*不会生效/, `实际：${text}`);
    assert.match(text, /scripts/, '要点名是哪个路径');
    assert.match(text, /保护域/, '要说清是保护域盖的');
  });

  it('没有被遮蔽的规则 → 不输出任何东西', () => {
    const clean = {
      rules: [
        {
          id: 'allow-src',
          match: { path: 'src/**', operation: 'write' },
          action: 'allow' as const,
          basis: 'policy.yaml#allow-src',
        },
      ],
      protected: [...PROTECTED_PATTERNS],
    };
    assert.deepEqual(renderShadowedRules(findShadowedRules(clean)), []);
  });
});
