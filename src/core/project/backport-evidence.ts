// ADR-181 三期：回移植待办证据 —— 「声明了回移植，落到目标分支了没」
//
// ── 为什么单独一个文件（而不是塞进 artifact-evidence.ts）──────────────
//
// 判据和产物证据相近但不相同：产物证据问「这片是不是**本版自己的**产物」，
// 回移植问「这片**在不在目标分支的历史里**」—— 祖先分支带入的提交也算
// 已落入。两者的「算不算」正好相反，写在一个函数里迟早互相污染。
// 而且 artifact-evidence.ts 已在文件大小棘轮的登记表里（只许变小），
// 新能力本来就该是一个新文件。
//
// ── 口径 ──────────────────────────────────────────────────────────────
//
//   target 分支不存在 → 空集（一定没落入；分支还没建就是还没回移植）
//   不是 git 仓库 / git 失败 → null（不知道，不猜）
//
// 只判定、不动作：绝不自动 cherry-pick（ADR-181 §7 场景 3）。

import { spawn } from 'node:child_process';
import { declaredSliceIds } from '../sched/audit.js';

const GIT_TIMEOUT_MS = 8000;

/** 一条提交一整段：`%x1e` 记录分隔 · `%H` 哈希 · `%x00` 字段分隔 · `%B` 提交信息。 */
const SLICE_COMMIT_LOG_FORMAT = '--format=%x1e%H%x00%B';

export interface GitResult {
  ok: boolean;
  stdout: string;
}

/** 跑一条 git 命令（注入以便测试，不 mock 判定本身）。 */
export type BackportGitRunner = (args: string[], cwd: string) => Promise<GitResult>;

const defaultRun: BackportGitRunner = (args, cwd) =>
  new Promise((resolve) => {
    let out = '';
    let settled = false;
    let child: ReturnType<typeof spawn> | null = null;
    const done = (r: GitResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => {
      try {
        child?.kill();
      } catch {
        /* 已经退了 */
      }
      done({ ok: false, stdout: '' });
    }, GIT_TIMEOUT_MS);
    timer.unref?.();
    try {
      child = spawn('git', args, {
        cwd,
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      });
      child.stdout?.setEncoding('utf-8');
      child.stdout?.on('data', (chunk: string) => {
        out += chunk;
      });
      child.on('error', () => done({ ok: false, stdout: '' }));
      child.on('close', (code) => done({ ok: code === 0, stdout: out }));
    } catch {
      done({ ok: false, stdout: '' });
    }
  });

/**
 * `ref` 的完整历史上声明过哪些切片 id。
 *
 * 「声明」的判据只有一份：`declaredSliceIds()`（认 Refs-Slice trailer，
 * 也认 `feat(<id>): …` / `Merge slice <id>` 标题约定）—— 与产物证据、
 * 审计归属同一份实现，不另写一套。
 *
 * @returns 命中的 id 集合；ref 不存在时为空集；拿不到 git 证据时为 null
 */
export async function sliceIdsInHistory(
  dir: string,
  ref: string,
  sliceIds: string[],
  run: BackportGitRunner = defaultRun,
): Promise<Set<string> | null> {
  if (sliceIds.length === 0) return new Set();
  const wanted = new Set(sliceIds);
  const inside = await run(['rev-parse', '--is-inside-work-tree'], dir);
  if (!inside.ok || inside.stdout.trim() !== 'true') return null;
  const exists = await run(['rev-parse', '--verify', `${ref}^{commit}`], dir);
  if (!exists.ok) return new Set();
  const log = await run(['log', ref, SLICE_COMMIT_LOG_FORMAT], dir);
  if (!log.ok) return null;
  const found = new Set<string>();
  for (const record of log.stdout.split('\x1e')) {
    if (!record.trim()) continue;
    const sep = record.indexOf('\0');
    if (sep < 0) continue;
    for (const id of declaredSliceIds(record.slice(sep + 1))) if (wanted.has(id)) found.add(id);
  }
  return found;
}

export interface BackportPendingEntry {
  id: string;
  /** 目标版本 label */
  to: string;
  fixesRef: string | null;
}

/**
 * 声明了 `backportTo` 的切片里，哪些还没落入目标分支。
 *
 * @param claims  `[{ id, fixesRef, backportTo: [...] }]` —— 只传声明过的
 * @param branchOfLabel  label → 分支名（计划里登记的优先，否则按约定派生）
 */
export async function pendingBackports(
  dir: string,
  claims: Array<{ id: string; fixesRef?: string | null; backportTo: string[] }>,
  branchOfLabel: (label: string) => string,
  run: BackportGitRunner = defaultRun,
): Promise<BackportPendingEntry[]> {
  const out: BackportPendingEntry[] = [];
  for (const claim of claims) {
    for (const label of claim.backportTo) {
      const landed = await sliceIdsInHistory(dir, branchOfLabel(label), [claim.id], run);
      // 不知道（null）→ 不报待办：不拿猜测冒充「还没回移植」。
      if (landed === null) continue;
      if (!landed.has(claim.id))
        out.push({ id: claim.id, to: label, fixesRef: claim.fixesRef ?? null });
    }
  }
  return out;
}
