// 快测脚本的 Windows 兼容性守卫
//
// ── 为什么要有这个文件 ──────────────────────────────────────────────────
//
// `scripts/test-quick.mjs` 曾经把**绝对路径**传给 `node --test`。
// Windows 的命令行长度上限约 32767 字符，而 298 个测试文件的绝对路径
// 拼起来是 **39798 字符** —— **超了**。
//
// 后果极难认：
//   - `node --test` **根本起不来**（报「系统找不到指定的文件」）；
//   - 退出码是 `null`（进程没启动，不是测试失败）；
//   - TAP 文件里**只有「独占组」的输出**，并行组一个字都没写；
//   - 摘要写着 `10 pass / 0 fail` —— **全绿**，但整体退出码是 1。
//
// 「全绿却失败」和「测试真的挂了」看起来一模一样。
// 而且这个坑只在**文件数足够多**时才出现 —— 测试少的时候一切正常，
// 于是它能一路躲过本地验证，直到 CI 上炸。
//
// ── 这里守什么 ────────────────────────────────────────────────────────
//
// 只守「传相对路径」这一条 —— 那是让命令行走得通的前提。
// 具体测试结果由 CI 断言，不在这里重复。

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

const ROOT = process.cwd();
const QUICK = join(ROOT, 'scripts', 'test-quick.mjs');

function read(file: string): string {
  return readFileSync(file, 'utf-8');
}

describe('快测脚本的 Windows 兼容性', () => {
  it('传的是相对路径 —— 绝对路径会超 Windows 命令行上限', () => {
    const src = read(QUICK);
    // 绝对路径：298 个文件 ≈ 39798 字符 > 32767 上限 → 进程起不来。
    assert.match(
      src,
      /toRelative/,
      'test-quick.mjs 没有把路径转成相对路径 —— Windows 上命令行走不通',
    );
    // 必须真的用上了，不能只是定义一个函数。
    assert.match(
      src,
      /\.\.\.shared\.map\(toRelative\)/,
      '并行组没用相对路径 —— Windows 上会超命令行长度上限',
    );
  });

  it('相对路径的基准是仓库根（cwd: root）', () => {
    const src = read(QUICK);
    // 相对路径只有在 cwd 正确时才对得上文件。
    const usesRelative = /\.\.\.shared\.map\(toRelative\)/.test(src);
    assert.ok(usesRelative, '并行组没用相对路径');
    assert.match(src, /cwd:\s*root/, '相对路径但没设 cwd: root —— 路径基准会错');
  });

  it('脚本里写明了「为什么」', () => {
    const src = read(QUICK);
    assert.ok(
      src.includes('32767') || src.includes('命令行'),
      '没写清楚命令行长度上限 —— 下一个人会把它「优化」回绝对路径',
    );
  });
});
