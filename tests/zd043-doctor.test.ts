// ZD-043：zelto doctor —— 自助诊断。证据确定性可读，只读不改。
//
// 这组用例钉的是「报告说的是事实，不是猜测」：
//   1. 干净仓库 → 不报 error；
//   2. 死持有者的构建锁 → warn，并指出持有者已死；
//   3. 依赖悬空（junction 目标不存在）→ error；
//   4. 未解决冲突 → error；
//   5. 事件链被篡改 → error，且点名是哪条流。
// 另有一条冒烟：CLI `zelto doctor --json` 能跑通并输出可解析的 JSON。

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { appendChainedEvent } from '../src/core/events/chain.js';
import { runDoctor } from '../src/core/health/doctor.js';

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8' });
}

/** 一个最小仓库：git init + package.json + node_modules 里装好两个依赖。 */
function makeRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  git(['init', '-q', '-b', 'main'], dir);
  git(['config', 'user.email', 'test@zelto.local'], dir);
  git(['config', 'user.name', 'zelto test'], dir);
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({
      name: 'fixture',
      dependencies: { depa: '1.0.0' },
      devDependencies: { depb: '1.0.0' },
    }),
    'utf-8',
  );
  for (const name of ['depa', 'depb']) {
    const pkg = join(dir, 'node_modules', name);
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, 'package.json'), `{"name":"${name}"}`, 'utf-8');
  }
  // doctor CLI 的预检项要求 .zelto/ 可读（不可读 = error），干净仓库夹具须带最小状态目录
  mkdirSync(join(dir, '.zelto', 'events'), { recursive: true });
  writeFileSync(join(dir, 'keep.txt'), 'keep\n', 'utf-8');
  git(['add', '-A'], dir);
  git(['commit', '-q', '-m', 'init'], dir);
}

function writeDeadLock(dir: string): void {
  const lockDir = join(dir, '.build-lock');
  mkdirSync(lockDir, { recursive: true });
  // pid 1 在所有平台都不可能是测试进程自己；用一个几乎肯定不存在的 pid 更稳：
  // 2^22 以上在常见系统里不会被分配。探活若万一为真，本用例会红得明明白白。
  writeFileSync(
    join(lockDir, 'owner.json'),
    JSON.stringify({
      pid: 4194303,
      startedAt: '2026-01-01T00:00:00.000Z',
      hostname: 'test-host',
      label: 'npm test',
    }),
    'utf-8',
  );
}

function levelFor(report: Awaited<ReturnType<typeof runDoctor>>, id: string): string {
  const check = report.checks.find((c) => c.id === id);
  assert.ok(check, `报告里应有检查项 ${id}`);
  return check.level;
}

describe('ZD-043：zelto doctor 自助诊断', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'zelto-zd043-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  it('干净仓库 → 不报 error（warn 允许：node_modules 之外的噪音不判假）', async () => {
    makeRepo(dir);
    const report = await runDoctor({ root: dir });
    assert.notEqual(report.level, 'error', JSON.stringify(report, null, 2));
    assert.equal(levelFor(report, 'deps'), 'ok');
    assert.equal(levelFor(report, 'worktree'), 'ok');
  });

  it('死持有者的构建锁 → warn，并说清持有者已死', async () => {
    makeRepo(dir);
    writeDeadLock(dir);
    const report = await runDoctor({ root: dir });
    const check = report.checks.find((c) => c.id === 'build-lock');
    assert.ok(check);
    assert.equal(check.level, 'warn');
    assert.ok(
      check.details.some((d) => d.includes('已死')),
      `应指出持有者已死：${check.details.join('\n')}`,
    );
    assert.ok(
      check.details.some((d) => d.includes('4194303')),
      `应报出持有者 pid：${check.details.join('\n')}`,
    );
  });

  it('依赖悬空（junction 目标不存在）→ error，并点名坏掉的包', async () => {
    makeRepo(dir);
    const broken = join(dir, 'node_modules', 'depa');
    rmSync(broken, { recursive: true, force: true });
    // 指向一个不存在的目标 = 悬空链接（Windows 用 junction，POSIX 用 dir）。
    try {
      symlinkSync(join(dir, 'node_modules', 'no-such-target'), broken, 'junction');
    } catch {
      symlinkSync(join(dir, 'node_modules', 'no-such-target'), broken);
    }
    const report = await runDoctor({ root: dir });
    const check = report.checks.find((c) => c.id === 'deps');
    assert.ok(check);
    assert.equal(check.level, 'error');
    assert.ok(
      check.details.some((d) => d.includes('depa')),
      `应点名 depa：${check.details.join('\n')}`,
    );
  });

  it('未解决冲突 → error', async () => {
    makeRepo(dir);
    git(['checkout', '-q', '-b', 'other'], dir);
    writeFileSync(join(dir, 'keep.txt'), 'other\n', 'utf-8');
    git(['commit', '-q', '-am', 'other'], dir);
    git(['checkout', '-q', 'main'], dir);
    writeFileSync(join(dir, 'keep.txt'), 'main\n', 'utf-8');
    git(['commit', '-q', '-am', 'main'], dir);
    try {
      git(['merge', 'other'], dir);
    } catch {
      // 预期：冲突
    }
    const report = await runDoctor({ root: dir });
    assert.equal(levelFor(report, 'worktree'), 'error');
  });

  it('事件链被篡改 → error，且点名是哪条流', async () => {
    makeRepo(dir);
    const eventsDir = join(dir, '.zelto', 'events');
    const eventFile = join(eventsDir, 'slice-a', 'events.jsonl');
    mkdirSync(join(eventsDir, 'slice-a'), { recursive: true });
    for (const type of ['slice.created', 'slice.started']) {
      appendChainedEvent({
        eventFile,
        slice: 'slice-a',
        type,
        actor: 'test',
        payload: { n: type.length },
        run: null,
      });
    }
    // 篡改中间一行（改了 payload 但没改 hash）→ 复算对不上。
    const lines = readFileSync(eventFile, 'utf-8').split('\n').filter(Boolean);
    const tampered = JSON.parse(lines[0]) as Record<string, unknown>;
    (tampered.payload as Record<string, unknown>).n = 9999;
    lines[0] = JSON.stringify(tampered);
    writeFileSync(eventFile, `${lines.join('\n')}\n`, 'utf-8');

    const report = await runDoctor({ root: dir });
    const check = report.checks.find((c) => c.id === 'events');
    assert.ok(check);
    assert.equal(check.level, 'error');
    assert.ok(
      check.details.some((d) => d.includes('slice-a') && d.includes('BROKEN')),
      `应点名 slice-a 且判 BROKEN：${check.details.join('\n')}`,
    );
  });

  it('CLI：zelto doctor --json 跑通并输出可解析的 JSON', () => {
    makeRepo(dir);
    const cli = join(process.cwd(), 'dist', 'cli', 'index.js');
    assert.ok(existsSync(cli), '前置：先构建 dist/');
    const r = spawnSync('node', [cli, 'doctor', '--json'], { cwd: dir, encoding: 'utf-8' });
    assert.equal(r.status, 0, `doctor 应退出 0（无 error）：\n${r.stdout}\n${r.stderr}`);
    const parsed = JSON.parse(r.stdout) as { level: string; checks: Array<{ id: string }> };
    assert.ok(['ok', 'warn', 'error'].includes(parsed.level));
    const ids = parsed.checks.map((c) => c.id);
    for (const id of ['build-lock', 'deps', 'worktree', 'events']) {
      assert.ok(ids.includes(id), `JSON 报告应含 ${id}，实际：${ids.join(', ')}`);
    }
  });
});
