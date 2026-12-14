// ADR-174 §3.5 长项目的线性成本 —— hook 增量缓存 + 事件归档
//
// 本切片收口两件事（worktree 依赖共享的测试见门禁对 `src/core/worktree/**`
// 的写集裁决 —— 接线点在写集外，见本文件末尾的源码断言）：
//   1. hook 预检增量缓存 —— 本地轻量、CI 全量、键含策略哈希+anchor 自动失效；
//   2. 事件归档 —— 活动文件超阈值搬旧段进归档，读/验跨归档与活动文件，链不变。
//
// 判定全是纯计算（C3），状态只在文件里（C1），归档不删事件（C4）。

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  DEFAULT_EVENT_ARCHIVE_THRESHOLD_BYTES,
  planArchiveSplit,
} from '../src/core/archive/split.js';
import { EventStream } from '../src/core/events/stream.js';
import {
  HookRuleCache,
  hookCacheRoot,
  isCiEnvironment,
  readPolicyAnchor,
} from '../src/hook/cache.js';
import { evaluateRules, judgeWriteTargets, parsePolicyRules } from '../src/hook/pretool.js';

function tmpDir(): string {
  return mkdtempSync(join(tmpdir(), 'zelto-adr174-cost-'));
}

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function makeRepo(): string {
  const root = tmpDir();
  git(root, ['init', '-q']);
  writeFileSync(join(root, '.gitignore'), 'build/\n', 'utf-8');
  return root;
}

const ALLOW_SRC_YAML = [
  'rules:',
  '  - id: allow-src',
  '    match: { path: "src/**", operation: "write" }',
  '    action: allow',
  '    basis: "test#allow-src"',
  '  - id: deny-config',
  '    match: { path: ".zelto/config.yaml", operation: "write" }',
  '    action: deny',
  '    basis: "test#deny-config"',
].join('\n');

// ─── hook 缓存 ───────────────────────────────────────────────────────────────

describe('isCiEnvironment — CI 检测（ADR-174 §3.5）', () => {
  it('CI=true → true（通用 CI 变量）', () => {
    assert.equal(isCiEnvironment({ CI: 'true' }), true);
  });

  it('平台 CI 变量存在 → true（GITHUB_ACTIONS 等）', () => {
    assert.equal(isCiEnvironment({ GITHUB_ACTIONS: '1' }), true);
    assert.equal(isCiEnvironment({ GITLAB_CI: 'true' }), true);
  });

  it('CI 显式关闭（false / 0）→ 不算 CI', () => {
    assert.equal(isCiEnvironment({ CI: 'false' }), false);
    assert.equal(isCiEnvironment({ CI: '0' }), false);
  });

  it('没有 CI 环境变量 → false（本地轻量）', () => {
    assert.equal(isCiEnvironment({}), false);
  });
});

describe('HookRuleCache — 键与命中（ADR-174 §3.5）', () => {
  it('写后读命中，返回同一判定；未写先读必 miss', () => {
    const dir = tmpDir();
    try {
      const cache = new HookRuleCache(hookCacheRoot(dir), 'sha256:policy-a', 'sha256:anchor-a');
      assert.equal(cache.read('src/a.ts', 'write'), null, '未写先读必然 miss');
      cache.write('src/a.ts', 'write', {
        action: 'allow',
        ruleId: 'allow-src',
        basis: 'b',
        guidance: null,
      });
      assert.deepEqual(cache.read('src/a.ts', 'write'), {
        action: 'allow',
        ruleId: 'allow-src',
        basis: 'b',
        guidance: null,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('策略哈希不同 → miss（策略一变旧缓存自动失效，不做手动作废）', () => {
    const dir = tmpDir();
    try {
      const a = new HookRuleCache(hookCacheRoot(dir), 'sha256:policy-a', 'sha256:anchor-a');
      a.write('src/a.ts', 'write', { action: 'allow', ruleId: 'r', basis: 'b', guidance: null });
      const b = new HookRuleCache(hookCacheRoot(dir), 'sha256:policy-b', 'sha256:anchor-a');
      assert.equal(b.read('src/a.ts', 'write'), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('anchor 不同 → miss（anchor 变化也自动失效）', () => {
    const dir = tmpDir();
    try {
      const a = new HookRuleCache(hookCacheRoot(dir), 'sha256:policy-a', 'sha256:anchor-a');
      a.write('src/a.ts', 'write', { action: 'allow', ruleId: 'r', basis: 'b', guidance: null });
      const b = new HookRuleCache(hookCacheRoot(dir), 'sha256:policy-a', 'sha256:anchor-b');
      assert.equal(b.read('src/a.ts', 'write'), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('路径或操作不同 → miss（键 = 策略哈希 + 路径 + 操作）', () => {
    const dir = tmpDir();
    try {
      const cache = new HookRuleCache(hookCacheRoot(dir), 'sha256:p', 'sha256:a');
      cache.write('src/a.ts', 'write', {
        action: 'allow',
        ruleId: 'r',
        basis: 'b',
        guidance: null,
      });
      assert.equal(cache.read('src/b.ts', 'write'), null);
      assert.equal(cache.read('src/a.ts', 'read'), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('缓存文件损坏 → miss（不抛错，退回重算）', () => {
    const dir = tmpDir();
    try {
      const cache = new HookRuleCache(hookCacheRoot(dir), 'sha256:p', 'sha256:a');
      cache.write('src/a.ts', 'write', {
        action: 'allow',
        ruleId: 'r',
        basis: 'b',
        guidance: null,
      });
      const files = readdirSync(hookCacheRoot(dir)).filter((f) => f.endsWith('.json'));
      assert.ok(files.length >= 1, '缓存文件应已落盘');
      writeFileSync(join(hookCacheRoot(dir), files[0]), '{ not json', 'utf-8');
      assert.equal(cache.read('src/a.ts', 'write'), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('readPolicyAnchor — anchor 读入缓存键（C5 外部化锚点）', () => {
  it('有 policy/lock.json → 返回 policy 字段', () => {
    const dir = tmpDir();
    try {
      mkdirSync(join(dir, 'policy'));
      writeFileSync(
        join(dir, 'policy', 'lock.json'),
        JSON.stringify({ version: 1, policy: 'sha256:abc123' }),
        'utf-8',
      );
      assert.equal(readPolicyAnchor(dir), 'sha256:abc123');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('没有 lock.json → none', () => {
    assert.equal(readPolicyAnchor(tmpDir()), 'none');
  });

  it('lock.json 损坏 → none（不抛错）', () => {
    const dir = tmpDir();
    try {
      mkdirSync(join(dir, 'policy'));
      writeFileSync(join(dir, 'policy', 'lock.json'), '{ not json', 'utf-8');
      assert.equal(readPolicyAnchor(dir), 'none');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('evaluateRules + 缓存 — 命中与否结论必须一致（验收标准 1）', () => {
  it('带缓存与不带缓存返回同一判定；二次命中仍一致', () => {
    const dir = tmpDir();
    try {
      const rules = parsePolicyRules(ALLOW_SRC_YAML);
      const cache = new HookRuleCache(hookCacheRoot(dir), 'sha256:p', 'sha256:a');
      const direct = evaluateRules(rules, 'src/a.ts', 'write');
      const first = evaluateRules(rules, 'src/a.ts', 'write', cache);
      assert.deepEqual(first, direct);
      const second = evaluateRules(rules, 'src/a.ts', 'write', cache);
      assert.deepEqual(second, direct);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('策略变了缓存不串台：旧键 miss 后按新规则重算', () => {
    const dir = tmpDir();
    try {
      const rulesA = parsePolicyRules(ALLOW_SRC_YAML);
      const rulesB = parsePolicyRules(
        [
          'rules:',
          '  - id: deny-src',
          '    match: { path: "src/**", operation: "write" }',
          '    action: deny',
          '    basis: "test#deny-src"',
        ].join('\n'),
      );
      const cacheA = new HookRuleCache(hookCacheRoot(dir), 'sha256:A', 'sha256:anchor');
      assert.equal(evaluateRules(rulesA, 'src/a.ts', 'write', cacheA).action, 'allow');
      // 不同策略版本（键不同）→ 旧缓存不命中，按新规则重算
      const cacheB = new HookRuleCache(hookCacheRoot(dir), 'sha256:B', 'sha256:anchor');
      assert.equal(evaluateRules(rulesB, 'src/a.ts', 'write', cacheB).action, 'deny');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('judgeWriteTargets — 缓存不改变任何判定结果', () => {
  it('写集内路径：带缓存与不带缓存结论一致（allow）', () => {
    const root = makeRepo();
    try {
      mkdirSync(join(root, 'src'));
      const ctx = {
        projectRoot: root,
        worktreeRoot: root,
        sliceId: 's1',
        writes: ['src/**'],
        rules: parsePolicyRules(ALLOW_SRC_YAML),
        policyVersion: 'sha256:policy',
      };
      const cache = new HookRuleCache(hookCacheRoot(root), 'sha256:policy', 'sha256:anchor');
      const target = join(root, 'src', 'a.ts');
      const plain = judgeWriteTargets([target], ctx);
      const cached = judgeWriteTargets([target], ctx, cache);
      assert.deepEqual(cached, plain);
      assert.equal(cached.decision, 'allow', cached.reason);
      // 命中缓存后再次一致
      assert.deepEqual(judgeWriteTargets([target], ctx, cache), plain);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('写集外路径：带缓存与不带缓存结论一致（deny，写集优先于策略）', () => {
    const root = makeRepo();
    try {
      mkdirSync(join(root, 'elsewhere'));
      const ctx = {
        projectRoot: root,
        worktreeRoot: root,
        sliceId: 's1',
        writes: ['src/**'],
        rules: parsePolicyRules(ALLOW_SRC_YAML),
        policyVersion: 'sha256:policy',
      };
      const cache = new HookRuleCache(hookCacheRoot(root), 'sha256:policy', 'sha256:anchor');
      const target = join(root, 'elsewhere', 'x.ts');
      const plain = judgeWriteTargets([target], ctx);
      const cached = judgeWriteTargets([target], ctx, cache);
      assert.deepEqual(cached, plain);
      assert.equal(cached.decision, 'deny');
      assert.equal(cached.ruleId, 'writes:s1');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ─── 事件归档 ────────────────────────────────────────────────────────────────

describe('planArchiveSplit — 归档切分的纯函数（ADR-174 §3.5）', () => {
  it('低于阈值 → 不切分（null）', () => {
    assert.equal(planArchiveSplit('a\nb\nc\n', 10_000), null);
  });

  it('超过阈值 → 归档头部、活动段只留链尾', () => {
    const plan = planArchiveSplit('a\nb\nc\n', 1);
    assert.ok(plan);
    assert.equal(plan?.active, 'c\n');
    assert.equal(plan?.archive, 'a\nb\n');
    assert.equal(plan?.archivedLines, 2);
    assert.equal(plan?.activeLines, 1);
  });

  it('无结尾换行的内容保持原格式', () => {
    const plan = planArchiveSplit('a\nb\nc', 1);
    assert.equal(plan?.active, 'c');
    assert.equal(plan?.archive, 'a\nb\n');
  });

  it('少于两行 → 不切分（必须留一条链尾给下一次上链做 prevHash 判定）', () => {
    assert.equal(planArchiveSplit('a\n', 1), null);
    assert.equal(planArchiveSplit('a', 1), null);
  });

  it('空内容 → 不切分', () => {
    assert.equal(planArchiveSplit('', 1), null);
  });

  it('确定性：同输入必得同输出（C3）', () => {
    const input = 'x\ny\nz\n';
    assert.deepEqual(planArchiveSplit(input, 1), planArchiveSplit(input, 1));
  });

  it('阈值 0 也遵守「必须留一条链尾」', () => {
    const plan = planArchiveSplit('a\nb\nc\n', 0);
    assert.ok(plan);
    assert.equal(plan?.activeLines, 1);
  });

  it('默认阈值存在且为正', () => {
    assert.ok(DEFAULT_EVENT_ARCHIVE_THRESHOLD_BYTES > 0);
  });
});

describe('EventStream 事件归档 — 读跨归档+活动、链完好（ADR-174 §3.5）', () => {
  it('超过阈值自动归档：read/loadChain 收全事件、verifyChain 逐行校验通过', async () => {
    const root = tmpDir();
    try {
      const eventsDir = join(root, '.zelto', 'events');
      const stream = new EventStream(eventsDir, { archiveThresholdBytes: 200 });
      const slice = 's-arch';
      const N = 12;
      for (let i = 1; i <= N; i++) {
        await stream.append(slice, 'run.started', 'test', { i, pad: 'x'.repeat(40) });
      }

      const all = await stream.read(slice);
      assert.equal(all.length, N, '事件不丢');
      assert.deepEqual(
        all.map((e) => e.runSeq),
        Array.from({ length: N }, (_, k) => k + 1),
        '顺序保持（归档在前、活动在后）',
      );

      // 活动文件被收住 —— 不再无限增长
      const activeLines = readFileSync(join(eventsDir, slice, 'events.jsonl'), 'utf-8')
        .split('\n')
        .filter(Boolean);
      assert.ok(activeLines.length < N, `活动文件应收住，实际 ${activeLines.length} 行`);

      // 归档文件已产生
      const archiveFile = join(eventsDir, slice, 'archive', 'events.jsonl');
      assert.ok(existsSync(archiveFile), '归档文件应存在');
      assert.ok(readFileSync(archiveFile, 'utf-8').trim().length > 0, '归档不应为空');

      // loadChain 与 read 同一份（跨文件读）
      assert.deepEqual(
        (await stream.loadChain(slice)).map((e) => e.runSeq),
        all.map((e) => e.runSeq),
      );

      // 哈希链跨归档/活动边界仍然完好
      const verdict = await stream.verifyChain(slice);
      assert.equal(verdict.status, 'ok', JSON.stringify(verdict.failures));
      assert.equal(verdict.checked, N);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('归档段内容是整条流的逐行前缀（不重排、不改写，C4）', async () => {
    const root = tmpDir();
    try {
      const eventsDir = join(root, '.zelto', 'events');
      const stream = new EventStream(eventsDir, { archiveThresholdBytes: 150 });
      const slice = 's-arch';
      const N = 8;
      for (let i = 1; i <= N; i++) {
        await stream.append(slice, 'run.started', 'test', { i });
      }
      const all = await stream.read(slice);
      const raw = all.map((e) => JSON.stringify(e));
      const archiveLines = readFileSync(join(eventsDir, slice, 'archive', 'events.jsonl'), 'utf-8')
        .split('\n')
        .filter(Boolean);
      assert.ok(archiveLines.length > 0, '应有归档内容');
      for (let i = 0; i < archiveLines.length; i++) {
        assert.equal(archiveLines[i], raw[i], `归档第 ${i} 行必须与原始第 ${i} 行逐字节一致`);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('归档后继续 append：runSeq 不撞号、链仍完好', async () => {
    const root = tmpDir();
    try {
      const eventsDir = join(root, '.zelto', 'events');
      const stream = new EventStream(eventsDir, { archiveThresholdBytes: 160 });
      const slice = 's-arch';
      for (let i = 1; i <= 5; i++) {
        await stream.append(slice, 'run.started', 'test', { i });
      }
      for (let i = 6; i <= 10; i++) {
        await stream.append(slice, 'run.finished', 'test', { i });
      }
      const all = await stream.read(slice);
      assert.deepEqual(
        all.map((e) => e.runSeq),
        [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
        '跨归档边界 runSeq 单调不撞号',
      );
      const verdict = await stream.verifyChain(slice);
      assert.equal(verdict.status, 'ok', JSON.stringify(verdict.failures));
      assert.equal(verdict.checked, 10);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('归档不删事件（C4）：活动文件重新建链时链尾仍是真链尾', async () => {
    const root = tmpDir();
    try {
      const eventsDir = join(root, '.zelto', 'events');
      const stream = new EventStream(eventsDir, { archiveThresholdBytes: 120 });
      const slice = 's-arch';
      const N = 6;
      for (let i = 1; i <= N; i++) {
        await stream.append(slice, 'run.started', 'test', { i });
      }
      // 活动文件里必须还留着链尾（最后一条）—— 下一次追加读它算 prevHash
      const active = readFileSync(join(eventsDir, slice, 'events.jsonl'), 'utf-8')
        .split('\n')
        .filter(Boolean);
      assert.equal(active.length, 1, '活动文件应收尾成一条');
      const tail = JSON.parse(active[0]) as { runSeq: number; hash?: string };
      assert.equal(tail.runSeq, N);
      assert.ok(typeof tail.hash === 'string' && tail.hash.length > 0);

      // 继续追加，链仍然完好
      await stream.append(slice, 'run.finished', 'test', { after: true });
      const verdict = await stream.verifyChain(slice);
      assert.equal(verdict.status, 'ok', JSON.stringify(verdict.failures));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ─── 接线（源码断言，d66 同款）───────────────────────────────────────────────

describe('接线 — hook 缓存与事件归档接入点', () => {
  it('pretool.ts 接入 isCiEnvironment + HookRuleCache（本地轻量、CI 全量）', () => {
    const src = readFileSync(join(process.cwd(), 'src', 'hook', 'pretool.ts'), 'utf-8');
    assert.match(src, /isCiEnvironment\(\)/);
    assert.match(src, /new HookRuleCache\(/);
    assert.match(src, /hookCacheRoot\(ctx\.projectRoot\)/);
    assert.match(src, /readPolicyAnchor\(ctx\.projectRoot\)/);
    // v3-hook-cache 接手后，多目标判定走 precheckTargets；CI 下不建缓存对象，
    // 据此关掉预检缓存（useCache），本地才读缓存。
    assert.match(src, /useCache: cache !== undefined/);
  });

  it('evaluateRules 带可选缓存：命中直接返回，未命中写回', () => {
    const src = readFileSync(join(process.cwd(), 'src', 'hook', 'pretool.ts'), 'utf-8');
    assert.match(src, /cache\?: HookRuleCache/);
    assert.match(src, /cache\.read\(path, operation\)/);
    assert.match(src, /cache\.write\(path, operation, verdict\)/);
  });

  it('stream.ts 接入归档：阈值触发 + 读跨归档与活动文件', () => {
    const src = readFileSync(join(process.cwd(), 'src', 'core', 'events', 'stream.ts'), 'utf-8');
    assert.match(src, /planArchiveSplit\(/);
    assert.match(src, /archiveThresholdBytes/);
    assert.match(src, /maybeArchive\(sliceId\)/);
    assert.match(src, /join\(dir, 'archive', 'events\.jsonl'\)/);
  });

  it('core/archive 提供纯函数 planArchiveSplit 与默认阈值', () => {
    const src = readFileSync(join(process.cwd(), 'src', 'core', 'archive', 'split.ts'), 'utf-8');
    assert.match(src, /export function planArchiveSplit/);
    assert.match(src, /DEFAULT_EVENT_ARCHIVE_THRESHOLD_BYTES/);
  });
});
