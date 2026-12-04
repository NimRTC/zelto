// 分支查找的三处修复（Fix 1 / 2 / 3）—— 回归测试
//
// ── 这三个修复在修什么 ────────────────────────────────────────────────────
//
// **Fix 1（查找）**：`core/git/facts.ts` 的分支枚举只查 `refs/heads/`
// （本地分支），远端跟踪分支一律看不见。
//
// 病灶（实测 nimrtc，2026-12-04）：11 个本地分支、18 个远端分支 ——
// 那 18 个对所有分支查找都「不存在」。
//
// ```
// refs/heads/origin/release/1.3        → 找不到
// rev-parse --verify origin/release/1.3 → 找得到
// ```
//
// **Fix 2（产物证据）**：「分支上查不到」被扁平成一个 false，
// 于是「还没合并」（常态）与「所属分支不存在」（要建分支）长得一样。
//
// **Fix 3（合并）**：本地切片分支被删、产物只在远端时，合并报「分支不存在」。
//
// ── 这个文件断言的是**判据**，不是实现 ────────────────────────────────────
//
// 断言的是「该看到的事实看到了，不该看到的事实没被编出来」——
// 判据没变，只是问法补全了。

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { branchExists, buildBranchIndex, listRemoteBranches } from '../src/core/git/facts.js';

const ROOT = mkdtempSync(join(tmpdir(), 'zelto-branch-lookup-'));
const ORIGIN = mkdtempSync(join(tmpdir(), 'zelto-branch-origin-'));

function git(args: string[], cwd = ROOT): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8' });
}

describe('分支查找：本地与远端都要看得见（Fix 1）', () => {
  before(() => {
    // ── 一个「上游」仓库，用来当 remote ──────────────────────────────
    git(['init', '-b', 'main'], ORIGIN);
    git(['config', 'user.email', 'test@example.com'], ORIGIN);
    git(['config', 'user.name', 'Test'], ORIGIN);
    mkdirSync(join(ORIGIN, 'src'), { recursive: true });
    writeFileSync(join(ORIGIN, 'src', 'a.ts'), 'export const a = 1;\n', 'utf-8');
    git(['add', '.'], ORIGIN);
    git(['commit', '-m', 'init'], ORIGIN);

    // 上游上有一条分支：只存在于远端，本地没有
    git(['checkout', '-b', 'slice/remote-only'], ORIGIN);
    writeFileSync(join(ORIGIN, 'src', 'r.ts'), 'export const r = 1;\n', 'utf-8');
    git(['add', '.'], ORIGIN);
    git(['commit', '-m', 'remote work'], ORIGIN);
    git(['checkout', 'main'], ORIGIN);

    // ── 本地仓库 ──────────────────────────────────────────────────────
    git(['init', '-b', 'main']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test']);
    mkdirSync(join(ROOT, 'src'), { recursive: true });
    writeFileSync(join(ROOT, 'src', 'a.ts'), 'export const a = 1;\n', 'utf-8');
    git(['add', '.']);
    git(['commit', '-m', 'init']);

    // 本地分支
    git(['checkout', '-b', 'slice/local-only']);
    writeFileSync(join(ROOT, 'src', 'l.ts'), 'export const l = 1;\n', 'utf-8');
    git(['add', '.']);
    git(['commit', '-m', 'local work']);
    git(['checkout', 'main']);

    // 接上远端
    git(['remote', 'add', 'origin', ORIGIN]);
    git(['fetch', 'origin']);
  });

  after(() => {
    rmSync(ROOT, { recursive: true, force: true });
    rmSync(ORIGIN, { recursive: true, force: true });
  });

  // ── branchExists：远端分支也该找得到 ────────────────────────────────

  it('branchExists 对**本地**分支返回 true', () => {
    assert.equal(branchExists('main', ROOT), true);
    assert.equal(branchExists('slice/local-only', ROOT), true);
  });

  it('branchExists 对**远端跟踪分支**返回 true（修复前是 false）', () => {
    // 病灶本身：只查 refs/heads/ 时这一条必然是 false
    assert.equal(branchExists('origin/slice/remote-only', ROOT), true);
    assert.equal(branchExists('origin/main', ROOT), true);
  });

  it('branchExists 对**不存在的**分支返回 false', () => {
    assert.equal(branchExists('slice/never-existed', ROOT), false);
    assert.equal(branchExists('origin/slice/never-existed', ROOT), false);
    assert.equal(branchExists('', ROOT), false);
  });

  it('branchExists 不会把「不存在的名字」当成存在（rev-parse 退化的老坑）', () => {
    // 裸名字 rev-parse 找不到时会退化成「当文件名试」——
    // 要求它解析成 commit 才算存在，正是为了堵这个。
    assert.equal(branchExists('no-such-branch-at-all', ROOT), false);
    assert.equal(branchExists('src/a.ts', ROOT), false);
  });

  // ── 索引：本地与远端分两个集合 ──────────────────────────────────────

  it('分支索引把本地与远端**分开**记（合并判据看本地，查存在性两个都看）', () => {
    const index = buildBranchIndex(ROOT);

    // 本地
    assert.ok(index.branches.has('main'));
    assert.ok(index.branches.has('slice/local-only'));

    // 远端
    assert.ok(index.remoteBranches.has('origin/slice/remote-only'));
    assert.ok(index.remoteBranches.has('origin/main'));

    // **远端不混进本地集合** —— `branches` 的语义是「有没有分支可合」，
    // 远端 ref 不可直接合，且 `origin/slice/x` ≠ `slice/x`。
    assert.equal(index.branches.has('origin/slice/remote-only'), false);
    assert.equal(index.branches.has('origin/main'), false);
  });

  it('listRemoteBranches 与索引里的远端集合一致', () => {
    const index = buildBranchIndex(ROOT);
    const direct = listRemoteBranches(ROOT);
    assert.deepEqual([...direct].sort(), [...index.remoteBranches].sort());
  });

  it('远端分支**不**混进 mergedIntoHead（那是本地合入判据）', () => {
    const index = buildBranchIndex(ROOT);
    assert.equal(index.mergedIntoHead.has('origin/slice/remote-only'), false);
  });
});
