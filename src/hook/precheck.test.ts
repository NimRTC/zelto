// Tests for src/hook/precheck.ts —— 本地 hook 预检加速（v3-hook-cache）
//
// 覆盖验收标准 AC-01～AC-07：
//   AC-01 缓存命中（第二次计算次数为 0）
//   AC-02 输入变化确定性失效（重算且结果反映新输入）
//   AC-03 命中与强制未命中两条路径判定完全一致
//   AC-04 缓存缺失/损坏/不可写 → 安全退化，不抛裸错
//   AC-05 并发预检后缓存文件原子可解析
//   AC-06 并行与串行结果完全一致
//   AC-07 分档口径（本地轻量 / CI 完整）+ 默认档位为 ci
//
// 运行方式（本文件在 src/hook/ 下，不在 pnpm test 的自动收集范围）：
//   node --test dist-test/src/hook/precheck.test.js

import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  aggregatePrecheckVerdicts,
  buildPrecheckKey,
  collectFullScanFiles,
  createContentHashReader,
  createPrecheckStats,
  judgeTargetWithCache,
  precheckCachePath,
  precheckTargets,
  precheckTier,
  precheckTierFromEnv,
  readPrecheckVerdict,
  resolvePrecheckCacheDir,
} from './precheck.js';
import type { PreToolContext, PreToolVerdict } from './pretool.js';

interface Project {
  base: string;
  projectRoot: string;
  worktreeRoot: string;
}

function makeProject(): Project {
  const base = mkdtempSync(join(tmpdir(), 'zelto-precheck-'));
  const projectRoot = join(base, 'repo');
  const worktreeRoot = join(projectRoot, 'wt');
  mkdirSync(join(worktreeRoot, 'src'), { recursive: true });
  mkdirSync(join(worktreeRoot, 'docs'), { recursive: true });
  mkdirSync(join(projectRoot, '.zelto'), { recursive: true });
  return { base, projectRoot, worktreeRoot };
}

function makeCtx(p: Project, overrides: Partial<PreToolContext> = {}): PreToolContext {
  return {
    projectRoot: p.projectRoot,
    worktreeRoot: p.worktreeRoot,
    sliceId: 'slice-a',
    writes: ['src/**'],
    rules: null,
    policyVersion: 'sha256:test',
    ...overrides,
  };
}

async function withProject(fn: (p: Project) => Promise<void>): Promise<void> {
  const p = makeProject();
  try {
    await fn(p);
  } finally {
    rmSync(p.base, { recursive: true, force: true });
  }
}

describe('precheck —— 缓存 key（R1/R2）', () => {
  it('key 由判定输入确定性摘要决定：同输入同 key，任一输入变即变', () => {
    const base = {
      policyVersion: 'sha256:p',
      sliceId: 'slice-a',
      writes: ['src/**'],
      worktreeRoot: '/repo/wt',
      targetRel: 'src/a.ts',
      relatedContentHash: null,
      gitIgnored: false,
      canonicalRel: 'src/a.ts',
    };
    assert.equal(buildPrecheckKey(base), buildPrecheckKey(base));
    assert.notEqual(
      buildPrecheckKey(base),
      buildPrecheckKey({ ...base, policyVersion: 'sha256:q' }),
    );
    assert.notEqual(buildPrecheckKey(base), buildPrecheckKey({ ...base, writes: ['docs/**'] }));
    assert.notEqual(buildPrecheckKey(base), buildPrecheckKey({ ...base, targetRel: 'src/b.ts' }));
    assert.notEqual(
      buildPrecheckKey(base),
      buildPrecheckKey({ ...base, relatedContentHash: 'sha256:abc' }),
    );
    // ZD-080：git 忽略状态与 canonical 路径都是判定输入，变一个 key 就必须变
    assert.notEqual(buildPrecheckKey(base), buildPrecheckKey({ ...base, gitIgnored: true }));
    assert.notEqual(buildPrecheckKey(base), buildPrecheckKey({ ...base, canonicalRel: null }));
  });
});

describe('precheck —— 缓存命中与失效（AC-01/AC-02）', () => {
  it('AC-01：同一输入连续预检两次，第二次命中缓存、不重复计算，两次判定一致', async () => {
    await withProject(async (p) => {
      writeFileSync(join(p.worktreeRoot, 'src', 'a.ts'), 'const a = 1;\n', 'utf-8');
      const cacheDir = resolvePrecheckCacheDir(p.projectRoot);
      const stats = createPrecheckStats();
      const target = join(p.worktreeRoot, 'src', 'a.ts');

      const first = await judgeTargetWithCache(target, makeCtx(p), { cacheDir, stats });
      assert.equal(first.decision, 'allow');
      assert.equal(stats.computed, 1);

      const second = await judgeTargetWithCache(target, makeCtx(p), { cacheDir, stats });
      assert.equal(stats.computed, 1, '第二次必须命中缓存、不重复计算');
      assert.equal(stats.hits, 1);
      assert.deepEqual(second, first);
    });
  });

  it('AC-02：改动写集预约后缓存不命中，按新输入重算且结果反映新输入', async () => {
    await withProject(async (p) => {
      writeFileSync(join(p.worktreeRoot, 'src', 'a.ts'), 'const a = 1;\n', 'utf-8');
      const cacheDir = resolvePrecheckCacheDir(p.projectRoot);
      const stats = createPrecheckStats();
      const target = join(p.worktreeRoot, 'src', 'a.ts');

      const first = await judgeTargetWithCache(target, makeCtx(p), { cacheDir, stats });
      assert.equal(first.decision, 'allow');
      assert.equal(stats.computed, 1);

      // 写集从 src/** 收窄到 src/core/**，同一目标不再在写集内
      const narrowed = makeCtx(p, { writes: ['src/core/**'] });
      const second = await judgeTargetWithCache(target, narrowed, { cacheDir, stats });
      assert.equal(stats.computed, 2, '输入（写集）变化后必须重算');
      assert.equal(second.decision, 'deny');
      assert.equal(second.ruleId, 'writes:slice-a');
    });
  });

  it('AC-02b：目标文件内容变化同样使 key 失效（相关文件内容哈希分量）', async () => {
    await withProject(async (p) => {
      const file = join(p.worktreeRoot, 'src', 'a.ts');
      writeFileSync(file, 'const a = 1;\n', 'utf-8');
      const cacheDir = resolvePrecheckCacheDir(p.projectRoot);
      const stats = createPrecheckStats();
      const contentHash = createContentHashReader(p.worktreeRoot);

      await judgeTargetWithCache(file, makeCtx(p), { cacheDir, contentHash, stats });
      assert.equal(stats.computed, 1);

      writeFileSync(file, 'const a = 2;\n', 'utf-8');
      const verdict = await judgeTargetWithCache(file, makeCtx(p), {
        cacheDir,
        contentHash,
        stats,
      });
      assert.equal(stats.computed, 2, '文件内容变化后必须重算');
      assert.equal(verdict.decision, 'allow');
    });
  });
});

describe('precheck —— 结果等价与安全退化（AC-03/AC-04）', () => {
  it('AC-03：同一输入，缓存命中与强制不命中两条路径给出完全一致的判定（含理由）', async () => {
    await withProject(async (p) => {
      writeFileSync(join(p.worktreeRoot, 'docs', 'n.md'), 'n', 'utf-8');
      const c = makeCtx(p, { writes: ['docs/**'] });
      const cacheDir = resolvePrecheckCacheDir(p.projectRoot);
      const target = join(p.worktreeRoot, 'docs', 'n.md');

      const warmStats = createPrecheckStats();
      await judgeTargetWithCache(target, c, { cacheDir, stats: warmStats });
      const hit = await judgeTargetWithCache(target, c, { cacheDir, stats: warmStats });
      assert.equal(warmStats.hits, 1, '热缓存应命中');

      const coldStats = createPrecheckStats();
      const miss = await judgeTargetWithCache(target, c, {
        cacheDir,
        useCache: false,
        stats: coldStats,
      });
      assert.equal(coldStats.computed, 1);

      assert.deepEqual(hit, miss);
    });
  });

  it('AC-04：删除或写坏缓存文件后，预检仍给出正确判定，且不抛裸错', async () => {
    await withProject(async (p) => {
      writeFileSync(join(p.worktreeRoot, 'src', 'a.ts'), 'const a = 1;\n', 'utf-8');
      const cacheDir = resolvePrecheckCacheDir(p.projectRoot);
      const c = makeCtx(p);
      const target = join(p.worktreeRoot, 'src', 'a.ts');
      const key = buildPrecheckKey({
        policyVersion: c.policyVersion,
        sliceId: c.sliceId,
        writes: c.writes,
        worktreeRoot: c.worktreeRoot,
        targetRel: 'src/a.ts',
        relatedContentHash: null,
        gitIgnored: false,
        canonicalRel: 'src/a.ts',
      });
      const cacheFile = precheckCachePath(cacheDir, key);

      await judgeTargetWithCache(target, c, { cacheDir });
      assert.ok(existsSync(cacheFile), '首次预检应写入缓存文件');

      rmSync(cacheFile);
      const afterDelete = await judgeTargetWithCache(target, c, { cacheDir });
      assert.equal(afterDelete.decision, 'allow');

      writeFileSync(cacheFile, 'not json{{{{', 'utf-8');
      const afterCorrupt = await judgeTargetWithCache(target, c, { cacheDir });
      assert.equal(afterCorrupt.decision, 'allow', '缓存损坏必须静默退化重算');
    });
  });
});

describe('precheck —— ZD-080 缓存失效（git 忽略状态是判定输入）', () => {
  it('ZD-080：git 忽略状态变化时缓存必须失效（allow→deny 与 deny→allow 两个方向）', async () => {
    await withProject(async (p) => {
      execFileSync('git', ['init', '-q'], { cwd: p.worktreeRoot });
      writeFileSync(join(p.worktreeRoot, 'src', 'a.ts'), 'a', 'utf-8');
      const gitignore = join(p.worktreeRoot, '.gitignore');
      const cacheDir = resolvePrecheckCacheDir(p.projectRoot);
      const c = makeCtx(p, { writes: ['docs/**'] });
      const target = join(p.worktreeRoot, 'src', 'a.ts');
      const opts = { cacheDir, canonicalRel: () => 'src/a.ts' };

      // 方向一：先「被忽略」（运行期产物 → 跳过写集 → allow），再不再忽略（应 deny）
      writeFileSync(gitignore, 'src/a.ts\n', 'utf-8');
      const first = await judgeTargetWithCache(target, c, opts);
      assert.equal(first.decision, 'allow');

      writeFileSync(gitignore, '', 'utf-8');
      const second = await judgeTargetWithCache(target, c, opts);
      assert.equal(second.decision, 'deny', '不再被忽略后必须重算并拒绝（不许 fail-open）');

      // 方向二：冷缓存下先 deny（不被忽略），再被忽略后应 allow
      writeFileSync(gitignore, '', 'utf-8');
      const cold = await judgeTargetWithCache(target, c, { ...opts, useCache: false });
      assert.equal(cold.decision, 'deny');

      writeFileSync(gitignore, 'src/a.ts\n', 'utf-8');
      const afterIgnored = await judgeTargetWithCache(target, c, opts);
      assert.equal(afterIgnored.decision, 'allow', '被忽略后必须重算为放行');
    });
  });
});

describe('precheck —— 并发原子写（AC-05）', () => {
  it('AC-05：并发两个预检后，缓存文件是可解析的完整内容，且与判定一致', async () => {
    await withProject(async (p) => {
      writeFileSync(join(p.worktreeRoot, 'src', 'a.ts'), 'const a = 1;\n', 'utf-8');
      const cacheDir = resolvePrecheckCacheDir(p.projectRoot);
      const c = makeCtx(p);
      const target = join(p.worktreeRoot, 'src', 'a.ts');

      const [v1, v2] = await Promise.all([
        judgeTargetWithCache(target, c, { cacheDir }),
        judgeTargetWithCache(target, c, { cacheDir }),
      ]);
      assert.deepEqual(v1, v2);
      assert.equal(v1.decision, 'allow');

      const key = buildPrecheckKey({
        policyVersion: c.policyVersion,
        sliceId: c.sliceId,
        writes: c.writes,
        worktreeRoot: c.worktreeRoot,
        targetRel: 'src/a.ts',
        relatedContentHash: null,
        gitIgnored: false,
        canonicalRel: 'src/a.ts',
      });
      const readBack = readPrecheckVerdict(cacheDir, key);
      assert.ok(readBack !== null, '并发写入后的缓存必须可解析');
      assert.deepEqual(readBack, v1);
    });
  });
});

describe('precheck —— 并行与串行等价（AC-06）', () => {
  it('AC-06：并行检查与串行检查结果完全一致（含拒绝理由集合）', async () => {
    await withProject(async (p) => {
      writeFileSync(join(p.worktreeRoot, 'src', 'a.ts'), 'a', 'utf-8');
      writeFileSync(join(p.worktreeRoot, 'src', 'b.ts'), 'b', 'utf-8');
      writeFileSync(join(p.worktreeRoot, 'docs', 'c.md'), 'c', 'utf-8');
      writeFileSync(join(p.worktreeRoot, 'AGENTS.md'), 'd', 'utf-8');
      const c = makeCtx(p);
      const cacheDir = resolvePrecheckCacheDir(p.projectRoot);
      const targets = ['src/a.ts', 'src/b.ts', 'docs/c.md', 'AGENTS.md'];
      const opts = { cacheDir, useCache: false, tier: 'local' as const };

      const parallel = await precheckTargets(targets, c, { ...opts, parallel: true });
      const serial = await precheckTargets(targets, c, { ...opts, parallel: false });

      assert.equal(parallel.decision, 'deny');
      assert.equal(serial.decision, 'deny');
      assert.deepEqual(serial, parallel);
      assert.match(parallel.reason, /不在切片/);
      assert.match(parallel.reason, /保护域/);
    });
  });
});

describe('precheck —— 分档口径（AC-07）', () => {
  it('AC-07：本地档只检查本次改动的文件；CI 档全量扫描；默认档位为 ci', async () => {
    await withProject(async (p) => {
      writeFileSync(join(p.worktreeRoot, 'src', 'a.ts'), 'a', 'utf-8');
      writeFileSync(join(p.worktreeRoot, 'src', 'b.ts'), 'b', 'utf-8');
      writeFileSync(join(p.worktreeRoot, 'docs', 'c.md'), 'c', 'utf-8');
      const c = makeCtx(p);
      const cacheDir = resolvePrecheckCacheDir(p.projectRoot);
      const opts = { cacheDir, useCache: false };

      // 本地档：只检查调用方给出的本次改动文件
      const local = await precheckTargets(['src/a.ts', 'docs/c.md'], c, {
        ...opts,
        tier: 'local',
      });
      assert.deepEqual(local.targets, ['src/a.ts', 'docs/c.md']);
      assert.equal(local.decision, 'deny');

      // CI 档：全量扫描（含写集外的 c.md；不含 .git/.zelto）
      const ci = await precheckTargets(['src/a.ts'], c, { ...opts, tier: 'ci' });
      assert.equal(ci.decision, 'deny');
      assert.deepEqual(ci.targets, collectFullScanFiles(p.worktreeRoot));
      assert.deepEqual(ci.targets, ['docs/c.md', 'src/a.ts', 'src/b.ts']);
    });
  });

  it('AC-07b：未显式指定时默认档位是 ci，任何非 local 值都不降成轻量档', () => {
    assert.equal(precheckTier(undefined), 'ci');
    assert.equal(precheckTier(null), 'ci');
    assert.equal(precheckTier('garbage'), 'ci');
    assert.equal(precheckTier('ci'), 'ci');
    assert.equal(precheckTier('local'), 'local');
    assert.equal(precheckTierFromEnv({}), 'ci');
    assert.equal(precheckTierFromEnv({ ZELTO_PRECHECK_TIER: 'local' }), 'local');
    assert.equal(precheckTierFromEnv({ ZELTO_PRECHECK_TIER: 'ci' }), 'ci');
  });
});

describe('precheck —— 聚合（R4）', () => {
  it('空集合 → allow no-target；任一拒绝 → 整体拒绝，理由按请求顺序拼接', () => {
    const allow: PreToolVerdict = {
      decision: 'allow',
      reason: '在写集与策略允许范围内。',
      basis: 'policy:allow',
      ruleId: null,
      path: 'src/a.ts',
      targets: ['src/a.ts'],
    };
    const deny: PreToolVerdict = {
      decision: 'deny',
      reason: '写入目标 "/etc/passwd" 在隔离目录之外，越界。',
      basis: 'AGENTS.md#禁区',
      ruleId: 'protected:0a',
      path: null,
      targets: ['/etc/passwd'],
    };

    assert.deepEqual(aggregatePrecheckVerdicts([]), {
      decision: 'allow',
      reason: '没有可判定的写入目标',
      basis: 'hook:no-target',
      ruleId: null,
      path: null,
      targets: [],
    });

    const mixed = aggregatePrecheckVerdicts([allow, deny]);
    assert.equal(mixed.decision, 'deny');
    assert.equal(mixed.ruleId, 'protected:0a');
    assert.equal(mixed.basis, 'AGENTS.md#禁区');
    assert.deepEqual(mixed.targets, ['src/a.ts', '/etc/passwd']);
  });
});
